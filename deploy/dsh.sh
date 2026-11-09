#!/usr/bin/env bash
set -euo pipefail
umask 077
source "$(dirname -- "${BASH_SOURCE[0]}")/runtime-env.sh"
export DSH_HOME="${DSH_HOME:-${HARNESS_LAUNCH_DIR}/data}"
if [[ "$HARNESS_RUNTIME_KIND" == package ]]; then
  exec "$HARNESS_EXECUTABLE" "$@"
fi
HARNESS_SOURCE_DIR="${HARNESS_SOURCE_DIR:-$HARNESS_APP_DIR}"
if [[ ! -f "${HARNESS_SOURCE_DIR}/apps/cli/lib/bin.js" ]]; then
  printf '%s\n' '缺少编译后的 CLI。请先在开发机运行 pnpm build:artifacts，或使用 deploy/dev.sh。' >&2
  exit 1
fi
export PATH="${HARNESS_SOURCE_DIR}/node_modules/.bin:${PATH}"
exec "$HARNESS_NODE_BIN" "${HARNESS_SOURCE_DIR}/apps/cli/lib/bin.js" "$@"
