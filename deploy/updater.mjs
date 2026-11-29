/**
 * Mubi Agent Harness 事务在线更新器。
 * 供 CLI（mubi-agent update）与 Harness 左上角 Web 在线更新按钮共用同一套真实实现。
 * 升级过程严格保护用户数据目录（deploy/data、deploy/.service、deploy/.agent-node.json、deploy/.env），
 * 通过向运行中的守护子进程发送 SIGTERM 触发 LaunchDaemon/systemd 免 sudo 拉起新版本，
 * 健康校验失败时自动回滚至备份并向 Server 上报真实错误。
 */
import { spawn } from 'node:child_process';
import { chmod, copyFile, cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readInstalledVersion } from './heartbeat.mjs';
import {
  checkLatestUpdate,
  compareMubiVersions,
  downloadReleasePackage,
  getReleaseByVersion,
  loadAgentNodeConfig,
  reportUpdateStatus,
} from './server-client.mjs';

const deployDir = dirname(fileURLToPath(import.meta.url));
const defaultAppDir = dirname(deployDir);

/** 绝不允许在在线更新期间被覆盖或删除的客户端本地状态条目（位于 deploy/ 下）。 */
const PRESERVED_DEPLOY_ENTRIES = new Set([
  'data',
  '.service',
  '.agent-node.json',
  '.env',
  '.update-staging',
  '.update-backup',
  '.package-cache',
  'releases',
  'backups',
]);

function stateFilePath(appDir) {
  return join(appDir, 'deploy', '.service', 'update-state.json');
}

function lockFilePath(appDir) {
  return join(appDir, 'deploy', '.service', 'update.lock');
}

/** 原子写入更新任务状态文件，供 Web 轮询与 mubi-agent status 读取。 */
export async function writeUpdateState(appDir, state) {
  const file = stateFilePath(appDir);
  await mkdir(dirname(file), { recursive: true });
  const payload = {
    ...state,
    updatedAt: new Date().toISOString(),
  };
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
  await rename(tmp, file);
  return payload;
}

/** 读取最近一次更新状态；文件不存在时返回 idle。 */
export async function readUpdateState(appDir) {
  try {
    return JSON.parse(await readFile(stateFilePath(appDir), 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { state: 'idle', progress: 0, message: '', error: '' };
    }
    return { state: 'unknown', progress: 0, message: '', error: error.message };
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/** 获取进程级更新互斥锁，阻止 CLI 与 Web 并发触发同一台机器的替换操作。 */
async function acquireUpdateLock(appDir) {
  const file = lockFilePath(appDir);
  await mkdir(dirname(file), { recursive: true });
  try {
    const existing = JSON.parse(await readFile(file, 'utf8'));
    if (existing?.pid && existing.pid !== process.pid && isProcessAlive(existing.pid)) {
      throw new Error(`已有更新任务正在执行（PID ${existing.pid}），请稍候再试。`);
    }
  } catch (error) {
    if (error?.code !== 'ENOENT' && !(error instanceof SyntaxError)) {
      throw error;
    }
  }
  await writeFile(file, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + '\n', { mode: 0o600 });
  return async () => {
    await rm(file, { force: true }).catch(() => {});
  };
}

/** 默认解压实现：调用系统 tar 解压至独立临时目录。 */
async function defaultExtractArchive(archivePath, destDir) {
  await mkdir(destDir, { recursive: true });
  await new Promise((resolveDone, rejectDone) => {
    const child = spawn('tar', ['-xzf', archivePath, '-C', destDir], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', rejectDone);
    child.once('close', (code) => {
      if (code === 0) resolveDone();
      else rejectDone(new Error(`解压更新包失败（exit ${code}）：${stderr.trim()}`));
    });
  });
}

/** 默认重启实现：优先通过向当前运行进程发 SIGTERM 交由 LaunchDaemon/systemd 免 sudo 拉起，否则调用 service.mjs restart。 */
async function defaultRestartService(appDir, { targetPid } = {}) {
  if (Number.isInteger(targetPid) && targetPid > 0 && targetPid !== process.pid && isProcessAlive(targetPid)) {
    process.kill(targetPid, 'SIGTERM');
    return;
  }
  const serviceScript = join(appDir, 'deploy', 'service.mjs');
  const nodeBin = join(appDir, 'runtime', 'node', 'bin', 'node');
  const executable = await stat(nodeBin).then(() => nodeBin).catch(() => process.execPath);
  await new Promise((resolveDone, rejectDone) => {
    const child = spawn(executable, [serviceScript, 'restart'], { cwd: appDir, stdio: 'inherit' });
    child.once('error', rejectDone);
    child.once('close', (code) => {
      if (code === 0) resolveDone();
      else rejectDone(new Error(`重启服务失败（exit ${code}）`));
    });
  });
}

/** 默认健康检查：确认新版本 runtime/manifest.json 已落盘且本地服务在超时内恢复响应。 */
async function defaultWaitForHealth(appDir, expectedVersion, { healthUrl, timeoutMs = 60_000, intervalMs = 1500, fetchImpl = fetch } = {}) {
  const installed = await readInstalledVersion(appDir);
  const expectedClean = expectedVersion.replace(/^v/, '');
  if (!installed.packaged || installed.mubiVersion !== expectedClean) {
    throw new Error(`替换后版本清单校验失败：期望 ${expectedClean}，实际 ${installed.mubiVersion || '(空)'}`);
  }
  if (!healthUrl) {
    return;
  }
  const deadline = Date.now() + timeoutMs;
  let lastError = '服务未在超时时间内响应';
  while (Date.now() < deadline) {
    try {
      const response = await fetchImpl(healthUrl, { signal: AbortSignal.timeout(3000) });
      if (response.ok || response.status === 401 || response.status === 302) {
        return;
      }
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error?.message || String(error);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`新版本健康检查超时（${Math.round(timeoutMs / 1000)}s）：${lastError}`);
}

/** 备份现有 runtime/、bin/ 与包内 deploy/ 文件（严格排除用户数据与状态目录）。 */
async function backupCurrentInstall(appDir, backupDir) {
  await rm(backupDir, { recursive: true, force: true });
  await mkdir(join(backupDir, 'deploy'), { recursive: true });
  for (const dir of ['runtime', 'bin']) {
    const src = join(appDir, dir);
    if (await stat(src).then(() => true).catch(() => false)) {
      await cp(src, join(backupDir, dir), { recursive: true, verbatimSymlinks: true });
    }
  }
  const entries = await readdir(join(appDir, 'deploy'), { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (PRESERVED_DEPLOY_ENTRIES.has(entry.name)) continue;
    if (!entry.isFile()) continue;
    await copyFile(join(appDir, 'deploy', entry.name), join(backupDir, 'deploy', entry.name));
  }
}

/** 将已校验的新包文件原位替换到安装目录，保留用户数据与节点配置。 */
async function applyExtractedPackage(appDir, extractedRoot) {
  for (const dir of ['runtime', 'bin']) {
    const src = join(extractedRoot, dir);
    const dst = join(appDir, dir);
    await rm(dst, { recursive: true, force: true });
    await cp(src, dst, { recursive: true, verbatimSymlinks: true });
  }
  const deploySrc = join(extractedRoot, 'deploy');
  const deployDst = join(appDir, 'deploy');
  await mkdir(deployDst, { recursive: true });
  const entries = await readdir(deploySrc, { withFileTypes: true });
  for (const entry of entries) {
    if (PRESERVED_DEPLOY_ENTRIES.has(entry.name)) continue;
    if (!entry.isFile()) continue;
    const dstPath = join(deployDst, entry.name);
    await copyFile(join(deploySrc, entry.name), dstPath);
    if (entry.name.endsWith('.sh')) {
      await chmod(dstPath, 0o755);
    }
  }
  for (const extra of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
    const srcExtra = join(extractedRoot, extra);
    if (await stat(srcExtra).then(() => true).catch(() => false)) {
      await copyFile(srcExtra, join(appDir, extra));
    }
  }
}

/** 从备份目录完整恢复旧版本运行文件。 */
async function rollbackFromBackup(appDir, backupDir) {
  await applyExtractedPackage(appDir, backupDir);
}

/**
 * 检查 Server 是否有可用新版本。
 * @param {string} appDir
 * @param {object} [options]
 */
export async function checkForUpdate(appDir = defaultAppDir, { version: targetVersion, fetchImpl = fetch } = {}) {
  const installed = await readInstalledVersion(appDir);
  const config = await loadAgentNodeConfig(appDir);
  const currentVersion = installed.mubiVersion
    ? (installed.mubiVersion.startsWith('v') ? installed.mubiVersion : `v${installed.mubiVersion}`)
    : '';
  const release = targetVersion
    ? await getReleaseByVersion(config, targetVersion, { fetchImpl })
    : await checkLatestUpdate(config, { fetchImpl });

  if (!release || release.hasRelease === false || !release.version) {
    return {
      currentVersion,
      harnessVersion: installed.harnessVersion,
      platform: config.platform,
      packaged: installed.packaged,
      hasRelease: false,
      hasUpdate: false,
      latestVersion: '',
      releaseNotes: '',
      forceUpdate: false,
      checkedAt: new Date().toISOString(),
    };
  }
  const latestVersion = release.version;
  const hasUpdate = targetVersion
    ? latestVersion !== currentVersion
    : (!currentVersion || compareMubiVersions(latestVersion, currentVersion) > 0);
  const downloadPath = release.downloadPath
    || `/api/agent-client/updates/packages/${encodeURIComponent(latestVersion)}/download?platform=${encodeURIComponent(config.platform)}`;

  return {
    currentVersion,
    harnessVersion: installed.harnessVersion,
    platform: config.platform,
    packaged: installed.packaged,
    hasRelease: true,
    hasUpdate,
    latestVersion,
    name: release.name || latestVersion,
    releaseNotes: release.description || '',
    forceUpdate: Boolean(release.forceUpdate),
    sha256: release.sha256 || '',
    fileSize: release.fileSize || 0,
    downloadPath,
    checkedAt: new Date().toISOString(),
  };
}

/**
 * 执行完整事务在线更新（下载 → 校验 → 备份 → 原位替换 → 重启 → 健康校验 / 自动回滚）。
 */
export async function applyUpdate(appDir = defaultAppDir, {
  version: requestedVersion,
  source = 'cli',
  targetPid,
  healthUrl,
  fetchImpl = fetch,
  extractArchive = defaultExtractArchive,
  restartService = defaultRestartService,
  waitForHealth = defaultWaitForHealth,
  log = console.log,
} = {}) {
  const installed = await readInstalledVersion(appDir);
  if (!installed.packaged) {
    throw new Error('当前为源码开发态，不支持在线覆盖更新；请使用编译运行包安装后执行在线更新。');
  }
  const config = await loadAgentNodeConfig(appDir);
  const releaseLock = await acquireUpdateLock(appDir);
  const fromVersion = installed.mubiVersion ? `v${installed.mubiVersion.replace(/^v/, '')}` : '';
  const stagingRoot = join(appDir, 'deploy', '.update-staging');
  const backupRoot = join(appDir, 'deploy', '.update-backup', fromVersion || 'previous');

  const safeReport = async (payload) => {
    try {
      await reportUpdateStatus(config, { source, ...payload }, { fetchImpl });
    } catch {
      // 上报失败不掩盖真实更新结果
    }
  };

  let swapped = false;
  let targetVersion = requestedVersion || '';

  try {
    await writeUpdateState(appDir, {
      state: 'checking',
      fromVersion,
      toVersion: targetVersion,
      progress: 5,
      message: '正在检查可用更新...',
      error: '',
      source,
    });

    const check = await checkForUpdate(appDir, { version: requestedVersion, fetchImpl });
    if (!check.hasRelease) {
      const doneState = await writeUpdateState(appDir, {
        state: 'idle',
        fromVersion,
        toVersion: '',
        progress: 100,
        message: '当前平台暂无已发布版本',
        error: '',
        source,
      });
      return { updated: false, upToDate: true, message: '当前平台暂无已发布版本', state: doneState };
    }
    if (!check.hasUpdate && !requestedVersion) {
      const doneState = await writeUpdateState(appDir, {
        state: 'idle',
        fromVersion,
        toVersion: check.latestVersion,
        progress: 100,
        message: `当前已是最新版本 ${fromVersion}`,
        error: '',
        source,
      });
      return { updated: false, upToDate: true, message: `当前已是最新版本 ${fromVersion}`, state: doneState };
    }

    targetVersion = check.latestVersion;
    log?.(`发现目标版本：${fromVersion || '(未知)'} -> ${targetVersion}`);
    await safeReport({ version: targetVersion, status: 'running', progress: 10, message: `开始下载 ${targetVersion}` });
    await writeUpdateState(appDir, {
      state: 'downloading',
      fromVersion,
      toVersion: targetVersion,
      progress: 15,
      message: `正在下载 ${targetVersion}...`,
      error: '',
      source,
    });

    await rm(stagingRoot, { recursive: true, force: true });
    await mkdir(stagingRoot, { recursive: true });
    const archivePath = join(stagingRoot, `mubi-agent-harness-${targetVersion.replace(/^v/, '')}-${config.platform}.tar.gz`);
    const downloaded = await downloadReleasePackage(config, check.downloadPath, archivePath, {
      fetchImpl,
      onProgress(pct) {
        const mapped = 15 + Math.floor(pct * 0.45);
        void writeUpdateState(appDir, {
          state: 'downloading',
          fromVersion,
          toVersion: targetVersion,
          progress: mapped,
          message: `正在下载 ${targetVersion}（${pct}%）...`,
          error: '',
          source,
        }).catch(() => {});
      },
    });

    await writeUpdateState(appDir, {
      state: 'verifying',
      fromVersion,
      toVersion: targetVersion,
      progress: 65,
      message: '正在校验 SHA-256 与运行包清单...',
      error: '',
      source,
    });
    if (check.sha256 && downloaded.sha256 !== check.sha256.toLowerCase()) {
      throw new Error(`更新包 SHA-256 校验失败：期望 ${check.sha256}，实际 ${downloaded.sha256}`);
    }

    const extractDir = join(stagingRoot, 'extracted');
    await extractArchive(archivePath, extractDir);
    const extractedRoot = join(extractDir, `mubi-agent-harness-${targetVersion.replace(/^v/, '')}-${config.platform}`);
    const manifestPath = join(extractedRoot, 'runtime', 'manifest.json');
    let manifest;
    try {
      manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    } catch (error) {
      throw new Error(`解压后的更新包缺少有效 runtime/manifest.json：${error.message}`, { cause: error });
    }
    const pkgVer = (manifest.mubiVersion || manifest.harnessVersion || '').trim();
    if (manifest.formatVersion !== 1 || manifest.platform !== config.platform || pkgVer !== targetVersion.replace(/^v/, '')) {
      throw new Error(`更新包清单不匹配：期望 platform=${config.platform}, version=${targetVersion.replace(/^v/, '')}`);
    }

    await writeUpdateState(appDir, {
      state: 'applying',
      fromVersion,
      toVersion: targetVersion,
      progress: 75,
      message: '正在备份当前版本并原位替换运行文件...',
      error: '',
      source,
    });
    await safeReport({ version: targetVersion, status: 'running', progress: 75, message: '校验通过，正在替换运行文件' });

    await backupCurrentInstall(appDir, backupRoot);
    await applyExtractedPackage(appDir, extractedRoot);
    swapped = true;

    await writeUpdateState(appDir, {
      state: 'restarting',
      fromVersion,
      toVersion: targetVersion,
      progress: 88,
      message: '正在平滑重启服务并等待新版本就绪...',
      error: '',
      source,
    });
    await safeReport({ version: targetVersion, status: 'running', progress: 88, message: '正在重启服务并校验新版本' });

    await restartService(appDir, { targetPid });
    await waitForHealth(appDir, targetVersion, { healthUrl, fetchImpl });

    await rm(stagingRoot, { recursive: true, force: true }).catch(() => {});
    const finalState = await writeUpdateState(appDir, {
      state: 'succeeded',
      fromVersion,
      toVersion: targetVersion,
      progress: 100,
      message: `已成功更新到 ${targetVersion}`,
      error: '',
      source,
    });
    await safeReport({ version: targetVersion, status: 'succeeded', progress: 100, message: `已更新到 ${targetVersion}` });
    log?.(`更新完成：${fromVersion} -> ${targetVersion}`);
    return { updated: true, upToDate: false, fromVersion, toVersion: targetVersion, state: finalState };
  } catch (error) {
    let rollbackNote = '';
    if (swapped) {
      try {
        await rollbackFromBackup(appDir, backupRoot);
        await restartService(appDir, { targetPid }).catch(() => {});
        rollbackNote = `（已自动回滚至 ${fromVersion}）`;
      } catch (rollbackError) {
        rollbackNote = `（自动回滚失败：${rollbackError.message}）`;
      }
    }
    const reason = `${error.message}${rollbackNote}`;
    await writeUpdateState(appDir, {
      state: 'failed',
      fromVersion,
      toVersion: targetVersion,
      progress: 0,
      message: '更新失败',
      error: reason,
      source,
    });
    await safeReport({
      version: targetVersion || fromVersion,
      status: 'failed',
      progress: 0,
      message: '更新失败',
      error: reason,
    });
    throw new Error(reason, { cause: error });
  } finally {
    await releaseLock();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({
      args: process.argv.slice(2),
      options: {
        check: { type: 'boolean', default: false },
        apply: { type: 'boolean', default: false },
        version: { type: 'string' },
        'from-web': { type: 'boolean', default: false },
        'app-dir': { type: 'string' },
        'target-pid': { type: 'string' },
        'health-url': { type: 'string' },
      },
    });
    const appDir = values['app-dir'] ? resolve(values['app-dir']) : defaultAppDir;
    if (values.check) {
      const result = await checkForUpdate(appDir, { version: values.version });
      console.log(JSON.stringify(result, null, 2));
    } else if (values.apply) {
      const targetPid = values['target-pid'] ? Number.parseInt(values['target-pid'], 10) : undefined;
      await applyUpdate(appDir, {
        version: values.version,
        source: values['from-web'] ? 'web' : 'cli',
        targetPid: Number.isInteger(targetPid) ? targetPid : undefined,
        healthUrl: values['health-url'],
      });
    } else {
      console.error('用法：node deploy/updater.mjs --check | --apply [--version vX.Y.Z-mubi.N] [--from-web]');
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(`在线更新失败：${error.message}`);
    process.exitCode = 1;
  }
}
