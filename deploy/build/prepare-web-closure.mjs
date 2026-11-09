import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

/**
 * 补齐编译副本的 Web 运行闭包，保证前端 dist 位于官方 SEA 资产规则覆盖的根依赖路径。
 * 此函数只接受打包器创建的独立副本，不能对开发工作区执行。
 */
export async function prepareWebClosure(source) {
  const path = join(source, 'python/sdk-runtime/package.json');
  const manifest = JSON.parse(await readFile(path, 'utf8'));
  for (const name of ['@deepseek-ai/dsh-web-frontend', '@deepseek-ai/dsh-host-directory-picker']) {
    manifest.dependencies[name] = 'workspace:*';
  }
  await writeFile(path, JSON.stringify(manifest, null, 2) + '\n');
  // 只新增已在同一锁中存在的 workspace 链接，不能让依赖解析顺带升级第三方包。
  const yaml = createRequire(join(source, 'package.json'))('js-yaml');
  const workspacePath = join(source, 'pnpm-workspace.yaml');
  const workspace = yaml.load(await readFile(workspacePath, 'utf8'));
  // 共享锁部署把 workspace 路径转换为绝对 file URL；只允许同一个已审核本地包执行脚本。
  const subprocess = pathToFileURL(await realpath(join(source, 'packages/subprocess/subprocess-local'))).href;
  workspace.allowBuilds[`@deepseek-ai/dsh-subprocess-local@${subprocess}`] = true;
  await writeFile(workspacePath, yaml.dump(workspace, { lineWidth: -1, noRefs: true }));
  const lockPath = join(source, 'pnpm-lock.yaml');
  const lock = yaml.load(await readFile(lockPath, 'utf8'));
  const dependencies = lock.importers['python/sdk-runtime'].dependencies;
  dependencies['@deepseek-ai/dsh-web-frontend'] = { specifier: 'workspace:*', version: 'link:../../apps/web' };
  dependencies['@deepseek-ai/dsh-host-directory-picker'] = { specifier: 'workspace:*', version: 'link:../../packages/host/directory-picker' };
  await writeFile(lockPath, yaml.dump(lock, { lineWidth: -1, noRefs: true }));
}
