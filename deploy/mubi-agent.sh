#!/usr/bin/env bash
set -euo pipefail

# 解析软链接，确保通过 /usr/local/bin/mubi-agent 调用时仍能准确定位真实 deploy/ 目录。
SOURCE="${BASH_SOURCE[0]}"
while [[ -L "$SOURCE" ]]; do
  DIR="$(cd -P "$(dirname "$SOURCE")" >/dev/null 2>&1 && pwd)"
  TARGET="$(readlink "$SOURCE")"
  if [[ "$TARGET" == /* ]]; then
    SOURCE="$TARGET"
  else
    SOURCE="${DIR}/${TARGET}"
  fi
done
SCRIPT_DIR="$(cd -P "$(dirname "$SOURCE")" >/dev/null 2>&1 && pwd)"

source "${SCRIPT_DIR}/runtime-env.sh"
exec "$HARNESS_NODE_BIN" "${SCRIPT_DIR}/mubi-agent.mjs" "$@"
