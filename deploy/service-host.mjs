/** 从系统默认路由定位服务器监听地址，只读取本机状态，不探测外网。 */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function selectionError(message, cause) {
  return new Error(`${message}；请使用 --host <服务器IP> 手动指定。`, cause === undefined ? undefined : { cause });
}

/**
 * 选择 Linux IPv4 路由表中已启用、metric 最低的默认接口；等价多出口不做猜测。
 * @param {string} text /proc/net/route 的原始内容。
 * @returns {string} 唯一默认出口的接口名。
 */
export function selectDefaultInterfaceLinux(text) {
  const lines = text.trim().split(/\r?\n/u);
  const header = lines.shift().trim().split(/\s+/u);
  const columns = Object.fromEntries(['Iface', 'Destination', 'Flags', 'Metric', 'Mask'].map((name) => [name, header.indexOf(name)]));
  if (Object.values(columns).some((index) => index < 0)) throw selectionError('Linux 默认路由表缺少必要字段');
  const defaults = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const fields = line.trim().split(/\s+/u);
    const destination = fields[columns.Destination];
    const mask = fields[columns.Mask];
    const flagsText = fields[columns.Flags];
    const metricText = fields[columns.Metric];
    if (!/^[\da-f]{8}$/iu.test(destination ?? '') || !/^[\da-f]{8}$/iu.test(mask ?? '') || !/^[\da-f]+$/iu.test(flagsText ?? '') || !/^\d+$/u.test(metricText ?? '')) {
      throw selectionError('Linux 默认路由表包含无法解析的记录');
    }
    const flags = Number.parseInt(flagsText, 16);
    // RTF_UP 表示路由启用；REJECT 路由不能作为可监听服务的默认出口。
    if (destination !== '00000000' || mask !== '00000000' || !(flags & 0x1) || (flags & 0x200)) continue;
    const metric = Number(metricText);
    if (!Number.isSafeInteger(metric)) throw selectionError('Linux 默认路由 metric 超出可解析范围');
    defaults.push({ interfaceName: fields[columns.Iface], metric });
  }
  if (defaults.length === 0) throw selectionError('没有已启用的 IPv4 默认路由');
  const metric = Math.min(...defaults.map((route) => route.metric));
  const names = [...new Set(defaults.filter((route) => route.metric === metric).map((route) => route.interfaceName))];
  if (names.length !== 1) throw selectionError(`存在相同 metric 的多个 IPv4 默认出口：${names.join('、')}`);
  return names[0];
}

/**
 * 解析 macOS route 查询返回的唯一默认接口，不按网卡名称猜测物理或虚拟身份。
 * @param {string} text route -n get default 的标准输出。
 * @returns {string} 默认路由的接口名。
 */
export function parseDefaultInterfaceMac(text) {
  const names = [...new Set([...text.matchAll(/^\s*interface:\s*(\S+)\s*$/gmu)].map((match) => match[1]))];
  if (names.length !== 1) throw selectionError(names.length === 0 ? 'macOS 默认路由没有返回网卡名称' : `macOS 默认路由返回了多个网卡：${names.join('、')}`);
  return names[0];
}

function ipv4Number(address) {
  return address.split('.').reduce((value, octet) => ((value << 8) | Number(octet)) >>> 0, 0);
}

function isUsableIPv4(entry) {
  if (entry.internal || entry.family !== 'IPv4' || !isIPv4(entry.address)) return false;
  const [first, second] = entry.address.split('.').map(Number);
  if (first === 0 || first === 127 || first >= 224 || (first === 169 && second === 254)) return false;
  // 根据网卡掩码排除定向广播；/31 点对点地址和 /32 主机地址没有广播地址。
  if (isIPv4(entry.netmask)) {
    const hostMask = (~ipv4Number(entry.netmask)) >>> 0;
    if (hostMask > 1 && ((ipv4Number(entry.address) & hostMask) >>> 0) === hostMask) return false;
  }
  return true;
}

/**
 * 在默认接口上选择唯一非回环 IPv4；有多个可用地址时让部署者明确绑定地址。
 * @param {ReturnType<typeof networkInterfaces>} interfaces 本机网卡地址快照。
 * @param {string} interfaceName 系统默认路由选出的网卡名称。
 * @returns {string} 可绑定的唯一 IPv4 地址。
 */
export function selectInterfaceIPv4(interfaces, interfaceName) {
  const entries = interfaces[interfaceName];
  if (!entries) throw selectionError(`默认路由网卡 ${interfaceName} 不在本机网卡列表中`);
  const addresses = [...new Set(entries.filter(isUsableIPv4).map((entry) => entry.address))];
  if (addresses.length === 0) throw selectionError(`默认路由网卡 ${interfaceName} 没有可用的非回环 IPv4 地址`);
  if (addresses.length !== 1) throw selectionError(`默认路由网卡 ${interfaceName} 有多个 IPv4 地址：${addresses.join('、')}`);
  return addresses[0];
}

/**
 * 自动获取服务器 IPv4 地址；失败保留系统原因，不选择其它网卡或回环地址。
 * @param {object} [sources] 不传时读取真实操作系统；测试可注入平台、路由读取及网卡快照。
 * @returns {Promise<{host: string, interfaceName: string}>} 唯一监听地址及其默认出口网卡。
 */
export async function detectServiceHost({
  platform = process.platform,
  readLinuxRoute = () => readFile('/proc/net/route', 'utf8'),
  readMacRoute = async () => (await execFileAsync('/sbin/route', ['-n', 'get', 'default'], { timeout: 3000, maxBuffer: 64 * 1024, encoding: 'utf8' })).stdout,
  interfaces = networkInterfaces,
} = {}) {
  if (!['linux', 'darwin'].includes(platform)) throw selectionError(`自动获取服务器 IP 仅支持 Linux 和 macOS，当前平台为 ${platform}`);
  let routeText;
  try { routeText = await (platform === 'linux' ? readLinuxRoute() : readMacRoute()); }
  catch (error) { throw selectionError(`读取 ${platform === 'linux' ? '/proc/net/route' : 'macOS 默认路由'} 失败：${error.message}`, error); }
  const interfaceName = platform === 'linux' ? selectDefaultInterfaceLinux(routeText) : parseDefaultInterfaceMac(routeText);
  let snapshot;
  try { snapshot = interfaces(); }
  catch (error) { throw selectionError(`读取本机网卡地址失败：${error.message}`, error); }
  return { host: selectInterfaceIPv4(snapshot, interfaceName), interfaceName };
}
