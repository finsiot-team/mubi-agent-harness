/**
 * 将 deploy/package.sh 构建出的 Harness 运行包自动上传到 mubi-server 的 Agent 版本管理。
 * 同时供 GitHub Actions 流水线与本地手工发包调用，复用 POST /api/external/releases/harness/upload。
 */
import { createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const deployDir = dirname(fileURLToPath(import.meta.url));
const repoDir = dirname(deployDir);

async function requestHarnessUpload({ serverUrl, uploadKey, formArgs = [], label, timeout }) {
  const baseUrl = String(serverUrl || '').trim().replace(/\/+$/, '');
  const key = String(uploadKey || '').trim();
  if (!baseUrl) throw new Error('缺少 MUBI_SERVER_URL（或 --server）');
  if (key.length < 32 || /[\r\n]/.test(key)) throw new Error('缺少有效的 MUBI_RELEASE_UPLOAD_KEY（长度至少 32 字符，且不可换行）');

  // 大包校验及存储可能超过 Fetch 默认的响应头等待期限。curl 只使用显式总时限，并把上传字节数和首字节耗时留给诊断。
  const endpoint = `${baseUrl}/api/external/releases/harness/upload`;
  const { error, output } = await new Promise((resolveRequest) => {
    const child = execFile('curl', [
      '--disable', '--silent', '--show-error', '--globoff', '--proto', '=http,https', '--request', 'POST',
      '--connect-timeout', '15', '--max-time', String(timeout), '--header', '@-', '--header', 'Expect:',
      '--write-out', '\n%{http_code}\t%{size_upload}\t%{time_starttransfer}\t%{time_total}',
      ...formArgs, '--url', endpoint,
    ], { maxBuffer: 1 << 20 }, (error, output) => resolveRequest({ error, output }));
    // 上传密钥只经 stdin 传入，避免出现在 curl 命令参数和错误日志中。
    child.stdin.on('error', () => {});
    child.stdin.end(`Authorization: Bearer ${key}\n`);
  });
  const stats = /\n([0-9]{3})\t([0-9]+)\t([0-9.]+)\t([0-9.]+)$/.exec(output);
  const status = Number(stats?.[1] ?? 0);
  const timing = stats ? `，发送 ${stats[2]} 字节，首字节 ${stats[3]} 秒，总计 ${stats[4]} 秒` : '';
  if (error) {
    const reason = error.code === 'ENOENT' ? '未安装 curl' : `curl 退出码 ${error.code ?? error.signal ?? '未知'}`;
    throw new Error(`${label}失败（${reason}${status ? `，HTTP ${status}` : ''}${timing}）`);
  }

  let data;
  try {
    data = JSON.parse(output.slice(0, stats?.index ?? output.length));
  } catch {
    // 网关可能回传 HTML 或 URL，保留状态码即可定位这一类拒绝。
    throw new Error(`${label}返回 HTTP ${status}，响应格式不是 Server JSON${timing}`);
  }
  return { status, data };
}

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
}) {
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
  const quotedPath = filePath.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
  const formArgs = [
    '--form-string', `version=${normalizedVersion}`,
    '--form-string', `platform=${platform}`,
    '--form-string', `name=${(name || `Mubi Agent Harness ${normalizedVersion} (${platform})`).slice(0, 200)}`,
    '--form-string', `description=${(description || '').slice(0, 60_000)}`,
    '--form-string', `sha256=${digest}`,
    '--form', `file=@"${quotedPath}";filename=${actualFileName};type=application/gzip`,
  ];
  const { status, data } = await requestHarnessUpload({ serverUrl, uploadKey, formArgs, label: `上传 ${platform} 运行包`, timeout: 3600 });
  if (status < 200 || status >= 300 || data?.success === false || (data?.code !== undefined && data.code !== 0 && data.code !== 200)) {
    throw new Error(`上传到 mubi-server 失败（HTTP ${status}）：${data?.msg || data?.message || '缺少错误详情'}`);
  }
  const receipt = data?.data;
  if (receipt?.version !== normalizedVersion || receipt?.platform !== platform || receipt?.sha256 !== digest || receipt?.status !== 'draft' || receipt?.uploadStatus !== 'uploaded') {
    throw new Error(`Server 未确认 ${platform} ${normalizedVersion} 草稿及文件摘要`);
  }
  return {
    version: normalizedVersion,
    platform,
    fileName: actualFileName,
    sha256: digest,
    data: receipt,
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
        check: { type: 'boolean' },
      },
    });
    const serverUrl = values.server || process.env.MUBI_SERVER_URL;
    const uploadKey = process.env.MUBI_RELEASE_UPLOAD_KEY;
    if (values.check) {
      // 不附带表单，Server 完成鉴权后会拒绝请求，不会写入草稿。
      const { status, data } = await requestHarnessUpload({ serverUrl, uploadKey, label: '检查 Server 上传入口', timeout: 15 });
      if (status !== 400 || data?.msg !== '版本上传必须使用 multipart/form-data') {
        throw new Error(`Server 上传入口检查失败（HTTP ${status}）：${data?.msg || '接口响应不匹配'}`);
      }
      console.log('Server 上传入口和上传密钥验证通过');
      process.exit(0);
    }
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
      serverUrl,
      uploadKey,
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
