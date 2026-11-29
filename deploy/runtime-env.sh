#!/usr/bin/env bash
# 由启动脚本 source：运行包优先使用随包 Node/pnpm，源码开发使用本机工具链。
HARNESS_LAUNCH_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
HARNESS_APP_DIR="$(cd -- "${HARNESS_LAUNCH_DIR}/.." && pwd -P)"
# 此处不填 DSH_HOME 默认值：服务管理器要区分显式覆盖与复用已保存的数据目录。
if [[ -f "${HARNESS_APP_DIR}/runtime/manifest.json" || ! -f "${HARNESS_APP_DIR}/apps/cli/package.json" ]]; then
  HARNESS_RUNTIME_KIND=package
  HARNESS_NODE_BIN="${HARNESS_APP_DIR}/runtime/node/bin/node"
  if [[ ! -x "$HARNESS_NODE_BIN" ]]; then
    printf '%s\n' '编译运行包缺少可执行的 Node，请重新解压完整运行包。' >&2
    return 1
  fi
  HARNESS_EXECUTABLE="$("$HARNESS_NODE_BIN" "${HARNESS_LAUNCH_DIR}/runtime-config.mjs" "$HARNESS_APP_DIR")" || return 1
  export DSH_OFFICE_SIDECAR="${HARNESS_APP_DIR}/runtime/office"
  if [[ ! -d "$DSH_OFFICE_SIDECAR" ]]; then
    printf '%s\n' '编译运行包缺少 Office 运行组件，请重新解压完整运行包。' >&2
    return 1
  fi
  export PATH="${HARNESS_APP_DIR}/bin:${HARNESS_APP_DIR}/runtime/node/bin:${PATH}"
else
  HARNESS_RUNTIME_KIND=source
  HARNESS_NODE_BIN="${HARNESS_NODE_BIN:-$(command -v node)}"
fi
export HARNESS_APP_DIR
export HARNESS_NODE_BIN
