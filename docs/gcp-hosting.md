# GCP hosting

The dashboard and MCP behind `bonaparte.e3g.ai` and the telemetry worker run in
GCP project `e3-sherlock`, region `us-east4`. Supabase project
`psmuyotyyojrkojycyzz` is unchanged: the database, Auth, Storage and the Edge
Functions stay there, and every service still uses the session pooler
(`aws-0-us-east-1.pooler.supabase.com:5432`).

## What runs where

| Workload | GCP | Railway (`sherlock-telemetry-worker`) |
| --- | --- | --- |
| E3 dashboard and MCP | Cloud Run service `sherlock-dashboard`, 1 instance (min = max = 1), 1 vCPU, 1 GiB, always-on CPU | `codeactivity-dashboard`, kept until Cosmos `SHERLOCK_MCP_URL` points at `bonaparte.e3g.ai` |
| Telemetry worker | Cloud Run worker pool `sherlock-telemetry-processor`, 1 instance, 2 vCPU, 4 GiB | `telemetry-processor`, stopped after the handoff; kept for rollback |
| Sixty Four dashboard | not moved | `sixtyfour-dashboard` (its URL is a Railway domain) |
| `bigballer-dashboard`, `sherlock-aqil-private` | not moved | unchanged, manual deploys |

Images: `us-east4-docker.pkg.dev/e3-sherlock/sherlock/{dashboard,telemetry-processor}:<sha12>`.

Runtime service accounts: `sherlock-dashboard@` and `sherlock-worker@e3-sherlock.iam.gserviceaccount.com`.
Each can read only its own secrets.

| Secret | Env var | Used by |
| --- | --- | --- |
| `sherlock-dashboard-db-url` | `SUPABASE_DB_URL` | dashboard |
| `sherlock-mcp-token` | `SHERLOCK_MCP_TOKEN` | dashboard |
| `sherlock-identity-pass-secret` | `SHERLOCK_IDENTITY_PASS_SECRET` | dashboard |
| `sherlock-worker-db-url` | `SUPABASE_DB_URL` | worker |
| `sherlock-supabase-service-role-key` | `SUPABASE_SERVICE_ROLE_KEY` | worker |
| `sherlock-github-token` | `GITHUB_TOKEN` | worker |

The other settings are plain env vars on each service, copied from Railway.

## Deploys

`.github/workflows/deploy-gcp.yml` runs on every push to `main`:

- It always rebuilds and redeploys the dashboard, the same as Railway did, then
  waits for `/health` to answer 200.
- It rebuilds the worker only when the push touches `workers/telemetry-processor/`,
  `supabase/functions/sherlock-rollout-ingest/`,
  `supabase/functions/sherlock-activity-reducer/`, `packages/frame-evidence/` or
  `.dockerignore`. Run the workflow by hand with `worker: true` to force it.

GitHub signs in through workload identity (pool `github`, provider
`sherlock-repo`, limited to `e3-solutions/sherlock` on `refs/heads/main`) as
`sherlock-deployer@e3-sherlock.iam.gserviceaccount.com`. The repo variables
`GCP_WORKLOAD_IDENTITY_PROVIDER` and `GCP_DEPLOY_SERVICE_ACCOUNT` name them.

## Running without Supabase

The code can also keep raw objects in Google Cloud Storage and serve the two
Edge Functions from Cloud Run. Nothing uses this yet: every default below keeps
Supabase, and `deploy-gcp.yml` does not deploy the ingest service.

**Raw storage.** The worker and `sherlock-rollout-ingest` read these settings:

| Env var | Meaning |
| --- | --- |
| `SHERLOCK_RAW_STORAGE` | `supabase` (default) or `gcs` |
| `SHERLOCK_RAW_GCS_BUCKET` | Bucket name, required for `gcs` |
| `SHERLOCK_RAW_STORAGE_FALLBACK` | Worker only: `none` (default) or `supabase`, which reads an object missing in GCS from Supabase and then still needs `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`. Each such read logs `raw_storage_fallback_read` |

Object names are the same as in the Supabase bucket `telemetry-raw`. Access uses
the runtime service account's token from the metadata server, so `gcs` works only
on Google Cloud, never in a Supabase Edge Function. The ingest service account
needs `roles/storage.objectCreator` and `roles/storage.objectViewer` on the
bucket, the worker's only `roles/storage.objectViewer`. Give neither one
`storage.objects.delete`: without it no write can replace a raw object.
`objectViewer` includes `storage.objects.list`, which the fallback needs, because
without it Google may answer 403 instead of 404 for a missing object.

Copy the old objects without overwriting (`--no-clobber`) and without setting
`Content-Encoding`. Turn on the worker's `gcs` plus fallback before ingest writes
to GCS, or the worker cannot read new batches. Turn the fallback off after the
copy is complete and `raw_storage_fallback_read` has stopped.

**Ingest service** (`services/ingest/`, image from `services/ingest/Dockerfile`
with the repository root as build context). It serves
`/functions/v1/sherlock-rollout-ingest`, `/functions/v1/sherlock-collector-activity`
and `/health`, and runs the Edge Functions' own handlers.

| Env var | Meaning |
| --- | --- |
| `SHERLOCK_INGEST_DATABASE_URL` | Secret. Both functions use it; activity calls `public.sherlock_collector_activity` directly instead of through the REST API. The login needs what ingest needs (`set role sherlock_ingest`) plus `EXECUTE` on that function |
| `SHERLOCK_E3_WORKSPACE_ID`, `SHERLOCK_SIXTYFOUR_WORKSPACE_ID` | Same as the Edge Function |
| `SHERLOCK_COLLECTOR_ACTIVITY_TOKEN_SHA256` | Same as the Edge Function |
| `SHERLOCK_RAW_STORAGE`, `SHERLOCK_RAW_GCS_BUCKET` | See above. On `supabase` it also needs `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` |
| `SHERLOCK_INGEST_DATABASE_POOL_MAX` | Database clients per instance, default 1 |
| `SHERLOCK_INGEST_MEMORY_BUDGET_MIB` | Request bodies decoded at once per instance, default 24 |

A missing or invalid setting stops the start. Do not set `SB_REGION`: it makes
ingest forward requests to Supabase. The service must allow unauthenticated
calls, because collectors send no credentials (both functions have
`verify_jwt = false`), and needs always-on CPU, because broken database clients
are closed by timers after the answer. Collectors store the full ingest URL and
do not follow redirects for uploads, so the old `supabase.co` URL has to keep
working until every machine has the new one.

## Gotchas

- **The worker's handoff key still uses the Railway ids.** `main.ts` builds the
  advisory-lock key from `RAILWAY_ENVIRONMENT_ID` and `RAILWAY_SERVICE_ID`. The
  worker pool sets both to the old Railway `telemetry-processor` values, so a GCP
  worker and a Railway worker take the same lock and never run at once. Do not
  remove them: without them the key becomes `local`/`local` and two workers can
  process the queue together.
- **Cloud Run reserves public paths ending in `z`.** `https://…run.app/healthz`
  returns Google's 404 without reaching the app. Use `/health`, which the app
  serves the same way. The Cloudflare Worker maps `bonaparte.e3g.ai/healthz` to
  `/health`. Cloud Run's own startup and liveness probes still call `/healthz`
  inside the container, which works.
- Cloud Run gives a stopping container about 10 seconds after `SIGTERM`, against
  Railway's 120. Jobs cut off mid-run are leased again after
  `SHERLOCK_WORKER_LEASE_SECONDS` (120) and retried.
- Keep one worker instance and one dashboard instance.

## Front door

`bonaparte.e3g.ai` is a proxied record on the Cloudflare zone `e3g.ai`. The Worker
`sherlock-bonaparte-edge` (`infra/cloudflare/bonaparte-edge/`) holds the route
`bonaparte.e3g.ai/*` and forwards everything to the Cloud Run URL. Responses
carry `X-Sherlock-Origin: gcp`. Deploy it with `npx wrangler@4 deploy` from that
folder.

## Rollback

- **Dashboard:** delete the route `bonaparte.e3g.ai/*` (Cloudflare dashboard, or
  `wrangler delete` in `infra/cloudflare/bonaparte-edge/`). Traffic goes back to
  Railway `codeactivity-dashboard` at once, as long as that service still runs.
- **Worker:** redeploy Railway `telemetry-processor`, then set the worker pool to
  0 instances:
  `gcloud run worker-pools update sherlock-telemetry-processor --project=e3-sherlock --region=us-east4 --instances=0`.
  The Railway worker takes the lock once the GCP one has exited.
- **A bad GCP release:** route traffic to the previous revision with
  `gcloud run services update-traffic sherlock-dashboard --to-revisions=<rev>=100`,
  or redeploy the worker pool with the previous image tag.
