#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")/.."
umask 077
for dependency in go node initdb pg_ctl psql curl openssl; do
  if ! command -v "$dependency" >/dev/null; then
    echo "模拟演示需要本机安装 $dependency。" >&2
    exit 1
  fi
done
if [ ! -f desktop/dist/index.html ]; then
  echo "请通过项目根目录的「打开智订阅」启动模拟演示。" >&2
  exit 1
fi
mkdir -p .local
export TEAM_DEMO_DIRECTORY="$(mktemp -d "$PWD/.local/d.XXXXXX")"
server_pid=''
client_pid=''
cleanup() {
  if [ -n "$client_pid" ]; then kill "$client_pid" 2>/dev/null || true; wait "$client_pid" 2>/dev/null || true; fi
  if [ -n "$server_pid" ]; then kill "$server_pid" 2>/dev/null || true; wait "$server_pid" 2>/dev/null || true; fi
  if pg_ctl -D "$TEAM_DEMO_DIRECTORY/pg" status >/dev/null 2>&1; then
    pg_ctl -D "$TEAM_DEMO_DIRECTORY/pg" -m fast -w stop >/dev/null
  fi
  node -e 'require("node:fs").rmSync(process.argv[1], { recursive: true })' "$TEAM_DEMO_DIRECTORY"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
export TEAM_DEMO_TOKEN="$(openssl rand -hex 32)"
export TEAM_ADMIN_KEY="$(openssl rand -hex 32)"
export TEAM_ADMIN_PASSWORD=123456 TEAM_REMOTE_EMPLOYEES=0
export PGHOST="$TEAM_DEMO_DIRECTORY" PGPORT=18474 PGUSER=demo PGDATABASE=postgres
unset PGSERVICE PGHOSTADDR
export DATABASE_URL='dbname=postgres user=demo sslmode=disable'
if ! initdb -D "$TEAM_DEMO_DIRECTORY/pg" --username=demo --auth-local=trust --auth-host=reject --no-locale -E UTF8 >"$TEAM_DEMO_DIRECTORY/db.log" 2>&1; then
  tail -n 12 "$TEAM_DEMO_DIRECTORY/db.log" >&2
  exit 1
fi
if ! pg_ctl -D "$TEAM_DEMO_DIRECTORY/pg" -l "$TEAM_DEMO_DIRECTORY/db.log" -o "-k '$PGHOST' -h '' -p $PGPORT" -w start >/dev/null; then
  tail -n 12 "$TEAM_DEMO_DIRECTORY/db.log" >&2
  exit 1
fi
go build -o "$TEAM_DEMO_DIRECTORY/server" ./server
port="$(node -e 'const s=require("node:net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')"
export TEAM_LISTEN="127.0.0.1:$port"
export TEAM_DEMO_URL="http://$TEAM_LISTEN"
"$TEAM_DEMO_DIRECTORY/server" >"$TEAM_DEMO_DIRECTORY/service.log" 2>&1 &
server_pid=$!
for attempt in {1..40}; do
  if curl -fsS --max-time 1 -H "X-Team-Demo: $TEAM_DEMO_TOKEN" "$TEAM_DEMO_URL/health" 2>/dev/null | grep -q '"mode":"demo"'; then break; fi
  if ! kill -0 "$server_pid" 2>/dev/null; then break; fi
  sleep 0.25
done
node scripts/seed-demo.mjs
export TEAM_USER_DATA="$TEAM_DEMO_DIRECTORY/profile"
mkdir "$TEAM_USER_DATA"
unset TEAM_SERVER_URL TEAM_LOCAL_ADMIN_URL
desktop/node_modules/.bin/electron desktop --demo-workspace &
client_pid=$!
wait "$client_pid"
client_pid=''
