#!/usr/bin/env bash
# 06-compare.sh sample|full   Compares catalog and rows between SOURCE and TARGET.
#
# Rows are read only through the primary key, one bounded range per query, with a
# statement timeout. Each range returns its row count and a hash of the rows, so
# equal counts with different content still show up.
#   sample  WINDOWS ranges per table (default 5) plus the newest rows; safe while
#           replication runs, though the newest range can differ until lag is 0.
#           TAIL=<n> limits large tables with a bigint key to their newest n ids, for a
#           short recheck after an earlier full run.
#   full    every range. It reads whole tables, so run it only when writes have
#           stopped, or in the quiet window.
# A table whose first key column is not bigint or uuid, or is shared by many rows, is
# compared in full when it is small and otherwise listed as "not compared".
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
mode=${1:-}; [[ $mode = sample || $mode = full ]] || fail "usage: 06-compare.sh sample|full"
WINDOWS=${WINDOWS:-5}; ROWS=${ROWS:-20000}; SMALL=${SMALL:-200000}; TAIL=${TAIL:-0}
[[ $WINDOWS$ROWS$SMALL$TAIL =~ ^[0-9]+$ ]] || fail "WINDOWS, ROWS and SMALL must be whole numbers"
service source SOURCE; service target TARGET
export PGOPTIONS="${COMPARE_ROLE:+-c role=$COMPARE_ROLE }-c statement_timeout=${COMPARE_TIMEOUT:-60s} -c default_transaction_read_only=on -c timezone=UTC -c extra_float_digits=1"

sql source -At -v mode="$mode" -v windows="$WINDOWS" -v rows="$ROWS" -v small="$SMALL" -v tail="$TAIL" > "$WORK/queries.sql" <<'SQL'
with t as (
  select c.oid::regclass::text as name, greatest(c.reltuples, 0)::bigint as est, a.attname as key, a.atttypid::regtype::text as type,
         i.indnkeyatts = 1 as single,
         (select string_agg(format('%I', x.attname), ', ' order by x.attnum) from pg_attribute x
           where x.attrelid = c.oid and x.attnum > 0 and not x.attisdropped) as cols
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    left join pg_index i on i.indrelid = c.oid and i.indisprimary
    left join pg_attribute a on a.attrelid = c.oid and a.attnum = i.indkey[0]
   where c.relkind = 'r' and n.nspname = any (string_to_array(:'schemas', ','))
), s as (
  -- %1$s label, %2$s filter
  select t.*, format('select %L || %%L, count(*), coalesce(sum(hashtextextended(row(%s)::text, 0)), 0) from %s where %%s;', name, cols, name) as probe
    from t
)
select case
  when single and type = 'bigint' and est > :small then
    format($q$select format(%L, ' ids from ' || a, format('%I >= %%s and %I < %%s', a, a + step)) from
      (select greatest(coalesce(min(%I), 0), case when %s > 0 then coalesce(max(%I), 0) - %s else -9223372036854775807 end) lo, coalesce(max(%I), 0) hi from %s) b,
      lateral (select case when %L = 'full' then %s else greatest((hi - lo) / %s, %s) end stride) w,
      lateral (select case when %L = 'full' then %s else %s end::bigint step) p,
      lateral (select generate_series(lo, hi, stride) a union select greatest(hi - %s + 1, lo)) g order by a$q$,
      probe, key, key, key, :tail, key, :tail, key, name, :'mode', :rows, :windows, :rows, :'mode', :rows, :rows, :rows)
  when single and type = 'uuid' and est > :small then
    -- uuid keys are random, so equal slices of the key space hold about equal rows.
    format($q$select format(%L, ' slice ' || i, format('%I >= %%L::uuid and %I <= %%L::uuid',
        lpad(to_hex(i), 6, '0') || repeat('0', 26), lpad(to_hex(least(i + size - 1, 16777215)), 6, '0') || repeat('f', 26)))
      from (select greatest((16777216 * %s::numeric / %s)::int, 1) size) z,
      lateral (select generate_series(0, 16777215, case when %L = 'full' then size else greatest(16777216 / %s, size) end) i) g$q$,
      probe, key, key, :rows, est, :'mode', :windows)
  when est <= :small or :'mode' = 'full' then format('select format(%L, %L, %L)', probe, ' all', 'true')
  else format('select %L', format('select %L, null, null;', name || ' not compared: ~' || est || ' rows and no single bigint/uuid key'))
  end
  from s order by name \gexec
SQL
[[ -s $WORK/queries.sql ]] || fail "nothing to compare"
# Both sides at once, so that rows written meanwhile differ in as few ranges as possible.
sql source -At -f "$WORK/queries.sql" > "$WORK/source.rows" & reading=$!
sql target -At -f "$WORK/queries.sql" > "$WORK/target.rows"
wait "$reading"
# Reported at once: a failure in the catalog step below must not lose the row result.
echo "rows read: source $(wc -l < "$WORK/source.rows"), target $(wc -l < "$WORK/target.rows")"
if cmp -s "$WORK/source.rows" "$WORK/target.rows"; then echo "rows match"; fi
grep 'not compared' "$WORK/source.rows" || true

# Things a restore can lose without an error: ownership, row security, policies,
# grants, functions, triggers, indexes, constraints.
for side in source target; do sql "$side" -At > "$WORK/$side.catalog" <<'SQL'
with ns as (select oid, nspname from pg_namespace where nspname = any (string_to_array(:'schemas', ',')) and nspname <> 'public'),
acl as (select kind, obj, coalesce(string_agg(format('%s=%s%s', case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end,
              a.privilege_type, case when a.is_grantable then '*' end), ',' order by 1::text, a.grantee::regrole::text, a.privilege_type)
              filter (where a.grantee = 0 or pg_get_userbyid(a.grantee) !~ '^(postgres|sherlock_replicator|supabase_.*|pg_.*)$'), '') as v from (
    select 'grant ' || c.relkind::text as kind, c.oid::regclass::text as obj, c.relacl as acl from pg_class c join ns on ns.oid = c.relnamespace where c.relkind in ('r', 'v', 'S')
    union all select 'grant function', p.oid::regprocedure::text, coalesce(p.proacl, acldefault('f', p.proowner)) from pg_proc p join ns on ns.oid = p.pronamespace
    union all select 'grant schema', nspname, nspacl from pg_namespace where oid in (select oid from ns)) o
  left join lateral aclexplode(o.acl) a on true group by 1, 2)
select kind, obj, regexp_replace(v, '\s+', ' ', 'g') from (
  select 'table' as kind, c.oid::regclass::text as obj, format('owner=%s rls=%s force=%s', pg_get_userbyid(relowner), relrowsecurity, relforcerowsecurity) as v
    from pg_class c join ns on ns.oid = c.relnamespace where relkind = 'r'
  union all select 'policy', polrelid::regclass || '.' || polname,
    format('%s %s %s %s %s', polcmd, polpermissive, array(select pg_get_userbyid(r) from unnest(polroles) r order by 1), pg_get_expr(polqual, polrelid), pg_get_expr(polwithcheck, polrelid))
    from pg_policy p join pg_class c on c.oid = p.polrelid join ns on ns.oid = c.relnamespace
  union all select 'function', p.oid::regprocedure::text, pg_get_userbyid(proowner) || ' ' || md5(pg_get_functiondef(p.oid)) from pg_proc p join ns on ns.oid = p.pronamespace where p.prokind in ('f', 'p')
  union all select 'trigger', t.tgrelid::regclass || '.' || tgname, tgenabled::text || ' ' || pg_get_triggerdef(t.oid) from pg_trigger t join pg_class c on c.oid = t.tgrelid join ns on ns.oid = c.relnamespace where not tgisinternal
  union all select 'index', i.indexrelid::regclass::text, i.indisvalid || ' ' || pg_get_indexdef(i.indexrelid) from pg_index i join pg_class c on c.oid = i.indrelid join ns on ns.oid = c.relnamespace
  union all select 'constraint', k.conrelid::regclass || '.' || conname, pg_get_constraintdef(k.oid) from pg_constraint k join ns on ns.oid = k.connamespace where k.contype <> 'n'
  union all select * from acl) x order by kind, obj, v
SQL
done

bad=0
diff -U0 "$WORK/source.catalog" "$WORK/target.catalog" > "$WORK/catalog.diff" || { bad=1; echo "== catalog differs (- source, + target)"; grep '^[-+][^-+]' "$WORK/catalog.diff" | cut -c1-300; }
diff -U0 "$WORK/source.rows" "$WORK/target.rows" > "$WORK/rows.diff" || { bad=1; echo "== rows differ (- source, + target): range|count|hash"; grep '^[-+][^-+]' "$WORK/rows.diff"; }
[[ $bad = 0 ]] || exit 1
echo "match: $(wc -l < "$WORK/source.catalog" | tr -d ' ') catalog entries, $(grep -vc 'not compared' "$WORK/source.rows") row ranges ($mode)"
