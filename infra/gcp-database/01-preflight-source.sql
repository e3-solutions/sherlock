-- Read-only facts about the source database that decide whether the copy works.
-- Catalog reads only, no table scans. Run: ./run.sh source 01-preflight-source.sql
begin read only;
set local statement_timeout = '30s';

\echo '== server, collation, WAL settings (wal_level must be logical; max_slot_wal_keep_size must outlast the copy)'
select version();
select datname, datcollate, datctype, datlocprovider, pg_size_pretty(pg_database_size(oid)) as size
  from pg_database where datname = current_database();
select name, setting, unit from pg_settings where name in
  ('wal_level', 'max_replication_slots', 'max_wal_senders', 'max_slot_wal_keep_size', 'wal_sender_timeout') order by 1;
select slot_name, active, wal_status, pg_size_pretty(safe_wal_size) as safe_wal from pg_replication_slots;

\echo '== STOP if any row: tables without a usable replica identity (publishing them makes UPDATE/DELETE fail on the source)'
select c.oid::regclass as "table", c.relreplident as replica_identity
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where c.relkind in ('r', 'p') and n.nspname = any (string_to_array(:'schemas', ','))
   and not (c.relreplident = 'f'
     or c.relreplident = 'd' and exists (select from pg_index i where i.indrelid = c.oid and i.indisprimary)
     or c.relreplident = 'i' and exists (select from pg_index i where i.indrelid = c.oid and i.indisreplident));

\echo '== Not carried by logical replication: unlogged or partitioned tables, foreign tables, materialized views'
select c.oid::regclass as relation, c.relkind, c.relpersistence
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where n.nspname = any (string_to_array(:'schemas', ','))
   and (c.relkind in ('p', 'f', 'm') or c.relkind = 'r' and c.relpersistence <> 'p');
\echo '== Large objects (must be 0) and oid columns that could point at them'
select count(*) as large_objects from pg_largeobject_metadata;
select a.attrelid::regclass, a.attname from pg_attribute a join pg_class c on c.oid = a.attrelid
  join pg_namespace n on n.oid = c.relnamespace
 where c.relkind = 'r' and a.attnum > 0 and a.atttypid = 'oid'::regtype
   and n.nspname = any (string_to_array(:'schemas', ','));
\echo '== Generated columns (recomputed on the target, which costs CPU during the copy)'
select a.attrelid::regclass, a.attname from pg_attribute a join pg_class c on c.oid = a.attrelid
  join pg_namespace n on n.oid = c.relnamespace
 where c.relkind = 'r' and a.attgenerated <> '' and n.nspname = any (string_to_array(:'schemas', ','));
\echo '== Sequences to sync at cutover (05-sync-sequences.sh does it)'
select c.oid::regclass as sequence from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where c.relkind = 'S' and n.nspname = any (string_to_array(:'schemas', ',')) order by 1;

\echo '== STOP and read README "Row security" if any row: objects not owned by postgres, or FORCE row security'
select c.oid::regclass::text as object, c.relkind::text as kind, pg_get_userbyid(c.relowner) as owner, c.relforcerowsecurity as forced
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where c.relkind in ('r', 'p', 'v', 'm', 'S') and n.nspname = any (string_to_array(:'schemas', ','))
   and (pg_get_userbyid(c.relowner) <> 'postgres' or c.relforcerowsecurity)
union all
select p.oid::regprocedure::text, 'function', pg_get_userbyid(p.proowner), null
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = any (string_to_array(:'schemas', ',')) and pg_get_userbyid(p.proowner) <> 'postgres';

\echo '== Roles named by grants or policies in these schemas (each must exist on the target)'
with acl as (
  select a.grantee from pg_class c join pg_namespace n on n.oid = c.relnamespace, aclexplode(c.relacl) a
   where n.nspname = any (string_to_array(:'schemas', ','))
  union select a.grantee from pg_proc p join pg_namespace n on n.oid = p.pronamespace, aclexplode(p.proacl) a
   where n.nspname = any (string_to_array(:'schemas', ','))
  union select a.grantee from pg_namespace n, aclexplode(n.nspacl) a where n.nspname = any (string_to_array(:'schemas', ','))
  union select r from pg_policy p join pg_class c on c.oid = p.polrelid
    join pg_namespace n on n.oid = c.relnamespace, unnest(p.polroles) r where n.nspname = any (string_to_array(:'schemas', ',')))
select r.rolname, r.rolcanlogin, r.rolinherit, r.rolbypassrls, r.rolreplication, r.rolconfig
  from pg_roles r where r.oid in (select grantee from acl) or r.rolname ~ '^(sherlock|sesh)_' order by 1;
select r.rolname as role, m.rolname as member, a.set_option, a.inherit_option
  from pg_auth_members a join pg_roles r on r.oid = a.roleid join pg_roles m on m.oid = a.member
 where r.rolname ~ '^(sherlock|sesh)_' or m.rolname ~ '^(sherlock|sesh)_' order by 1, 2;

\echo '== Dependencies that stay behind: objects in Supabase-owned schemas that read Sherlock tables'
select distinct p.polrelid::regclass as policy_on, p.polname, d.refobjid::regclass as reads
  from pg_policy p join pg_depend d on d.classid = 'pg_policy'::regclass and d.objid = p.oid and d.refclassid = 'pg_class'::regclass
  join pg_class rc on rc.oid = d.refobjid join pg_namespace rn on rn.oid = rc.relnamespace
  join pg_class c on c.oid = p.polrelid join pg_namespace n on n.oid = c.relnamespace
 where rn.nspname = any (string_to_array(:'schemas', ',')) and not n.nspname = any (string_to_array(:'schemas', ','));
\echo '== Extensions, and existing publications/subscriptions'
select extname, extversion, extnamespace::regnamespace from pg_extension order by 1;
select pubname from pg_publication;
rollback;
