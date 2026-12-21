#!/usr/bin/env bash
# Copies every sequence position from SOURCE to TARGET. Logical replication does
# not carry sequences, so without this the first insert after cutover fails with
# a duplicate key. Run only after writes to the source have stopped and lag is 0.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
service source SOURCE; service target TARGET
sql source -At > "$WORK/setval.sql" <<'SQL'
select format('select format(''select setval(%%L, %%s, %%L);'', %L, last_value, is_called) from %s', c.oid::regclass, c.oid::regclass)
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where c.relkind = 'S' and n.nspname = any (string_to_array(:'schemas', ',')) order by 1 \gexec
SQL
[[ -s $WORK/setval.sql ]] || fail "no sequences found on the source"
{ echo 'begin;'; cat "$WORK/setval.sql"; echo 'commit;'; } > "$WORK/apply.sql"
sql target -At -f "$WORK/apply.sql" > /dev/null
echo "synced $(wc -l < "$WORK/setval.sql" | tr -d ' ') sequences"
