/** 系统服务定义只保存启动路径与公开监听参数；凭据仍由 Harness 从 DSH_HOME 加载。 */
import { statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { isAbsolute, join, resolve } from 'node:path';

export const SERVICE_LABEL = 'com.mubi.agent-harness';
export const SYSTEMD_UNIT = 'mubi-agent-harness.service';

/**
 * 生成部署目录标记，防止固定服务名覆盖其它位置的部署。
 * @param {{deployDir: string}} config 当前部署的绝对路径。
 * @returns {string} 不暴露配置值的稳定目录摘要。
 */
export function deploymentMarker(config) {
  return `MubiDeployId=${createHash('sha256').update(absolutePath(config.deployDir, 'deployDir')).digest('hex')}`;
}

function textValue(value, name) {
  if (typeof value !== 'string' || value.length === 0 || /[\x00-\x1f\x7f]/u.test(value)) {
    throw new Error(`${name} 必须是非空字符串，且不能包含换行或控制字符。`);
  }
  return value;
}

function absolutePath(value, name) {
  textValue(value, name);
  if (!isAbsolute(value)) throw new Error(`${name} 必须使用绝对路径。`);
  return value;
}

/**
 * 校验可持久化的 Web 启动参数；固定地址和运行时自动选址互斥。
 * @param {string[]} input 启动参数，patch 必须在 Web 参数之前。
 * @param {{allowMissingHost?: boolean}} options 仅自动识别前允许缺少 host；省略时 host 与 port 均必填。
 * @returns {{args: string[], host: string | undefined, port: number}} 保留参数顺序；允许缺少 host 时交由调用方显式解析。
 */
export function validateWebArgs(input, { allowMissingHost = false } = {}) {
  if (!Array.isArray(input)) throw new Error('Web 启动参数必须是数组。');
  const args = [];
  let host;
  let autoHost = false;
  let port;
  let publicUrlSeen = false;
  let webStarted = false;
  const tlsFiles = new Set();
  for (let index = 0; index < input.length; index += 1) {
    const flag = textValue(input[index], '启动参数');
    if (flag === '--auto-host') {
      if (autoHost) throw new Error('--auto-host 不能重复。');
      autoHost = true;
      webStarted = true;
      args.push(flag);
      continue;
    }
    if (flag === '--no-open') {
      webStarted = true;
      args.push(flag);
      continue;
    }
    if (!['--patch', '--host', '--port', '--public-url', '--trusted-host', '--tls-cert', '--tls-key'].includes(flag)) {
      throw new Error(`不支持的服务启动参数：${flag}`);
    }
    const raw = input[++index];
    if (raw === undefined || (typeof raw === 'string' && raw.startsWith('--'))) throw new Error(`${flag} 缺少参数值。`);
    const value = textValue(raw, flag);
    if (flag === '--patch') {
      if (webStarted) throw new Error('--patch 必须放在 --host 等 Web 参数之前。');
      const patch = resolve(value);
      if (!statSync(patch).isFile()) throw new Error(`patch 不是文件：${patch}`);
      args.push(flag, patch);
      continue;
    }
    webStarted = true;
    if (flag === '--tls-cert' || flag === '--tls-key') {
      if (tlsFiles.has(flag)) throw new Error(`${flag} 不能重复。`);
      tlsFiles.add(flag);
      const file = resolve(value);
      if (!statSync(file).isFile()) throw new Error(`${flag} 不是文件：${file}`);
      args.push(flag, file);
      continue;
    }
    if (flag === '--host') {
      if (host !== undefined) throw new Error('--host 不能重复。');
      // 系统服务必须绑定明确地址；拒绝全零 IPv6 的所有等价写法。
      if (!isIP(value) || value === '0.0.0.0' || /^[0:]+$/u.test(value)) {
        throw new Error('--host 必须是具体 IPv4 或 IPv6 地址，不能使用主机名、0.0.0.0 或 ::。');
      }
      host = value;
    } else if (flag === '--port') {
      if (port !== undefined) throw new Error('--port 不能重复。');
      if (!/^\d+$/u.test(value) || Number(value) < 1 || Number(value) > 65535) {
        throw new Error('--port 必须是 1 至 65535 的固定端口；后台服务不使用随机端口 0。');
      }
      port = Number(value);
    } else if (flag === '--public-url') {
      if (publicUrlSeen) throw new Error('--public-url 不能重复。');
      const url = new URL(value);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw new Error('--public-url 必须为不含凭据、查询参数或片段的 HTTP(S) 根地址。');
      }
      publicUrlSeen = true;
    }
    args.push(flag, value);
    // 官方 trusted-host 为可重复的变长参数，既接受重复 flag，也保留同一 flag 后的多个值。
    if (flag === '--trusted-host') {
      while (index + 1 < input.length && !(typeof input[index + 1] === 'string' && input[index + 1].startsWith('--'))) {
        args.push(textValue(input[++index], '--trusted-host'));
      }
    }
  }
  if (tlsFiles.size === 1) throw new Error('--tls-cert 与 --tls-key 必须成对提供。');
  if (autoHost && host !== undefined) throw new Error('--auto-host 不能与 --host 同时使用。');
  if ((!allowMissingHost && host === undefined && !autoHost) || port === undefined) throw new Error('服务参数必须同时指定 --host 或 --auto-host 与 --port。');
  return { args, host, port };
}

/**
 * 解析服务器启动配置：无参数且已有配置时原样复用，否则默认端口 13080，缺少 host 时显式检测。
 * @param {string[]} input 本次命令参数，非空时整组替换已保存参数。
 * @param {string[] | undefined} savedArgs 已安装配置；undefined 表示首次配置。
 * @param {() => Promise<{host: string, interfaceName: string}>} detectHost 本地网卡检测，失败直接向上传播。
 * @returns {Promise<{args: string[], host: string | undefined, port: number, detectedInterface?: string}>} 可保存的具体地址及可选检测来源。
 */
export async function resolveServiceWebArgs(input, savedArgs, detectHost) {
  if (input.length === 0 && savedArgs !== undefined) return validateWebArgs(savedArgs);
  const args = [...input];
  if (!args.includes('--port')) args.push('--port', '13080');
  // 先校验用户参数，避免未知参数或缺值被网络检测错误掩盖。
  const parsed = validateWebArgs(args, { allowMissingHost: true });
  if (parsed.host !== undefined || parsed.args.includes('--auto-host')) return parsed;
  const detected = await detectHost();
  return {
    ...validateWebArgs([...parsed.args, '--host', detected.host]),
    detectedInterface: detected.interfaceName,
  };
}

function serviceValues(config) {
  for (const key of ['deployDir', 'appDir', 'dataDir', 'nodeBin', 'userHome']) {
    absolutePath(config[key], key);
  }
  textValue(config.username, 'username');
  textValue(config.path, 'PATH');
  if (!Number.isInteger(config.uid) || config.uid <= 0 || !Number.isInteger(config.gid) || config.gid < 0) {
    throw new Error('系统服务必须以普通用户 UID 和有效 GID 运行，不能使用 root。');
  }
  const { args, host, port } = validateWebArgs(config.webArgs);
  if (config.host !== host || config.port !== port) throw new Error('服务监听地址与保存的 Web 参数不一致。');
  const autoHost = args.includes('--auto-host');
  return {
    command: autoHost
      ? [config.nodeBin, join(config.deployDir, 'service-dynamic-host.mjs'), ...args.filter(arg => arg !== '--auto-host')]
      : ['/bin/bash', join(config.deployDir, 'run.sh'), ...args],
    env: {
      HOME: config.userHome,
      PATH: config.path,
      DSH_HOME: config.dataDir,
    },
    stdout: join(config.dataDir, 'logs/harness-web.stdout.log'),
    stderr: join(config.dataDir, 'logs/harness-web.stderr.log'),
  };
}

function xml(value) {
  return String(value).replace(/[<>&"']/gu, (char) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[char]);
}

/**
 * 生成系统域 LaunchDaemon，以部署用户运行，并在进程退出后由 launchd 重启。
 * @param {object} config 已保存的部署路径、普通用户身份、环境 PATH 与 Web 参数。
 * @returns {string} 可由 plutil 校验的 plist；不包含运行凭据。
 */
export function renderLaunchdPlist(config) {
  const values = serviceValues(config);
  const string = (key, value) => `  <key>${xml(key)}</key><string>${xml(value)}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<!-- ${deploymentMarker(config)} -->
<dict>
${string('Label', SERVICE_LABEL)}
${string('UserName', config.username)}
${string('WorkingDirectory', config.appDir)}
  <key>ProgramArguments</key>
  <array>
${values.command.map((arg) => `    <string>${xml(arg)}</string>`).join('\n')}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(values.env).map(([key, value]) => `  ${string(key, value)}`).join('\n')}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ExitTimeOut</key><integer>30</integer>
  <key>Umask</key><integer>63</integer>
${string('StandardOutPath', values.stdout)}
${string('StandardErrorPath', values.stderr)}
</dict>
</plist>
`;
}

function systemdQuoted(value, commandArg = false) {
  let result = value.replace(/\\/gu, '\\\\').replace(/"/gu, '\\"').replace(/%/gu, '%%');
  // ExecStart 会进行环境变量展开；双美元保留参数内的原始美元符号。
  if (commandArg) result = result.replace(/\$/gu, '$$$$');
  return `"${result}"`;
}

function systemdDirectory(value) {
  // WorkingDirectory 读取原始路径，不使用 ExecStart 的引号规则；末尾 /. 防止空白被裁切或反斜杠续行。
  return `${value.replace(/%/gu, '%%')}/.`;
}

/**
 * 生成 systemd 系统服务，开机随 multi-user.target 启动，停止时回收整个进程组。
 * @param {object} config 已保存的部署路径、普通用户身份、环境 PATH 与 Web 参数。
 * @returns {string} 可安装至 /etc/systemd/system 的 unit 内容。
 */
export function renderSystemdUnit(config) {
  const values = serviceValues(config);
  return `# ${deploymentMarker(config)}
[Unit]
Description=Mubi Agent Harness Web
Wants=network-online.target
After=network-online.target
StartLimitIntervalSec=0

[Service]
Type=simple
User=${config.uid}
Group=${config.gid}
WorkingDirectory=${systemdDirectory(config.appDir)}
${Object.entries(values.env).map(([key, value]) => `Environment=${systemdQuoted(`${key}=${value}`)}`).join('\n')}
ExecStart=${values.command.map((arg) => systemdQuoted(arg, true)).join(' ')}
Restart=always
RestartSec=10
TimeoutStopSec=30
KillMode=control-group
UMask=0077
StandardOutput=append:${values.stdout.replace(/%/gu, '%%')}
StandardError=append:${values.stderr.replace(/%/gu, '%%')}

[Install]
WantedBy=multi-user.target
`;
}
