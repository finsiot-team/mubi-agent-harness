/**
 * mubi-agent 全局运维 CLI。
 * 支持命令：status | info | start | stop | restart | update | version | help
 */
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectNodePlatformLabel, readInstalledVersion } from './heartbeat.mjs';
import { hasAgentNodeConfig, loadAgentNodeConfig, saveAgentNodeConfig, sendHeartbeat } from './server-client.mjs';
import { applyUpdate, checkForUpdate, readUpdateState } from './updater.mjs';

const deployDir = dirname(fileURLToPath(import.meta.url));
const defaultAppDir = dirname(deployDir);

const HELP_TEXT = `Mubi Agent Harness 管理命令

用法：
  mubi-agent <command> [options]

命令：
  status              查看服务运行状态、监听地址与开机自启状态
  info                查看版本、安装目录、绑定 Server 节点与更新状态
  start [args...]     启动服务并确保已注册开机自启（默认 --auto-host --port 13080）
  stop                停止运行中的服务
  restart             重启服务
  update [--check] [--version vX.Y.Z-mubi.N]
                      检查并在线更新到 Server 发布的最新版本（失败自动回滚）
  set-secret <secret> [--server <url>] [--node-id <id>]
                      更新节点签名密钥（先向 Server 验签通过后再原子写入，无需重启）
  version             输出当前版本号与运行平台
  help                显示本帮助信息

提示：
  底层原生命令仍可通过 deploy/dsh.sh 调用。`;

function runSubScript(nodeBin, scriptPath, args, cwd) {
  return new Promise((resolveCode, rejectErr) => {
    const child = spawn(nodeBin, [scriptPath, ...args], { cwd, stdio: 'inherit' });
    child.once('error', rejectErr);
    child.once('close', (code) => resolveCode(code ?? 1));
  });
}

async function readServiceMeta(appDir) {
  try {
    return JSON.parse(await readFile(join(appDir, 'deploy', '.service', 'service.json'), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 执行 mubi-agent 子命令，返回进程退出码。
 * 供测试直接注入依赖调用，不依赖全局环境变量。
 */
export async function runMubiAgentCli(argv, {
  appDir = defaultAppDir,
  nodeBin = process.execPath,
  runService = (args) => runSubScript(nodeBin, join(appDir, 'deploy', 'service.mjs'), args, appDir),
  checkUpdate = (opts) => checkForUpdate(appDir, opts),
  performUpdate = (opts) => applyUpdate(appDir, opts),
  verifySecret = (config, payload) => sendHeartbeat(config, payload),
  stdout = (line) => console.log(line),
  stderr = (line) => console.error(line),
} = {}) {
  const [rawCommand = 'help', ...rest] = argv;
  const command = rawCommand.replace(/^--/, '');

  switch (command) {
    case 'help':
    case '-h': {
      stdout(HELP_TEXT);
      return 0;
    }

    case 'version':
    case '-v': {
      const info = await readInstalledVersion(appDir);
      const display = info.mubiVersion ? `v${info.mubiVersion.replace(/^v/, '')}` : '(未知)';
      stdout(`mubi-agent ${display} (${info.platform}, upstream ${info.harnessVersion || 'unknown'})`);
      return 0;
    }

    case 'info': {
      const info = await readInstalledVersion(appDir);
      const serviceMeta = await readServiceMeta(appDir);
      const updateState = await readUpdateState(appDir);
      const bound = await hasAgentNodeConfig(appDir);
      let serverUrl = '(未绑定)';
      let nodeId = '(未绑定)';
      if (bound) {
        try {
          const cfg = await loadAgentNodeConfig(appDir);
          serverUrl = cfg.serverUrl;
          nodeId = cfg.nodeId;
        } catch (error) {
          serverUrl = `(配置异常: ${error.message})`;
        }
      }
      const lines = [
        `Mubi 版本：    ${info.mubiVersion ? `v${info.mubiVersion.replace(/^v/, '')}` : '(未知)'}`,
        `上游基线：     ${info.harnessVersion || '(未知)'}`,
        `运行平台：     ${info.platform}`,
        `运行模式：     ${info.packaged ? '编译运行包（支持在线更新）' : '源码开发态'}`,
        `安装目录：     ${appDir}`,
        `数据目录：     ${join(appDir, 'deploy', 'data')}`,
        `绑定 Server：  ${serverUrl}`,
        `节点 ID：      ${nodeId}`,
        `监听参数：     ${serviceMeta?.args ? serviceMeta.args.join(' ') : '(未注册系统服务)'}`,
        `最近更新状态： ${updateState.state || 'idle'}${updateState.toVersion ? ` (${updateState.toVersion})` : ''}${updateState.error ? ` - ${updateState.error}` : ''}`,
      ];
      stdout(lines.join('\n'));
      return 0;
    }

    case 'status': {
      const code = await runService(['status', ...rest]);
      const updateState = await readUpdateState(appDir);
      if (updateState?.state && updateState.state !== 'idle') {
        stdout(`更新状态：${updateState.state} (${updateState.progress ?? 0}%) ${updateState.message || ''}${updateState.error ? ` | 错误：${updateState.error}` : ''}`);
      }
      return code;
    }

    case 'start': {
      const hasHostOrAuto = rest.some((arg) => arg === '--host' || arg === '--auto-host' || arg.startsWith('--host='));
      const startArgs = rest.length === 0
        ? ['start', '--auto-host', '--port', '13080']
        : ['start', ...(hasHostOrAuto ? rest : ['--auto-host', ...rest])];
      return await runService(startArgs);
    }

    case 'stop':
      return await runService(['stop', ...rest]);

    case 'restart':
      return await runService(['restart', ...rest]);

    case 'update': {
      const checkOnly = rest.includes('--check');
      const versionIdx = rest.indexOf('--version');
      const targetVersion = versionIdx >= 0 ? rest[versionIdx + 1] : undefined;
      if (checkOnly) {
        const result = await checkUpdate({ version: targetVersion });
        if (!result.hasRelease) {
          stdout(`当前版本：${result.currentVersion || '(未知)'}，平台 ${result.platform} 暂无已发布版本。`);
          return 0;
        }
        if (!result.hasUpdate) {
          stdout(`当前已是最新版本 ${result.currentVersion}。`);
          return 0;
        }
        stdout(`发现新版本：${result.currentVersion || '(未知)'} -> ${result.latestVersion}${result.forceUpdate ? '（强制更新）' : ''}`);
        if (result.releaseNotes) {
          stdout(`更新说明：\n${result.releaseNotes}`);
        }
        stdout('执行 `mubi-agent update` 立即更新。');
        return 0;
      }
      const outcome = await performUpdate({ version: targetVersion, source: 'cli', log: stdout });
      if (outcome.upToDate) {
        stdout(outcome.message);
      }
      return 0;
    }

    case 'set-secret': {
      let nextSecret = '';
      let serverOverride = '';
      let nodeIdOverride = '';
      for (let i = 0; i < rest.length; i += 1) {
        const token = rest[i];
        if (token === '--server') {
          serverOverride = String(rest[i + 1] ?? '').trim();
          i += 1;
        } else if (token === '--node-id') {
          nodeIdOverride = String(rest[i + 1] ?? '').trim();
          i += 1;
        } else if (!token.startsWith('-') && !nextSecret) {
          nextSecret = token.trim();
        }
      }
      if (!nextSecret) {
        stderr('用法：mubi-agent set-secret <new-secret> [--server <url>] [--node-id <id>]');
        return 1;
      }
      let existing = null;
      if (await hasAgentNodeConfig(appDir)) {
        try {
          existing = await loadAgentNodeConfig(appDir);
        } catch {
          existing = null;
        }
      }
      const info = await readInstalledVersion(appDir);
      const nextConfig = {
        serverUrl: (serverOverride || existing?.serverUrl || '').replace(/\/+$/, ''),
        nodeId: nodeIdOverride || existing?.nodeId || '',
        nodeSecret: nextSecret,
        platform: existing?.platform || info.platform,
      };
      if (!nextConfig.serverUrl || !nextConfig.nodeId) {
        stderr('缺少 Server 地址或节点 ID：当前未绑定节点时请同时传入 --server 与 --node-id。');
        return 1;
      }
      // 先用新密钥向 Server 发送一次心跳验签，验签通过后才原子覆盖本地配置，避免输错密钥导致原配置损坏。
      const version = info.mubiVersion
        ? (info.mubiVersion.startsWith('v') ? info.mubiVersion : `v${info.mubiVersion}`)
        : '';
      await verifySecret(nextConfig, {
        nodeName: hostname(),
        agentVersion: version,
        platform: await detectNodePlatformLabel(),
        uptimeSeconds: 0,
      });
      await saveAgentNodeConfig(appDir, nextConfig);
      stdout(`节点 ${nextConfig.nodeId} 密钥已验证并更新成功（运行中的服务将自动生效，无需重启）。`);
      return 0;
    }

    default:
      stderr(`未知命令：${rawCommand}\n`);
      stdout(HELP_TEXT);
      return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await runMubiAgentCli(process.argv.slice(2));
  } catch (error) {
    console.error(`mubi-agent 执行失败：${error.message}`);
    process.exitCode = 1;
  }
}
