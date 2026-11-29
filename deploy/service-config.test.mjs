import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deploymentMarker, renderLaunchdPlist, renderSystemdUnit, resolveServiceWebArgs, validateWebArgs } from './service-config.mjs';

function config(overrides = {}) {
  return {
    deployDir: '/opt/mubi/deploy', appDir: '/opt/mubi', dataDir: '/opt/mubi/deploy/data',
    nodeBin: '/opt/mubi/runtime/node/bin/node',
    username: 'mubi', uid: 501, gid: 20, userHome: '/home/mubi', path: '/usr/local/bin:/usr/bin:/bin',
    webArgs: ['--host', '127.0.0.1', '--port', '13080'], host: '127.0.0.1', port: 13080,
    ...overrides,
  };
}

test('首次服务器启动自动识别地址，默认端口 13080，并可显式覆盖端口', async () => {
  const detect = async () => ({ host: '192.168.10.20', interfaceName: 'eth0' });
  const defaults = await resolveServiceWebArgs([], undefined, detect);
  assert.equal(defaults.host, '192.168.10.20');
  assert.equal(defaults.port, 13080);
  assert.equal(defaults.detectedInterface, 'eth0');
  const explicit = await resolveServiceWebArgs(['--port', '14080'], undefined, detect);
  assert.equal(explicit.host, '192.168.10.20');
  assert.equal(explicit.port, 14080);
  // 保存结果只能包含具体 IP，生成的系统服务不依赖交互 shell 重新选址。
  assert.deepEqual(validateWebArgs(defaults.args), { args: defaults.args, host: defaults.host, port: defaults.port });
});

test('显式 host 和无参数重启都不重新检测网卡', async () => {
  const unexpected = async () => { throw new Error('不应检测网卡'); };
  const explicit = await resolveServiceWebArgs(['--host', '127.0.0.1'], undefined, unexpected);
  assert.equal(explicit.host, '127.0.0.1');
  assert.equal(explicit.port, 13080);
  const saved = ['--host', '192.168.10.30', '--port', '14080', '--trusted-host', 'harness.example'];
  assert.deepEqual(await resolveServiceWebArgs([], saved, unexpected), validateWebArgs(saved));
  await assert.rejects(resolveServiceWebArgs([], [], unexpected), /同时指定/);
});

test('动态选址保留策略而非当前IP，服务定义调用监督器并保留Web参数', async () => {
  const unexpected = async () => { throw new Error('持久动态配置不应提前选址'); };
  const saved = ['--auto-host', '--port', '13080', '--trusted-host', 'agent.local'];
  const parsed = await resolveServiceWebArgs(saved, undefined, unexpected);
  assert.equal(parsed.host, undefined);
  assert.deepEqual(await resolveServiceWebArgs([], parsed.args, unexpected), parsed);
  const dynamic = config({ host: undefined, webArgs: parsed.args });
  for (const render of [renderLaunchdPlist, renderSystemdUnit]) {
    const definition = render(dynamic);
    assert.match(definition, /service-dynamic-host\.mjs/u);
    assert.match(definition, /agent\.local/u);
    assert.doesNotMatch(definition, /--auto-host|--host/u);
  }
  assert.throws(() => validateWebArgs([...saved, '--host', '127.0.0.1']), /不能与 --host/u);
});

test('再次指定参数重新识别网卡，保留 patch 及可信主机的参数顺序', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'harness-auto-host-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const patch = join(root, 'patch.yml');
  writeFileSync(patch, '{}\n');
  const input = Object.freeze(['--patch', patch, '--port', '14080', '--trusted-host', 'harness.example', 'second.example']);
  const result = await resolveServiceWebArgs(input, ['--host', '192.168.10.30', '--port', '13080'], async () => ({ host: '10.0.0.8', interfaceName: 'en0' }));
  assert.equal(result.host, '10.0.0.8');
  assert.equal(result.port, 14080);
  assert.deepEqual(result.args, [...input, '--host', '10.0.0.8']);
});

test('无效参数先报错，网卡检测失败不会伪造监听地址', async () => {
  let calls = 0;
  const unavailable = async () => { calls += 1; throw new Error('没有默认路由'); };
  for (const input of [['--port'], ['--host'], ['--unknown'], ['--port', '0']]) {
    await assert.rejects(resolveServiceWebArgs(input, undefined, unavailable), /缺少参数值|不支持|固定端口/);
  }
  assert.equal(calls, 0);
  await assert.rejects(resolveServiceWebArgs(['--port', '13080'], undefined, unavailable), /没有默认路由/);
  assert.equal(calls, 1);
});

test('后台参数保留重复可信主机、代理入口和 patch 顺序', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'harness-service-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const patch = join(root, 'agent patch.yml');
  writeFileSync(patch, '{}\n');
  const args = ['--patch', patch, '--host', '::1', '--port', '13080', '--public-url', 'https://agent.example/ui/', '--trusted-host', 'agent.example', 'other.example:443', '--trusted-host', 'internal.example', '--no-open'];
  assert.deepEqual(validateWebArgs(args), { args, host: '::1', port: 13080 });
  assert.throws(() => validateWebArgs(['--host', '127.0.0.1', '--patch', patch, '--port', '13080']), /--patch 必须放在/);
  assert.throws(() => validateWebArgs(['--patch', root, '--host', '127.0.0.1', '--port', '13080']), /不是文件/);
});

test('拒绝不能持久化或误配置的监听参数', () => {
  for (const host of ['0.0.0.0', '::', '0:0:0:0:0:0:0:0', 'localhost', 'bad-host']) {
    assert.throws(() => validateWebArgs(['--host', host, '--port', '13080']), /具体 IPv4 或 IPv6/);
  }
  for (const port of ['0', '-1', '65536', '13080x', '1.5']) {
    assert.throws(() => validateWebArgs(['--host', '127.0.0.1', '--port', port]), /固定端口/);
  }
  for (const args of [[], ['--host', '127.0.0.1'], ['--port', '13080']]) {
    assert.throws(() => validateWebArgs(args), /同时指定/);
  }
  assert.throws(() => validateWebArgs(['--host', '--port', '13080']), /缺少参数值/);
  assert.throws(() => validateWebArgs(['--host', '127.0.0.1', '--port', '13080', '--host', '::1']), /不能重复/);
  assert.throws(() => validateWebArgs(['--host', '127.0.0.1', '--port', '13080', '--port', '13081']), /不能重复/);
  assert.throws(() => validateWebArgs(['--query-key', 'private']), /不支持/);
  assert.throws(() => validateWebArgs(['--host', '127.0.0.1\n']), /控制字符/);
});

test('公开地址不接受凭据、非 HTTP 协议与带 token 查询串', () => {
  for (const url of ['ftp://agent.example', 'https://user:password@agent.example', 'https://agent.example/?token=x', 'https://agent.example/#x']) {
    assert.throws(() => validateWebArgs(['--host', '127.0.0.1', '--port', '13080', '--public-url', url]), /不含凭据/);
  }
});

test('TLS 成对校验并保存绝对路径，部署标记仅由目录决定', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'harness-tls-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cert = join(root, 'cert.pem');
  const key = join(root, 'key.pem');
  writeFileSync(cert, 'certificate fixture');
  writeFileSync(key, 'key fixture');
  const base = ['--host', '127.0.0.1', '--port', '13080'];
  const args = [...base, '--tls-cert', cert, '--tls-key', key];
  assert.deepEqual(validateWebArgs(args).args, args);
  assert.throws(() => validateWebArgs([...base, '--tls-key', key]), /成对提供/);
  assert.throws(() => validateWebArgs([...args, '--tls-cert', cert]), /不能重复/);
  assert.equal(deploymentMarker(config()), deploymentMarker(config({ port: 13081 })));
  assert.notEqual(deploymentMarker(config()), deploymentMarker(config({ deployDir: '/opt/other' })));
  assert.ok(renderLaunchdPlist(config()).includes(`<!-- ${deploymentMarker(config())} -->`));
  assert.ok(renderSystemdUnit(config()).includes(`# ${deploymentMarker(config())}`));
});

test('launchd 通过系统 plist 解析器验证路径及参数，无凭据环境变量', { skip: process.platform !== 'darwin' }, (t) => {
  const root = mkdtempSync(join(tmpdir(), 'harness-plist-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const appDir = '/opt/a & b/<source> "quoted"';
  const original = config({ appDir, deployDir: `${appDir}/deploy`, dataDir: `${appDir}/data` });
  const file = join(root, 'service.plist');
  writeFileSync(file, renderLaunchdPlist(original));
  const result = spawnSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const plist = JSON.parse(result.stdout);
  assert.equal(plist.WorkingDirectory, appDir);
  assert.deepEqual(plist.ProgramArguments, ['/bin/bash', `${appDir}/deploy/run.sh`, ...original.webArgs]);
  assert.equal(plist.UserName, 'mubi');
  assert.equal(plist.RunAtLoad, true);
  assert.equal(plist.KeepAlive, true);
  assert.equal(plist.Umask, 0o077);
  assert.deepEqual(Object.keys(plist.EnvironmentVariables).sort(), ['HOME', 'PATH', 'DSH_HOME'].sort());
});

test('systemd 对原始目录和可展开的命令参数分别编码', () => {
  const appDir = '/opt/a b "quoted"/dollar$percent%backslash\\';
  const unit = renderSystemdUnit(config({ appDir, deployDir: `${appDir}/deploy`, dataDir: `${appDir}/data` }));
  assert.ok(unit.includes('WorkingDirectory=/opt/a b "quoted"/dollar$percent%%backslash\\/.\n'));
  assert.ok(unit.includes('"/opt/a b \\"quoted\\"/dollar$$percent%%backslash\\\\/deploy/run.sh"'));
  assert.match(unit, /KillMode=control-group\n/);
  assert.match(unit, /Restart=always\n/);
  assert.match(unit, /WantedBy=multi-user.target\n/);
});

test('拒绝 root 身份、控制字符路径与监听元数据不一致', () => {
  for (const render of [renderLaunchdPlist, renderSystemdUnit]) {
    assert.throws(() => render(config({ uid: 0 })), /不能使用 root/);
    assert.throws(() => render(config({ appDir: '/opt/mubi\nExecStart=bad' })), /控制字符/);
    assert.throws(() => render(config({ appDir: 'relative/path' })), /绝对路径/);
    assert.throws(() => render(config({ port: 13081 })), /不一致/);
  }
});
