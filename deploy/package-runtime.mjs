import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, chmod, copyFile, cp, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const deploy = dirname(fileURLToPath(import.meta.url));
const repository = dirname(deploy);
export const MUBI_VERSION_PATTERN = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-mubi\.[1-9][0-9]*)?$/;
export const DEPLOY_FILES = [
  'version.json',
  'dsh.sh',
  'runtime-env.sh',
  'runtime-config.mjs',
  'run.sh',
  'start.sh',
  'service.sh',
  'service.mjs',
  'service-config.mjs',
  'service-host.mjs',
  'service-dynamic-host.mjs',
  'mubi-agent.sh',
  'mubi-agent.mjs',
  'server-client.mjs',
  'updater.mjs',
  'heartbeat.mjs',
  'README.md',
  'nginx.conf.example',
  '.env.example',
];
export const TARGETS = {
  'darwin-arm64': { official: 'macos-arm64', nodeTarget: 'mac-arm64' },
  'linux-x64': { official: 'linux-x64', nodeTarget: 'linux-x64' },
};

/** 读取并校验 Mubi 独立版本清单（deploy/version.json），与上游根 package.json 解耦。 */
export async function readMubiVersion(versionFile = join(deploy, 'version.json')) {
  const raw = JSON.parse(await readFile(versionFile, 'utf8'));
  const version = typeof raw?.version === 'string' ? raw.version.trim() : '';
  const upstreamVersion = typeof raw?.upstreamVersion === 'string' ? raw.upstreamVersion.trim() : '';
  if (!MUBI_VERSION_PATTERN.test(version)) {
    throw new Error(`deploy/version.json 中的 version 无效（必须为 X.Y.Z 或 X.Y.Z-mubi.N）：${version || '(空)'}`);
  }
  if (!upstreamVersion) {
    throw new Error('deploy/version.json 缺少 upstreamVersion');
  }
  return { version, upstreamVersion };
}

/** 只复制 Git 管理的当前源码；运行数据、密钥、构建产物始终不进入构建副本。 */
export function includeSource(path) {
  const parts = path.split('/');
  if (isAbsolute(path) || parts.includes('..')) return false;
  if (['deploy', 'data', 'logs', 'dist', 'dist-exe', '.git', '.service', '.runtime'].includes(parts[0])) return false;
  if (parts.some(part => ['node_modules', '.git', '.service', '.DS_Store', '.ssh', '.aws', '.azure'].includes(part))) return false;
  const name = parts.at(-1);
  if (['.npmrc', '.netrc', '.git-credentials', 'credentials.json', 'credentials.yaml', 'secrets.json', 'tokens.json'].includes(name)) return false;
  return !(name === '.env' || (name.startsWith('.env.') && !name.endsWith('.example')) || /\.(?:pem|key|p12|pfx)$/i.test(name));
}

/** 从命令行选定平台；不根据运行失败切换到其它平台或源码运行。 */
export function parseOptions(args) {
  const { values } = parseArgs({ args, options: {
    target: { type: 'string' }, output: { type: 'string' },
    'keep-build': { type: 'boolean', default: false }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) return { help: true };
  if (!Object.hasOwn(TARGETS, values.target ?? '')) throw new Error('必须指定 --target darwin-arm64 或 --target linux-x64');
  return { target: values.target, output: resolve(values.output ?? join(deploy, 'releases')), keepBuild: values['keep-build'] };
}

async function exists(path) { try { await access(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } }
async function sha256(path) { const hash = createHash('sha256'); for await (const chunk of createReadStream(path)) hash.update(chunk); return hash.digest('hex'); }

/** shell-free 执行，日志保留真实命令输出；构建目录之外不写项目源码。 */
async function command(executable, args, { cwd, env, capture = false, log } = {}) {
  return await new Promise((done, fail) => {
    const child = spawn(executable, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', chunk => { if (capture) output += chunk; else process.stdout.write(chunk); log?.write(chunk); });
    child.stderr.on('data', chunk => { process.stderr.write(chunk); log?.write(chunk); });
    child.once('error', fail);
    child.once('close', (code, signal) => code === 0 ? done(output) : fail(new Error(`${basename(executable)} 失败：${code ?? signal}`)));
  });
}

/** 复制工作树当前文件而非 HEAD 旧内容；链接必须始终留在独立副本内部。 */
export async function snapshotSource(source, destination, files) {
  await mkdir(destination, { recursive: true });
  for (let offset = 0; offset < files.length; offset += 64) {
    await Promise.all(files.slice(offset, offset + 64).filter(includeSource).map(async path => {
      const from = join(source, path), to = join(destination, path);
      let info;
      try { info = await lstat(from); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
      await mkdir(dirname(to), { recursive: true });
      if (info.isSymbolicLink()) {
        const target = resolve(dirname(from), await readlink(from));
        const inside = relative(source, target);
        if (inside.startsWith(`..${sep}`) || inside === '..' || isAbsolute(inside) || !includeSource(inside.split(sep).join('/'))) throw new Error(`源码链接指向构建范围之外：${path}`);
        await symlink(relative(dirname(to), join(destination, inside)), to);
      } else if (info.isFile()) await copyFile(from, to);
      else throw new Error(`源码清单包含非普通文件：${path}`);
    }));
  }
}

/** 校验官方锁定 SHA-256 后缓存 Node；临时下载永远不会冒充完整压缩包。 */
async function nodeArchive(lock, nodeTarget, cache) {
  const spec = lock.targets[nodeTarget];
  const filename = `node-v${lock.nodeVersion}-${spec.nodeArchive}`;
  await mkdir(cache, { recursive: true });
  const file = join(cache, filename);
  if (!await exists(file)) {
    const pending = `${file}.${process.pid}.part`;
    try {
      const response = await fetch(`https://nodejs.org/dist/v${lock.nodeVersion}/${filename}`, { signal: AbortSignal.timeout(300_000) });
      if (!response.ok || !response.body) throw new Error(`下载 Node 返回 HTTP ${response.status}`);
      await pipeline(Readable.fromWeb(response.body), createWriteStream(pending, { mode: 0o600 }));
      if (await sha256(pending) !== spec.nodeSha256) throw new Error(`Node 校验失败：${filename}`);
      await rename(pending, file);
    } finally { await rm(pending, { force: true }); }
  }
  if (await sha256(file) !== spec.nodeSha256) throw new Error(`Node 缓存校验失败，请移除损坏缓存后重试：${file}`);
  return file;
}

/** 运行包不能包含跳出包目录的链接，否则部署后可能读取构建机文件。 */
export async function validatePackageTree(root) {
  const packageRoot = await realpath(root);
  async function visit(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        const target = await realpath(path);
        if (target !== packageRoot && !target.startsWith(packageRoot + sep)) throw new Error(`运行包链接越界：${relative(packageRoot, path)}`);
      } else if (entry.isDirectory()) await visit(path);
    }
  }
  await visit(packageRoot);
}

async function assemble({ source, work, target, manifest, mubiVersion, nodeRoot, pnpmRoot, dockerImage, env, log }) {
  const name = `mubi-agent-harness-${mubiVersion.version}-${target}`;
  const root = join(work, name), runtime = join(root, 'runtime');
  const official = TARGETS[target].official;
  const executable = `deepseek-harness-sdk-runtime-${official}`;
  // 装箱目录仅由本次临时工作区拥有；重试不得混入上一次失败验收残留的文件。
  if (dirname(root) !== work) throw new Error('运行包名称越出临时工作区');
  await rm(root, { recursive: true, force: true });
  await mkdir(runtime, { recursive: true });
  for (const file of [executable, `${executable}-rg`, ...(target === 'darwin-arm64' ? [`${executable}-spawn-helper`] : []), official]) {
    await cp(join(source, 'dist-exe', file), join(runtime, file), { recursive: true, verbatimSymlinks: true });
  }
  // 官方 SEA 将 Office 引擎放在独立资源包；Web 默认启用 office-to-pdf，须在发布机准备完整资源。
  const resources = JSON.parse(await readFile(join(source, 'dist-exe', official, 'downloads.json'), 'utf8'));
  if (!/^[a-f0-9]{64}$/.test(resources.identity)) throw new Error('官方 Office 资源标识无效');
  const cache = join(work, 'resources');
  if (target === `${process.platform}-${process.arch}`) {
    await command(join(runtime, executable), [], { env: { ...env, DSH_RUNTIME_DOWNLOAD: 'office', DSH_RESOURCE_CACHE: cache }, log });
  } else {
    await command('docker', ['run', '--rm', '--platform', 'linux/amd64', '--user', `${process.getuid()}:${process.getgid()}`, '-v', `${work}:/build`, '-e', 'HOME=/build/container-home', '-e', 'DSH_RUNTIME_DOWNLOAD=office', '-e', 'DSH_RESOURCE_CACHE=/build/resources', dockerImage, `/build/source/dist-exe/${executable}`], { env, log });
  }
  const office = join(cache, resources.identity, 'office');
  if (await readFile(join(office, 'complete'), 'utf8') !== resources.identity) throw new Error('Office 资源未完整下载');
  await access(join(office, 'node/bin/node'));
  await access(join(office, 'node_modules/@deepseek-ai/libreoffice-kit/lib/cli.js'));
  await cp(office, join(runtime, 'office'), { recursive: true, verbatimSymlinks: true });
  await mkdir(join(runtime, 'node/bin'), { recursive: true });
  await copyFile(join(nodeRoot, 'bin/node'), join(runtime, 'node/bin/node'));
  await copyFile(join(nodeRoot, 'LICENSE'), join(runtime, 'node/LICENSE'));
  await cp(pnpmRoot, join(runtime, 'pnpm'), { recursive: true, dereference: true });
  const pnpmEntry = 'pnpm/bin/pnpm.cjs';
  await access(join(runtime, pnpmEntry));
  await writeFile(join(runtime, 'manifest.json'), JSON.stringify({
    formatVersion: 1,
    platform: target,
    mubiVersion: mubiVersion.version,
    harnessVersion: manifest.version,
    executable,
    node: 'node/bin/node',
    pnpm: pnpmEntry,
  }, null, 2) + '\n');
  await mkdir(join(root, 'bin'), { recursive: true });
  await symlink('../runtime/node/bin/node', join(root, 'bin/node'));
  await writeFile(join(root, 'bin/pnpm'), '#!/usr/bin/env bash\nset -euo pipefail\nMUBI_PACKAGE_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"\nexec "$MUBI_PACKAGE_ROOT/runtime/node/bin/node" "$MUBI_PACKAGE_ROOT/runtime/pnpm/bin/pnpm.cjs" "$@"\n', { mode: 0o755 });
  await mkdir(join(root, 'deploy'), { recursive: true });
  // 最后才读取部署入口：它们可以与耗时构建并行修改，但不复制旧预设和本地配置。
  for (const file of DEPLOY_FILES) {
    await copyFile(join(deploy, file), join(root, 'deploy', file));
    if (file.endsWith('.sh')) await chmod(join(root, 'deploy', file), 0o755);
  }
  for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) if (await exists(join(source, file))) await copyFile(join(source, file), join(root, file));
  await validatePackageTree(root);
  if (target === `${process.platform}-${process.arch}`) {
    await command(join(root, 'bin/node'), ['--version'], { env, log });
    await command(join(root, 'bin/pnpm'), ['--version'], { env, log });
    await command(join(runtime, executable), ['--version'], { cwd: root, env: { ...env, DSH_HOME: join(work, 'smoke-home') }, log });
    await command(join(root, 'bin/node'), [join(deploy, 'build/smoke-runtime.mjs'), root], { env, log });
    await command(join(root, 'bin/node'), [join(deploy, 'build/smoke-browser-auth.mjs'), root], { env, log });
  } else {
    await command('docker', ['run', '--rm', '--platform', 'linux/amd64', '--user', `${process.getuid()}:${process.getgid()}`, '-v', `${root}:/app:ro`, '-v', `${join(deploy, 'build')}:/checks:ro`, '-e', 'HOME=/tmp', '-e', 'DSH_HOME=/tmp/smoke-profile', dockerImage, 'bash', '-euc', `/app/bin/node --version\n/app/bin/pnpm --version\n/app/runtime/${executable} --version\n/app/bin/node /checks/smoke-runtime.mjs /app\n/app/bin/node /checks/smoke-browser-auth.mjs /app`], { env, log });
  }
  return root;
}

/** 将已完成官方构建的独立副本装箱；也用于构建期间修复部署入口后的再次验收。 */
export async function finishPackage({ source, work, target, nodeRoot, pnpmRoot, dockerImage, output, env = process.env, log }) {
  const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
  const mubiVersion = await readMubiVersion();
  const root = await assemble({ source, work, target, manifest, mubiVersion, nodeRoot, pnpmRoot, dockerImage, env, log });
  const archive = join(output, `${basename(root)}.tar.gz`);
  const pending = `${archive}.${process.pid}.part`;
  try {
    await command('tar', ['-czf', pending, '-C', work, basename(root)], { env: { ...env, COPYFILE_DISABLE: '1' }, log });
    await rename(pending, archive);
  } finally { await rm(pending, { force: true }); }
  await writeFile(`${archive}.sha256`, `${await sha256(archive)}  ${basename(archive)}\n`);
  console.log(`运行包：${archive}\n校验文件：${archive}.sha256`);
  return archive;
}

/** 目标平台先完成官方构建，再生成仅含编译产物的可搬运包和校验文件。 */
export async function packageRuntime(options) {
  if (options.target === 'darwin-arm64' && `${process.platform}-${process.arch}` !== 'darwin-arm64') throw new Error('darwin-arm64 包必须在 Apple Silicon Mac 上构建');
  await mkdir(options.output, { recursive: true });
  const work = await mkdtemp(join(tmpdir(), 'mubi-harness-build-'));
  const source = join(work, 'source');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const logPath = join(options.output, `build-${options.target}-${stamp}.log`);
  const log = createWriteStream(logPath, { mode: 0o600 });
  console.log(`构建 PID：${process.pid}\n独立构建目录：${work}\n构建日志：${logPath}`);
  const env = Object.fromEntries(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy'].filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
  try {
    const commit = (await command('git', ['rev-parse', 'HEAD'], { cwd: repository, capture: true })).trim();
    const files = (await command('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd: repository, capture: true })).split('\0').filter(Boolean);
    await snapshotSource(repository, source, [...new Set(files)]);
    await cp(join(deploy, 'build'), join(work, 'driver'), { recursive: true });
    const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
    const mubiVersion = await readMubiVersion();
    const lock = JSON.parse(await readFile(join(source, 'scripts/primary-runtime/lock.json'), 'utf8'));
    env.DSH_CLIENT_COMMIT_HASH = commit;
    env.DSH_TELEMETRY_DISABLED = '1';
    env.MUBI_CLIENT_VERSION = mubiVersion.version;
    let nodeRoot, pnpmRoot, dockerImage;
    if (options.target === 'darwin-arm64') {
      const archive = await nodeArchive(lock, TARGETS[options.target].nodeTarget, join(deploy, '.package-cache'));
      await command('tar', ['-xzf', archive, '-C', work], { env, log });
      nodeRoot = join(work, `node-v${lock.nodeVersion}-darwin-arm64`);
      pnpmRoot = await realpath(join(repository, 'node_modules/pnpm'));
      env.MUBI_BUILD_PNPM = join(pnpmRoot, 'bin/pnpm.cjs');
      env.PATH = `${join(nodeRoot, 'bin')}:${env.PATH}`;
      await command(join(nodeRoot, 'bin/node'), [join(work, 'driver/build-runtime.mjs'), source, options.target], { env, log });
    } else {
      // Docker 镜像不保证保留 Node LICENSE；交付 Node 始终来自校验过的官方发行包。
      const archive = await nodeArchive(lock, TARGETS[options.target].nodeTarget, join(deploy, '.package-cache'));
      await command('tar', ['-xzf', archive, '-C', work], { env, log });
      nodeRoot = join(work, `node-v${lock.nodeVersion}-linux-x64`);
      const image = `mubi-harness-builder:node${lock.nodeVersion}-pnpm${manifest.packageManager.slice(5)}`;
      dockerImage = image;
      await command('docker', ['build', '--platform', 'linux/amd64', '--build-arg', `NODE_VERSION=${lock.nodeVersion}`, '--build-arg', `PNPM_VERSION=${manifest.packageManager.slice(5)}`, '-t', image, join(work, 'driver')], { env, log });
      await mkdir(join(work, 'container-home'));
      // 使用调用者身份写 bind mount，Linux 普通用户也能清理临时依赖与编译产物。
      await command('docker', ['run', '--rm', '--platform', 'linux/amd64', '--user', `${process.getuid()}:${process.getgid()}`, '-v', `${work}:/build`, '-e', 'HOME=/build/container-home', '-e', `DSH_CLIENT_COMMIT_HASH=${commit}`, '-e', `MUBI_CLIENT_VERSION=${mubiVersion.version}`, image, 'bash', '-euc', 'node /build/driver/build-runtime.mjs /build/source linux-x64\ncp -R /opt/mubi-build/node_modules/pnpm /build/pnpm'], { env, log });
      pnpmRoot = join(work, 'pnpm');
    }
    return await finishPackage({ source, work, target: options.target, nodeRoot, pnpmRoot, dockerImage, output: options.output, env, log });
  } catch (error) {
    console.error(`构建失败：${error.message}\n完整日志：${logPath}`);
    throw error;
  } finally {
    log.end();
    if (options.keepBuild) console.log(`已保留独立构建目录：${work}`);
    else await rm(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseOptions(process.argv.slice(2));
    if (options.help) console.log('用法：bash deploy/package.sh --target darwin-arm64|linux-x64 [--output 目录] [--keep-build]\nMac 包在 M 芯片 Mac 本机构建；Linux 包通过 Docker linux/amd64 构建，运行要求 glibc >= 2.36。\n产物内置 Node 与 pnpm，业务插件从自定义插件市场安装。');
    else {
      const [major, minor] = process.versions.node.split('.').map(Number);
      if (major < 24 || (major === 24 && minor < 9)) throw new Error('打包机需要 Node.js >= 24.9；目标服务器使用包内 Node。');
      await packageRuntime(options);
    }
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
