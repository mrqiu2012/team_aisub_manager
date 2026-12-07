#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")/.."
if ! curl -fsS 'http://127.0.0.1:18473/health' >/dev/null 2>&1; then
  mkdir -p .local
  ./scripts/start-server.sh >.local/service.log 2>&1 &
  for attempt in {1..40}; do
    if curl -fsS 'http://127.0.0.1:18473/health' >/dev/null 2>&1; then break; fi
    sleep 1
  done
fi
if ! curl -fsS 'http://127.0.0.1:18473/health' >/dev/null; then
  echo "本地服务未就绪，请检查 .local/service.log"; exit 1
fi
bundle="desktop/out/Team AI Inventory-darwin-arm64/智订阅.app/Contents/MacOS/TeamAIInventory"
if [ -x "$bundle" ]; then
  app_cmd=("$bundle")
elif [ -x desktop/node_modules/.bin/electron ]; then
  (cd desktop && npm run build)
  app_cmd=(desktop/node_modules/.bin/electron desktop)
else
  echo "请先在 desktop 安装依赖，或构建 Mac 客户端。"; exit 1
fi
exec "${app_cmd[@]}" --admin-workspace
