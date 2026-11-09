import { strict as assert } from 'node:assert';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { prepareWebClosure } from './prepare-web-closure.mjs';

test('保留锁定版本并只允许构建副本中已审核的本地 subprocess 脚本', async () => {
  const source = await mkdtemp(join(tmpdir(), 'mubi-web-closure-'));
  try {
    await mkdir(join(source, 'python/sdk-runtime'), { recursive: true });
    await mkdir(join(source, 'packages/subprocess/subprocess-local'), { recursive: true });
    await mkdir(join(source, 'node_modules'), { recursive: true });
    const require = createRequire(import.meta.url);
    await symlink(dirname(require.resolve('js-yaml/package.json')), join(source, 'node_modules/js-yaml'), 'dir');
    await writeFile(join(source, 'package.json'), '{}');
    await writeFile(join(source, 'python/sdk-runtime/package.json'), JSON.stringify({ dependencies: {} }));
    await writeFile(join(source, 'pnpm-workspace.yaml'), "allowBuilds:\n  'other-package': false\n");
    await writeFile(join(source, 'pnpm-lock.yaml'), JSON.stringify({ importers: { 'python/sdk-runtime': { dependencies: {} } }, packages: { 'tslib@2.8.1': { resolution: { integrity: 'locked' } } } }));
    await prepareWebClosure(source);
    const yaml = require('js-yaml');
    const workspace = yaml.load(await readFile(join(source, 'pnpm-workspace.yaml'), 'utf8'));
    const lock = yaml.load(await readFile(join(source, 'pnpm-lock.yaml'), 'utf8'));
    const local = pathToFileURL(await realpath(join(source, 'packages/subprocess/subprocess-local'))).href;
    assert.equal(workspace.allowBuilds[`@deepseek-ai/dsh-subprocess-local@${local}`], true);
    assert.equal(workspace.allowBuilds['other-package'], false);
    assert.equal(lock.packages['tslib@2.8.1'].resolution.integrity, 'locked');
    assert.equal(lock.importers['python/sdk-runtime'].dependencies['@deepseek-ai/dsh-web-frontend'].version, 'link:../../apps/web');
  } finally {
    await rm(source, { recursive: true, force: true });
  }
});
