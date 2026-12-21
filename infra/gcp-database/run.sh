#!/usr/bin/env bash
# run.sh source|target <file.sql>   Runs one SQL file with the environment's connection.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
[[ $# -eq 2 && ( $1 = source || $1 = target ) && -f $2 ]] || fail "usage: run.sh source|target <file.sql>"
service "$1" "$(tr '[:lower:]' '[:upper:]' <<<"$1")"
sql "$1" -f "$2"
