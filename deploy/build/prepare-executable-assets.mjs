import { readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const FLAT_PLUGIN_IMAGES = 'node_modules/@deepseek-ai/dsh-*/**/*.{svg,png,jpg,jpeg,webp}';
const NESTED_PLUGIN_IMAGES = 'node_modules/**/@deepseek-ai/dsh-*/**/*.{svg,png,jpg,jpeg,webp}';

/** 为官方构建规则补齐嵌套插件图标；上游规则结构变化时停止构建，避免生成不完整运行包。 */
export function includeNestedPluginAssets(script) {
  const definitions = [...script.matchAll(/^const ASSET_GLOBS = \[([\s\S]*?)^\]/gm)];
  if (definitions.length !== 1) throw new Error('官方 ASSET_GLOBS 定义已变化，请重新核对插件资源打包规则');
  const [definition] = definitions[0];
  const original = `  '${FLAT_PLUGIN_IMAGES}',`;
  const nested = `  '${NESTED_PLUGIN_IMAGES}',`;
  if (definition.split(original).length !== 2) throw new Error('官方插件图标规则已变化，请重新核对插件资源打包规则');
  if (definition.includes(nested)) return script;
  // pnpm 把部分插件保留在 dsh/node_modules；原规则只覆盖顶层 dsh-*，无法匹配 dsh 本身。
  const updated = definition.replace(original, `${original}\n  // 编译副本补齐任意嵌套依赖中的插件图标，保留上游已有规则。\n${nested}`);
  return script.replace(definition, updated);
}

async function assertBuildSource(source) {
  const driver = await realpath(dirname(fileURLToPath(import.meta.url)));
  const expected = join(dirname(driver), 'source');
  if (await realpath(source) !== expected) throw new Error('插件资源规则只能应用于独立构建目录的 source 副本');
}

/** 仅修改与本 driver 同级的 source 独立副本，不接受开发仓库路径或外部链接。 */
export async function prepareExecutableAssets(source) {
  await assertBuildSource(source);
  const path = join(source, 'scripts/build-exe-for-python-sdk.ts');
  const script = await readFile(path, 'utf8');
  const updated = preparePkgInvocation(includeNestedPluginAssets(script));
  if (updated !== script) await writeFile(path, updated);
}

/** 在官方依赖恢复完成后、每次生成 SEA 前应用补丁，避免中途 pnpm 安装还原构建器。 */
export function preparePkgInvocation(script) {
  const anchor = '    await this.runPnpm(`pkg ${target.pkgSpec}`, [';
  if (script.split(anchor).length !== 2) throw new Error('官方 pkg 调用位置已变化，请重新核对虚拟文件修复时机');
  const marker = '    // Mubi：依赖恢复后再修补构建副本的 SEA 引导代码。';
  if (script.includes(marker)) return script;
  const preparation = [
    marker,
    '    if (!this.cli.dryRun) {',
    "      const assets = await import(pathToFileURL(join(root, '..', 'driver', 'prepare-executable-assets.mjs')).href)",
    '      await assets.prepareSeaFilesystem(root)',
    '    }',
  ].join('\n');
  return script.replace(anchor, `${preparation}\n${anchor}`);
}

function includeAssetRealpath(script) {
  const providers = [...script.matchAll(/^([ \t]*)var SEAProvider = class extends MemoryProvider \{/gm)];
  const methods = [...script.matchAll(/^([ \t]*)get fileCacheSize\(\) \{/gm)];
  if (providers.length !== 1 || methods.length !== 1) throw new Error('pkg SEAProvider 定义已变化，请重新核对虚拟文件 realpath 修复');
  const marker = '// Mubi: SEA files live in the manifest, not the MemoryProvider tree.';
  if (/^[ \t]*\/\/ Mubi: SEA files live in the manifest, not the MemoryProvider tree\.$/m.test(script)) return script;
  const [anchor, indent] = methods[0];
  const method = [
    `${indent}${marker}`,
    `${indent}realpathSync(filePath) {`,
    `${indent}  var p = this._resolveSymlink(toManifestKey(filePath));`,
    `${indent}  if (!Object.prototype.hasOwnProperty.call(this._manifest.stats, p)) throw _enoent('realpath', filePath);`,
    `${indent}  return p;`,
    `${indent}}`,
  ].join('\n');
  return script.replace(anchor, `${method}\n${anchor}`);
}

/**
 * 修补 pkg 已编译的主线程和 Worker 引导代码，保留 SEA 原有符号链接解析与不存在错误。
 * 普通文件未放入 MemoryProvider 树，必须像 stat/readFile 一样通过清单验证真实路径。
 */
export function includeSeaAssetRealpath(script) {
  const workerPattern = /(^\/\/ prelude\/_worker-bootstrap-string\.js\n[\s\S]*?^    module2\.exports = )('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")(;)/m;
  const worker = script.match(workerPattern);
  if (worker === null) throw new Error('pkg Worker 引导代码已变化，请重新核对虚拟文件 realpath 修复');
  // 匹配范围严格限定为一个字符串字面量，不能执行其中的 Worker 代码。
  const decoded = runInNewContext(worker[2], Object.create(null), { timeout: 1000 });
  const updatedWorker = includeAssetRealpath(decoded);
  const withWorker = script.replace(worker[0], `${worker[1]}${JSON.stringify(updatedWorker)}${worker[3]}`);
  return includeAssetRealpath(withWorker);
}

/** 让 file URL Worker 复用 pkg 的 snapshot 引导；外部文件和其它 URL 仍按原分支交给 Node。 */
export function includeSeaFileUrlWorkers(script) {
  const constructors = [...script.matchAll(/^([ \t]*)workerThreads\.Worker = function PatchedWorker\(filename, options\) \{/gm)];
  if (constructors.length !== 1) throw new Error('pkg Worker 构造函数已变化，请重新核对 file URL 修复');
  const marker = '// Mubi: Normalize file URL workers before the snapshot check.';
  if (/^[ \t]*\/\/ Mubi: Normalize file URL workers before the snapshot check\.$/m.test(script)) return script;
  const [anchor, indent] = constructors[0];
  // Node 不允许 eval:true 配合 URL；保留此输入交给原构造函数报告参数错误。
  const normalize = [
    `${indent}  ${marker}`,
    `${indent}  var workerUrl = require('node:url');`,
    `${indent}  if (filename instanceof workerUrl.URL && filename.protocol === 'file:' && !(options && options.eval)) {`,
    `${indent}    var filePath = workerUrl.fileURLToPath(filename);`,
    `${indent}    if (insideSnapshot(filePath)) filename = filePath;`,
    `${indent}  }`,
  ].join('\n');
  return script.replace(anchor, `${anchor}\n${normalize}`);
}

/** 安装依赖后仅替换构建副本的 pkg 引导文件；原子重命名避免改写 pnpm store 的共享硬链接。 */
export async function prepareSeaFilesystem(source) {
  await assertBuildSource(source);
  const require = createRequire(join(source, 'package.json'));
  const pkgRoot = dirname(dirname(require.resolve('@yao-pkg/pkg')));
  if (!pkgRoot.startsWith((await realpath(source)) + sep)) throw new Error('pkg 依赖不属于独立构建副本');
  const path = join(pkgRoot, 'prelude/sea-bootstrap.bundle.js');
  const original = await readFile(path, 'utf8');
  const updated = includeSeaFileUrlWorkers(includeSeaAssetRealpath(original));
  if (updated === original) return;
  const temporary = `${path}.mubi-${process.pid}`;
  await writeFile(temporary, updated, { flag: 'wx' });
  await rename(temporary, path);
}
