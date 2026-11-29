/**
 * Harness 客户端周期心跳与插件安装清单上报模块。
 * 在已绑定 Server 节点（存在 deploy/.agent-node.json）时定时上报版本、平台与运行时长，
 * 并在启动及插件清单变更时自动同步 PUT /api/agent-client/plugin-inventory。
 */
import { access, readFile, readdir } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { hasAgentNodeConfig, loadAgentNodeConfig, reportPluginInventory, sendHeartbeat } from './server-client.mjs';

/**
 * 识别当前客户端节点类型/平台标识，与 Server 端 Edge 节点管理的节点类型口径保持一致：
 * Apple Silicon / Linux GPU / Linux CPU / Windows GPU / Linux x86_64。
 * @returns {Promise<string>}
 */
export async function detectNodePlatformLabel(platform = process.platform, arch = process.arch) {
  if (platform === 'darwin') {
    return arch === 'arm64' ? 'Apple Silicon' : 'macOS Intel';
  }
  if (platform === 'win32') {
    return 'Windows GPU';
  }
  if (platform === 'linux') {
    const hasGpu = await access('/dev/nvidia0').then(() => true).catch(() => false);
    if (hasGpu) return 'Linux GPU';
    return arch === 'x64' ? 'Linux x86_64' : 'Linux CPU';
  }
  return `${platform}-${arch}`;
}

/**
 * 扫描 DSH_HOME/profiles/<profile>/package.json 及对应 node_modules 收集当前节点真实已安装的插件清单。
 * @param {string} appDir Harness 根目录。
 * @param {string} [dshHome] 可选数据目录，默认取 DSH_HOME 或 <appDir>/deploy/data。
 * @returns {Promise<Array<{packageName: string, version: string}>>}
 */
export async function collectInstalledPlugins(appDir, dshHome = process.env.DSH_HOME?.trim() || join(appDir, 'deploy', 'data')) {
  const profilesDir = join(dshHome, 'profiles');
  let entries;
  try {
    entries = await readdir(profilesDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const seen = new Set();
  const plugins = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const profileDir = join(profilesDir, entry.name);
    let pkgJson;
    try {
      pkgJson = JSON.parse(await readFile(join(profileDir, 'package.json'), 'utf8'));
    } catch {
      continue;
    }
    const deps = pkgJson?.dependencies && typeof pkgJson.dependencies === 'object' ? pkgJson.dependencies : {};
    for (const [packageName, rawSpec] of Object.entries(deps)) {
      const name = String(packageName).trim();
      if (!name) continue;
      let version = '';
      // 优先读取实际安装到 node_modules（含 isolated 软链）里的精确版本号。
      try {
        const installedPkg = JSON.parse(
          await readFile(join(profileDir, 'node_modules', ...name.split('/'), 'package.json'), 'utf8'),
        );
        if (typeof installedPkg?.version === 'string') {
          version = installedPkg.version.trim();
        }
      } catch {
        // 未解析到 node_modules 时回退到 dependencies 中声明的清洗后版本
      }
      if (!version && typeof rawSpec === 'string') {
        version = rawSpec.trim().replace(/^[~^=v]+/, '');
      }
      if (!version) continue;
      const key = `${name}@${version}`;
      if (seen.has(key)) continue;
      seen.add(key);
      plugins.push({ packageName: name, version });
    }
  }
  plugins.sort((a, b) => (a.packageName === b.packageName ? a.version.localeCompare(b.version) : a.packageName.localeCompare(b.packageName)));
  return plugins;
}

/**
 * 读取当前运行包的 Mubi 版本号；优先读取 runtime/manifest.json，开发态读取 deploy/version.json。
 * @param {string} appDir
 * @returns {Promise<{mubiVersion: string, harnessVersion: string, platform: string, packaged: boolean}>}
 */
export async function readInstalledVersion(appDir) {
  try {
    const manifest = JSON.parse(await readFile(join(appDir, 'runtime', 'manifest.json'), 'utf8'));
    const mubiVersion = (manifest.mubiVersion || manifest.harnessVersion || '').trim();
    const harnessVersion = (manifest.harnessVersion || '').trim();
    const platform = (manifest.platform || `${process.platform}-${process.arch}`).trim();
    return { mubiVersion, harnessVersion, platform, packaged: true };
  } catch {
    // 源码开发态读取 deploy/version.json
    try {
      const versionDoc = JSON.parse(await readFile(join(appDir, 'deploy', 'version.json'), 'utf8'));
      return {
        mubiVersion: String(versionDoc.version || '').trim(),
        harnessVersion: String(versionDoc.upstreamVersion || '').trim(),
        platform: `${process.platform}-${process.arch}`,
        packaged: false,
      };
    } catch {
      return {
        mubiVersion: '',
        harnessVersion: '',
        platform: `${process.platform}-${process.arch}`,
        packaged: false,
      };
    }
  }
}

/**
 * 启动定时心跳循环；未绑定节点配置时静默返回空停止函数，避免影响纯离线/开发运行。
 * @param {object} options
 * @param {string} options.appDir
 * @param {number} [options.intervalMs=30000]
 * @param {Function} [options.onError]
 * @returns {Promise<{stop: () => void, active: boolean}>}
 */
export async function startHeartbeatLoop({ appDir, intervalMs = 30_000, onError } = {}) {
  if (!await hasAgentNodeConfig(appDir)) {
    return { stop() {}, active: false };
  }
  const startedAt = Date.now();
  let stopped = false;
  let timer;
  let lastInventoryDigest = '';

  async function beat() {
    if (stopped) return;
    try {
      const config = await loadAgentNodeConfig(appDir);
      const info = await readInstalledVersion(appDir);
      const version = info.mubiVersion
        ? (info.mubiVersion.startsWith('v') ? info.mubiVersion : `v${info.mubiVersion}`)
        : '';
      const platformLabel = await detectNodePlatformLabel();
      await sendHeartbeat(config, {
        nodeName: hostname(),
        agentVersion: version,
        platform: platformLabel,
        uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      });
      // 仅在首次心跳或本机插件清单发生变化时上报，避免每次心跳重复刷库。
      const plugins = await collectInstalledPlugins(appDir);
      const digest = JSON.stringify(plugins);
      if (digest !== lastInventoryDigest) {
        await reportPluginInventory(config, plugins);
        lastInventoryDigest = digest;
      }
    } catch (error) {
      onError?.(error);
    }
  }

  void beat();
  timer = setInterval(() => {
    void beat();
  }, intervalMs);
  timer.unref?.();

  return {
    active: true,
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
