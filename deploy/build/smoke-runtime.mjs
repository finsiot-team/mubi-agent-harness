import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { smokePluginMarket } from './smoke-plugin-market.mjs';

// 独立 profile 验证真正的部署入口、随机端口和前端资源；认证地址只留在进程内。
const root = resolve(process.argv[2]);
const temporary = await mkdtemp(join(tmpdir(), 'mubi-harness-package-smoke-'));
const env = {
  ...process.env, HOME: temporary, DSH_HOME: join(temporary, 'profile'),
  DSH_AGENTS_HOME: join(temporary, 'agents'), DSH_TELEMETRY_DISABLED: '1',
  PATH: `${join(root, 'bin')}:${join(root, 'runtime/node/bin')}:/usr/bin:/bin:/usr/sbin:/sbin`,
};
delete env.NODE_OPTIONS; delete env.NODE_PATH;
let child;
let closed;
let stderr = '';
try {
  child = spawn('/bin/bash', [join(root, 'deploy/run.sh'), '--host', '127.0.0.1', '--port', '0'], { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'] });
  closed = once(child, 'close');
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-12000); });
  const url = await new Promise((done, fail) => {
    let output = '';
    const timeout = setTimeout(() => fail(new Error('运行包 Web 在60秒内没有就绪')), 60000);
    child.once('error', fail);
    child.once('close', (code, signal) => { clearTimeout(timeout); fail(new Error(`Web提前退出：${code ?? signal}`)); });
    child.stdout.on('data', chunk => {
      output = (output + chunk).slice(-20000);
      const found = output.match(/dsh web: (https?:\/\/[^\s]+)/);
      if (found) { clearTimeout(timeout); done(found[1]); }
    });
  });
  const exchanged = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10000) });
  const cookie = exchanged.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
  const location = exchanged.headers.get('location');
  const response = location === null ? exchanged : await fetch(new URL(location, url), {
    headers: { cookie }, signal: AbortSignal.timeout(10000),
  });
  assert.equal(response.status, 200, '运行包首页必须返回200');
  const html = await response.text();
  const scripts = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map(match => match[1]);
  const styles = [...html.matchAll(/<link\b(?=[^>]*\brel="(?:stylesheet|modulepreload)")[^>]+href="([^"]+)"/g)].map(match => match[1]);
  assert.ok(scripts.some(path => path.startsWith('./assets/')), '运行包首页必须引用编译后的应用入口');
  const assets = [...new Set([...scripts, ...styles])];
  for (const path of assets) {
    // 浏览器会将属性中的 &amp; 解码；直接抓 HTML 时必须保持相同的查询参数语义。
    const assetUrl = new URL(path.replaceAll('&amp;', '&'), url);
    const response = await fetch(assetUrl, { headers: { cookie }, signal: AbortSignal.timeout(10000) });
    assert.equal(response.status, 200, `编译后的前端资源必须可访问：${assetUrl.pathname}`);
    assert.ok((await response.arrayBuffer()).byteLength > 0, '前端资源不能是空文件');
  }
  // 首页资源不覆盖按需读取的插件图标和说明；必须走页面实际调用的管理 API。
  async function request(method, args = {}) {
    const rpcId = randomUUID();
    const response = await fetch(new URL(`./api/${method}`, url), {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args } }),
      signal: AbortSignal.timeout(10000),
    });
    assert.equal(response.status, 200, `${method} 必须返回200`);
    const envelope = await response.json();
    assert.equal(envelope.rpcId, rpcId, `${method} 响应必须对应当前请求`);
    assert.equal(typeof envelope.result?.ok, 'boolean', `${method} 必须返回明确的成功或失败结果`);
    return envelope.result;
  }
  async function rpc(method, args = {}) {
    const result = await request(method, args);
    assert.equal(result.ok, true, `${method} 失败：${JSON.stringify(result.error)}`);
    return result.value;
  }
  const bundles = await rpc('pluginManager/listBundles');
  assert.ok(Array.isArray(bundles) && bundles.length > 0, '运行包必须列出内置插件');
  const provided = bundles.filter(bundle => bundle.availability === 'installation');
  const experimental = provided.filter(bundle => bundle.name.startsWith('@deepseek-ai/dsh-experimental-'));
  for (const name of ['session-search', 'ralph-bundle', 'terminal-bundle', 'badge-skill-bundle', 'session-titles-bundle', 'voice-input-bundle', 'cot-translation-bundle', 'auto-review', 'inspector-profile', 'plugin-market-bundle', 'tool-worktree']) {
    assert.ok(provided.some(bundle => bundle.name === `@deepseek-ai/dsh-experimental-${name}`), `运行包缺少实验性插件：${name}`);
  }
  let iconCount = 0;
  let documentCount = 0;
  function checkMetadata(name, meta) {
    assert.equal(meta?.error, undefined, `${name} 包元信息错误：${meta?.error}`);
    if (meta?.icon !== undefined) {
      const icon = /^data:image\/[a-z0-9.+-]+;base64,([A-Za-z0-9+/=]+)$/i.exec(meta.icon);
      assert.ok(icon && Buffer.from(icon[1], 'base64').length > 0, `${name} 图标必须包含可读取的图片数据`);
      iconCount++;
    }
  }
  for (const bundle of provided) {
    checkMetadata(bundle.name, bundle.meta);
    // CUA 仅支持 macOS 和 Windows，Linux 上的明确平台限制属于正常状态。
    if (bundle.name === '@deepseek-ai/dsh-cua-bundle' && process.platform === 'linux') {
      assert.equal(bundle.error?.code, 'unsupported-platform', 'Linux 上 CUA 必须报告平台限制');
    } else {
      assert.equal(bundle.error, undefined, `${bundle.name} 加载错误：${JSON.stringify(bundle.error)}`);
    }
    for (const row of bundle.rows) checkMetadata(row.moduleName, row.meta);
    if (bundle.name.startsWith('@deepseek-ai/dsh-experimental-')) {
      assert.ok(bundle.meta?.icon, `${bundle.name} 必须包含实验性插件图标`);
    }
  }
  // 官方可执行包有意裁剪开发 README；实验性插件的 locale.meta.detail 才是必须随包的用户说明。
  for (const bundle of experimental) {
    for (const language of ['zh-CN', 'en']) {
      const detail = await rpc('pluginManager/readBundleDetail', { name: bundle.name, language });
      // 插件可不声明详细说明；声明后仍必须能读取到非空文档。
      if (detail.status === 'none') continue;
      assert.equal(detail.status, 'found', `${bundle.name} 的 ${language} 插件说明状态无效`);
      assert.ok(typeof detail.markdown === 'string' && detail.markdown.trim().length > 0, `${bundle.name} 的 ${language} 插件说明不能为空`);
      documentCount++;
    }
  }
  const market = await smokePluginMarket(rpc, request);
  assert.ok(!/entr(?:y|ies) did not activate/.test(stderr), 'Web 的内置插件必须全部正常激活');
  console.log(`运行包 Web 首页、${assets.length} 个脚本/样式、${provided.length} 个内置插件（含 ${experimental.length} 个实验性插件）、${iconCount} 个图标、${documentCount} 份中英文说明及插件市场 ${market.entries} 条索引分页/损坏 JSON 拒绝检查通过。`);
} catch (error) {
  // 日志可能含一次性认证URL，故只保留不带URL的错误诊断。
  console.error(stderr.replace(/https?:\/\/\S+/g, '[认证地址已隐藏]'));
  throw error;
} finally {
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 5000);
    await closed;
    clearTimeout(force);
  }
  await rm(temporary, { recursive: true, force: true });
}
