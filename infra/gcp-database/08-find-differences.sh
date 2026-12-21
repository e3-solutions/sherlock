#!/usr/bin/env bash
# 08-find-differences.sh <schema.table> <bigint key> <step> <from>...
# For the ranges 06-compare.sh reported: which rows and which columns differ.
# Prints ids and column names only, never values.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
table=$1 key=$2 step=$3; shift 3
[[ $table =~ ^[a-z_]+\.[a-z_]+$ && $key =~ ^[a-z_]+$ && "$step$*" =~ ^[0-9\ ]+$ ]] || fail "bad arguments"
service source SOURCE; service target TARGET
export PGOPTIONS="-c statement_timeout=300s -c default_transaction_read_only=on -c timezone=UTC -c extra_float_digits=1"
cols=$(sql source -Atc "select string_agg(quote_ident(attname), ' ' order by attnum) from pg_attribute where attrelid='$table'::regclass and attnum>0 and not attisdropped")
row=$(printf ',%s' $cols); row=${row#,}
for from in "$@"; do
  q="select $key, hashtextextended(row($row)::text, 0) from $table where $key >= $from and $key < $from + $step order by $key"
  sql source -Atc "$q" > "$WORK/s" & r=$!; sql target -Atc "$q" > "$WORK/t"; wait $r
  comm -3 <(sort "$WORK/s") <(sort "$WORK/t") | tr -d '\t' | cut -d'|' -f1 | sort -un >> "$WORK/ids"
done
echo "rows that differ: $(sort -un "$WORK/ids" | wc -l)"
[[ -s $WORK/ids ]] || exit 0
ids=$(sort -un "$WORK/ids" | head -2000 | paste -sd, -)
q="select $key"; for c in $cols; do q+=", md5($c::text)"; done; q+=" from $table where $key in ($ids) order by $key"
sql source -Atc "$q" > "$WORK/s"; sql target -Atc "$q" > "$WORK/t"
echo "rows read again: source $(wc -l < "$WORK/s"), target $(wc -l < "$WORK/t")"
paste -d'\n' "$WORK/s" "$WORK/t" | awk -F'|' -v names="$cols" 'BEGIN{split(names,n," ")} NR%2{split($0,a,"|");next} {d="";for(i=2;i<=NF;i++) if($i!=a[i]) d=d" "n[i-1]; c[d==""?" (now the same)":d]++; if(!(d in e)) e[d]=$1} END{for(k in c) print c[k]" rows differ in:"k", for example id "e[k]}'
echo "sample ids: $(sort -un "$WORK/ids" | head -8 | paste -sd' ' -)"
