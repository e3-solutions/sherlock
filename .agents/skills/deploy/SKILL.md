---
name: deploy
description: Ship a Sherlock change to production, whether that is the telemetry-processor worker or the ingest service on GCP, one Supabase Edge Function, the dashboard and MCP, or the on-machine collector through the Jolly Roger pin, then verify it and record a rollback target. Use when asked to deploy, release, roll out or roll back any Sherlock component.
---

# Deploy

Each component ships differently. Find yours, then get an explicit yes and add a
Linear comment for every production change (what, version or deployment id,
rollback target).

| Component | How it ships |
| --- | --- |
| Telemetry worker (`workers/telemetry-processor/`) | GCP Cloud Run worker pool `sherlock-telemetry-processor` (project `e3-sherlock`). `.github/workflows/deploy-gcp.yml` rebuilds it on a push to `main` only when the push touches its paths (listed there); run the workflow with `worker: true` to force it. One instance; the handoff lock keeps a replacement waiting until the old one exits. See `docs/gcp-hosting.md` |
| Ingest service (`services/ingest/`, which runs the code in `supabase/functions/`) | GCP Cloud Run service `sherlock-ingest`: this is live ingest. Manual: build, push and `gcloud run deploy`, see "Deploys" in `docs/gcp-hosting.md` |
| Edge Functions `sherlock-rollout-ingest`, `sherlock-collector-activity` | Manual, one function by name. Since 2026-12-21 they only relay to `sherlock-ingest`, so an ingest change ships there; redeploy these only when the relay code changes. `supabase/functions/sherlock-rollout-ingest/**` and `sherlock-activity-reducer/**` are also in the worker's paths, so a merge there rebuilds the worker too |
| Dashboard and MCP (`apps/dashboard/`) | E3: GCP Cloud Run service `sherlock-dashboard` behind `bonaparte.e3g.ai`, deployed by `.github/workflows/deploy-gcp.yml` on **every** push to `main`, including docs-only pushes. Cloud Run keeps traffic on the old revision until the new one's `/healthz` probe passes (`timeline_warming` answers 503). Sixty Four: Railway `sixtyfour-dashboard`, which also redeploys from GitHub on every push. See `docs/gcp-hosting.md` |
| Collector and hooks (`packages/telemetry-collector/`, `plugins/`) | Existing machines: through the `sherlock` commit pinned in jolly-roger `repositories.json` (a jolly-roger PR, capture stream). New installs clone `main` directly (README), so a merge reaches them at once |

## Rules

- **Edge Functions: by name only**, from a clean worktree at `origin/main`:

  ```bash
  supabase functions deploy <function-name> --project-ref psmuyotyyojrkojycyzz
  ```

  Never run a bare `supabase functions deploy`. On Nov 4 it replaced
  `sherlock-rollout-ingest` with an unrecorded version. `sherlock-rollout-ingest`
  and `sherlock-collector-activity` have `verify_jwt = false` in `supabase/config.toml`.
- `supabase secrets set` rolls every function in the project to a new version.
  Only with a yes. Never unset `SHERLOCK_RELAY_URL`: uploads would go into the old
  database and be missing from the live one.
- **Worker:** it uses `sherlock_worker_login`, not the owner role. Before starting
  or replacing it, check database headroom: zero blocked waiters, and the total
  plus the sessions it adds at or below 80% of `max_connections`
  (`workers/telemetry-processor/README.md`). Keep one replica.
- **Order for format changes** (worker, dashboard, migration, activation) is in
  `docs/telemetry-processing.md` "Deploy and rollback order". Rollback needs a
  release that still reads the newer facts. Never delete activation facts or
  rewrite events.
- Railway CLI work: link in a temp folder, run `pgrep -fl 'railway (link|up|login)'`
  first, always pass `--service`, and never print variable values.

## Verify

- **Worker:** the queue drains, and no new `failed` rows appear in
  `processing.telemetry_jobs` (`worker-backlog` skill). The logs show no
  `worker_progress_stalled`.
- **Ingest service or function:** its logs show 2xx for new uploads, and a new session of your own
  appears end to end.
- **Dashboard:** `/health` (or `/healthz` on `bonaparte.e3g.ai`; `run.app` URLs reserve `/healthz`) turns healthy after `timeline_warming`. The `sherlock__*`
  tools answer in Cosmos.
- **Collector:** after the pin bump, the fleet check-ins report the new commit
  (jolly-roger `supabase/queries/fleet_status.sql`).

## Report

Component, SHA, new version or deployment id, rollback target, verification
results, and what was not verified.
