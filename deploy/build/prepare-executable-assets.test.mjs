import assert from 'node:assert/strict';
import { copyFile, link, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { includeNestedPluginAssets, includeSeaAssetRealpath, includeSeaFileUrlWorkers, prepareExecutableAssets, preparePkgInvocation } from './prepare-executable-assets.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repository = resolve(here, '../..');
const officialScript = await readFile(join(repository, 'scripts/build-exe-for-python-sdk.ts'), 'utf8');
// 使用 pkg 自己的 glob 实现，避免测试的模式匹配语义与实际打包器不同。
const require = createRequire(import.meta.url);
const { globSync } = createRequire(require.resolve('@yao-pkg/pkg'))('tinyglobby');
const pkgRoot = dirname(dirname(require.resolve('@yao-pkg/pkg')));
const originalBootstrap = await readFile(join(pkgRoot, 'prelude/sea-bootstrap.bundle.js'), 'utf8');
const { MemoryProvider } = createRequire(require.resolve('@yao-pkg/pkg'))('@roberts_lando/vfs');

test('实际资产规则包含顶层和 dsh 嵌套插件图标，保留元数据与详情文档', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mubi-plugin-assets-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = [
    'node_modules/@deepseek-ai/dsh-standard/icon.svg',
    'node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-experimental-plugin-market-bundle/icon.svg',
    'node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-experimental-voice-input-bundle/art/icon.png',
    'node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-experimental-plugin-market-bundle/package.json',
    'node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-experimental-plugin-market-bundle/locale/zh.json',
    'node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-experimental-plugin-market-bundle/README.md',
    'node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-experimental-plugin-market-bundle/cordis.patch.yml',
  ];
  for (const path of files) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), 'asset');
  }
  const originalDefinition = officialScript.match(/^const ASSET_GLOBS = \[([\s\S]*?)^\]/m)[1];
  const originalPatterns = [...originalDefinition.matchAll(/^  '([^']+)',/gm)].map(match => match[1]);
  assert.ok(!globSync(originalPatterns, { cwd: root, dot: true }).includes(files[1]), '旧规则应能复现嵌套插件图标遗漏');
  const updated = includeNestedPluginAssets(officialScript);
  const definition = updated.match(/^const ASSET_GLOBS = \[([\s\S]*?)^\]/m)[1];
  const patterns = [...definition.matchAll(/^  '([^']+)',/gm)].map(match => match[1]);
  const included = new Set(globSync(patterns, { cwd: root, dot: true }));
  for (const path of files) assert.ok(included.has(path), `运行包漏掉资源：${path}`);
  assert.equal(includeNestedPluginAssets(updated), updated, '重复准备不应重复添加规则');
});

test('上游资产定义缺失或图标规则变化时拒绝继续打包', () => {
  assert.throws(() => includeNestedPluginAssets('const CHANGED = []'), /ASSET_GLOBS 定义已变化/);
  assert.throws(() => includeNestedPluginAssets(officialScript.replace('dsh-*/**/*.{svg,png,jpg,jpeg,webp}', 'changed-icons/*')), /插件图标规则已变化/);
});

test('仅修补独立构建副本，拒绝直接修改开发仓库', async t => {
  await assert.rejects(prepareExecutableAssets(repository), /独立构建目录/);
  const root = await mkdtemp(join(tmpdir(), 'mubi-plugin-assets-driver-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const driver = join(root, 'driver');
  const source = join(root, 'source');
  await mkdir(driver);
  await mkdir(join(source, 'scripts'), { recursive: true });
  await copyFile(join(here, 'prepare-executable-assets.mjs'), join(driver, 'prepare-executable-assets.mjs'));
  const target = join(source, 'scripts/build-exe-for-python-sdk.ts');
  await writeFile(target, officialScript);
  const isolated = await import(pathToFileURL(join(driver, 'prepare-executable-assets.mjs')).href);
  await isolated.prepareExecutableAssets(source);
  assert.equal(await readFile(target, 'utf8'), preparePkgInvocation(includeNestedPluginAssets(officialScript)));
  assert.equal(await readFile(join(repository, 'scripts/build-exe-for-python-sdk.ts'), 'utf8'), officialScript);
});

test('SEA 修复安排在官方 pnpm 恢复依赖之后的实际 pkg 调用前', () => {
  const updated = preparePkgInvocation(officialScript);
  assert.match(updated, /if \(!this\.cli\.dryRun\) \{\n      const assets = await import\(pathToFileURL/);
  assert.match(updated, /await assets\.prepareSeaFilesystem\(root\)\n    \}\n    await this\.runPnpm\(`pkg/);
  assert.equal(preparePkgInvocation(updated), updated);
  assert.throws(() => preparePkgInvocation('upstream changed'), /pkg 调用位置已变化/);
});

function seaProvider(script) {
  const definition = script.match(/^([ \t]*)var SEAProvider = (class extends MemoryProvider \{[\s\S]*?^\1\});/m);
  assert.ok(definition, '必须定位到实际 pkg SEAProvider');
  return runInNewContext(`(${definition[2]})`, {
    MemoryProvider, Buffer, COMPRESS_NONE: 0, MAX_SYMLINK_DEPTH: 40,
    sea: { getRawAsset: () => Buffer.from('document') },
    shared: { pickDecompressorSync: () => null },
    shared2: { pickDecompressorSync: () => null },
    perf: { start() {}, end() {}, count() {} },
    perf2: { start() {}, end() {}, count() {} },
    toManifestKey: value => value.replace(/\/+$/, '') || '/',
    _enoent: (syscall, path) => Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT', syscall, path }),
  }, { timeout: 1000 });
}

test('SEA 主线程与 Worker 都能解析清单文件，真实缺失和符号链接循环仍报错', async () => {
  const manifest = {
    directories: { '/': ['node'], '/node': ['detail.md'] },
    stats: { '/': { isDirectory: true }, '/node': { isDirectory: true }, '/node/detail.md': { isFile: true, size: 8 } },
    offsets: { '/node/detail.md': [0, 8] },
    symlinks: { '/node/alias.md': '/node/detail.md', '/node/loop-a': '/node/loop-b', '/node/loop-b': '/node/loop-a' },
  };
  const Original = seaProvider(originalBootstrap);
  assert.throws(() => new Original(manifest).realpathSync('/node/detail.md'), { code: 'ENOENT' });
  const patched = includeSeaAssetRealpath(originalBootstrap);
  const worker = patched.match(/^    module2\.exports = ("(?:[^"\\]|\\.)*");$/m);
  assert.ok(worker);
  for (const script of [patched, JSON.parse(worker[1])]) {
    const Provider = seaProvider(script);
    const provider = new Provider(manifest);
    assert.equal(provider.realpathSync('/node/detail.md'), '/node/detail.md');
    assert.equal(await provider.realpath('/node/detail.md'), '/node/detail.md');
    assert.equal(provider.realpathSync('/node/alias.md'), '/node/detail.md');
    assert.equal(provider.realpathSync('/node/'), '/node');
    assert.throws(() => provider.realpathSync('/node/missing.md'), { code: 'ENOENT', syscall: 'realpath' });
    await assert.rejects(provider.realpath('/node/missing.md'), { code: 'ENOENT' });
    assert.throws(() => provider.realpathSync('/node/loop-a'), { code: 'ELOOP' });
  }
  assert.equal(includeSeaAssetRealpath(patched), patched);
  assert.throws(() => includeSeaAssetRealpath('changed upstream bootstrap'), /Worker 引导代码已变化/);
});

test('替换构建副本中的 pkg 文件不会改写 pnpm 共享硬链接', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mubi-sea-assets-driver-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const driver = join(root, 'driver'), source = join(root, 'source');
  const stagedPackage = join(source, 'node_modules/@yao-pkg/pkg');
  await mkdir(driver);
  await mkdir(join(stagedPackage, 'lib-es5'), { recursive: true });
  await mkdir(join(stagedPackage, 'prelude'));
  await writeFile(join(source, 'package.json'), '{}');
  await writeFile(join(stagedPackage, 'package.json'), '{"main":"lib-es5/index.js"}');
  await writeFile(join(stagedPackage, 'lib-es5/index.js'), '');
  const shared = join(root, 'shared-bootstrap.js'), staged = join(stagedPackage, 'prelude/sea-bootstrap.bundle.js');
  await writeFile(shared, originalBootstrap);
  await link(shared, staged);
  await copyFile(join(here, 'prepare-executable-assets.mjs'), join(driver, 'prepare-executable-assets.mjs'));
  const isolated = await import(pathToFileURL(join(driver, 'prepare-executable-assets.mjs')).href);
  await isolated.prepareSeaFilesystem(source);
  assert.equal(await readFile(staged, 'utf8'), includeSeaFileUrlWorkers(includeSeaAssetRealpath(originalBootstrap)));
  assert.equal(await readFile(shared, 'utf8'), originalBootstrap);
});

function workerConstructor(script) {
  const definition = script.match(/^([ \t]*)workerThreads\.Worker = (function PatchedWorker\(filename, options\) \{[\s\S]*?^\1\});/m);
  assert.ok(definition, '必须定位到实际 pkg Worker 构造函数');
  return runInNewContext(`(${definition[2]})`, {
    require, path: require('node:path'), workerBootstrap: '/* SEA bootstrap */',
    insideSnapshot: value => value.startsWith('/snapshot/'),
    _fsForWorker: { readFileSync: path => `/* ${path} */` },
    OriginalWorker: class { constructor(filename, options) { this.filename = filename; this.options = options; } },
  }, { timeout: 1000 });
}

test('file URL 的内置 Worker 使用 SEA 引导并完整传递线程选项', () => {
  const url = new URL('file:///snapshot/node/plugin%20market/worker.cjs');
  const options = { workerData: { query: 'camera' }, transferList: [{}], name: 'market-index' };
  const Original = workerConstructor(originalBootstrap);
  assert.equal(new Original(url, options).filename, url, '旧构造函数会错误地将 snapshot URL 交给原生 Worker');
  const patched = includeSeaFileUrlWorkers(originalBootstrap);
  const Worker = workerConstructor(patched);
  const worker = new Worker(url, options);
  assert.match(worker.filename, /SEA bootstrap/);
  assert.match(worker.filename, /\/snapshot\/node\/plugin market\/worker\.cjs/);
  assert.equal(worker.options.eval, true);
  assert.equal(worker.options.workerData, options.workerData);
  assert.equal(worker.options.transferList, options.transferList);
  assert.equal(worker.options.name, options.name);
  assert.equal(options.eval, undefined, '调用方选项不能被就地修改');
  assert.equal(includeSeaFileUrlWorkers(patched), patched);
});

test('普通路径、外部 file URL、data URL 与非法 URL 参数保持原有处理', () => {
  const Worker = workerConstructor(includeSeaFileUrlWorkers(originalBootstrap));
  const options = { workerData: 'unchanged' };
  const nativeUrl = new URL('file:///tmp/user%20worker.cjs');
  const nativeFile = new Worker(nativeUrl, options);
  assert.equal(nativeFile.filename, nativeUrl);
  assert.equal(nativeFile.options, options);
  for (const value of ['/tmp/worker.cjs', new URL('data:text/javascript,console.log(1)'), new URL('https://example.com/worker.js')]) {
    const worker = new Worker(value, options);
    assert.equal(worker.filename, value);
    assert.equal(worker.options, options);
  }
  const evalUrl = new URL('file:///snapshot/node/worker.cjs');
  assert.equal(new Worker(evalUrl, { eval: true }).filename, evalUrl);
  assert.throws(() => new Worker(new URL('file:///snapshot/node/%2Fworker.cjs'), options), { code: 'ERR_INVALID_FILE_URL_PATH' });
  assert.throws(() => includeSeaFileUrlWorkers('upstream changed'), /Worker 构造函数已变化/);
});
