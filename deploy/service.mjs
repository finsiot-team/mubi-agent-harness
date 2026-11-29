#!/usr/bin/env node
/** 部署层系统服务管理：只保存路径和 Web 参数，凭据仍由官方 DSH_HOME/.env 加载。 */
import { spawn } from 'node:child_process';
import { access, chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { constants, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { userInfo } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import {
  SERVICE_LABEL, SYSTEMD_UNIT, deploymentMarker, renderLaunchdPlist,
  renderSystemdUnit, resolveServiceWebArgs,
} from './service-config.mjs';
import { detectServiceHost } from './service-host.mjs';
import { resolvePackagedRuntime } from './runtime-config.mjs';

const deployDir = path.dirname(fileURLToPath(import.meta.url));
const stateDir = path.join(deployDir, '.service');
const configFile = path.join(stateDir, 'config.json');
const isMac = process.platform === 'darwin';
const installedFile = isMac
  ? `/Library/LaunchDaemons/${SERVICE_LABEL}.plist`
  : `/etc/systemd/system/${SYSTEMD_UNIT}`;
const target = `system/${SERVICE_LABEL}`;
const q = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;

/** 等待命令真实结束；超时和非零退出均由调用者明确处理，不输出 Host 日志。 */
async function command(program, args, { inherited = false, timeout = 45000 } = {}) {
  return await new Promise((resolve, reject) => {
    const child = spawn(program, args, { stdio: inherited ? 'inherit' : ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeout);
    const collect = (chunk) => { output = (output + chunk).slice(-16000); };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, timedOut, output: output.trim() });
    });
  });
}

function requireSuccess(result, action) {
  if (result.timedOut || result.code !== 0) {
    throw new Error(`${action}失败（exit=${result.code}, signal=${result.signal}, timeout=${result.timedOut}）\n${result.output}`);
  }
  return result.output;
}

async function optionalText(file) {
  try { return await readFile(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
}

async function savePrivate(file, value) {
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, value, { mode: 0o600, flag: 'wx' });
  await rename(temporary, file);
}

/** 首次解析本机 IP 和默认端口；再次启动无参数时复用已保存配置，显式参数整组替换。 */
async function resolveConfig(args) {
  const savedText = await optionalText(configFile);
  const saved = savedText === undefined ? undefined : JSON.parse(savedText);
  const user = userInfo();
  if (user.uid === 0) throw new Error('请以普通部署用户运行，不要 sudo 整个启动脚本；系统服务操作会单独请求管理员认证。');
  if (saved && (saved.uid !== user.uid || saved.deployDir !== deployDir)) {
    throw new Error('保存的服务配置属于其他用户或旧部署路径；请先检查 deploy/.service/config.json。');
  }
  const parsed = await resolveServiceWebArgs(args, saved?.webArgs, detectServiceHost);
  if (parsed.detectedInterface !== undefined) {
    console.log(`自动识别服务器 IP：${parsed.host}（网卡 ${parsed.detectedInterface}），端口 ${parsed.port}。`);
  }
  const absolute = (value, name) => {
    if (!path.isAbsolute(value) || /[\x00-\x1f\x7f]/u.test(value)) throw new Error(`${name} 必须为不含控制字符的绝对路径。`);
    return path.normalize(value);
  };
  const appDir = path.dirname(deployDir);
  const { nodeBin } = resolvePackagedRuntime(appDir);
  return {
    deployDir, appDir,
    dataDir: absolute(process.env.DSH_HOME ?? saved?.dataDir ?? path.join(deployDir, 'data'), 'DSH_HOME'),
    nodeBin,
    username: user.username, uid: user.uid, gid: user.gid, userHome: user.homedir,
    path: [path.join(appDir, 'bin'), path.dirname(nodeBin), path.join(user.homedir, '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
    webArgs: parsed.args, host: parsed.host, port: parsed.port,
  };
}

async function validateRuntime(config) {
  const runtime = resolvePackagedRuntime(path.dirname(deployDir));
  if (config.appDir !== path.dirname(deployDir) || config.nodeBin !== runtime.nodeBin) throw new Error('服务配置未指向当前编译运行包，请重新运行 deploy/start.sh 注册。');
  await access(config.nodeBin, constants.X_OK);
  for (const file of ['node', 'pnpm']) await access(path.join(config.appDir, 'bin', file), constants.X_OK);
  const version = requireSuccess(await command(config.nodeBin, ['--version']), '检查 Node 版本');
  const match = /^v(\d+)\.(\d+)\./u.exec(version);
  if (!match || Number(match[1]) < 24 || (Number(match[1]) === 24 && Number(match[2]) < 9)) {
    throw new Error(`Harness 要求 Node >=24.9.0，当前为 ${version}`);
  }
  if (!isMac) requireSuccess(await command('systemctl', ['--version']), '检查 systemd');
}

/** 同一固定服务名只属于一个部署目录，不能误停或覆盖其他 checkout 的服务。 */
async function verifyOwnership(config, required = false) {
  const text = await optionalText(installedFile);
  if (text === undefined && required) throw new Error('系统服务尚未安装，请先运行 deploy/start.sh。');
  if (text !== undefined && !text.includes(deploymentMarker(config))) {
    throw new Error(`已有系统服务不属于此部署目录，拒绝覆盖或停止：${installedFile}`);
  }
  return text;
}

async function snapshot() {
  if (isMac) {
    const result = await command('/bin/launchctl', ['print', target]);
    if (result.code !== 0 && !/Could not find service/u.test(result.output)) requireSuccess(result, '读取 launchd 状态');
    const disabled = requireSuccess(await command('/bin/launchctl', ['print-disabled', 'system']), '读取 launchd 自启状态');
    return {
      running: /\bstate = running\b/u.test(result.output),
      loaded: result.code === 0,
      pid: Number(/\bpid = (\d+)/u.exec(result.output)?.[1] ?? 0),
      enabled: !disabled.includes(`"${SERVICE_LABEL}" => true`),
    };
  }
  const result = requireSuccess(await command('systemctl', ['show', SYSTEMD_UNIT, '--property=ActiveState,MainPID,UnitFileState']), '读取 systemd 状态');
  const fields = Object.fromEntries(result.split('\n').map((line) => line.split('=')));
  return { running: fields.ActiveState === 'active', loaded: fields.ActiveState === 'active', pid: Number(fields.MainPID ?? 0), enabled: fields.UnitFileState === 'enabled' };
}

async function assertPortFree(config) {
  const host = await listeningHost(config);
  await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', (error) => reject(new Error(`无法监听 ${host}:${config.port}：${error.message}。请先停止占用端口的旧实例。`)));
    server.listen({ host, port: config.port, exclusive: true }, () => server.close(resolve));
  });
}

// 自动模式只保存选址规则。状态检查使用当前实际地址，不把上次 DHCP 地址写回配置。
async function listeningHost(config) {
  return config.webArgs.includes('--auto-host') ? (await detectServiceHost()).host : config.host;
}

async function acceptsConnections(config) {
  return await new Promise((resolve) => {
    const socket = net.createConnection({ host: config.host, port: config.port });
    socket.setTimeout(1000);
    const finish = (value) => { socket.destroy(); resolve(value); };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('timeout', () => finish(false));
  });
}

async function listenerReady(config, state) {
  if (!state.running || !state.pid) return false;
  const host = await listeningHost(config).catch(() => undefined);
  if (!host || !(await acceptsConnections({ ...config, host }))) return false;
  if (!isMac) return true;
  if (config.webArgs.includes('--auto-host')) {
    // launchd 管理监督器，真正监听端口的是它直接派生的 Harness 子进程。
    const listeners = await command('/usr/sbin/lsof', ['-nP', `-iTCP@${host}:${config.port}`, '-sTCP:LISTEN', '-t']);
    if (listeners.code !== 0) return false;
    for (const pid of listeners.output.split('\n').filter(value => /^\d+$/u.test(value))) {
      const parent = await command('/bin/ps', ['-p', pid, '-o', 'ppid=']);
      if (parent.code === 0 && Number(parent.output) === state.pid) return true;
    }
    return false;
  }
  const listener = await command('/usr/sbin/lsof', ['-nP', '-a', '-p', String(state.pid), `-iTCP:${config.port}`, '-sTCP:LISTEN', '-t']);
  return listener.code === 0 && listener.output.split('\n').includes(String(state.pid));
}

async function waitReady(config) {
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    const state = await snapshot();
    if (state.enabled && await listenerReady(config, state)) return state;
    await delay(500);
  }
  throw new Error(`系统已接管服务，但 45 秒内未监听 ${config.host ?? '当前网卡地址'}:${config.port}。请检查 ${config.dataDir}/logs/harness-web.stderr.log；日志可能含登录凭据，不要直接公开。`);
}

/** 管理员身份仅安装服务定义和调用系统管理器；业务进程始终以部署用户运行。 */
async function privileged(script) {
  const scriptFile = path.join(stateDir, 'apply-service.sh');
  await savePrivate(scriptFile, `#!/bin/bash\nset -euo pipefail\n${script}\n`);
  const sudo = await command('/usr/bin/sudo', ['-n', 'true']);
  let result;
  if (sudo.code === 0) result = await command('/usr/bin/sudo', ['-n', '/bin/bash', scriptFile]);
  else if (process.stdin.isTTY) result = await command('/usr/bin/sudo', ['/bin/bash', scriptFile], { inherited: true, timeout: 180000 });
  else if (isMac) {
    console.log('需要系统管理员认证；请在 macOS 的认证窗口中完成授权。');
    const shell = `/bin/bash ${q(scriptFile)}`;
    result = await command('/usr/bin/osascript', ['-e', `do shell script ${JSON.stringify(shell)} with administrator privileges`], { timeout: 180000 });
  } else throw new Error('系统服务操作需要管理员认证。请在交互终端以普通用户重新运行本命令，由 sudo 提示输入密码。');
  requireSuccess(result, '系统服务操作');
}

function unloadMac() {
  return `if /bin/launchctl print ${q(target)} >/dev/null 2>&1; then
  /bin/launchctl bootout ${q(target)}
  for attempt in {1..60}; do
    if ! /bin/launchctl print ${q(target)} >/dev/null 2>&1; then break; fi
    /bin/sleep 0.5
  done
  if /bin/launchctl print ${q(target)} >/dev/null 2>&1; then
    echo '旧 launchd 服务仍未退出，停止重新注册。' >&2
    exit 1
  fi
fi`;
}

async function prepare(config) {
  await validateRuntime(config);
  await verifyOwnership(config);
  const logsDir = path.join(config.dataDir, 'logs');
  await mkdir(logsDir, { recursive: true, mode: 0o700 });
  await chmod(logsDir, 0o700);
  for (const stream of ['stdout', 'stderr']) {
    const log = path.join(logsDir, `harness-web.${stream}.log`);
    await writeFile(log, '', { flag: 'a', mode: 0o600 });
    await chmod(log, 0o600);
  }
  const definition = isMac ? renderLaunchdPlist(config) : renderSystemdUnit(config);
  const file = path.join(stateDir, isMac ? `${SERVICE_LABEL}.plist` : SYSTEMD_UNIT);
  await savePrivate(file, definition);
  await savePrivate(path.join(stateDir, 'candidate.json'), `${JSON.stringify(config, null, 2)}\n`);
  if (isMac) requireSuccess(await command('/usr/bin/plutil', ['-lint', file]), '校验 LaunchDaemon 定义');
  else requireSuccess(await command('systemd-analyze', ['verify', '--man=no', file]), '校验 systemd 单元');
  return { file, definition };
}

async function start(config, onlyPrepare = false) {
  const { file, definition } = await prepare(config);
  if (onlyPrepare) { console.log(`服务定义已生成并校验：${file}\n未安装或重启服务。`); return; }
  const installed = await verifyOwnership(config);
  const old = await snapshot();
  if (installed === definition && old.enabled && await listenerReady(config, old)) {
    console.log(`服务已在后台运行，PID ${old.pid}，开机自启已启用。`);
    return;
  }
  // 只有被本服务管理器确认的旧 listener 才可原位替换，其他端口占用应显式处理。
  const previousText = installed ? await optionalText(configFile) : undefined;
  const previous = previousText === undefined ? undefined : JSON.parse(previousText);
  const sameListener = previous?.deployDir === config.deployDir && previous.uid === config.uid
    && previous.port === config.port
    && await listeningHost(previous).catch(() => undefined) === await listeningHost(config)
    && await listenerReady(previous, old);
  if (!sameListener) await assertPortFree(config);
  const script = isMac
    ? `${unloadMac()}\n/usr/bin/install -o root -g wheel -m 0644 ${q(file)} ${q(installedFile)}\n/bin/launchctl enable ${q(target)}\n/bin/launchctl bootstrap system ${q(installedFile)}`
    : `/usr/bin/install -o root -g root -m 0644 ${q(file)} ${q(installedFile)}\nsystemctl daemon-reload\nsystemctl enable ${q(SYSTEMD_UNIT)}\nsystemctl restart ${q(SYSTEMD_UNIT)}`;
  await privileged(script);
  // 系统已接受定义后保存启动配置；即使应用启动失败，也能用 status/stop 排查并停止。
  await savePrivate(configFile, `${JSON.stringify(config, null, 2)}\n`);
  const state = await waitReady(config);
  const host = await listeningHost(config);
  console.log(`已后台启动，PID ${state.pid}；开机自启已启用。\n地址：http${config.webArgs.includes('--tls-cert') ? 's' : ''}://${net.isIP(host) === 6 ? `[${host}]` : host}:${config.port}\n日志：${config.dataDir}/logs/harness-web.stdout.log`);
}

async function manage(action) {
  const text = await optionalText(configFile);
  if (text === undefined) throw new Error('尚无已安装的服务配置，请先运行 deploy/start.sh --port 13080（自动识别本机 IP），也可显式指定 --host。');
  const config = JSON.parse(text);
  if (config.uid !== userInfo().uid || config.deployDir !== deployDir) throw new Error('服务配置属于其他部署目录或用户。');
  await verifyOwnership(config, true);
  const state = await snapshot();
  if (action === 'status') {
    const ready = await listenerReady(config, state);
    const host = await listeningHost(config).catch(() => '网卡地址未就绪');
    console.log(`系统服务：${isMac ? target : SYSTEMD_UNIT}\n进程：${state.running ? `运行中，PID ${state.pid}` : '已停止'}\n监听：${host}:${config.port}（${ready ? '就绪' : '未就绪'}${config.webArgs.includes('--auto-host') ? '，自动选址' : ''}）\n开机自启：${state.enabled ? '已启用' : '已关闭'}\n配置：${configFile}\n日志：${config.dataDir}/logs/harness-web.stdout.log`);
    if (state.running && !ready) process.exitCode = 1;
    return;
  }
  if (action === 'restart' && !state.enabled) throw new Error('开机自启已关闭，请使用 deploy/start.sh 重新启用并启动。');
  if (action === 'restart') await validateRuntime(config);
  let script;
  if (isMac) {
    script = unloadMac();
    if (action === 'disable') script += `\n/bin/launchctl disable ${q(target)}`;
    if (action === 'restart') script += `\n/bin/launchctl bootstrap system ${q(installedFile)}`;
  } else script = `systemctl ${action === 'disable' ? 'disable --now' : action} ${q(SYSTEMD_UNIT)}`;
  await privileged(script);
  if (action === 'restart') {
    const next = await waitReady(config);
    console.log(`已重启，PID ${next.pid}；开机自启已启用。`);
  } else {
    const next = await snapshot();
    if (next.loaded || next.running) throw new Error('系统服务仍未停止，请检查系统服务状态。');
    console.log(action === 'disable' ? '已停止，并关闭开机自启。' : '已停止当前进程；下次开机仍会自动启动。');
  }
}

async function main() {
  const [action = 'help', ...args] = process.argv.slice(2);
  if (action === 'help' || action === '--help' || args.includes('--help')) {
    console.log('用法：\n  bash deploy/dev.sh --host <本机IP> --port 13080  # 本地前台开发\n  bash deploy/start.sh --auto-host --port 13080    # 每次启动自动选址，IP变化自动重绑\n  bash deploy/start.sh                            # 首次自动配置；之后复用已保存配置\n  bash deploy/service.sh status|restart|stop|disable\n  bash deploy/start.sh --host <具体IP> --port 13080 # 手动指定监听 IP\n  bash deploy/service.sh prepare --port 13080     # 只生成并校验服务定义\n  bash deploy/run.sh --host <具体IP> --port 13080  # 显式前台运行');
    return;
  }
  if (!['start', 'prepare', 'status', 'restart', 'stop', 'disable'].includes(action)) throw new Error(`未知操作：${action}`);
  if (!['darwin', 'linux'].includes(process.platform)) throw new Error('后台开机服务只支持 macOS launchd 和 Linux systemd。');
  if (args.length && !['start', 'prepare'].includes(action)) throw new Error(`${action} 不接受启动参数；修改参数请重新运行 start.sh。`);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  // 状态查询不持有变更锁，管理员认证尚未结束时也能检查当前运行情况。
  if (action === 'status') { await manage(action); return; }
  const lock = path.join(stateDir, 'operation.lock');
  const lockOwner = `${process.pid}\n`;
  try { writeFileSync(lock, lockOwner, { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const owner = readFileSync(lock, 'utf8');
    const pid = Number(owner.trim());
    if (!Number.isInteger(pid) || pid <= 0) throw new Error(`服务操作锁无效，请检查 ${lock}。`);
    try { process.kill(pid, 0); }
    catch (probeError) {
      if (probeError.code !== 'ESRCH') throw probeError;
      // 只回收已退出管理器的锁；仍活着或无法确认身份时保持互斥，不猜测操作完成。
      if (readFileSync(lock, 'utf8') !== owner) throw new Error('服务操作锁已变化，请重试。');
      unlinkSync(lock);
      writeFileSync(lock, lockOwner, { flag: 'wx', mode: 0o600 });
    }
    if (readFileSync(lock, 'utf8') !== lockOwner) throw new Error(`另一个服务操作（PID ${pid}）尚未结束。`);
  }
  const release = () => {
    try { if (readFileSync(lock, 'utf8') === lockOwner) unlinkSync(lock); }
    catch (error) { if (error.code !== 'ENOENT') console.error(`释放服务操作锁失败：${error.message}`); }
  };
  process.once('exit', release);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => process.exit(signal === 'SIGINT' ? 130 : 143));
  try {
    if (action === 'start' || action === 'prepare') await start(await resolveConfig(args), action === 'prepare');
    else await manage(action);
  } finally { release(); process.removeListener('exit', release); }
}

main().catch((error) => { console.error(`Harness 服务：${error.message}`); process.exitCode = 1; });
