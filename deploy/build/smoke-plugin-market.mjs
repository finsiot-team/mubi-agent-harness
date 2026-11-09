import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';

/**
 * 在隔离 Profile 中经真实管理 API 启用市场、保存索引并触发编译包的解析 Worker。
 * 本机 HTTP 仅提供明确标记的测试索引；不替换 fetch、Worker 或业务解析逻辑。
 */
export async function smokePluginMarket(rpc, request) {
  const names = ['mubi-smoke-fixture-alpha', 'mubi-smoke-fixture-beta'];
  const fixture = {
    format: 1, title: 'Deployment smoke fixture only',
    plugins: names.map(name => ({
      name, versions: [{ version: '1.0.0', publishTimestamp: 1, source: { type: 'npm' } }],
    })),
  };
  const requests = { valid: 0, invalid: 0 };
  const server = createServer((incoming, response) => {
    response.setHeader('content-type', 'application/json');
    if (incoming.url === '/valid.json') {
      requests.valid++;
      response.end(JSON.stringify(fixture));
    } else if (incoming.url === '/invalid.json') {
      requests.invalid++;
      response.end('{"format":1,');
    } else {
      response.statusCode = 404;
      response.end('{}');
    }
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object', '测试索引 HTTP 必须监听本机随机端口');
    const validUrl = `http://127.0.0.1:${address.port}/valid.json`;
    const invalidUrl = `http://127.0.0.1:${address.port}/invalid.json`;
    const enabled = await rpc('pluginManager/setBundleEnabled', {
      name: '@deepseek-ai/dsh-experimental-plugin-market-bundle', enabled: true,
    });
    assert.equal(enabled.application, 'applied', `实验性插件市场必须实际启用：${JSON.stringify(enabled.error)}`);
    assert.equal(enabled.error, undefined, '启用插件市场不能返回管理错误');
    await rpc('pluginMarket/setIndexes', { urls: [validUrl, invalidUrl] });
    const sources = await rpc('pluginMarket/listIndexes');
    assert.deepEqual(sources.map(source => source.url), [validUrl, invalidUrl], '索引列表必须保存到隔离 Profile');

    // 一页一个条目，验证实际解析结果、总数和第二页，防止空列表或首屏成功掩盖 Worker 故障。
    const query = { sort: { kind: 'index' }, offset: 0, limit: 1 };
    const first = await rpc('pluginMarket/search', { url: validUrl, query });
    assert.equal(first.total, names.length, '有效索引必须返回完整条目数');
    assert.equal(first.title, fixture.title, '索引标题必须来自本次 HTTP 响应');
    assert.deepEqual(first.entries.map(entry => entry.name), names.slice(0, 1));
    assert.equal(first.nextOffset, 1, '第一页必须提供下一页位置');
    const second = await rpc('pluginMarket/search', {
      url: validUrl, query: { ...query, offset: first.nextOffset, fetchedAt: first.fetchedAt },
    });
    assert.deepEqual(second.entries.map(entry => entry.name), names.slice(1));
    assert.equal(second.total, names.length);
    assert.equal(second.nextOffset, null);
    assert.equal(requests.valid, 1, '后续分页必须使用已解析的同一索引快照');

    const invalid = await request('pluginMarket/search', { url: invalidUrl, query });
    assert.equal(invalid.ok, false, '损坏 JSON 必须返回失败，不能变成空索引');
    assert.equal(invalid.error?.code, 'plugin-market/invalid-index', '损坏 JSON 必须由真实解析 Worker 报告');
    assert.equal(invalid.error?.details?.path, '$');
    assert.match(invalid.error?.details?.reason ?? '', /^must be JSON:/, '必须保留 JSON 解析的真实错误原因');
    assert.equal(requests.invalid, 1);
    const summaries = await rpc('pluginMarket/listIndexes');
    assert.equal(summaries.find(source => source.url === validUrl)?.error, undefined);
    assert.match(summaries.find(source => source.url === invalidUrl)?.error ?? '', /must be JSON:/, '索引列表必须展示读取失败原因');
    return { entries: names.length, rejectedInvalidJson: true };
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}
