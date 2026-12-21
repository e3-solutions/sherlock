---
name: db-migration
description: Change the Sherlock database (tables, indexes, functions, RLS, grants, roles, triggers) through migration history on a large and busy production database, test it on the local stack, apply it in a safe window, and keep the repo file matching the recorded version. Use for any schema or SQL function change, new index, grant, or a release blocked on SQL.
---

# Database migration

Data model and roles: `docs/data-schema.md` ("Database roles"). The live database
is Cloud SQL `sherlock-db` in GCP project `e3-sherlock`, database `sherlock` (login:
"Database" in `docs/gcp-hosting.md`). Supabase project `psmuyotyyojrkojycyzz` holds a
copy, fed by the undo sync `sherlock_back`.

## Rules

- **Only through migration history**, which is `supabase_migrations.schema_migrations`
  on Cloud SQL too. Apply the file and record it in one transaction, as `postgres`:

  ```sh
  psql -X -1 -v ON_ERROR_STOP=1 -f supabase/migrations/<version>_<name>.sql \
    -c "insert into supabase_migrations.schema_migrations (version, name) values ('<version>', '<name>')"
  ```

  **Never `supabase db push`:** production history has production-only and renamed
  versions that this folder does not have. Never run DDL without recording it.
- **Supabase's `apply_migration` does not reach the live database.** It changes only
  the copy.
- **While the undo sync runs, change both databases.** It carries rows, not DDL, and
  stops when a row does not fit the copy. For a new table or column: the copy first
  (`apply_migration`), then Cloud SQL. For a removal: Cloud SQL first. Use the same
  version on both. Add a new table to the sync as `infra/gcp-database/README.md`
  "Undo sync" describes, and check afterwards that the sync is connected.
- **The version in the file name is the version recorded** on Cloud SQL. If
  `apply_migration` records another one for the copy, keep the Cloud SQL one in the repo.
- **Busy database rules:**
  - No index builds or large scans between 03:00 and 19:00 UTC.
  - Build indexes `concurrently`, in a migration of their own, following
    `supabase/migrations/20261104214000_index_message_search_windows.sql`: a short
    `lock_timeout` (`1s`), a long `statement_timeout` (`30min`), and a restart-safe
    check that drops an invalid index left by an earlier attempt. A short
    `statement_timeout` cancels the build and leaves an invalid index.
  - `CONCURRENTLY` fails inside a transaction (Nov 4: `apply_migration` always uses
    one). On Cloud SQL run such a file without `-1`, then record it. For a small table (under ~100k rows, a build well under a second) a
    plain `create index` with `lock_timeout 1s` is used instead, as in
    `20261105213443_sessions_created_keyset_indexes.sql`; say so in the PR.
  - Other DDL: a short `lock_timeout` so it fails fast instead of queueing behind traffic.
  - On Nov 4, hand-run queries overlapping an ingest stall made an outage worse.
- **Least privilege.** Grant to the narrow roles (for example `sherlock_ingest`,
  `sherlock_processor`, `sherlock_normalizer`, `sherlock_reducer`,
  `sherlock_frame_projector`, `sherlock_reader`) and not to the owner. New tables in exposed schemas need RLS.
- **Forward-only.** Never edit an applied migration; add a new one. Changes must
  work with the worker and dashboard that are already running.

## Steps

1. Add `supabase/migrations/<timestamp>_<what>.sql` with a timestamp newer than
   every existing file.
2. Test locally the way CI does (`.github/workflows/ci.yml`): start the isolated
   stack (`supabase start --exclude …` as in CI), then run
   `supabase test db --local supabase/tests/database/schema.test.sql` and the
   relevant Postgres integration tests (`SHERLOCK_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres`).
   Stop the stack when you finish (`supabase stop --no-backup`). The Mac is short on memory.
3. Open the PR and get review on the SQL itself.
4. With approval, in the allowed window: read the SQL in full, then apply it to both
   databases in the order above. Check that the version appears in both histories.
5. Check that the undo sync is connected with no lag.
6. Add a Linear comment (project Frontline): migration name, applied time, and the check you ran.

## Report

Migration file and recorded version, window used, locks or timeouts set, tests
run, the post-apply check, and anything deferred.
