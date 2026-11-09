#!/usr/bin/env bash
set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/runtime-env.sh"
exec "$HARNESS_NODE_BIN" "${HARNESS_LAUNCH_DIR}/service.mjs" "$@"
