import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { deriveLaunchToken, patchBrowserAuth, prepareBrowserAuth } from './prepare-browser-auth.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const repository = resolve(here, '../..');
const original = await readFile(join(repository, 'packages/host/authentication-token/src/browser-auth.ts'), 'utf8');
const originalDocumentation = await readFile(join(repository, 'packages/host/authentication-token/README.md'), 'utf8');

test('same persistent credential derives the same token and rotated credentials derive a different token', () => {
  const first = Buffer.alloc(32, 1);
  const rotated = Buffer.alloc(32, 2);
  const token = deriveLaunchToken(first);
  assert.match(token, /^[A-Za-z0-9_-]{43}$/u);
  assert.equal(deriveLaunchToken(Buffer.from(first)), token);
  assert.notEqual(deriveLaunchToken(rotated), token);
  assert.throws(() => deriveLaunchToken(Buffer.alloc(31)), /32 字节/u);
});

test('patches only the launch token source, remains idempotent, and rejects upstream drift', () => {
  const patched = patchBrowserAuth(original);
  assert.match(patched, /processLaunchToken\(processOwner, secret\)/u);
  assert.match(patched, /processLaunchToken\(owner: object, secret: Buffer\)/u);
  assert.match(patched, /createHmac\('sha256', secret\)\.update\('mubi-harness-browser-launch-token-v1'\)/u);
  assert.equal(patchBrowserAuth(patched), patched);
  assert.throws(() => patchBrowserAuth('updated upstream authentication'), /官方浏览器令牌实现已变化/u);
  assert.throws(() => patchBrowserAuth(patched.replace('secret: Buffer', 'secret: string')), /补丁与预期不符/u);
});

test('only updates the driver-owned source copy', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mubi-browser-auth-driver-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const driver = join(root, 'driver');
  const source = join(root, 'source');
  const target = join(source, 'packages/host/authentication-token/src/browser-auth.ts');
  const documentation = join(source, 'packages/host/authentication-token/README.md');
  await mkdir(driver);
  await mkdir(join(source, 'packages/host/authentication-token/src'), { recursive: true });
  await mkdir(join(source, 'packages/host/authentication-token'), { recursive: true });
  await copyFile(join(here, 'prepare-browser-auth.mjs'), join(driver, 'prepare-browser-auth.mjs'));
  await writeFile(target, original);
  await writeFile(documentation, originalDocumentation);
  const isolated = await import(pathToFileURL(join(driver, 'prepare-browser-auth.mjs')).href);
  await assert.rejects(isolated.prepareBrowserAuth(repository), /独立构建目录/u);
  await isolated.prepareBrowserAuth(source);
  const patched = await readFile(target, 'utf8');
  assert.equal(patched, patchBrowserAuth(original));
  await isolated.prepareBrowserAuth(source);
  assert.equal(await readFile(target, 'utf8'), patched);
  assert.match(await readFile(documentation, 'utf8'), /derived from the persistent browser-session credential/u);
  assert.equal(await readFile(join(repository, 'packages/host/authentication-token/src/browser-auth.ts'), 'utf8'), original);
  assert.equal(await readFile(join(repository, 'packages/host/authentication-token/README.md'), 'utf8'), originalDocumentation);
});

test('rejects an authentication source symlink that escapes the build copy', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mubi-browser-auth-link-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const driver = join(root, 'driver');
  const source = join(root, 'source');
  const sourceDir = join(source, 'packages/host/authentication-token/src');
  await mkdir(driver);
  await mkdir(sourceDir, { recursive: true });
  await mkdir(join(source, 'packages/host/authentication-token'), { recursive: true });
  const outside = join(root, 'external-browser-auth.ts');
  await writeFile(outside, original);
  await symlink(outside, join(sourceDir, 'browser-auth.ts'));
  await writeFile(join(source, 'packages/host/authentication-token/README.md'), originalDocumentation);
  await copyFile(join(here, 'prepare-browser-auth.mjs'), join(driver, 'prepare-browser-auth.mjs'));
  const isolated = await import(pathToFileURL(join(driver, 'prepare-browser-auth.mjs')).href);
  await assert.rejects(isolated.prepareBrowserAuth(source), /符号链接越出/u);
  assert.equal(await readFile(outside, 'utf8'), original);
});
