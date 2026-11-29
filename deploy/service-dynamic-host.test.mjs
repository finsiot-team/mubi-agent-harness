import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { superviseDynamicHost } from './service-dynamic-host.mjs';

const initial = { host: '192.0.2.10', interfaceName: 'en0' };
const changed = { host: '192.0.2.11', interfaceName: 'en0' };

test('初始网络未就绪时保留探测错误，不启动子进程', async () => {
  const signals = new EventEmitter();
  const cause = new Error('默认路由网卡没有可用的非回环 IPv4 地址');
  await assert.rejects(superviseDynamicHost(['--port', '13080'], {
    signals,
    detectHost: async () => { throw cause; },
    spawnChild: () => assert.fail('网络未就绪时启动了子进程'),
  }), (error) => error.cause === cause && /Harness 启动失败.*没有可用/u.test(error.message));
  assert.deepEqual(signals.eventNames(), []);
});

test('地址未变或短暂无地址时保留服务，有效地址变化后停服并等待子进程退出', { timeout: 2000 }, async () => {
  const signals = new EventEmitter();
  const child = Object.assign(new EventEmitter(), { pid: 123 });
  const reports = [];
  const probes = [initial, initial, new Error('没有默认路由'), new Error('没有默认路由'), initial, new Error('地址尚未分配'), changed];
  const signaled = Promise.withResolvers();
  child.kill = (signal) => signaled.resolve(signal);
  let spawned = 0;
  const webArgs = ['--port', '13080', '--trusted-host', 'harness.example'];
  const result = superviseDynamicHost(webArgs, {
    signals,
    pollMs: 5,
    killAfterMs: 1000,
    detectHost: async () => {
      const next = probes.shift();
      if (next instanceof Error) throw next;
      return next;
    },
    spawnChild: (...call) => {
      spawned++;
      assert.deepEqual(call, [
        '/bin/bash',
        [fileURLToPath(new URL('./run.sh', import.meta.url)), ...webArgs, '--host', initial.host],
        { stdio: 'inherit' },
      ]);
      return child;
    },
    report: (message) => reports.push(message),
  });
  assert.equal(await signaled.promise, 'SIGTERM');
  assert.deepEqual(probes, []);
  assert.equal(spawned, 1);
  assert.equal(reports.length, 3);
  assert.match(reports[0], /保留当前监听地址.*没有默认路由/u);
  assert.match(reports[1], /保留当前监听地址.*地址尚未分配/u);
  assert.match(reports[2], /192\.0\.2\.10 变为 192\.0\.2\.11/u);
  assert.deepEqual(signals.eventNames(), ['SIGTERM', 'SIGINT', 'SIGHUP']);
  child.emit('exit', 0, null);
  assert.equal(await result, 0);
  assert.deepEqual(signals.eventNames(), []);
});

test('首次探测期间收到停止信号时不启动子进程', async () => {
  const signals = new EventEmitter();
  const probe = Promise.withResolvers();
  const result = superviseDynamicHost([], {
    signals,
    detectHost: () => probe.promise,
    spawnChild: () => assert.fail('停止后启动了子进程'),
  });
  signals.emit('SIGTERM');
  probe.resolve(initial);
  assert.equal(await result, 0);
});

test('转发停止信号，并在宽限期后回收未退出的真实子进程', { timeout: 4000 }, async (t) => {
  const signals = new EventEmitter();
  const reports = [];
  const sent = [];
  const launched = Promise.withResolvers();
  const result = superviseDynamicHost([], {
    signals,
    detectHost: async () => initial,
    killAfterMs: 100,
    spawnChild: () => {
      const child = spawn(process.execPath, ['-e', "process.on('SIGINT', () => {}); console.log('ready'); setInterval(() => {}, 1000);"], { stdio: ['ignore', 'pipe', 'inherit'] });
      t.after(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      });
      const kill = child.kill.bind(child);
      child.kill = (signal) => {
        sent.push(signal);
        return kill(signal);
      };
      launched.resolve(child);
      return child;
    },
    report: (message) => reports.push(message),
  });
  const child = await launched.promise;
  const exited = once(child, 'exit');
  await once(child.stdout, 'data');
  signals.emit('SIGINT');
  signals.emit('SIGTERM');
  assert.equal(await result, 0);
  assert.deepEqual(await exited, [null, 'SIGKILL']);
  assert.deepEqual(sent, ['SIGINT', 'SIGKILL']);
  assert.equal(reports.length, 1);
  assert.match(reports[0], /SIGKILL/u);
});

test('子进程自行退出时透传退出码，忽略尚未完成的探测结果', { timeout: 2000 }, async () => {
  const signals = new EventEmitter();
  const child = Object.assign(new EventEmitter(), {
    pid: 123,
    kill: () => assert.fail('不应向已退出的子进程发送信号'),
  });
  const polling = Promise.withResolvers();
  const pending = Promise.withResolvers();
  let probes = 0;
  const result = superviseDynamicHost([], {
    signals,
    pollMs: 5,
    detectHost: async () => {
      if (++probes === 1) return initial;
      polling.resolve();
      return pending.promise;
    },
    spawnChild: () => child,
    report: () => assert.fail('不应记录已退出子进程的地址变化'),
  });
  await polling.promise;
  child.emit('exit', 23, null);
  assert.equal(await result, 23);
  assert.deepEqual(signals.eventNames(), []);
  pending.resolve(changed);
  await setImmediate();
});

test('子进程未能启动时报告系统错误码，不输出进程参数', async () => {
  const reports = [];
  const result = await superviseDynamicHost([], {
    signals: new EventEmitter(),
    detectHost: async () => initial,
    spawnChild: () => spawn('/nonexistent-harness-test-executable', ['test-private-argument']),
    report: (message) => reports.push(message),
  });
  assert.equal(result, 1);
  assert.deepEqual(reports, ['无法启动 Harness 子进程：ENOENT。']);
});
