#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")/.."
base="$(pwd)/.local"
export PGHOST="$base" PGPORT="${TEAM_DB_PORT:-18474}"
test_db="team_test_$$"
createdb "$test_db"
pid=''
cleanup() {
 if [ -n "$pid" ]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
 dropdb "$test_db"
}
trap cleanup EXIT
export TEAM_TEST_ADMIN_KEY="$(openssl rand -hex 32)"
port="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
export TEAM_TEST_URL="http://127.0.0.1:$port"
TEAM_LISTEN="127.0.0.1:$port" TEAM_ADMIN_KEY="$TEAM_TEST_ADMIN_KEY" DATABASE_URL="dbname=$test_db sslmode=disable" "${TEAM_TEST_SERVER:-$base/team-server}" > "$base/test-server.log" 2>&1 &
pid=$!
for attempt in {1..30}; do
 if curl -fsS "$TEAM_TEST_URL/health" >/dev/null 2>&1; then break; fi
 sleep 0.2
done
node desktop/tests/sync.integration.cjs
TEAM_OVERVIEW_TEST_DB="$test_db" node desktop/tests/overview.integration.cjs
if [ "${TEAM_TEST_UI:-0}" = 1 ]; then TEAM_TEST_EXPIRY_FIXTURES=1 node desktop/tests/flow.cjs; fi
if [ "${TEAM_TEST_UI:-0}" = 1 ]; then node desktop/tests/employee-identity.integration.cjs; fi
TEAM_TASK_TEST_DB="$test_db" node desktop/tests/tasks.integration.cjs
node desktop/tests/account-activity.integration.cjs
node desktop/tests/workflow.integration.cjs
node desktop/tests/remote-logout.integration.cjs
if [ "${TEAM_TEST_UI:-0}" = 1 ]; then node desktop/tests/handover.integration.cjs; fi
