/** 开发构建前检查显式监听地址，避免完成大量构建后才发现已有实例占用端口。 */
import { BlockList, createServer, isIP } from 'node:net';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function explicitAddress(args) {
  let host;
  let rawPort;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const match = /^(--host|--port)(?:=(.*))?$/u.exec(arg);
    if (!match) continue;
    const value = match[2] === undefined ? args[++index] : match[2];
    if (value === undefined || value === '' || value.startsWith('--')) {
      throw new Error(`${match[1]} 缺少参数值。`);
    }
    // 与官方命令行保持一致：重复指定时，以最后一次的值为准。
    if (match[1] === '--host') host = value;
    else rawPort = value;
  }
  if (host !== undefined) {
    // BlockList 同时识别 IPv4-mapped IPv6 写法，与官方拒绝通配监听的规则一致。
    const unspecified = new BlockList();
    unspecified.addAddress('0.0.0.0', 'ipv4');
    unspecified.addAddress('::', 'ipv6');
    if (!isIP(host) || unspecified.check(host, isIP(host) === 6 ? 'ipv6' : 'ipv4')) {
      throw new Error('--host 必须是本机具体 IPv4 或 IPv6 地址，不能使用主机名、0.0.0.0 或 ::。');
    }
  }
  if (rawPort !== undefined && (!/^\d+$/u.test(rawPort) || Number(rawPort) > 65535)) {
    throw new Error('--port 必须是 0 至 65535 的整数；0 表示交由官方启动流程分配端口。');
  }
  return { host, port: rawPort === undefined ? undefined : Number(rawPort) };
}

function listenError(error, host, port) {
  const address = `${isIP(host) === 6 ? `[${host}]` : host}:${port}`;
  if (error.code === 'EADDRINUSE') {
    return new Error(
      `开发启动失败：${address} 已被占用。请先在原启动终端按 Ctrl+C 停止旧实例，再重新运行开发命令。\n`
      + `可用 lsof -nP -iTCP:${port} -sTCP:LISTEN 查看占用进程；Linux 也可使用 ss -ltnp。\n`
      + '本次尚未开始构建，不会自动结束已有进程或切换端口。',
      { cause: error },
    );
  }
  if (error.code === 'EADDRNOTAVAIL') {
    return new Error(`开发启动失败：${host} 不属于当前可绑定的本机网卡地址，请用 --host 指定实际本机 IP。系统原因：${error.message}`, { cause: error });
  }
  return new Error(`开发启动前检查 ${address} 失败：${error.message}`, { cause: error });
}

/**
 * 检查用户明确指定的 host/port 是否可绑定，成功后关闭临时监听，不预留端口。
 * @param {string[]} args 原始开发参数，仅提取 host/port；其它参数仍由官方开发流程解析。
 * @returns {Promise<{host: string, port: number} | undefined>} 已检查地址；帮助、no-serve、隐式地址或端口 0 返回 undefined。
 */
export async function checkDevListenAddress(args) {
  if (args.includes('--help') || args.includes('-h') || args.includes('--no-serve')) return undefined;
  // 开发参数允许 --skip-build、--poll 等，而服务配置只接受持久化参数，不能套用其完整校验器。
  const { host, port } = explicitAddress(args);
  if (host === undefined || port === undefined || port === 0) return undefined;
  await new Promise((resolveCheck, reject) => {
    // 预检查不承载业务连接；及时关闭偶然连入的 socket，确保关闭监听时不会等待客户端。
    const server = createServer((socket) => socket.destroy());
    server.once('error', (error) => reject(listenError(error, host, port)));
    server.listen({ host, port, exclusive: true }, () => {
      server.close((error) => {
        if (error) reject(listenError(error, host, port));
        else resolveCheck();
      });
    });
  });
  return { host, port };
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && import.meta.url === pathToFileURL(resolve(invokedPath)).href) {
  checkDevListenAddress(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
