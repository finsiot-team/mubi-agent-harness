/**
 * Mubi Server 节点签名通信客户端。
 * 严格对齐 mubi-server/server-api/pkg/api/admin_agent_auth.go 的 HMAC-SHA256 签名规范，
 * 供 heartbeat、updater、mubi-agent CLI 及 Harness Host 更新桥接复用。
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { access, chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const AGENT_NODE_CONFIG_RELATIVE = join('deploy', '.agent-node.json');

/**
 * 读取并校验客户端节点绑定配置（deploy/.agent-node.json）。
 * 未绑定或缺少关键字段时抛出明确错误，绝不返回伪造配置。
 * @param {string} appDir Harness 安装根目录。
 * @returns {Promise<{serverUrl: string, nodeId: string, nodeSecret: string, platform: string, configPath: string}>}
 */
export async function loadAgentNodeConfig(appDir) {
  const configPath = join(appDir, AGENT_NODE_CONFIG_RELATIVE);
  let raw;
  try {
    raw = await readFile(configPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new Error(`未找到 Server 节点绑定配置（${configPath}），请先使用 Server 一键安装命令完成绑定。`);
    }
    throw new Error(`读取节点绑定配置失败：${error.message}`, { cause: error });
  }
  const info = await stat(configPath);
  if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) {
    await chmod(configPath, 0o600).catch(() => {});
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`节点绑定配置 JSON 格式无效（${configPath}）：${error.message}`, { cause: error });
  }
  const serverUrl = typeof parsed?.serverUrl === 'string' ? parsed.serverUrl.trim().replace(/\/+$/, '') : '';
  const nodeId = typeof parsed?.nodeId === 'string' ? parsed.nodeId.trim() : '';
  const nodeSecret = typeof parsed?.nodeSecret === 'string' ? parsed.nodeSecret.trim() : '';
  const platform = typeof parsed?.platform === 'string' && parsed.platform.trim()
    ? parsed.platform.trim()
    : `${process.platform}-${process.arch}`;
  if (!serverUrl || !nodeId || !nodeSecret) {
    throw new Error(`节点绑定配置不完整（${configPath}），缺少 serverUrl、nodeId 或 nodeSecret。`);
  }
  return { serverUrl, nodeId, nodeSecret, platform, configPath };
}

/**
 * 原子写入客户端节点绑定配置（deploy/.agent-node.json），权限严格锁定为 0600。
 * @param {string} appDir Harness 安装根目录。
 * @param {{serverUrl: string, nodeId: string, nodeSecret: string, platform?: string}} config
 * @returns {Promise<string>} 写入的配置路径。
 */
export async function saveAgentNodeConfig(appDir, { serverUrl, nodeId, nodeSecret, platform }) {
  const cleanServerUrl = String(serverUrl ?? '').trim().replace(/\/+$/, '');
  const cleanNodeId = String(nodeId ?? '').trim();
  const cleanNodeSecret = String(nodeSecret ?? '').trim();
  const cleanPlatform = String(platform ?? '').trim() || `${process.platform}-${process.arch}`;
  if (!cleanServerUrl || !cleanNodeId || !cleanNodeSecret) {
    throw new Error('serverUrl、nodeId、nodeSecret 均不能为空。');
  }
  const configPath = join(appDir, AGENT_NODE_CONFIG_RELATIVE);
  await mkdir(dirname(configPath), { recursive: true });
  const tmpPath = `${configPath}.${process.pid}.tmp`;
  const content = JSON.stringify({
    serverUrl: cleanServerUrl,
    nodeId: cleanNodeId,
    nodeSecret: cleanNodeSecret,
    platform: cleanPlatform,
  }, null, 2) + '\n';
  await writeFile(tmpPath, content, { mode: 0o600 });
  await rename(tmpPath, configPath);
  if (process.platform !== 'win32') {
    await chmod(configPath, 0o600);
  }
  return configPath;
}

/**
 * 检查节点是否已存在绑定配置（不暴露明文密钥）。
 * @param {string} appDir Harness 安装根目录。
 * @returns {Promise<boolean>}
 */
export async function hasAgentNodeConfig(appDir) {
  try {
    await access(join(appDir, AGENT_NODE_CONFIG_RELATIVE));
    return true;
  } catch {
    return false;
  }
}

/**
 * 规范化请求路径与查询参数，确保与 Go 端 url.Values.Encode() 排序规则完全一致。
 * @param {string} pathWithQuery 例如 /api/agent-client/updates/latest?platform=darwin-arm64
 * @returns {string}
 */
export function canonicalizeAgentPath(pathWithQuery) {
  const url = new URL(pathWithQuery, 'http://local.invalid');
  const entries = [...url.searchParams.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const sorted = new URLSearchParams(entries).toString();
  return sorted ? `${url.pathname}?${sorted}` : url.pathname;
}

/**
 * 计算 Agent 节点签名请求头。
 * @param {object} params
 * @param {string} params.nodeId
 * @param {string} params.nodeSecret
 * @param {string} params.method
 * @param {string} params.pathWithQuery
 * @param {Buffer|string} [params.body]
 * @param {string} [params.timestamp]
 * @param {string} [params.nonce]
 * @returns {Record<string, string>}
 */
export function buildAgentSignatureHeaders({
  nodeId,
  nodeSecret,
  method,
  pathWithQuery,
  body = '',
  timestamp = String(Math.floor(Date.now() / 1000)),
  nonce = randomBytes(12).toString('hex'),
}) {
  const canonicalPath = canonicalizeAgentPath(pathWithQuery);
  const bodyBuffer = Buffer.isBuffer(body) ? body : Buffer.from(body ?? '', 'utf8');
  const bodyHash = createHash('sha256').update(bodyBuffer).digest('hex');
  const payload = [method.toUpperCase(), canonicalPath, timestamp, nonce, bodyHash].join('\n');
  const signature = createHmac('sha256', nodeSecret).update(payload).digest('hex');
  return {
    'X-Agent-Node-Id': nodeId,
    'X-Agent-Timestamp': timestamp,
    'X-Agent-Nonce': nonce,
    'X-Agent-Signature': signature,
  };
}

/**
 * 解析版本号为 [major, minor, patch, mubiPatch]，对齐服务端 compareAgentVersions 规则。
 * @param {string} version 例如 0.2.3-mubi.2 或 v0.2.3-mubi.2
 * @returns {[number, number, number, number]}
 */
export function parseMubiVersionParts(version) {
  const trimmed = String(version ?? '').trim().replace(/^v/, '');
  const idx = trimmed.indexOf('-mubi.');
  const base = idx >= 0 ? trimmed.slice(0, idx) : trimmed;
  const mubiPatch = idx >= 0 ? Number.parseInt(trimmed.slice(idx + '-mubi.'.length), 10) || 0 : 0;
  const parts = base.split('.').map((p) => Number.parseInt(p, 10) || 0);
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, mubiPatch];
}

/**
 * 比较两个 Mubi Harness 版本号；返回值 >0 表示 left 更新，<0 表示 right 更新，0 表示相同。
 */
export function compareMubiVersions(left, right) {
  const a = parseMubiVersionParts(left);
  const b = parseMubiVersionParts(right);
  for (let i = 0; i < 4; i++) {
    if (a[i] > b[i]) return 1;
    if (a[i] < b[i]) return -1;
  }
  const cleanLeft = String(left ?? '').trim().replace(/^v/, '');
  const cleanRight = String(right ?? '').trim().replace(/^v/, '');
  return cleanLeft === cleanRight ? 0 : (cleanLeft > cleanRight ? 1 : -1);
}

/** 发起带节点签名的 JSON API 请求并解包 Server 统一响应。 */
async function signedJsonRequest(config, method, pathWithQuery, bodyObj, { fetchImpl = fetch, timeoutMs = 15_000 } = {}) {
  const body = bodyObj === undefined ? '' : JSON.stringify(bodyObj);
  const headers = {
    ...buildAgentSignatureHeaders({
      nodeId: config.nodeId,
      nodeSecret: config.nodeSecret,
      method,
      pathWithQuery,
      body,
    }),
    ...(bodyObj === undefined ? {} : { 'Content-Type': 'application/json' }),
  };
  const response = await fetchImpl(`${config.serverUrl}${pathWithQuery}`, {
    method,
    headers,
    body: bodyObj === undefined ? undefined : body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`Server 返回非 JSON 响应（HTTP ${response.status}）：${text.slice(0, 200)}`);
  }
  if (!response.ok || parsed?.success === false || (parsed?.code !== undefined && parsed.code !== 0 && parsed.code !== 200)) {
    const message = parsed?.msg || parsed?.message || `HTTP ${response.status}`;
    throw new Error(`Server 接口 ${pathWithQuery} 失败：${message}`);
  }
  return parsed?.data ?? parsed;
}

/** 查询当前节点对应平台的最新已发布版本。 */
export async function checkLatestUpdate(config, options) {
  const path = `/api/agent-client/updates/latest?platform=${encodeURIComponent(config.platform)}`;
  return await signedJsonRequest(config, 'GET', path, undefined, options);
}

/** 按指定版本号查询已发布版本元数据。 */
export async function getReleaseByVersion(config, version, options) {
  const normalized = version.startsWith('v') ? version : `v${version}`;
  const path = `/api/agent-client/updates/releases/${encodeURIComponent(normalized)}?platform=${encodeURIComponent(config.platform)}`;
  return await signedJsonRequest(config, 'GET', path, undefined, options);
}

/** 上报客户端在线心跳与当前版本号、运行平台。 */
export async function sendHeartbeat(config, payload, options) {
  return await signedJsonRequest(config, 'POST', '/api/agent-client/heartbeat', payload, options);
}

/** 上报在线更新执行进度、成功或失败回滚结果。 */
export async function reportUpdateStatus(config, payload, options) {
  return await signedJsonRequest(config, 'POST', '/api/agent-client/updates/status', payload, options);
}

/** 上报节点当前已安装的插件清单，供 Server 插件市场「安装清单」实时展示。 */
export async function reportPluginInventory(config, plugins, options) {
  return await signedJsonRequest(config, 'PUT', '/api/agent-client/plugin-inventory', { plugins }, options);
}

/**
 * 签名下载版本包到指定路径，同时流式计算 SHA-256 摘要，避免临时半成品冒充完整包。
 * @param {object} config
 * @param {string} downloadPath 服务端返回的 downloadPath（如 /api/agent-client/updates/packages/v0.2.3-mubi.2/download?platform=darwin-arm64）
 * @param {string} destPath 目标保存路径
 * @param {object} [options]
 * @returns {Promise<{sha256: string, bytes: number}>}
 */
export async function downloadReleasePackage(config, downloadPath, destPath, { fetchImpl = fetch, timeoutMs = 600_000, onProgress } = {}) {
  const headers = buildAgentSignatureHeaders({
    nodeId: config.nodeId,
    nodeSecret: config.nodeSecret,
    method: 'GET',
    pathWithQuery: downloadPath,
  });
  const response = await fetchImpl(`${config.serverUrl}${downloadPath}`, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok || !response.body) {
    const detail = await response.text().catch(() => '');
    throw new Error(`下载更新包失败（HTTP ${response.status}）：${detail.slice(0, 200)}`);
  }
  const totalBytes = Number(response.headers.get('content-length') || 0);
  await mkdir(dirname(destPath), { recursive: true });
  const pendingPath = `${destPath}.${process.pid}.part`;
  const hash = createHash('sha256');
  let bytes = 0;
  try {
    const source = Readable.fromWeb(response.body);
    source.on('data', (chunk) => {
      hash.update(chunk);
      bytes += chunk.length;
      if (onProgress && totalBytes > 0) {
        onProgress(Math.min(100, Math.floor((bytes / totalBytes) * 100)), bytes, totalBytes);
      }
    });
    await pipeline(source, createWriteStream(pendingPath, { mode: 0o600 }));
    await rename(pendingPath, destPath);
    return { sha256: hash.digest('hex'), bytes };
  } finally {
    await rm(pendingPath, { force: true });
  }
}
