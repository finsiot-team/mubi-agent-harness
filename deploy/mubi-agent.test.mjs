import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import {
  buildAgentSignatureHeaders,
  canonicalizeAgentPath,
  compareMubiVersions,
} from './server-client.mjs';
import { applyUpdate, readUpdateState } from './updater.mjs';
import { runMubiAgentCli } from './mubi-agent.mjs';
import { collectInstalledPlugins } from './heartbeat.mjs';

async function createFakeInstalledApp(root, version = '0.2.3-mubi.1', platform = 'darwin-arm64') {
  await mkdir(join(root, 'runtime', 'node', 'bin'), { recursive: true });
  await mkdir(join(root, 'bin'), { recursive: true });
  await mkdir(join(root, 'deploy', 'data'), { recursive: true });
  await mkdir(join(root, 'deploy', '.service'), { recursive: true });
  await writeFile(
    join(root, 'runtime', 'manifest.json'),
    JSON.stringify({
      formatVersion: 1,
      platform,
      mubiVersion: version,
      harnessVersion: '0.2.3-alpha.3',
      executable: 'deepseek-harness-sdk-runtime-macos-arm64',
      node: 'node/bin/node',
      pnpm: 'pnpm/bin/pnpm.cjs',
    }),
  );
  await writeFile(join(root, 'runtime', 'marker.txt'), `runtime-${version}`);
  await writeFile(join(root, 'bin', 'node'), `node-${version}`);
  await writeFile(join(root, 'deploy', 'start.sh'), `#!/bin/bash\n# ${version}\n`);
  await writeFile(join(root, 'deploy', 'data', 'user.db'), 'keep-user-data');
  await writeFile(join(root, 'deploy', '.env'), 'SECRET_ENV=keep-me\n');
  await writeFile(
    join(root, 'deploy', '.agent-node.json'),
    JSON.stringify({
      serverUrl: 'https://server.test',
      nodeId: 'A26112901',
      nodeSecret: '0123456789abcdef0123456789abcdef',
      platform,
    }),
    { mode: 0o600 },
  );
}

describe('server-client 签名与版本比较', () => {
  test('canonicalizeAgentPath 按 key 排序查询参数且生成稳定签名头', () => {
    assert.equal(
      canonicalizeAgentPath('/api/agent-client/updates/latest?z=1&platform=darwin-arm64'),
      '/api/agent-client/updates/latest?platform=darwin-arm64&z=1',
    );
    const headers = buildAgentSignatureHeaders({
      nodeId: 'A26112901',
      nodeSecret: 'secret-key',
      method: 'GET',
      pathWithQuery: '/api/agent-client/updates/latest?platform=darwin-arm64',
      timestamp: '1700000000',
      nonce: 'abc123',
    });
    assert.equal(headers['X-Agent-Node-Id'], 'A26112901');
    assert.equal(headers['X-Agent-Timestamp'], '1700000000');
    assert.equal(headers['X-Agent-Nonce'], 'abc123');
    assert.match(headers['X-Agent-Signature'], /^[a-f0-9]{64}$/);
  });

  test('compareMubiVersions 正确排序 mubi 后缀版本', () => {
    assert.ok(compareMubiVersions('v0.2.3-mubi.2', 'v0.2.3-mubi.1') > 0);
    assert.ok(compareMubiVersions('v0.2.3-mubi.10', 'v0.2.3-mubi.2') > 0);
    assert.ok(compareMubiVersions('v0.2.3-mubi.1', 'v0.2.3') > 0);
    assert.ok(compareMubiVersions('v0.2.4', 'v0.2.3-mubi.9') > 0);
    assert.equal(compareMubiVersions('0.2.3-mubi.1', 'v0.2.3-mubi.1'), 0);
  });
});

describe('updater 事务更新与自动回滚', () => {
  test('下载校验通过后原位替换并严格保留 data/.env/.agent-node.json', async () => {
    const appDir = await mkdtemp(join(tmpdir(), 'mubi-updater-ok-'));
    try {
      await createFakeInstalledApp(appDir, '0.2.3-mubi.1', 'darwin-arm64');
      const archiveBytes = Buffer.from('fake-tarball-content-v2');
      const archiveSha = createHash('sha256').update(archiveBytes).digest('hex');
      const reported = [];
      let restarted = 0;

      const fetchImpl = async (url) => {
        if (url.includes('/updates/latest')) {
          return new Response(JSON.stringify({
            success: true,
            data: {
              hasRelease: true,
              version: 'v0.2.3-mubi.2',
              description: '修复问题',
              sha256: archiveSha,
              downloadPath: '/api/agent-client/updates/packages/v0.2.3-mubi.2/download?platform=darwin-arm64',
            },
          }), { status: 200 });
        }
        if (url.includes('/download')) {
          return new Response(archiveBytes, {
            status: 200,
            headers: { 'content-length': String(archiveBytes.length) },
          });
        }
        if (url.includes('/updates/status')) {
          reported.push(url);
          return new Response(JSON.stringify({ success: true, data: {} }), { status: 200 });
        }
        throw new Error(`unexpected url: ${url}`);
      };

      const extractArchive = async (_archivePath, destDir) => {
        const pkgRoot = join(destDir, 'mubi-agent-harness-0.2.3-mubi.2-darwin-arm64');
        await mkdir(join(pkgRoot, 'runtime', 'node', 'bin'), { recursive: true });
        await mkdir(join(pkgRoot, 'bin'), { recursive: true });
        await mkdir(join(pkgRoot, 'deploy'), { recursive: true });
        await writeFile(
          join(pkgRoot, 'runtime', 'manifest.json'),
          JSON.stringify({
            formatVersion: 1,
            platform: 'darwin-arm64',
            mubiVersion: '0.2.3-mubi.2',
            harnessVersion: '0.2.3-alpha.3',
            executable: 'deepseek-harness-sdk-runtime-macos-arm64',
            node: 'node/bin/node',
            pnpm: 'pnpm/bin/pnpm.cjs',
          }),
        );
        await writeFile(join(pkgRoot, 'runtime', 'marker.txt'), 'runtime-0.2.3-mubi.2');
        await writeFile(join(pkgRoot, 'bin', 'node'), 'node-0.2.3-mubi.2');
        await writeFile(join(pkgRoot, 'deploy', 'start.sh'), '#!/bin/bash\n# 0.2.3-mubi.2\n');
      };

      const result = await applyUpdate(appDir, {
        source: 'cli',
        fetchImpl,
        extractArchive,
        restartService: async () => { restarted += 1; },
        waitForHealth: async () => {},
        log: () => {},
      });

      assert.equal(result.updated, true);
      assert.equal(result.toVersion, 'v0.2.3-mubi.2');
      assert.equal(restarted, 1);
      assert.equal(await readFile(join(appDir, 'runtime', 'marker.txt'), 'utf8'), 'runtime-0.2.3-mubi.2');
      assert.equal(await readFile(join(appDir, 'deploy', 'data', 'user.db'), 'utf8'), 'keep-user-data');
      assert.equal(await readFile(join(appDir, 'deploy', '.env'), 'utf8'), 'SECRET_ENV=keep-me\n');
      assert.ok(reported.length >= 2);
      const state = await readUpdateState(appDir);
      assert.equal(state.state, 'succeeded');
    } finally {
      await rm(appDir, { recursive: true, force: true });
    }
  });

  test('SHA-256 不匹配时拒绝替换且保留原版本', async () => {
    const appDir = await mkdtemp(join(tmpdir(), 'mubi-updater-sha-'));
    try {
      await createFakeInstalledApp(appDir, '0.2.3-mubi.1', 'darwin-arm64');
      const fetchImpl = async (url) => {
        if (url.includes('/updates/latest')) {
          return new Response(JSON.stringify({
            success: true,
            data: {
              hasRelease: true,
              version: 'v0.2.3-mubi.2',
              sha256: '0'.repeat(64),
              downloadPath: '/api/agent-client/updates/packages/v0.2.3-mubi.2/download?platform=darwin-arm64',
            },
          }), { status: 200 });
        }
        if (url.includes('/download')) {
          return new Response(Buffer.from('tampered-bytes'), { status: 200 });
        }
        return new Response(JSON.stringify({ success: true, data: {} }), { status: 200 });
      };

      await assert.rejects(
        () => applyUpdate(appDir, { fetchImpl, log: () => {} }),
        /SHA-256 校验失败/,
      );
      assert.equal(await readFile(join(appDir, 'runtime', 'marker.txt'), 'utf8'), 'runtime-0.2.3-mubi.1');
    } finally {
      await rm(appDir, { recursive: true, force: true });
    }
  });

  test('新版本健康检查失败时自动回滚至旧版本', async () => {
    const appDir = await mkdtemp(join(tmpdir(), 'mubi-updater-rb-'));
    try {
      await createFakeInstalledApp(appDir, '0.2.3-mubi.1', 'darwin-arm64');
      const archiveBytes = Buffer.from('fake-tarball-v2-broken');
      const archiveSha = createHash('sha256').update(archiveBytes).digest('hex');
      let restarts = 0;

      const fetchImpl = async (url) => {
        if (url.includes('/updates/latest')) {
          return new Response(JSON.stringify({
            success: true,
            data: {
              hasRelease: true,
              version: 'v0.2.3-mubi.2',
              sha256: archiveSha,
              downloadPath: '/api/agent-client/updates/packages/v0.2.3-mubi.2/download?platform=darwin-arm64',
            },
          }), { status: 200 });
        }
        if (url.includes('/download')) {
          return new Response(archiveBytes, { status: 200 });
        }
        return new Response(JSON.stringify({ success: true, data: {} }), { status: 200 });
      };

      const extractArchive = async (_archivePath, destDir) => {
        const pkgRoot = join(destDir, 'mubi-agent-harness-0.2.3-mubi.2-darwin-arm64');
        await mkdir(join(pkgRoot, 'runtime', 'node', 'bin'), { recursive: true });
        await mkdir(join(pkgRoot, 'bin'), { recursive: true });
        await mkdir(join(pkgRoot, 'deploy'), { recursive: true });
        await writeFile(
          join(pkgRoot, 'runtime', 'manifest.json'),
          JSON.stringify({
            formatVersion: 1,
            platform: 'darwin-arm64',
            mubiVersion: '0.2.3-mubi.2',
            harnessVersion: '0.2.3-alpha.3',
            executable: 'deepseek-harness-sdk-runtime-macos-arm64',
            node: 'node/bin/node',
            pnpm: 'pnpm/bin/pnpm.cjs',
          }),
        );
        await writeFile(join(pkgRoot, 'runtime', 'marker.txt'), 'runtime-0.2.3-mubi.2');
        await writeFile(join(pkgRoot, 'bin', 'node'), 'node-0.2.3-mubi.2');
        await writeFile(join(pkgRoot, 'deploy', 'start.sh'), '#!/bin/bash\n# 0.2.3-mubi.2\n');
      };

      await assert.rejects(
        () => applyUpdate(appDir, {
          fetchImpl,
          extractArchive,
          restartService: async () => { restarts += 1; },
          waitForHealth: async () => { throw new Error('端口未就绪'); },
          log: () => {},
        }),
        /已自动回滚至 v0\.2\.3-mubi\.1/,
      );

      assert.equal(restarts, 2);
      assert.equal(await readFile(join(appDir, 'runtime', 'marker.txt'), 'utf8'), 'runtime-0.2.3-mubi.1');
      assert.equal(await readFile(join(appDir, 'deploy', 'data', 'user.db'), 'utf8'), 'keep-user-data');
      const state = await readUpdateState(appDir);
      assert.equal(state.state, 'failed');
    } finally {
      await rm(appDir, { recursive: true, force: true });
    }
  });
});

describe('mubi-agent CLI 8 个子命令', () => {
  test('支持 help / version / info / status / start / stop / restart / update', async () => {
    const appDir = await mkdtemp(join(tmpdir(), 'mubi-cli-'));
    try {
      await createFakeInstalledApp(appDir, '0.2.3-mubi.1', 'darwin-arm64');
      const serviceCalls = [];
      const outputs = [];
      const opts = {
        appDir,
        runService: async (args) => { serviceCalls.push(args); return 0; },
        checkUpdate: async () => ({
          currentVersion: 'v0.2.3-mubi.1',
          latestVersion: 'v0.2.3-mubi.2',
          hasRelease: true,
          hasUpdate: true,
          forceUpdate: false,
          releaseNotes: '新增在线更新',
          platform: 'darwin-arm64',
        }),
        performUpdate: async () => ({ updated: true, upToDate: false, toVersion: 'v0.2.3-mubi.2' }),
        stdout: (line) => outputs.push(line),
        stderr: (line) => outputs.push(line),
      };

      assert.equal(await runMubiAgentCli(['help'], opts), 0);
      assert.equal(await runMubiAgentCli(['version'], opts), 0);
      assert.equal(await runMubiAgentCli(['info'], opts), 0);
      assert.equal(await runMubiAgentCli(['status'], opts), 0);
      assert.equal(await runMubiAgentCli(['start'], opts), 0);
      assert.equal(await runMubiAgentCli(['stop'], opts), 0);
      assert.equal(await runMubiAgentCli(['restart'], opts), 0);
      assert.equal(await runMubiAgentCli(['update', '--check'], opts), 0);
      assert.equal(await runMubiAgentCli(['update'], opts), 0);
      assert.equal(await runMubiAgentCli(['unknown-cmd'], opts), 1);

      const joined = outputs.join('\n');
      assert.match(joined, /v0\.2\.3-mubi\.1/);
      assert.match(joined, /A26112901/);
      assert.doesNotMatch(joined, /0123456789abcdef0123456789abcdef/); // 绝不打印明文密钥
      assert.deepEqual(serviceCalls, [
        ['status'],
        ['start', '--auto-host', '--port', '13080'],
        ['stop'],
        ['restart'],
      ]);
    } finally {
      await rm(appDir, { recursive: true, force: true });
    }
  });

  test('set-secret 先验签再原子更新，验签失败保留旧密钥', async () => {
    const appDir = await mkdtemp(join(tmpdir(), 'mubi-cli-secret-'));
    try {
      await createFakeInstalledApp(appDir, '0.2.3-mubi.1', 'darwin-arm64');
      const outputs = [];
      // 验签失败时拒绝覆盖本地配置
      await assert.rejects(
        () => runMubiAgentCli(['set-secret', 'wrong-secret'], {
          appDir,
          verifySecret: async () => { throw new Error('Agent 请求签名无效'); },
          stdout: (line) => outputs.push(line),
          stderr: (line) => outputs.push(line),
        }),
        /Agent 请求签名无效/,
      );
      const unchanged = JSON.parse(await readFile(join(appDir, 'deploy', '.agent-node.json'), 'utf8'));
      assert.equal(unchanged.nodeSecret, '0123456789abcdef0123456789abcdef');

      // 验签通过后原子更新为新密钥，保留 serverUrl 与 nodeId
      let verifiedConfig = null;
      const exitCode = await runMubiAgentCli(['set-secret', 'fedcba9876543210fedcba9876543210'], {
        appDir,
        verifySecret: async (cfg) => { verifiedConfig = cfg; return {}; },
        stdout: (line) => outputs.push(line),
        stderr: (line) => outputs.push(line),
      });
      assert.equal(exitCode, 0);
      assert.equal(verifiedConfig.nodeSecret, 'fedcba9876543210fedcba9876543210');
      const updated = JSON.parse(await readFile(join(appDir, 'deploy', '.agent-node.json'), 'utf8'));
      assert.equal(updated.nodeSecret, 'fedcba9876543210fedcba9876543210');
      assert.equal(updated.nodeId, 'A26112901');
      assert.equal(updated.serverUrl, 'https://server.test');
    } finally {
      await rm(appDir, { recursive: true, force: true });
    }
  });

  test('collectInstalledPlugins 从 profiles/*/package.json 与 node_modules 采集真实已安装插件版本', async () => {
    const appDir = await mkdtemp(join(tmpdir(), 'mubi-inv-'));
    try {
      const profileDir = join(appDir, 'deploy', 'data', 'profiles', 'web');
      await mkdir(join(profileDir, 'node_modules', '@mubi-agent-plugins', 'edge-memory-mcp'), { recursive: true });
      await writeFile(
        join(profileDir, 'package.json'),
        JSON.stringify({
          dependencies: {
            '@mubi-agent-plugins/edge-memory-mcp': '^0.1.0',
            '@mubi-agent-plugins/todo': '0.1.1',
          },
        }),
      );
      await writeFile(
        join(profileDir, 'node_modules', '@mubi-agent-plugins', 'edge-memory-mcp', 'package.json'),
        JSON.stringify({ name: '@mubi-agent-plugins/edge-memory-mcp', version: '0.1.3' }),
      );
      const plugins = await collectInstalledPlugins(appDir, join(appDir, 'deploy', 'data'));
      assert.deepEqual(plugins, [
        { packageName: '@mubi-agent-plugins/edge-memory-mcp', version: '0.1.3' },
        { packageName: '@mubi-agent-plugins/todo', version: '0.1.1' },
      ]);
    } finally {
      await rm(appDir, { recursive: true, force: true });
    }
  });
});
