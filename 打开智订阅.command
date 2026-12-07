#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")"
if [ ! -x desktop/node_modules/.bin/electron ]; then
  echo "请先在 desktop 目录安装依赖（npm ci）。" >&2
  exit 1
fi
npm --prefix desktop run build
exec desktop/node_modules/.bin/electron desktop --choose-mode
