#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
bun run check
pg_virtualenv -t -v 16 bash -eu <<'TEST'
export TEST_OPERATIONS_POOL=1
export API2BUSINESS_DATABASE_URL="postgresql://${PGUSER}:${PGPASSWORD}@127.0.0.1:${PGPORT}/postgres"
bun test --timeout 30000
TEST
(cd go-worker && go test -p 1 ./...)
