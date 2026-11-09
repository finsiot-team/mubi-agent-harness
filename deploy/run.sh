#!/usr/bin/env bash
set -euo pipefail
umask 077

# 插件由 Profile 的市场安装记录加载，启动层不注入业务预设或本地模块路径。
HARNESS_DEVELOPMENT=false
if [[ "${1:-}" == '--dev' ]]; then
  HARNESS_DEVELOPMENT=true
  shift
fi
source "$(dirname -- "${BASH_SOURCE[0]}")/runtime-env.sh"
export DSH_HOME="${DSH_HOME:-${HARNESS_LAUNCH_DIR}/data}"
if [[ "$HARNESS_DEVELOPMENT" == false ]]; then
  cd -- "$HARNESS_APP_DIR"
  exec /bin/bash "${HARNESS_LAUNCH_DIR}/dsh.sh" web "$@" --no-open
fi
if [[ "$HARNESS_RUNTIME_KIND" == package ]]; then
  printf '%s\n' '编译运行包不含开发源码，请使用 deploy/run.sh 或 deploy/start.sh。' >&2
  exit 1
fi
HARNESS_SOURCE_DIR="${HARNESS_SOURCE_DIR:-$HARNESS_APP_DIR}"
cd -- "$HARNESS_SOURCE_DIR"
if [[ ! -x node_modules/.bin/pnpm ]]; then
  printf '%s\n' '缺少开发依赖。请在 Harness 源码目录按 package.json 指定的 pnpm 版本安装依赖。' >&2
  exit 1
fi

if [[ "$HARNESS_DEVELOPMENT" == true ]]; then
  "$HARNESS_NODE_BIN" "${HARNESS_LAUNCH_DIR}/dev-preflight.mjs" "$@"
  # npm-run-path 会把 PATH 中缺失的祖先 .bin 前置；预先列齐并保持项目优先，避免家目录旧 tsc 抢占。
  HARNESS_PATH_CURSOR="$(pwd -P)"
  HARNESS_LOCAL_BIN_PATH=''
  while :; do
    HARNESS_LOCAL_BIN_PATH="${HARNESS_LOCAL_BIN_PATH}${HARNESS_LOCAL_BIN_PATH:+:}${HARNESS_PATH_CURSOR%/}/node_modules/.bin"
    [[ "$HARNESS_PATH_CURSOR" == / ]] && break
    HARNESS_PATH_CURSOR="${HARNESS_PATH_CURSOR%/*}"
    [[ -n "$HARNESS_PATH_CURSOR" ]] || HARNESS_PATH_CURSOR=/
  done
  export PATH="${HARNESS_LOCAL_BIN_PATH}:${PATH}"
fi

# dev:web 的构建流程依赖 pnpm 提供的 npm_execpath，不能直接用 node 跑开发脚本。
exec node_modules/.bin/pnpm run dev:web "$@" --no-open
