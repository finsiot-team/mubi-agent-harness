import { createHmac } from 'node:crypto';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const TOKEN_DOMAIN = 'mubi-harness-browser-launch-token-v1';
const LAUNCH_CALL = 'this.launchToken = processLaunchToken(processOwner)';
const RANDOM_TOKEN = 'const created = encodeBase64Url(randomBytes(SECRET_BYTES))';
const RANDOM_FUNCTION = 'function processLaunchToken(owner: object): string {';
const PERSISTENT_FUNCTION = 'function processLaunchToken(owner: object, secret: Buffer): string {';
const PERSISTENT_TOKEN = `const created = encodeBase64Url(createHmac('sha256', secret).update('${TOKEN_DOMAIN}').digest())`;
const PATCH_MARKER = '// Mubi: derive the Web launch token from the persistent browser-session secret.';

/** 使用持久会话密钥和专用上下文派生固定登录令牌。 */
export function deriveLaunchToken(secret) {
  if (!Buffer.isBuffer(secret) || secret.byteLength !== 32) {
    throw new Error('Harness 浏览器认证密钥必须为 32 字节');
  }
  return createHmac('sha256', secret).update(TOKEN_DOMAIN).digest('base64url');
}

/** 将固定令牌补丁应用到官方认证实现；未知上游代码必须显式停止构建。 */
export function patchBrowserAuth(source) {
  const launchCallCount = source.split(LAUNCH_CALL).length - 1;
  const randomTokenCount = source.split(RANDOM_TOKEN).length - 1;
  const randomFunctionCount = source.split(RANDOM_FUNCTION).length - 1;
  if (source.includes(PATCH_MARKER)) {
    if (launchCallCount !== 0 || randomTokenCount !== 0 || randomFunctionCount !== 0
      || source.split(PERSISTENT_FUNCTION).length - 1 !== 1
      || source.split(PERSISTENT_TOKEN).length - 1 !== 1
      || source.split('this.launchToken = processLaunchToken(processOwner, secret)').length - 1 !== 1) {
      throw new Error('已安装的浏览器认证补丁与预期不符，请重新核对上游实现');
    }
    return source;
  }
  if (launchCallCount !== 1 || randomTokenCount !== 1 || randomFunctionCount !== 1) {
    throw new Error('官方浏览器令牌实现已变化，请重新核对认证生命周期');
  }
  const patched = source
    .replace(LAUNCH_CALL, 'this.launchToken = processLaunchToken(processOwner, secret)')
    .replace(
      RANDOM_TOKEN,
      `${PATCH_MARKER}\n  // 从持久认证密钥派生令牌，重启后保持稳定。\n  ${PERSISTENT_TOKEN}`,
    )
    .replace(RANDOM_FUNCTION, PERSISTENT_FUNCTION);
  return patched;
}

async function assertBuildSource(source) {
  const driver = await realpath(dirname(fileURLToPath(import.meta.url)));
  const expected = join(dirname(driver), 'source');
  if (await realpath(source) !== expected) {
    throw new Error('浏览器认证补丁只能应用于独立构建目录的 source 副本');
  }
}

/** 仅修改构建器创建的独立源码副本，不触碰 Harness 上游工作树。 */
export async function prepareBrowserAuth(source) {
  await assertBuildSource(source);
  const sourceRoot = await realpath(source);
  const path = join(sourceRoot, 'packages/host/authentication-token/src/browser-auth.ts');
  const realPath = await realpath(path);
  const within = relative(sourceRoot, realPath);
  if (within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within)) {
    throw new Error('浏览器认证源文件符号链接越出构建副本');
  }
  const original = await readFile(realPath, 'utf8');
  const patched = patchBrowserAuth(original);
  if (patched !== original) await writeFile(realPath, patched);

  const documentationPath = join(sourceRoot, 'packages/host/authentication-token/README.md');
  const documentation = await readFile(documentationPath, 'utf8');
  const oldLifecycle = "Reloading retains this root application's launch token and still-valid Cookies while creating a new plugin-owned shared Peer.";
  const newLifecycle = 'The launch token is derived from the persistent browser-session credential, so restarts that reuse the same Harness home retain it and still-valid Cookies while creating a new plugin-owned shared Peer.';
  const lifecycleCount = documentation.split(oldLifecycle).length - 1;
  if (documentation.includes(newLifecycle)) {
    if (lifecycleCount !== 0) throw new Error('浏览器认证文档同时包含旧版和持久令牌说明，请重新核对');
  } else {
    if (lifecycleCount !== 1) throw new Error('官方浏览器认证文档已变化，请重新核对令牌生命周期');
    await writeFile(documentationPath, documentation.replace(oldLifecycle, newLifecycle));
  }
}
