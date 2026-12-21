#!/usr/bin/env bash
# 04-replicate.sh publish|subscribe|status|drop   Logical replication from SOURCE to TARGET.
#
#   publish    on the source: a replication login and a publication. Tables are
#              listed by name because only a superuser may publish a whole schema.
#              TABLES="telemetry.people telemetry.sessions" publishes only those;
#              run again with more names to add them (then subscribe again), so
#              each large first copy can start in the quiet window.
#   subscribe  on the target: creates the subscription, or refreshes it after an add.
#   status     lag on the source and per-table state on the target. Read-only.
#   drop       on the target, then the publication on the source.
#
# To keep a way back after cutover, swap the SOURCE_* and TARGET_* values and use
# NAME=sherlock_back COPY_DATA=false. Both directions use origin=none, so a row
# is never sent back to where it came from.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
action=${1:-}
NAME=${NAME:-sherlock_move}; COPY_DATA=${COPY_DATA:-true}
[[ $NAME =~ ^[a-z_]+$ && $COPY_DATA =~ ^(true|false)$ ]] || fail "bad NAME or COPY_DATA"
export REPL_USER=${REPL_USER:-sherlock_replicator}
service source SOURCE; service target TARGET

case $action in
publish)
  need REPL_PASSWORD
  sql source -v pub="$NAME" -v only="${TABLES:-}" <<'SQL'
\getenv repl_user REPL_USER
\getenv repl_password REPL_PASSWORD
begin;
set local lock_timeout = '5s';
create temp table wanted on commit drop as
select c.oid, c.oid::regclass::text as name, n.nspname,
       (c.relreplident = 'f'
        or c.relreplident = 'd' and exists (select from pg_index i where i.indrelid = c.oid and i.indisprimary)
        or c.relreplident = 'i' and exists (select from pg_index i where i.indrelid = c.oid and i.indisreplident)) as has_identity
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where c.relkind = 'r' and c.relpersistence = 'p' and n.nspname = any (string_to_array(:'schemas', ','))
   and (:'only' = '' or c.oid in (select to_regclass(t) from regexp_split_to_table(btrim(:'only'), '\s+') t));
do $$
declare bad text;
begin
  if not exists (select from wanted) then raise exception 'no tables to publish'; end if;
  -- Publishing such a table would make its UPDATE and DELETE fail on the source.
  select string_agg(name, ', ') into bad from wanted where not has_identity;
  if bad is not null then raise exception 'no primary key or replica identity: %', bad; end if;
  if current_setting('wal_level') <> 'logical' then raise exception 'wal_level is %', current_setting('wal_level'); end if;
end $$;
select format('create role %I login replication', :'repl_user')
 where not exists (select from pg_roles where rolname = :'repl_user') \gexec
-- Row security would silently hide rows from the first copy. BYPASSRLS avoids
-- that where the source admin may grant it; row_security=off in the connection
-- makes the copy stop with an error where it may not.
select format('alter role %I bypassrls', :'repl_user')
  from pg_roles where rolname = current_user and (rolbypassrls or rolsuper) \gexec
alter role :"repl_user" password :'repl_password';
-- Supabase's default statement_timeout (2 min) also cancels the first copy of a large table.
alter role :"repl_user" set statement_timeout = 0;
select format('grant usage on schema %I to %I', nspname, :'repl_user') from (select distinct nspname from wanted) s \gexec
select format('grant select on %s to %I', name, :'repl_user') from wanted \gexec
select format('create publication %I', :'pub') where not exists (select from pg_publication where pubname = :'pub') \gexec
select format('alter publication %I add table %s', :'pub', string_agg(name, ', ' order by name)) from wanted
 where not exists (select from pg_publication_rel r join pg_publication p on p.oid = r.prpubid
                    where p.pubname = :'pub' and r.prrelid = wanted.oid)
having count(*) > 0 \gexec
commit;
select count(*) as published_tables from pg_publication_tables where pubname = :'pub';
SQL
  ;;
subscribe)
  need REPL_PASSWORD
  # libpq quoting: backslash and single quote are escaped, and the value quoted.
  q() { printf "'%s'" "$(printf '%s' "$1" | sed "s/[\\\\']/\\\\&/g")"; }
  CONNINFO="host=$(q "$SOURCE_HOST") port=$(q "${SOURCE_PORT:-5432}") dbname=$(q "${SOURCE_DB:-postgres}")"
  CONNINFO+=" user=$(q "$REPL_USER") password=$(q "$REPL_PASSWORD") sslmode=$(q "${SOURCE_SSLMODE:-require}")"
  CONNINFO+=" options=$(q "-c row_security=off")"
  export CONNINFO
  # The first copy stops on an error so it is seen; the way back keeps retrying.
  [[ $COPY_DATA == true ]] && STOP=true || STOP=false
  sql target -v sub="$NAME" -v copy="$COPY_DATA" -v stop_on_error="$STOP" <<'SQL'
\getenv conninfo CONNINFO
select exists (select from pg_subscription where subname = :'sub') as existing \gset
\if :existing
  alter subscription :"sub" refresh publication with (copy_data = :copy);
\else
  -- Not in a transaction: this also creates the replication slot on the source.
  -- disable_on_error stays off for the way back: a restart of the source counts as an
  -- error, and would stop it for good.
  create subscription :"sub" connection :'conninfo' publication :"sub"
    with (copy_data = :copy, origin = none, streaming = off, disable_on_error = :stop_on_error);
\endif
SQL
  ;;
status)
  sql source -v sub="$NAME" <<'SQL'
select slot_name, active, wal_status, pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), confirmed_flush_lsn)) as lag,
       pg_size_pretty(safe_wal_size) as room_before_slot_is_lost
  from pg_replication_slots where slot_name = :'sub' or slot_name like 'pg_%_sync_%';
SQL
  sql target -v sub="$NAME" <<'SQL'
select s.subname, s.subenabled, t.apply_error_count, t.sync_error_count
  from pg_subscription s left join pg_stat_subscription_stats t on t.subid = s.oid where s.subname = :'sub';
select r.srsubstate as state, count(*), string_agg(r.srrelid::regclass::text, ' ') filter (where r.srsubstate <> 'r') as waiting
  from pg_subscription_rel r join pg_subscription s on s.oid = r.srsubid where s.subname = :'sub' group by 1;
SQL
  ;;
drop)
  sql target -v sub="$NAME" -c "drop subscription if exists $NAME"
  sql source -c "drop publication if exists $NAME"
  ;;
*) fail "usage: 04-replicate.sh publish|subscribe|status|drop" ;;
esac
