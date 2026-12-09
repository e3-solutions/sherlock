-- COR-5712: record when a person left, so the Bonaparte board stops listing them.
--
-- left_at is nullable and has no default, so adding it only changes the catalog
-- (no table rewrite) and the running dashboard and worker, which do not read
-- it, keep working. The dashboard hides a person from a board window only when
-- that window starts at or after left_at; earlier windows still show them.
-- People rows and all of their sessions, events and evidence stay. MCP search
-- and query tools do not filter on left_at, so past sessions stay searchable.
--
-- sherlock_reader already has table-level SELECT on telemetry.people, which
-- covers the new column. sherlock_ingest's column-level INSERT/UPDATE grants
-- do not include it, so collectors cannot set or clear it.
set local lock_timeout = '1s';
set local statement_timeout = '5s';

alter table telemetry.people
  add column left_at timestamptz;

comment on column telemetry.people.left_at is
  'When this person left the team. The dashboard board omits them from windows '
  'starting at or after this time. Their rows and telemetry are kept.';

-- Priyal Taneja and Christian Angelo Velarde left E3. Match id and email so a
-- wrong id changes nothing. Other databases (local, CI) have no such rows.
update telemetry.people
   set left_at = '2026-12-08T00:00:00Z'
 where left_at is null
   and (id, email) in (
     ('faae4fd6-3d0e-4b0a-b655-87794f0007f2'::uuid, 'priyal@e3group.ai'),
     ('6cfdd60f-707b-4b10-9d98-05c8adb560e7'::uuid, 'christian@e3group.ai')
   );
