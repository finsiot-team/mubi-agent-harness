/** 编译运行包的入口校验；损坏或平台不匹配时停止，不转用源码或系统运行时。 */
import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 校验当前平台的编译包并解析其可执行文件，所有入口必须留在运行包内。
 * @param {string} appDir 解压后的运行包根目录。
 * @param {string} platform 当前 Node 的系统和架构；测试可指定目标。
 * @returns {{executable: string, nodeBin: string, pnpmEntry: string, platform: string}} 已校验的绝对入口。
 */
export function resolvePackagedRuntime(appDir, platform = `${process.platform}-${process.arch}`) {
  const root = realpathSync(appDir);
  const runtimeDir = join(root, 'runtime');
  const requireInside = (file, parent) => {
    const resolved = realpathSync(file);
    const within = relative(parent, resolved);
    if (within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within)) throw new Error('运行包路径越界。');
    return resolved;
  };
  let manifest;
  try {
    const realRuntime = requireInside(runtimeDir, root);
    manifest = JSON.parse(readFileSync(requireInside(join(runtimeDir, 'manifest.json'), realRuntime), 'utf8'));
  }
  catch (cause) { throw new Error('缺少或无法读取编译运行包清单。服务器请先解压 deploy/package.sh 生成的包；本地开发使用 deploy/dev.sh。', { cause }); }
  if (manifest.formatVersion !== 1 || !['darwin-arm64', 'linux-x64'].includes(manifest.platform)) {
    throw new Error('运行包清单格式或平台无效，请重新打包。');
  }
  if (manifest.platform !== platform) throw new Error(`运行包平台 ${manifest.platform} 与当前系统 ${platform} 不一致，请上传匹配的包。`);
  const resolveEntry = (value, name, executable) => {
    if (typeof value !== 'string' || !value || isAbsolute(value) || /[\x00-\x1f\x7f]/u.test(value)) throw new Error(`运行包 ${name} 路径无效。`);
    const entry = requireInside(resolve(runtimeDir, value), realpathSync(runtimeDir));
    if (!statSync(entry).isFile()) throw new Error(`运行包 ${name} 不是文件。`);
    accessSync(entry, executable ? constants.X_OK : constants.R_OK);
    return entry;
  };
  return {
    executable: resolveEntry(manifest.executable, 'executable', true),
    nodeBin: resolveEntry(manifest.node, 'node', true),
    pnpmEntry: resolveEntry(manifest.pnpm, 'pnpm', false),
    platform: manifest.platform,
    mubiVersion: typeof manifest.mubiVersion === 'string' && manifest.mubiVersion.trim()
      ? manifest.mubiVersion.trim()
      : (typeof manifest.harnessVersion === 'string' ? manifest.harnessVersion.trim() : ''),
    harnessVersion: typeof manifest.harnessVersion === 'string' ? manifest.harnessVersion.trim() : '',
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.stdout.write(`${resolvePackagedRuntime(process.argv[2]).executable}\n`); }
  catch (error) { console.error(`Harness 运行包：${error.message}`); process.exitCode = 1; }
}
