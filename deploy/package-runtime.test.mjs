import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DEPLOY_FILES, includeSource, parseOptions, snapshotSource, validatePackageTree } from './package-runtime.mjs';

test('两个平台显式选择，拒绝未支持平台和隐式目标', () => {
  for (const target of ['darwin-arm64', 'linux-x64']) assert.equal(parseOptions(['--target', target]).target, target);
  assert.throws(() => parseOptions([]), /必须指定/);
  assert.throws(() => parseOptions(['--target', 'linux-arm64']), /必须指定/);
});

test('构建输入与部署白名单排除运行数据、密钥、本地预设和插件源码', () => {
  for (const path of ['deploy/data/a.json', 'data/a.json', 'deploy/presets/mubi-agent.patch.yml', '.env', 'apps/cli/.env.local', '.npmrc', '.netrc', '.git-credentials', '.ssh/config', 'secrets.json', 'id.key', 'node_modules/a/index.js', '../secret', 'dist-exe/runtime']) assert.equal(includeSource(path), false, path);
  for (const path of ['apps/cli/src/bin.ts', 'packages/storage/data/src/index.ts', '.env.example', 'pnpm-lock.yaml']) assert.equal(includeSource(path), true, path);
  assert.ok(!DEPLOY_FILES.some(path => /preset|skill|prepare-config|dev\.sh/.test(path)));
});

test('源码副本保留当前未提交文件，排除秘密并拒绝外部链接', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mubi-package-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source'), dest = join(root, 'copy');
  await mkdir(source);
  await writeFile(join(source, 'entry.mjs'), 'export const version = "modified";');
  await writeFile(join(source, '.env'), 'PRIVATE=not-shipped');
  await snapshotSource(source, dest, ['entry.mjs', '.env', 'deleted.mjs']);
  assert.match(await readFile(join(dest, 'entry.mjs'), 'utf8'), /modified/);
  await assert.rejects(readFile(join(dest, '.env')), { code: 'ENOENT' });
  await symlink('../outside', join(source, 'escaped'));
  await assert.rejects(snapshotSource(source, join(root, 'second'), ['escaped']), /范围之外/);
});

test('运行包接受内部 Node 链接并拒绝开发机绝对路径', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mubi-package-links-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bundle = join(root, 'bundle');
  await mkdir(join(bundle, 'bin'), { recursive: true });
  await writeFile(join(bundle, 'node'), 'runtime');
  await symlink('../node', join(bundle, 'bin/node'));
  await validatePackageTree(bundle);
  await writeFile(join(root, 'outside'), 'external');
  await symlink(join(root, 'outside'), join(bundle, 'external'));
  await assert.rejects(validatePackageTree(bundle), /链接越界/);
});
