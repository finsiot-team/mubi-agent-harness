import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';

const appRoot = process.argv[2];
if (!appRoot) throw new Error('运行包路径参数缺失');
const root = await mkdtemp(join(tmpdir(), 'mubi-harness-auth-smoke-'));
const firstHome = join(root, 'shared-home');
const otherHome = join(root, 'other-home');
const agentsHome = join(root, 'agents');
const children = new Set();

function redact(value) {
  return value
    .replace(/https?:\/\/[^\s)]+/gu, '[认证链接已隐藏]')
    .replace(/([?&]token=)[^\s&#]+/gu, '$1[已隐藏]')
    .replace(/(dsh-auth-[A-Za-z0-9_-]+=)[^;\s]+/gu, '$1[已隐藏]');
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

async function start(home, port) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/(?:KEY|SECRET|TOKEN|PASSWORD)/iu.test(name)));
  Object.assign(env, {
    HOME: root,
    DSH_HOME: home,
    DSH_AGENTS_HOME: agentsHome,
    DSH_TELEMETRY_DISABLED: '1',
    NODE_NO_WARNINGS: '1',
    PATH: `${join(appRoot, 'bin')}:${join(appRoot, 'runtime/node/bin')}:/usr/bin:/bin:/usr/sbin:/sbin`,
  });
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  const child = spawn('/bin/bash', [join(appRoot, 'deploy/run.sh'), '--host', '127.0.0.1', '--port', String(port)], {
    cwd: appRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  let output = '';
  const append = chunk => { output = `${output}${String(chunk)}`.slice(-20_000); };
  child.stdout.on('data', append);
  child.stderr.on('data', append);
  const launchUrl = await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, url) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(url);
    };
    const timer = setTimeout(() => finish(new Error(`运行包 Web 未就绪：${redact(output)}`)), 60_000);
    const check = () => {
      const match = /dsh web: (http:\/\/[^\s]+)/u.exec(output);
      if (match) finish(undefined, match[1]);
    };
    child.stdout.on('data', check);
    child.stderr.on('data', check);
    child.once('error', error => finish(new Error(`运行包 Web 启动失败：${error.message}`)));
    child.once('exit', code => finish(new Error(`运行包 Web 提前退出 (${String(code)})：${redact(output)}`)));
  });
  return { child, launchUrl, output: () => output };
}

async function stop(running) {
  if (!running || running.child.exitCode !== null || running.child.signalCode !== null) return;
  const exited = once(running.child, 'exit');
  running.child.kill('SIGTERM');
  const forced = setTimeout(() => running.child.kill('SIGKILL'), 10_000);
  forced.unref();
  await exited;
  clearTimeout(forced);
  children.delete(running.child);
}

async function exchange(url) {
  const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
  assert.equal(response.status, 303, '有效启动令牌必须签发浏览器 cookie');
  const cookie = response.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ');
  assert.ok(cookie.length > 0, '令牌交换必须返回 cookie');
  return cookie;
}

async function status(url, cookie) {
  const response = await fetch(url, {
    redirect: 'manual',
    headers: cookie === undefined ? {} : { cookie },
    signal: AbortSignal.timeout(10_000),
  });
  return response.status;
}

const port = await freePort();
let first;
let second;
let separate;
try {
  first = await start(firstHome, port);
  const oldLaunchUrl = first.launchUrl;
  const firstUrl = new URL(first.launchUrl);
  const firstToken = firstUrl.searchParams.get('token');
  assert.ok(firstToken !== null && /^[A-Za-z0-9_-]{43}$/u.test(firstToken), '启动令牌格式必须符合认证协议');
  const cookie = await exchange(first.launchUrl);
  assert.equal(await status(`http://127.0.0.1:${port}/`, cookie), 200, '签名 cookie 必须访问首页');
  assert.equal(await status(`http://127.0.0.1:${port}/`), 401, '缺少认证的访问必须被拒绝');
  assert.equal(await status(`http://127.0.0.1:${port}/?token=invalid`), 401, '无效令牌必须被拒绝');

  await stop(first);
  first = undefined;
  second = await start(firstHome, port);
  const secondUrl = new URL(second.launchUrl);
  assert.ok(secondUrl.searchParams.get('token') === firstToken, '相同 DSH_HOME 的启动令牌必须跨进程重启保持稳定');
  assert.equal(await status(oldLaunchUrl), 303, '重启后旧令牌必须仍可签发 cookie');
  assert.equal(await status(`http://127.0.0.1:${port}/`, cookie), 200, '重启后旧 cookie 必须仍可访问首页');

  await stop(second);
  second = undefined;
  separate = await start(otherHome, port);
  const separateToken = new URL(separate.launchUrl).searchParams.get('token');
  assert.ok(separateToken !== firstToken, '不同 DSH_HOME 必须使用不同的启动令牌');
  assert.equal(await status(oldLaunchUrl), 401, '另一个 DSH_HOME 必须拒绝旧令牌');
  assert.equal(await status(`http://127.0.0.1:${port}/`, cookie), 401, '另一个 DSH_HOME 必须拒绝旧 cookie');
  assert.equal(await status(separate.launchUrl), 303, '新 DSH_HOME 的令牌必须可用');
  console.log('运行包浏览器认证通过：同目录重启复用令牌与 cookie，不同目录隔离认证。');
} catch (error) {
  const evidence = [first?.output(), second?.output(), separate?.output()].filter(Boolean).map(redact).join('\n');
  console.error(evidence);
  throw new Error(redact(error instanceof Error ? error.message : String(error)));
} finally {
  await Promise.all([...children].map(async child => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    const forced = setTimeout(() => child.kill('SIGKILL'), 5_000);
    forced.unref();
    await exited;
    clearTimeout(forced);
  }));
  await rm(root, { recursive: true, force: true });
}
