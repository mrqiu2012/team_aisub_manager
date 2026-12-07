#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")/.."
umask 077
mkdir -p .local
base="$(pwd)/.local"
if [ -L "$base/pg" ] && [ "$(readlink "$base/pg")" = "$HOME/Library/Application Support/TeamAIInventoryServer/pg" ]; then
  domain="gui/$(id -u)"
  for job in postgres server employee-tunnel; do
    label="com.teamai.inventory.$job"
    launchctl print "$domain/$label" >/dev/null 2>&1 || launchctl bootstrap "$domain" "$HOME/Library/LaunchAgents/$label.plist"
  done
  for attempt in {1..30}; do
    if curl --max-time 1 -fsS http://127.0.0.1:18473/health >/dev/null 2>&1; then exit 0; fi
    sleep 1
  done
  echo "正式台账未就绪，请查看 ~/Library/Logs/TeamAIInventory。" >&2
  exit 1
fi
export PGHOST="$base"
export PGPORT="${TEAM_DB_PORT:-18474}"
if [ ! -s "$base/pg/PG_VERSION" ]; then
  initdb -D "$base/pg" -A trust --no-locale -E UTF8 > "$base/initdb.log"
fi
if ! pg_ctl -D "$base/pg" status >/dev/null; then
  pg_ctl -D "$base/pg" -l "$base/postgres.log" -o "-k '$base' -h '' -p $PGPORT" -w start
fi
if [ ! -s "$base/admin.key" ]; then openssl rand -hex 32 > "$base/admin.key"; fi
export TEAM_ADMIN_KEY="$(cat "$base/admin.key")"
export DATABASE_URL="dbname=postgres sslmode=disable"
go build -o "$base/team-server" ./server
exec "$base/team-server"
