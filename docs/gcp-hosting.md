# GCP hosting

The dashboard and MCP behind `bonaparte.e3g.ai`, the telemetry worker, ingest, the
database and the raw objects run in GCP project `e3-sherlock`, region `us-east4`.
The database, ingest and raw objects moved from Supabase project
`psmuyotyyojrkojycyzz` on 2026-12-21. See [What Supabase still does](#what-supabase-still-does).

## What runs where

| Workload | GCP | Railway (`sherlock-telemetry-worker`) |
| --- | --- | --- |
| E3 dashboard and MCP | Cloud Run service `sherlock-dashboard`, 1 instance (min = max = 1), 1 vCPU, 1 GiB, always-on CPU | `codeactivity-dashboard`, stopped 2026-12-18 |
| Telemetry worker | Cloud Run worker pool `sherlock-telemetry-processor`, 1 instance, 2 vCPU, 4 GiB | `telemetry-processor`, stopped 2026-12-18. Do not start it: its settings point at Supabase |
| Ingest | Cloud Run service `sherlock-ingest`, 1 to 4 instances, 2 vCPU, 2 GiB, always-on CPU | never there |
| Database | Cloud SQL `sherlock-db`, PostgreSQL 17, 2 vCPU, 8 GiB, database `sherlock` | never there |
| Raw objects | Bucket `e3-sherlock-telemetry-raw` | never there |
| Sixty Four dashboard | not moved | `sixtyfour-dashboard` (its URL is a Railway domain). Reads the Supabase copy |
| `bigballer-dashboard`, `sherlock-aqil-private` | not moved | unchanged, manual deploys |

Images: `us-east4-docker.pkg.dev/e3-sherlock/sherlock/{dashboard,telemetry-processor,ingest}:<sha12>`.

Runtime service accounts: `sherlock-dashboard@`, `sherlock-worker@` and `sherlock-ingest@e3-sherlock.iam.gserviceaccount.com`.
Each can read only its own secrets.

| Secret | Env var | Used by |
| --- | --- | --- |
| `sherlock-worker-cloudsql-url` | `SUPABASE_DB_URL` (name kept from Supabase; it holds the Cloud SQL URL) | dashboard, worker |
| `sherlock-ingest-cloudsql-url` | `SHERLOCK_INGEST_DATABASE_URL` | ingest |
| `sherlock-mcp-token` | `SHERLOCK_MCP_TOKEN` | dashboard |
| `sherlock-identity-pass-secret` | `SHERLOCK_IDENTITY_PASS_SECRET` | dashboard |
| `sherlock-bonaparte-slack-webhook` | `SHERLOCK_BONAPARTE_SLACK_WEBHOOK_URL` | E3 dashboard, optional |
| `sherlock-supabase-service-role-key` | `SUPABASE_SERVICE_ROLE_KEY` | worker, only for the raw storage fallback |
| `sherlock-github-token` | `GITHUB_TOKEN` | worker |

| `sherlock-heartbeat-cloudsql-password` | none | password of `heartbeat_leaf_login`, for e3-heartbeat (still on Supabase) |
| `sherlock-cloudsql-{postgres,worker-login,ingest-login,replication}-password` | none | people and scripts, for direct logins |
| `sherlock-dashboard-db-url`, `sherlock-worker-db-url` | none | unused: the old Supabase URLs |

The other settings are plain env vars on each service.

## Database

- **Network:** the services reach it at its private address through VPC `sherlock`
  (subnet `sherlock-us-east4`). There is no pooler. Its public address accepts only
  the Supabase database (for the undo sync) and the Cloud SQL Auth Proxy.
- **Logging in:** `cloud-sql-proxy e3-sherlock:us-east4:sherlock-db`, then `psql` to
  `127.0.0.1`, database `sherlock` (not `postgres`), user `postgres`, password from
  Secret Manager. `postgres` owns every table, so row security does not limit it.
- **Backups:** daily at 08:00 UTC, 14 kept, plus point-in-time recovery for the last
  7 days. A recovery creates a new instance; it does not change this one.
- **Disk:** 300 GB SSD, grows by itself and cannot shrink.
- **Not high availability.** A maintenance or settings restart interrupts it
  briefly; collectors retry and the worker re-leases its jobs.
- **Alerts** (Cloud Monitoring, by email): the disk is over 80% full, and the undo sync
  has stopped for 5 minutes or is more than 1 GB behind.

## What Supabase still does

- **Relays uploads.** Collectors installed before the move saved the `supabase.co`
  ingest URL, so both Edge Functions forward every request to `sherlock-ingest`
  (`SHERLOCK_RELAY_URL`). They must stay until every machine runs a collector that
  replaces that URL (`MOVED_ENDPOINTS` in the collector's `config.py`).
- **Holds a live copy of the rows** for the Sixty Four dashboard, e3-heartbeat and
  Sesh. The logical replication `sherlock_back` ("undo sync") sends every change from
  Cloud SQL to Supabase and is also the way back. Nothing may write to the Supabase
  database: such a change never reaches Cloud SQL and can stop the sync.
- **Holds the raw objects stored before the switch.** New ones are only in the GCP
  bucket. The worker still falls back to Supabase Storage for a missing object.

The sync needs Supabase's IPv4 add-on. To check or repair it, see
[infra/gcp-database/README.md](../infra/gcp-database/README.md#undo-sync).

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

The ingest service is **not** in this workflow. After a merge that changes
`services/ingest/` or `supabase/functions/`, build `services/ingest/Dockerfile` from
the repository root for `linux/amd64`, push it as `ingest:<sha12>` and run
`gcloud run deploy sherlock-ingest --project=e3-sherlock --region=us-east4 --image=<image>`.
Its env vars stay as they are. Then check `/health` and that new
`telemetry.ingest_batches` rows appear.

## Running without Supabase

Production uses the settings below since 2026-12-21. The defaults in the code still
mean Supabase, so a new service must set them.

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
are closed by timers after the answer.

### Switching the ingest URL

Steps 1 to 6 were done on 2026-12-21; uploads were paused from 11:52 to 12:18 UTC and
queued on the machines. Step 7 is still to do. For an undo, only "After step 5" below applies now.

Collectors store the full ingest URL and do not follow redirects for uploads, so
the old `supabase.co` URL has to keep working until every machine has the new
one. Two settings let the Supabase functions do that without their database or
Storage. Both functions read them, because Supabase secrets are project-wide:

| Setting | Effect |
| --- | --- |
| `SHERLOCK_PAUSED=true` | Every POST answers a retryable 503: `ingest_paused` for ingest, `unavailable` for activity. Also works on the Cloud Run service |
| `SHERLOCK_RELAY_URL=https://<host>` | Every POST goes to the same function on that host, and its status, body and content type come back. One HTTPS origin without a path, not a `supabase.co` host. The Cloud Run service refuses to start with it |

Paused wins when both are set. With an invalid value the functions answer an
error (ingest 500 `invalid_configuration`) and never use the old database. When
the new host cannot be reached or takes over 18 seconds, ingest answers 503
`relay_unavailable` or `relay_timeout`.

None of these answers makes a collector drop a batch: it stays queued and is
retried after one to five minutes. An `op: exclusions` report is not queued, but
its ids are only marked as reported after a success, so a later collector run
sends them again. While uploads are failing the collector does not send the
report at all. Until it succeeds, sessions excluded during the pause stay
visible in Sherlock if they were uploaded before.

Order. Each step is a production change and needs its own yes; `supabase secrets
set` and `unset` roll every function in the project.

1. Deploy both Edge Functions from `main`, by name, with neither setting. Check
   that uploads still commit.
2. Deploy the ingest service with its final settings and `SHERLOCK_PAUSED=true`.
   `/health` must answer 200 and a POST to the ingest path 503 `ingest_paused`.
3. `supabase secrets set SHERLOCK_PAUSED=true --project-ref psmuyotyyojrkojycyzz`.
   Check that a POST to the old URL answers 503 `ingest_paused` and that no new
   `telemetry.ingest_batches` rows appear for a few minutes.
4. Stop the worker, finish the database copy, compare row counts, then start the
   worker and dashboards on the new database. The worker needs GCS reads with the
   Supabase fallback until the object copy is complete.
5. Remove `SHERLOCK_PAUSED` from the ingest service and send one test upload
   straight to it. **This is the first write that only the new side has.**
6. `supabase secrets set SHERLOCK_RELAY_URL=https://<host> --project-ref psmuyotyyojrkojycyzz`,
   and only then `supabase secrets unset SHERLOCK_PAUSED --project-ref psmuyotyyojrkojycyzz`.
   The other way round, the old functions write to the old database in between.
   Check that a POST to the old URL commits on the new side and that queues drain.
7. Ship the new address: new installs get it from `install.sh` and `install-claude.sh`,
   installed machines from `MOVED_ENDPOINTS` in the collector's `config.py`, through the
   `sherlock` pin in jolly-roger. An update never rewrites the saved URL.
   Point the capture alert that calls `sherlock-collector-activity` at the new
   host too. Keep the Supabase project and the relay until the old URL gets no
   more requests.

Undo:

- **Before step 5:** point the worker and dashboards back at the old database,
  then `supabase secrets unset SHERLOCK_PAUSED SHERLOCK_RELAY_URL --project-ref psmuyotyyojrkojycyzz`.
  Nothing is lost; collectors send what they queued.
- **After step 5:** new batches exist only on the new side, and collectors have
  already deleted their copies, so do not just unset the relay. Set
  `SHERLOCK_PAUSED=true` on both sides, stop the worker, copy the new rows and
  the new GCS objects back to Supabase, then undo as above.
- **If only the new host is failing:** fix or roll it back with the relay left on.
  Uploads wait in the collectors' queues.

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

The E3 Cloud Run service serves the public Bonaparte landing page at `/`, the
fictional dashboard demo at `/dashboard`, and the existing live dashboard at
`/dashboard/a9577d17-e511-441b-8cf7-9e935c94946b`. Public demo requests use
`/dashboard/api/`. Live workspace requests use the UUID's API prefix and
reuse the existing E3 data handlers. The shared Railway image uses its
standard routes. For local checks, set `SHERLOCK_E3_PORTAL=true` and
`SHERLOCK_E3_PORTAL_ORIGIN` to the local origin.

The public landing page's **Request a demo** form writes completed requests to
Cloud Logging, and the main calls to action log click events. Use Logs Explorer
in project `e3-sherlock` with:

```text
resource.type="cloud_run_revision"
resource.labels.service_name="sherlock-dashboard"
(jsonPayload.event="bonaparte_demo_request" OR jsonPayload.event="bonaparte_cta")
```

Click events contain the action name only. Demo requests contain contact
details. Use the project's restricted log access for follow-up.

With `SHERLOCK_BONAPARTE_SLACK_WEBHOOK_URL` configured, each valid demo request
also attempts one Slack notification to the webhook's channel. The message
links to the request's `interaction_id` in Cloud Logging and keeps contact
details in the logs. Query `jsonPayload.event="bonaparte_demo_slack_delivery"`
with that ID to check delivery. Slack failures leave the form receipt intact.
The GCP deploy workflow pins the webhook secret to a numbered Secret Manager
version. To rotate it, add the new version and update that pin.
Use the reserved address `bonaparte-demo-test@example.invalid` for an
authorized production smoke test so both records and the Slack message are
labeled as a test.

`ingest.sherlock.e3g.ai` is the upload address. The Worker `sherlock-ingest-edge`
(`infra/cloudflare/ingest-edge/`) owns it as a custom domain, so Cloudflare keeps its
DNS record and certificate, and forwards the two ingest paths and `/health` to
`sherlock-ingest`. Machines save this address: to move ingest again, change `ORIGIN`
there and deploy that folder.

## Rollback

- **Railway is no longer a way back.** Its stopped services point at Supabase, so a
  worker started there would write to the copy.
- **Database:** going back to Supabase means stopping writers, letting the undo sync
  finish and switching every service: "Rollback" in
  [infra/gcp-database/README.md](../infra/gcp-database/README.md#rollback). Raw objects
  stored since the switch must be copied back too. For lost or damaged data use
  point-in-time recovery instead.
- **Stop the worker:**
  `gcloud run worker-pools update sherlock-telemetry-processor --project=e3-sherlock --region=us-east4 --instances=0`.
- **A bad GCP release:** route traffic to the previous revision with
  `gcloud run services update-traffic sherlock-dashboard --to-revisions=<rev>=100`,
  or redeploy the worker pool with the previous image tag.
