#!/usr/bin/env bash
set -euo pipefail

# 服务器部署入口：注册后台服务和开机自启；本地开发使用 dev.sh。
# 首次未指定 --host 时识别默认路由网卡 IP；后续无参数启动复用已保存配置。
source "$(dirname -- "${BASH_SOURCE[0]}")/runtime-env.sh"
exec "$HARNESS_NODE_BIN" "${HARNESS_LAUNCH_DIR}/service.mjs" start "$@"
