-- Roles, schemas and extensions Sherlock needs on Cloud SQL before the schema
-- copy. Run as the Cloud SQL user named exactly "postgres": the excerpt-search
-- gate accepts the privacy helpers only when their owner has that name, and
-- the SECURITY DEFINER functions skip row security only as the table owner.
-- Safe to run again. Run: ./run.sh target 02-bootstrap-target.sql
--
-- Instance flags to set first: cloudsql.enable_pg_cron=on and
-- cron.database_name=<this database>.
\getenv worker_password SHERLOCK_WORKER_LOGIN_PASSWORD
\if :{?worker_password}
\else
  do $$ begin raise exception 'set SHERLOCK_WORKER_LOGIN_PASSWORD'; end $$;
\endif

begin;
do $$
declare r text;
begin
  if current_user <> 'postgres' then
    raise exception 'connect as postgres, not %', current_user;
  end if;
  -- anon, authenticated and service_role have no login and no members here.
  -- They exist because grants, revokes and the search gate name them. On
  -- Supabase service_role has BYPASSRLS; nothing left in the database needs it,
  -- because the two functions it calls are SECURITY DEFINER.
  foreach r in array array['anon', 'authenticated', 'service_role',
    'sherlock_ingest', 'sherlock_normalizer', 'sherlock_reducer', 'sherlock_processor',
    'sherlock_frame_projector', 'sherlock_reader', 'sherlock_presence_reader', 'sesh_sherlock_reader']
  loop
    if not exists (select from pg_roles where rolname = r) then
      execute format('create role %I nologin', r);
    end if;
  end loop;
  if not exists (select from pg_roles where rolname = 'sherlock_worker_login') then
    create role sherlock_worker_login login noinherit;
  end if;
end $$;
alter role sherlock_worker_login password :'worker_password';

-- Since PostgreSQL 16 creating a role does not let its creator SET ROLE to it,
-- so each membership is granted explicitly.
grant sherlock_ingest, sherlock_normalizer, sherlock_reducer, sherlock_processor, sherlock_frame_projector,
  sherlock_reader, sherlock_presence_reader, sesh_sherlock_reader, service_role to postgres;
grant sherlock_processor, sherlock_normalizer, sherlock_reducer, sherlock_frame_projector, sherlock_reader
  to sherlock_worker_login;

create schema if not exists extensions;
create extension if not exists btree_gin with schema extensions;
create extension if not exists pg_cron;
commit;

select rolname, rolbypassrls, rolreplication from pg_roles where rolname = current_user;
