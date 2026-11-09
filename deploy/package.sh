#!/usr/bin/env bash
set -euo pipefail

# 编译发生在独立副本，当前开发服务的依赖和产物不会被打包流程改写。
HARNESS_PACKAGE_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
exec node "${HARNESS_PACKAGE_DIR}/package-runtime.mjs" "$@"
