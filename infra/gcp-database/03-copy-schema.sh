#!/usr/bin/env bash
# 03-copy-schema.sh tables|rest
#
# Copies the live schema, not the migration files: production history has
# versions the repository does not (for example the whole sherlock_access schema).
#   tables  before the data copy: tables, functions, grants and primary keys.
#   rest    after every table is in state "r": other indexes, foreign keys,
#           triggers, policies and row security, then ANALYZE. The subscription is
#           paused meanwhile, because adding foreign keys deadlocks with it, so
#           the source keeps WAL until this ends. Safe to run again after a
#           failure: what already exists is skipped.
# Everything is created by, and so owned by, the target user "postgres".
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
phase=${1:-}
[[ $phase = tables || $phase = rest ]] || fail "usage: 03-copy-schema.sh tables|rest"
service source SOURCE; service target TARGET
[[ $(sql target -Atc 'select current_user') = postgres ]] || fail "the target user must be postgres"

args=(); IFS=, read -ra list <<<"$SHERLOCK_SCHEMAS"
for s in "${list[@]}"; do args+=(--schema "$s"); done
pg_dump "service=source" --schema-only --no-owner --no-publications --no-subscriptions \
  --no-security-labels --lock-wait-timeout=5s --format=custom "${args[@]}" --file "$WORK/schema.dump"

# Leave out Supabase's own settings on public, which name roles it owns.
drop='^[0-9]+; [0-9]+ [0-9]+ (DEFAULT ACL (public|- )|SCHEMA - public |ACL - SCHEMA public |COMMENT - SCHEMA public )|DEFAULT ACL .* supabase_[a-z_]+$'
sql source -At > "$WORK/pkeys" <<'SQL'
select format('CONSTRAINT %s %s %s ', n.nspname, c.relname, k.conname)
  from pg_constraint k join pg_class c on c.oid = k.conrelid join pg_namespace n on n.oid = c.relnamespace
 where k.contype = 'p' and n.nspname = any (string_to_array(:'schemas', ','));
SQL
pg_restore -l --section=pre-data "$WORK/schema.dump" | grep -Ev "$drop" > "$WORK/pre.list"
pg_restore -l --section=post-data "$WORK/schema.dump" | grep -Ev "$drop" > "$WORK/post.list"
grep -F -f "$WORK/pkeys" "$WORK/post.list" > "$WORK/pk.list" || fail "no primary keys found"
grep -vF -f "$WORK/pkeys" "$WORK/post.list" > "$WORK/rest.list"

restore() { pg_restore --dbname "service=target" --no-owner --exit-on-error "$@" "$WORK/schema.dump"; }
if [[ $phase = tables ]]; then
  restore --single-transaction -L "$WORK/pre.list"
  restore --single-transaction -L "$WORK/pk.list"
else
  waiting=$(sql target -Atc "select count(*) from pg_subscription_rel where srsubstate <> 'r'")
  [[ $waiting = 0 ]] || fail "$waiting tables are still copying; wait for state r"
  sql target -At > "$WORK/exists" <<'SQL'
select format('INDEX %s %s ', n.nspname, c.relname) from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where c.relkind = 'i' and n.nspname = any (string_to_array(:'schemas', ','))
union all select format('CONSTRAINT %s %s %s ', n.nspname, c.relname, k.conname) from pg_constraint k
  join pg_class c on c.oid = k.conrelid join pg_namespace n on n.oid = c.relnamespace where n.nspname = any (string_to_array(:'schemas', ','))
union all select format('TRIGGER %s %s %s ', n.nspname, c.relname, t.tgname) from pg_trigger t
  join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace where not t.tgisinternal and n.nspname = any (string_to_array(:'schemas', ','))
union all select format('POLICY %s %s %s ', n.nspname, c.relname, p.polname) from pg_policy p
  join pg_class c on c.oid = p.polrelid join pg_namespace n on n.oid = c.relnamespace where n.nspname = any (string_to_array(:'schemas', ','));
SQL
  grep -vF -f "$WORK/exists" "$WORK/rest.list" > "$WORK/todo.list" || true
  paused=$(sql target -Atc "select subname from pg_subscription where subenabled")
  resume() { local s; for s in $paused; do sql target -c "alter subscription $s enable"; done; paused=; }
  trap 'resume; rm -rf "$WORK"' EXIT
  for s in $paused; do sql target -c "alter subscription $s disable"; done
  # Disabling only asks the workers to stop; wait until they have let go of their locks.
  for _ in $(seq 60); do
    [[ $(sql target -Atc "select count(*) from pg_stat_subscription where pid is not null") = 0 ]] && break
    sleep 1
  done
  restore --jobs "${RESTORE_JOBS:-4}" -L "$WORK/todo.list"
  resume
  sql target -c 'analyze'
fi
echo "schema phase '$phase' done"
