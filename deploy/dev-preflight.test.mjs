import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import test from 'node:test';
import { checkDevListenAddress } from './dev-preflight.mjs';

async function listen(host = '127.0.0.1', port = 0) {
  const server = createServer((socket) => socket.destroy());
  server.listen({ host, port, exclusive: true });
  await once(server, 'listening');
  return server;
}

async function close(server) {
  if (!server.listening) return;
  await new Promise((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()));
}

test('明确地址被占用时，构建前返回原因及原实例停止方式，不影响已有监听', async (t) => {
  const server = await listen();
  t.after(() => close(server));
  const port = server.address().port;
  await assert.rejects(checkDevListenAddress(['--host', '127.0.0.1', '--port', String(port)]), (error) => {
    assert.equal(error.cause.code, 'EADDRINUSE');
    assert.match(error.message, new RegExp(`127\\.0\\.0\\.1:${port} 已被占用`, 'u'));
    assert.match(error.message, /Ctrl\+C/u);
    assert.match(error.message, /lsof.*ss/u);
    return true;
  });
  assert.equal(server.listening, true);
});

test('空闲地址检查完成即释放，官方 Host 可再次绑定同一端口', async (t) => {
  const allocation = await listen();
  const port = allocation.address().port;
  await close(allocation);
  assert.deepEqual(await checkDevListenAddress(['--host=127.0.0.1', `--port=${port}`]), { host: '127.0.0.1', port });
  const reopened = await listen('127.0.0.1', port);
  t.after(() => close(reopened));
  assert.equal(reopened.address().port, port);
});

test('开发专用和其它官方参数不被预检查改写或限制', async (t) => {
  const server = await listen();
  t.after(() => close(server));
  const port = server.address().port;
  const args = Object.freeze(['--skip-build', '--poll=500', '--patch', '/not-read.yml', '--host', '127.0.0.1', '--port', String(port), '--trusted-host', 'agent.example', '--no-open']);
  await assert.rejects(checkDevListenAddress(args), /已被占用/u);
  await assert.rejects(checkDevListenAddress(['--host', '192.0.2.1', '--host=127.0.0.1', '--port=1', '--port', String(port)]), /127\.0\.0\.1.*已被占用/u);
});

test('帮助和 no-serve 跳过监听检查，缺少组合地址与端口 0 留给官方配置', async (t) => {
  const server = await listen();
  t.after(() => close(server));
  const args = ['--host', '127.0.0.1', '--port', String(server.address().port)];
  for (const flag of ['--help', '-h', '--no-serve']) assert.equal(await checkDevListenAddress([...args, flag]), undefined);
  for (const input of [[], ['--host', '127.0.0.1'], ['--port', String(server.address().port)], ['--host', '127.0.0.1', '--port', '0']]) {
    assert.equal(await checkDevListenAddress(input), undefined);
  }
});

test('缺少参数值与非法 host/port 在网络检查前明确报错', async () => {
  for (const input of [['--host'], ['--port'], ['--host='], ['--port='], ['--host', '--port', '13080']]) {
    await assert.rejects(checkDevListenAddress(input), /缺少参数值/u);
  }
  for (const port of ['-1', '1.5', '65536', '13080x', ' 13080']) {
    await assert.rejects(checkDevListenAddress(['--port', port]), /0 至 65535/u);
  }
  for (const host of ['0.0.0.0', '::', '0:0:0:0:0:0:0:0', '::ffff:0.0.0.0', '0:0:0:0:0:ffff:0:0', 'localhost', 'bad-ip']) {
    await assert.rejects(checkDevListenAddress(['--host', host]), /具体 IPv4 或 IPv6/u);
  }
});

test('非本机地址报出真实 EADDRNOTAVAIL，提示指定本机网卡 IP', async () => {
  await assert.rejects(checkDevListenAddress(['--host', '192.0.2.1', '--port', '13080']), (error) => {
    assert.equal(error.cause.code, 'EADDRNOTAVAIL');
    assert.match(error.message, /不属于当前可绑定的本机网卡地址/u);
    return true;
  });
});
