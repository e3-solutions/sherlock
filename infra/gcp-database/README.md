# Move the database from Supabase to Cloud SQL

Not run against any live database yet. The scripts were tested between two local
PostgreSQL 18 clusters (production is 17.6); see "Not verified" below.

Read this before the first step. Every step that touches production needs an
explicit yes and its own Linear comment (`AGENTS.md`).

## What the scripts do not move

These stop working at cutover unless they are changed first:

- **Edge Functions.** `sherlock-rollout-ingest` connects with
  `SHERLOCK_INGEST_DATABASE_URL` through Supabase's transaction pooler; it needs
  a network path to Cloud SQL and a pooler there. `sherlock-collector-activity`
  calls PostgREST (`/rest/v1/rpc/sherlock_collector_activity`), which Cloud SQL
  does not have.
- **Sesh sync.** It calls `public.sherlock_excluded_native_session_ids` through
  PostgREST. Its Storage policy finds raw objects through
  `telemetry.ingest_batches` in the Supabase database, so new objects stay
  invisible to it unless that table keeps receiving rows (the reverse
  replication below does that) or the policy is replaced.
- **The `telemetry-raw` bucket** stays in Supabase Storage.
- **The worker's connection headroom check** counts rows in `pg_stat_activity`.
  A plain login sees only its own sessions there, so it counts too few unless
  `sherlock_worker_login` is in `pg_read_all_stats`. Preflight lists its
  memberships on the source; the bootstrap does not grant this one.
- **Schema changes.** Supabase's `apply_migration` no longer reaches the
  database; a new way to apply and record migrations is needed.

## Row security

`BYPASSRLS` is not needed, provided **`postgres` owns every table and every
function and no table has FORCE ROW LEVEL SECURITY**. Owners skip row security.
The scripts create everything as `postgres` for this reason.

If a table ends up with another owner, nothing reports it on ordinary reads: the
privacy helpers see no rows, and restricted people and owner-excluded sessions
**become visible** to the reader roles. `06-compare.sh` checks owners, row
security, policies and grants. Do not open the target while it reports a
difference.

## Settings

Cloud SQL instance: `sherlock-db` in `e3-sherlock` (us-east4, PostgreSQL 17,
created 2026-12-21), **not** high availability until cutover is done (an HA
instance cannot be a subscriber), flags `cloudsql.enable_pg_cron=on`,
`cron.database_name=sherlock`, `cloudsql.logical_decoding=on` (needed for the way
back).

The source sorts text with ICU (`en-US`), which the instance's default `postgres`
database does not. Create a separate database and set `TARGET_DB=sherlock`:

```sql
create database sherlock template template0 encoding 'UTF8'
  locale_provider icu icu_locale 'en-US' locale 'en_US.UTF-8';
```

Production's `max_slot_wal_keep_size` was 3 GB on 2026-12-21. Settle that limit
against the source's WAL rate and free disk before the copy starts.

Source: replication needs the direct host (`db.<ref>.supabase.co:5432`), not the
pooler. That host is IPv6 only without Supabase's paid IPv4 add-on.

```sh
export SOURCE_HOST=… SOURCE_USER=postgres SOURCE_PASSWORD=… SOURCE_SSLMODE=require
export TARGET_HOST=… TARGET_USER=postgres TARGET_PASSWORD=… TARGET_SSLMODE=require
export REPL_PASSWORD=…  SHERLOCK_WORKER_LOGIN_PASSWORD=…
```

Load them from Secret Manager; do not type them on the command line. `TARGET_HOST`
and `SOURCE_HOST` must be reachable from this machine, and `SOURCE_HOST` also from
Cloud SQL. Use psql and pg_dump version 17.

## Before cutover (production keeps running)

1. `./run.sh source 01-preflight-source.sql`. Stop on any row under a STOP
   heading. A table without a primary key needs one, or `replica identity full`,
   added through migration history **before** publishing: otherwise its UPDATE
   and DELETE start failing in production.
2. Check `max_slot_wal_keep_size` in the same output. If the source writes more
   WAL than that during the copy, the slot is lost and the copy starts over.
3. `./run.sh target 02-bootstrap-target.sql`. Then create by hand the logins and
   role settings preflight showed that the file does not have (for example the
   Heartbeat login and `sherlock_aqil_private_login`).
4. `./03-copy-schema.sh tables`
5. In the quiet window (19:00 to 03:00 UTC), `./04-replicate.sh publish`, then
   `./04-replicate.sh subscribe`. For the large tables use
   `TABLES="telemetry.events" ./04-replicate.sh publish` in separate windows,
   each followed by `subscribe`.
6. `./04-replicate.sh status` until every table is in state `r`. Watch the lag:
   while the subscription is broken or paused the source disk fills with WAL.
   To give up, run `./04-replicate.sh drop`.
7. `./03-copy-schema.sh rest` builds the other indexes, foreign keys, triggers and
   policies and runs ANALYZE. It pauses the subscription meanwhile.
8. `./06-compare.sh sample`. Fix any catalog difference before going on.

No schema changes on the source from step 4 until cutover: DDL is not replicated.

## Cutover

1. Stop writers: worker pool to 0 instances, the ingest function, and the
   source's cron jobs (`cron.alter_job(jobid, active := false)`). Collectors
   keep their data and retry.
2. `./04-replicate.sh status` until the lag is 0 bytes.
3. `./05-sync-sequences.sh`
4. `./06-compare.sh full`. It must end with `match`. It reads whole tables: time
   it beforehand, and raise `ROWS` if the ranges are too small.
5. `./04-replicate.sh drop`
6. Open the way back, before any write reaches the target: swap the `SOURCE_*` and
   `TARGET_*` values, then
   `NAME=sherlock_back COPY_DATA=false ./04-replicate.sh publish` and the same with
   `subscribe`. Swap the values back.
7. `./run.sh target 07-cron-jobs.sql`
8. Point the worker, dashboard and ingest at the target; start the worker first
   and check one job, then the others.
9. After a few quiet days: drop `sherlock_back`, then turn on high availability.

## Rollback

- **Before cutover step 8:** `NAME=sherlock_back ./04-replicate.sh drop` with the
  swapped values if step 6 ran, unschedule the target's cron jobs, set the
  source's jobs active again, restart the writers. No data is lost.
- **After writes reached the target:** stop writers and the target's cron jobs;
  with the swapped values run `NAME=sherlock_back ./04-replicate.sh status` until
  the lag is 0, then `./05-sync-sequences.sh`, `./06-compare.sh full` and
  `NAME=sherlock_back ./04-replicate.sh drop`. Set the source's jobs active and
  point the services back.
- **Without the reverse subscription** everything written after step 8 is lost
  from the source. Do not skip step 6.

## Not verified

- Anything on a real Cloud SQL or Supabase instance, and PostgreSQL 17 itself.
- That Cloud SQL lets `postgres` create a role with `REPLICATION` (step 6 of
  cutover; Google documents it, stock PostgreSQL refuses it), and that Supabase's
  `postgres` may create a subscription.
- The `sherlock_access` schema: the tests used the copy in the dashboard tests.
- The real `pg_cron`: a stub was used.
- Copy time, WAL volume and index build time at 193 GB.
