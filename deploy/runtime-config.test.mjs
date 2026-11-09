import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolvePackagedRuntime } from './runtime-config.mjs';

function fixture(t) {
  const temporary = realpathSync(mkdtempSync(join(tmpdir(), 'harness-runtime-test-')));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const appDir = join(temporary, 'original');
  const runtime = join(appDir, 'runtime');
  mkdirSync(join(runtime, 'node/bin'), { recursive: true });
  mkdirSync(join(runtime, 'pnpm/bin'), { recursive: true });
  for (const file of ['harness', 'node/bin/node', 'pnpm/bin/pnpm.cjs']) {
    writeFileSync(join(runtime, file), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  const manifest = { formatVersion: 1, platform: 'darwin-arm64', executable: 'harness', node: 'node/bin/node', pnpm: 'pnpm/bin/pnpm.cjs' };
  const save = () => writeFileSync(join(runtime, 'manifest.json'), JSON.stringify(manifest));
  save();
  return { appDir, temporary, runtime, manifest, save };
}

test('运行包搬迁后从相对清单解析当前文件，不依赖开发机目录', (t) => {
  const f = fixture(t);
  const destination = join(f.temporary, 'relocated with spaces');
  renameSync(f.appDir, destination);
  const runtime = resolvePackagedRuntime(destination, 'darwin-arm64');
  assert.equal(runtime.executable, join(destination, 'runtime/harness'));
  assert.equal(runtime.nodeBin, join(destination, 'runtime/node/bin/node'));
  assert.equal(runtime.pnpmEntry, join(destination, 'runtime/pnpm/bin/pnpm.cjs'));
});

test('错误平台、损坏清单及不可执行主程序均停止启动', (t) => {
  const f = fixture(t);
  assert.throws(() => resolvePackagedRuntime(f.appDir, 'linux-x64'), /平台.*不一致/);
  chmodSync(join(f.runtime, 'harness'), 0o644);
  assert.throws(() => resolvePackagedRuntime(f.appDir, 'darwin-arm64'), /EACCES/);
  writeFileSync(join(f.runtime, 'manifest.json'), '{}');
  assert.throws(() => resolvePackagedRuntime(f.appDir, 'darwin-arm64'), /清单格式/);
  writeFileSync(join(f.runtime, 'manifest.json'), 'invalid JSON');
  assert.throws(() => resolvePackagedRuntime(f.appDir, 'darwin-arm64'), /无法读取编译运行包清单/);
});

test('路径及软链接不能引用运行包之外的程序', (t) => {
  const f = fixture(t);
  const outside = join(f.temporary, 'outside');
  writeFileSync(outside, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  for (const value of [outside, '../../outside']) {
    f.manifest.executable = value;
    f.save();
    assert.throws(() => resolvePackagedRuntime(f.appDir, 'darwin-arm64'), /路径无效|路径越界/);
  }
  symlinkSync(outside, join(f.runtime, 'external-link'));
  f.manifest.executable = 'external-link';
  f.save();
  assert.throws(() => resolvePackagedRuntime(f.appDir, 'darwin-arm64'), /路径越界/);
});

test('服务入口不填充数据目录，保存的外部 DSH_HOME 可在后续启动复用', () => {
  const env = { ...process.env };
  delete env.DSH_HOME;
  const script = fileURLToPath(new URL('./runtime-env.sh', import.meta.url));
  const result = spawnSync('/bin/bash', ['-euc', 'source "$1"; test -z "${DSH_HOME+x}"', 'test', script], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const explicit = spawnSync('/bin/bash', ['-euc', 'source "$1"; test "$DSH_HOME" = /opt/mubi-data', 'test', script], { env: { ...env, DSH_HOME: '/opt/mubi-data' }, encoding: 'utf8' });
  assert.equal(explicit.status, 0, explicit.stderr);
});

test('整个 runtime 目录不能通过软链接依赖包外文件', (t) => {
  const f = fixture(t);
  const outside = join(f.temporary, 'external-runtime');
  renameSync(f.runtime, outside);
  symlinkSync(outside, f.runtime);
  assert.throws(() => resolvePackagedRuntime(f.appDir, 'darwin-arm64'), error => error.cause?.message === '运行包路径越界。');
});
