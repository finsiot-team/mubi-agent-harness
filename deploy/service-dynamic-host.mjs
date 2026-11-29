/** 监督按默认路由 IPv4 绑定的 Harness；进程重启由服务管理器负责。 */
import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { fileURLToPath } from 'node:url';
import { detectServiceHost } from './service-host.mjs';

const runScript = fileURLToPath(new URL('./run.sh', import.meta.url));
const stopSignals = ['SIGTERM', 'SIGINT', 'SIGHUP'];

/**
 * 启动一个 Harness 子进程；有效 IPv4 变化时停服并等待子进程退出。
 * @param {string[]} webArgs 已验证的官方 Web 参数，不含 --host 或 --auto-host。
 * @param {object} [options] 默认使用真实系统探测、子进程和信号；测试可注入依赖与时间间隔。
 * @returns {Promise<number>} 计划停服返回 0，否则返回子进程退出状态；首次探测失败时拒绝。
 */
export async function superviseDynamicHost(webArgs, {
  detectHost = detectServiceHost,
  spawnChild = spawn,
  signals = process,
  report = console.error,
  pollMs = 5000,
  killAfterMs = 10000,
} = {}) {
  let child;
  let finished = false;
  let stopping = false;
  let pollTimer;
  let killTimer;
  let probeFailed = false;

  function stop(signal) {
    if (finished || stopping) return;
    stopping = true;
    clearTimeout(pollTimer);
    if (!child?.pid) return;
    // launchd 等待监督器退出；先给 Web 正常清理的机会，再强制回收同一个子 PID。
    killTimer = setTimeout(() => {
      if (finished) return;
      report('Harness 未在停服期限内退出，发送 SIGKILL。');
      child.kill('SIGKILL');
    }, killAfterMs);
    child.kill(signal);
  }

  const listeners = stopSignals.map((signal) => [signal, () => stop(signal)]);
  for (const [signal, listener] of listeners) signals.on(signal, listener);
  try {
    let host;
    try {
      ({ host } = await detectHost());
    } catch (error) {
      if (stopping) return 0;
      throw new Error(`Harness 启动失败：${error.message}`, { cause: error });
    }
    if (stopping) return 0;

    // run.sh 通过 exec 将 PID 交给 Web 进程；继承输出以保留官方认证日志。
    // 保持在服务管理器的进程组内，使 launchd 可以清理作业的其它进程。
    try {
      child = spawnChild('/bin/bash', [runScript, ...webArgs, '--host', host], { stdio: 'inherit' });
    } catch (error) {
      throw new Error(`无法启动 Harness 子进程：${error.code ?? '未知系统错误'}。`, { cause: error });
    }
    const exited = new Promise((resolve) => {
      child.once('exit', (code, signal) => {
        finished = true;
        resolve(stopping ? 0 : (code ?? 128 + constants.signals[signal]));
      });
      child.on('error', (error) => {
        // spawn 错误可能携带完整参数；只记录系统错误码。
        if (!child.pid) {
          finished = true;
          report(`无法启动 Harness 子进程：${error.code ?? '未知系统错误'}。`);
          resolve(1);
        } else {
          report(`无法向 Harness 子进程发送信号：${error.code ?? '未知系统错误'}。`);
        }
      });
    });

    async function poll() {
      let next;
      try {
        next = await detectHost();
      } catch (error) {
        if (finished || stopping) return;
        if (!probeFailed) report(`暂时无法获取 Harness 默认路由 IPv4，保留当前监听地址 ${host}：${error.message}`);
        probeFailed = true;
      }
      if (finished || stopping) return;
      if (next) {
        probeFailed = false;
        if (next.host !== host) {
          report(`Harness 默认路由 IPv4 从 ${host} 变为 ${next.host}，停服后由服务管理器重启。`);
          stop('SIGTERM');
          return;
        }
      }
      // 上次探测结束后再计时，避免慢路由查询叠加。
      pollTimer = setTimeout(poll, pollMs);
    }
    pollTimer = setTimeout(poll, pollMs);
    return await exited;
  } finally {
    clearTimeout(pollTimer);
    clearTimeout(killTimer);
    for (const [signal, listener] of listeners) signals.off(signal, listener);
  }
}

if (import.meta.main) {
  try {
    process.exitCode = await superviseDynamicHost(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
