import assert from 'node:assert/strict';
import test from 'node:test';
import { detectServiceHost, parseDefaultInterfaceMac, selectDefaultInterfaceLinux, selectInterfaceIPv4 } from './service-host.mjs';

const header = 'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT';
const route = (name, { destination = '00000000', mask = '00000000', metric = 100, flags = '0003' } = {}) => `${name}\t${destination}\t0100000A\t${flags}\t0\t0\t${metric}\t${mask}\t0\t0\t0`;
const table = (...rows) => [header, ...rows, ''].join('\n');
const address = (value, overrides = {}) => ({ address: value, family: 'IPv4', internal: false, netmask: '255.255.255.0', ...overrides });

test('Linux 使用最低 metric 的默认出口，Docker 子网和更高 metric 网卡不抢占选择', () => {
  const text = table(
    route('docker0', { destination: '000011AC', mask: '0000FFFF', metric: 0 }),
    route('eth1', { metric: 200 }),
    route('eth0', { metric: 100 }),
  );
  assert.equal(selectDefaultInterfaceLinux(text), 'eth0');
  assert.equal(selectDefaultInterfaceLinux(table(route('br0'))), 'br0');
});

test('Linux 忽略停用与拒绝路由；相同默认接口的重复记录不产生歧义', () => {
  assert.equal(selectDefaultInterfaceLinux(table(route('disabled0', { metric: 0, flags: '0002' }), route('reject0', { metric: 0, flags: '0201' }), route('eth0'), route('eth0'))), 'eth0');
});

test('多个等 metric 默认出口和没有默认出口均明确拒绝', () => {
  assert.throws(() => selectDefaultInterfaceLinux(table(route('eth0'), route('eth1'))), /多个 IPv4 默认出口.*--host/u);
  assert.throws(() => selectDefaultInterfaceLinux(table(route('docker0', { destination: '000011AC', mask: '0000FFFF' }))), /没有已启用.*--host/u);
  assert.throws(() => selectDefaultInterfaceLinux(''), /缺少必要字段/u);
  assert.throws(() => selectDefaultInterfaceLinux(table(route('eth0', { metric: 'broken' }))), /无法解析/u);
});

test('macOS 只读取 route 返回的默认接口，对缺少或冲突接口报错', () => {
  assert.equal(parseDefaultInterfaceMac('   route to: default\n  interface: en0\n      flags: <UP,GATEWAY>\n'), 'en0');
  assert.equal(parseDefaultInterfaceMac('interface: utun0\n'), 'utun0');
  assert.throws(() => parseDefaultInterfaceMac('route: not found\n'), /没有返回网卡名称.*--host/u);
  assert.throws(() => parseDefaultInterfaceMac('interface: en0\ninterface: en1\n'), /多个网卡.*--host/u);
});

test('网卡地址只从路由指定接口取值，其他物理网卡与 Docker 地址不参与', () => {
  const interfaces = { docker0: [address('172.17.0.1')], en1: [address('172.16.5.42')], en0: [address('172.16.0.60')] };
  assert.equal(selectInterfaceIPv4(interfaces, 'en0'), '172.16.0.60');
  assert.equal(selectInterfaceIPv4({ docker0: [address('172.17.0.1')] }, 'docker0'), '172.17.0.1');
});

test('排除回环、未指定、链路本地、IPv6、广播和组播地址', () => {
  const rejected = ['127.0.0.1', '0.0.0.0', '0.1.2.3', '169.254.1.2', '224.0.0.1', '255.255.255.255', '192.168.1.255'].map((value) => address(value));
  rejected.push(address('10.0.0.1', { internal: true }), address('::1', { family: 'IPv6' }));
  assert.equal(selectInterfaceIPv4({ eth0: [...rejected, address('10.0.0.5')] }, 'eth0'), '10.0.0.5');
  assert.throws(() => selectInterfaceIPv4({ eth0: rejected }, 'eth0'), /没有可用.*--host/u);
});

test('点对点与主机地址可用；同一地址重复不构成多地址歧义', () => {
  assert.equal(selectInterfaceIPv4({ eth0: [address('10.0.0.1', { netmask: '255.255.255.254' })] }, 'eth0'), '10.0.0.1');
  assert.equal(selectInterfaceIPv4({ eth0: [address('10.0.0.5', { netmask: '255.255.255.255' })] }, 'eth0'), '10.0.0.5');
  assert.equal(selectInterfaceIPv4({ eth0: [address('10.0.0.5'), address('10.0.0.5')] }, 'eth0'), '10.0.0.5');
});

test('默认网卡消失或同一网卡存在多个有效 IPv4 时停止选择', () => {
  assert.throws(() => selectInterfaceIPv4({ other: [address('10.0.0.5')] }, 'eth0'), /不在本机网卡列表.*--host/u);
  assert.throws(() => selectInterfaceIPv4({ eth0: [address('10.0.0.5'), address('10.0.0.6')] }, 'eth0'), /多个 IPv4 地址.*10\.0\.0\.5.*10\.0\.0\.6.*--host/u);
});

test('自动检测组合各平台的默认路由与地址，不调用其它平台的数据来源', async () => {
  const unavailable = () => { throw new Error('不应调用其它平台读取器'); };
  assert.deepEqual(await detectServiceHost({ platform: 'linux', readLinuxRoute: async () => table(route('eth0')), readMacRoute: unavailable, interfaces: () => ({ eth0: [address('10.0.0.5')] }) }), { host: '10.0.0.5', interfaceName: 'eth0' });
  assert.deepEqual(await detectServiceHost({ platform: 'darwin', readLinuxRoute: unavailable, readMacRoute: async () => 'interface: en0\n', interfaces: () => ({ en0: [address('172.16.0.60')] }) }), { host: '172.16.0.60', interfaceName: 'en0' });
});

test('不支持的平台、路由读取失败与网卡读取失败保留真实原因', async () => {
  const unavailable = () => { throw new Error('不应读取'); };
  await assert.rejects(detectServiceHost({ platform: 'win32', readLinuxRoute: unavailable, readMacRoute: unavailable, interfaces: unavailable }), /仅支持 Linux 和 macOS.*win32.*--host/u);
  for (const platform of ['linux', 'darwin']) {
    const cause = new Error('EACCES: permission denied');
    await assert.rejects(detectServiceHost({ platform, readLinuxRoute: async () => { throw cause; }, readMacRoute: async () => { throw cause; }, interfaces: unavailable }), (error) => error.cause === cause && /EACCES: permission denied.*--host/u.test(error.message));
  }
  await assert.rejects(detectServiceHost({ platform: 'darwin', readMacRoute: async () => 'interface: en0\n', interfaces: () => { throw new Error('getifaddrs failed'); } }), /getifaddrs failed.*--host/u);
});
