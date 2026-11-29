/**
 * 将 deploy/package.sh 构建出的 Harness 运行包自动上传到 mubi-server 的 Agent 版本管理。
 * 同时供 GitHub Actions 流水线与本地手工发包调用，复用 POST /api/external/releases/harness/upload。
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { openAsBlob } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const deployDir = dirname(fileURLToPath(import.meta.url));
const repoDir = dirname(deployDir);

async function sha256File(filePath) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

/** 从最近一个版本标签到当前 HEAD 提取简明更新日志；失败时回退到当前提交摘要。 */
function collectReleaseNotes(tag) {
  try {
    const prevTag = execFileSync('git', ['describe', '--tags', '--abbrev=0', `${tag}^`], {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const log = execFileSync('git', ['log', `${prevTag}..${tag}`, '--no-merges', '--pretty=format:- %s (%h)'], {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (log) return log;
  } catch {
    // 首个标签或浅克隆时退回最近提交记录
  }
  try {
    return execFileSync('git', ['log', '-n', '10', '--no-merges', '--pretty=format:- %s (%h)'], {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

export async function uploadHarnessRelease({
  serverUrl,
  uploadKey,
  filePath,
  version,
  platform,
  name,
  description,
  fetchImpl = fetch,
}) {
  const baseUrl = String(serverUrl || '').trim().replace(/\/+$/, '');
  const key = String(uploadKey || '').trim();
  if (!baseUrl) throw new Error('缺少 MUBI_SERVER_URL（或 --server）');
  if (key.length < 32) throw new Error('缺少有效的 MUBI_RELEASE_UPLOAD_KEY（长度至少 32 字符）');
  if (!['darwin-arm64', 'linux-x64'].includes(platform)) {
    throw new Error(`不支持的平台：${platform}（仅支持 darwin-arm64 或 linux-x64）`);
  }

  const normalizedVersion = version.startsWith('v') ? version : `v${version}`;
  const expectedFileName = `mubi-agent-harness-${normalizedVersion.slice(1)}-${platform}.tar.gz`;
  const actualFileName = basename(filePath);
  if (actualFileName !== expectedFileName) {
    throw new Error(`包文件名不匹配：期望 ${expectedFileName}，实际 ${actualFileName}`);
  }

  const digest = await sha256File(filePath);
  const blob = await openAsBlob(filePath, { type: 'application/gzip' });
  const form = new FormData();
  form.append('version', normalizedVersion);
  form.append('platform', platform);
  form.append('name', (name || `Mubi Agent Harness ${normalizedVersion} (${platform})`).slice(0, 200));
  form.append('description', (description || '').slice(0, 60_000));
  form.append('sha256', digest);
  form.append('file', blob, actualFileName);

  const endpoint = `${baseUrl}/api/external/releases/harness/upload`;
  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
    },
    body: form,
    signal: AbortSignal.timeout(1_800_000),
  });
  const text = await response.text();
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`上传失败（HTTP ${response.status}）：${text.slice(0, 300)}`);
  }
  if (!response.ok || parsed?.success === false || (parsed?.code !== undefined && parsed.code !== 0 && parsed.code !== 200)) {
    throw new Error(`上传到 mubi-server 失败（HTTP ${response.status}）：${parsed?.msg || parsed?.message || text.slice(0, 300)}`);
  }
  return {
    version: normalizedVersion,
    platform,
    fileName: actualFileName,
    sha256: digest,
    data: parsed?.data ?? parsed,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({
      args: process.argv.slice(2),
      options: {
        file: { type: 'string' },
        version: { type: 'string' },
        platform: { type: 'string' },
        name: { type: 'string' },
        description: { type: 'string' },
        'notes-file': { type: 'string' },
        server: { type: 'string' },
      },
    });
    if (!values.file || !values.platform) {
      throw new Error('用法：node deploy/upload-release.mjs --file <tar.gz> --platform darwin-arm64|linux-x64 [--version vX.Y.Z-mubi.N] [--server <url>]');
    }
    let version = values.version?.trim();
    if (!version) {
      const versionDoc = JSON.parse(await readFile(join(deployDir, 'version.json'), 'utf8'));
      version = `v${String(versionDoc.version || '').trim()}`;
    }
    let description = values.description ?? '';
    if (!description && values['notes-file']) {
      description = await readFile(values['notes-file'], 'utf8');
    }
    if (!description) {
      description = collectReleaseNotes(version);
    }
    const result = await uploadHarnessRelease({
      serverUrl: values.server || process.env.MUBI_SERVER_URL,
      uploadKey: process.env.MUBI_RELEASE_UPLOAD_KEY,
      filePath: resolve(values.file),
      version,
      platform: values.platform,
      name: values.name,
      description,
    });
    console.log(`上传成功：${result.fileName} (version=${result.version}, platform=${result.platform}, sha256=${result.sha256})`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
