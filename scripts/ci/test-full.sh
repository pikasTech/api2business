#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
bun run check
# Only the disposable cluster needs a parent traversable by the postgres user.
cluster_parent=${TMPDIR:-/tmp}
if [[ $EUID == 0 ]] && ! runuser -u postgres -- test -x "$cluster_parent"; then
  cluster_parent=/run/postgresql
fi
TEST_TMPDIR="${TMPDIR:-/tmp}" TMPDIR="$cluster_parent" pg_virtualenv -t -v 16 bash -eu <<'TEST'
export TMPDIR="$TEST_TMPDIR"
export TEST_OPERATIONS_POOL=1
export API2BUSINESS_DATABASE_URL="postgresql://${PGUSER}:${PGPASSWORD}@127.0.0.1:${PGPORT}/postgres"
bun test --timeout 30000
TEST
(cd go-worker && go test -p 1 ./...)
