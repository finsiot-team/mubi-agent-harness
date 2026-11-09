#!/usr/bin/env bash
set -euo pipefail

# 本地开发仅启动官方构建监听和前台 Web，不注册系统服务。
HARNESS_LAUNCH_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
if [[ "${1:-}" == '--help' || "${1:-}" == '-h' ]]; then
  cat <<'USAGE'
用法：bash deploy/dev.sh [--skip-build] --host <本机具体IP> --port 13080
前台运行官方 dev:web，保留 deploy/data；MubiAgent 通过插件市场安装，Ctrl+C 停止。
默认先构建，再持续监听前端产物；已有完整构建时可使用 --skip-build。
服务器后台运行和开机自启请使用 deploy/start.sh。
USAGE
  exit 0
fi
exec /bin/bash "${HARNESS_LAUNCH_DIR}/run.sh" --dev "$@"
