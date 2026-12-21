# Shared by the scripts in this folder. Source it; do not run it.
#
# Connections come from the environment, never from arguments or files in git:
#   SOURCE_HOST SOURCE_PORT SOURCE_DB SOURCE_USER SOURCE_PASSWORD SOURCE_SSLMODE
#   TARGET_HOST TARGET_PORT TARGET_DB TARGET_USER TARGET_PASSWORD TARGET_SSLMODE
# They are written to a mode-600 service file that is deleted on exit, so no
# password appears in the process list. psql and pg_dump must be version 17+.
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

# Every schema Sherlock owns. A schema that does not exist is skipped.
SHERLOCK_SCHEMAS=${SHERLOCK_SCHEMAS:-telemetry,analytics,processing,github,sherlock_audit,sherlock_access,heartbeat_api,supabase_migrations,public}
[[ "$SHERLOCK_SCHEMAS" =~ ^[a-z_]+(,[a-z_]+)*$ ]] || { echo "SHERLOCK_SCHEMAS must be a comma-separated list of schema names" >&2; exit 2; }

fail() { echo "error: $*" >&2; exit 1; }
need() { local v; for v in "$@"; do [[ -n "${!v:-}" ]] || fail "set $v"; done; }

WORK=$(mktemp -d "${TMPDIR:-/tmp}/sherlock-db.XXXXXX")
chmod 700 "$WORK"
trap 'rm -rf "$WORK"' EXIT
export PGSERVICEFILE="$WORK/services" PGCONNECT_TIMEOUT=15
(umask 077; : > "$PGSERVICEFILE")

service() { # service <name> <PREFIX>
  local p=$2 v
  need "${p}_HOST" "${p}_USER" "${p}_PASSWORD"
  for v in HOST USER PASSWORD; do
    v="${p}_$v"
    [[ "${!v}" != *$'\n'* ]] || fail "$v contains a line break"
  done
  local port="${p}_PORT" db="${p}_DB" ssl="${p}_SSLMODE" host="${p}_HOST" user="${p}_USER" pass="${p}_PASSWORD"
  printf '[%s]\nhost=%s\nport=%s\ndbname=%s\nuser=%s\npassword=%s\nsslmode=%s\n\n' \
    "$1" "${!host}" "${!port:-5432}" "${!db:-postgres}" "${!user}" "${!pass}" "${!ssl:-require}" \
    >> "$PGSERVICEFILE"
}

sql() { local s=$1; shift; psql "service=$s" -X -q -v ON_ERROR_STOP=1 -v schemas="$SHERLOCK_SCHEMAS" "$@"; }
