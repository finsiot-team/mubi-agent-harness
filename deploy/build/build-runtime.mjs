import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { prepareWebClosure } from './prepare-web-closure.mjs';
import { prepareExecutableAssets } from './prepare-executable-assets.mjs';
import { prepareBrowserAuth } from './prepare-browser-auth.mjs';

/** 在目标平台的独立源码副本里调用官方构建器；失败保留原始退出码。 */
const source = resolve(process.argv[2]);
const target = process.argv[3];
const pnpm = process.env.MUBI_BUILD_PNPM;
if (!pnpm || !['darwin-arm64', 'linux-x64'].includes(target)) throw new Error('构建参数不完整');
if (`${process.platform}-${process.arch}` !== target) throw new Error(`构建环境 ${process.platform}-${process.arch} 与目标 ${target} 不一致`);
const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
const pnpmManifest = JSON.parse(readFileSync(join(dirname(dirname(pnpm)), 'package.json'), 'utf8'));
if (manifest.packageManager !== `pnpm@${pnpmManifest.version}`) throw new Error('pnpm 与项目锁定版本不一致');
const ancestorBins = [];
for (let current = source; ; current = dirname(current)) {
  ancestorBins.push(join(current, 'node_modules/.bin'));
  if (dirname(current) === current) break;
}
const env = {
  ...process.env,
  CI: 'true', DSH_TELEMETRY_DISABLED: '1', DSH_BUILD_CLIENT_PROFILE: 'official',
  ELECTRON_SKIP_BINARY_DOWNLOAD: '1', PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
  npm_execpath: pnpm,
  // 先列出祖先 .bin，防止 pnpm/npm-run-path 将宿主旧版 tsc 插入项目之前。
  PATH: [...ancestorBins, dirname(process.execPath), process.env.PATH].join(':'),
};
function run(args) {
  const result = spawnSync(process.execPath, [pnpm, ...args], { cwd: source, env, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`pnpm ${args[0]} 失败：${result.status ?? result.signal}`);
}
await prepareExecutableAssets(source);
await prepareBrowserAuth(source);
run(['install', '--frozen-lockfile']);
await prepareWebClosure(source);
// 保持版本锁定并让 pnpm 校验更新后锁文件的供应链策略，再补齐 workspace 安装链接。
run(['install', '--frozen-lockfile', '--ignore-scripts']);
// 默认 artifacts 只编译 flock；Linux 发布补齐同平台的 Landlock 和 musl addon。
if (target === 'linux-x64') run(['exec', 'tsx', 'native/system/scripts/build.ts']);
run(['exec', 'tsx', 'scripts/build-exe-for-python-sdk.ts', `--targets=node24-${target === 'darwin-arm64' ? 'macos-arm64' : target}`, '--build-artifacts']);
run(['run', 'build:check']);
