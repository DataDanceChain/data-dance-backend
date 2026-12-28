#!/usr/bin/env bash
# Run one command inside a new Unix-socket-only PostgreSQL cluster, then discard it.
# From the backend root: PG_BIN=/path/to/postgresql/bin test/account-transfer/run.sh node ...
set -euo pipefail
umask 077
[[ $# -gt 0 && -n "$1" ]] || { echo 'Missing test command' >&2; exit 64; }
root=$(cd "$(dirname "$0")/../.." && pwd -P)
bin=${PG_BIN-}
if [[ ! ${PG_BIN+x} && -n "$(command -v initdb || true)" ]]; then
  bin=$(dirname "$(command -v initdb)")
fi
[[ "$bin" == /* && -x "$bin/initdb" && -x "$bin/pg_ctl" && -x "$bin/postgres" ]] ||
  { echo 'Set PG_BIN to an absolute PostgreSQL bin directory' >&2; exit 64; }
prisma="$root/node_modules/.bin/prisma"
[[ -x "$prisma" ]] || { echo 'Install backend dependencies before running tests' >&2; exit 64; }
work=$(mktemp -d "${DDC_TEST_TMPDIR:-/tmp}/ddcpg.XXXXXXXX")
data="$work/data"
cleanup() {
  if [[ -f "$data/postmaster.pid" ]]; then
    "$bin/pg_ctl" -D "$data" -m immediate -w stop >/dev/null || { echo "Check $data before cleanup" >&2; exit 1; }
  fi
  rm -rf -- "$work"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
[[ "$work" == /* && "${#work}" -lt 87 && "$work" != *"'"* && "$work" != *$'\n'* ]] ||
  { echo 'Use a short, absolute, safe DDC_TEST_TMPDIR' >&2; exit 64; }
# Inherit no remote connection options. Never use the caller's DATABASE_URL.
export PATH="$bin:$PATH"
export PGHOST="$work" PGDATABASE=ddc_transfer_test PGUSER=ddc_fixture PGPORT=5432
export DATABASE_URL="postgresql://$PGUSER@localhost:$PGPORT/$PGDATABASE?host=$(node -p 'encodeURIComponent(process.env.PGHOST)')"
export NODE_ENV=test DDC_TRANSFER_DATABASE=ddc_transfer_test
unset PGHOSTADDR PGOPTIONS PGSERVICE PGSERVICEFILE PGPASSWORD PGPASSFILE PGCLUSTER PGDATA DIRECT_URL SHADOW_DATABASE_URL
"$bin/initdb" -D "$data" -U "$PGUSER" --auth-local=trust --auth-host=reject --no-locale -E UTF8 -N >/dev/null
cat >>"$data/postgresql.conf" <<EOF
listen_addresses=''
unix_socket_directories='$work'
unix_socket_permissions=0700
port=$PGPORT
EOF
"$bin/pg_ctl" -D "$data" -l "$work/postgres.log" -w start >/dev/null
[[ -S "$work/.s.PGSQL.$PGPORT" ]] || exit 1
(
  cd "$work"
  cp "$root/prisma/schema.prisma" .
  export CHECKPOINT_DISABLE=1 PRISMA_HIDE_UPDATE_MESSAGE=1
  admin_url="${DATABASE_URL/ddc_transfer_test/postgres}"
  # Prove Prisma actually reached this new socket before attempting any DDL.
  DATABASE_URL="$admin_url" "$prisma" db execute --schema schema.prisma --stdin >/dev/null <<SQL
DO \$\$
BEGIN
  IF current_user <> 'ddc_fixture' OR inet_server_addr() IS NOT NULL
     OR current_setting('listen_addresses') <> ''
     OR current_setting('unix_socket_directories') <> '$work' THEN
    RAISE EXCEPTION 'Incorrect PostgreSQL test target';
  END IF;
END \$\$;
SQL
  DATABASE_URL="$admin_url" "$prisma" db execute --schema schema.prisma --stdin <<<"CREATE DATABASE ddc_transfer_test" >/dev/null
  "$prisma" db push --schema schema.prisma --skip-generate >/dev/null
  "$prisma" db execute --schema schema.prisma --file "$root/test/account-transfer/seed.sql" >/dev/null
)
"$@"
