/** 为每次插件安装建立独立 pnpm 项目，并安全切换 Profile 的包入口。 */
import { readFile, mkdir, mkdtemp, lstat, stat, readlink, rename, symlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { parseDocument } from 'yaml'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { PROFILE_COMPATIBILITY_FILENAME } from '@deepseek-ai/dsh-app-boot'
import { parseInstallSpec } from './install-spec.ts'
import type { Registry } from './types.ts'

export { beginProfileTransaction, recoverProfileTransaction, type ProfileTransaction } from './profile-transaction.ts'

/**
 * 新单元只继承配置，不继承 Profile 的依赖和锁文件。
 * @param profileDir 当前 Profile 的目录。
 * @returns 新建的独立安装目录。
 */
export async function createInstallUnit(profileDir: string): Promise<string> {
  const root = join(profileDir, '.plugin-manager', 'isolated')
  await mkdir(root, { recursive: true, mode: 0o700 })
  const dir = await mkdtemp(join(root, 'unit-'))
  await writeFile(join(dir, 'package.json'), '{"private":true,"dependencies":{}}\n', { mode: 0o600 })
  let workspace: string
  try { workspace = await readFile(join(profileDir, 'pnpm-workspace.yaml'), 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    workspace = 'nodeLinker: hoisted\nautoInstallPeers: false\n'
  }
  const document = parseDocument(workspace)
  if (document.errors[0] !== undefined) throw document.errors[0]
  // 原 Profile 的 workspace 通配符不能把其他项目带进来。
  document.set('packages', ['.'])
  await writeFile(join(dir, 'pnpm-workspace.yaml'), String(document), { mode: 0o600 })
  // 凭据留在 Profile 的 .npmrc；pnpm 每次读取链接时都使用最新配置。
  const npmrc = join(profileDir, '.npmrc')
  if (await entryExists(npmrc)) {
    if (!(await stat(npmrc)).isFile()) throw new Error(`Profile npm configuration is not a file: ${npmrc}`)
    await symlink(resolve(npmrc), join(dir, '.npmrc'), 'file')
  }
  try {
    await writeFile(
      join(dir, PROFILE_COMPATIBILITY_FILENAME), await readFile(join(profileDir, PROFILE_COMPATIBILITY_FILENAME)), { mode: 0o600 },
    )
  }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  return dir
}

/**
 * 保存实际包名、来源和版本，供重启后的其他包管理入口识别。
 * @param dir 独立安装目录。
 * @param name 安装后确认的包名。
 * @param version 已安装版本；包未声明版本时为 undefined。
 * @param spec 保存到 Profile 的依赖来源。
 * @param registry 实际安装来源；null 表示 pnpm 配置，undefined 表示非 registry 来源。
 */
export async function recordInstallUnit(
  dir: string, name: string, version: string | undefined, spec: string, registry: Registry | undefined,
): Promise<void> {
  await writeFileAtomic(join(dir, 'installation.json'), `${JSON.stringify({ name, version, spec, registry }, undefined, 2)}\n`, { mode: 0o600 })
}

/** 对包名严格校验，防止清单里的名字越过 Profile 的 node_modules。 */
function packageEntry(profileDir: string, name: string): string {
  const parsed = parseInstallSpec(name)
  if (parsed.kind !== 'registry' || parsed.name !== name || parsed.range !== undefined) throw new Error(`Invalid package name: ${name}`)
  return join(profileDir, 'node_modules', name)
}

/** lstat 不跟随链接，损坏的入口也必须保留而不能覆盖。 */
async function entryExists(path: string): Promise<boolean> {
  try { await lstat(path); return true }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
}

/** 一个可回滚的包入口切换；旧入口保留在单元目录中。 */
export interface EntrySwitch {
  rollback(): Promise<void>
}

/**
 * 先验证旧入口指向的包名，再移动入口而非删除内容；未声明的现有入口一律拒绝覆盖。
 * @param profileDir Profile 目录。
 * @param name 目标包名。
 * @param unit 保存备份及新包的单元目录。
 * @param registered 目标是否已列入 Profile dependencies。
 * @param install 为 true 时建立新链接，否则仅移走目标入口。
 * @returns 可将入口恢复原状的事务。
 */
export async function switchPackageEntry(
  profileDir: string, name: string, unit: string, registered: boolean, install: boolean,
): Promise<EntrySwitch> {
  const entry = packageEntry(profileDir, name)
  const backup = join(unit, 'previous-entry')
  const rejected = join(unit, 'rejected-entry')
  const existing = await entryExists(entry)
  if (await entryExists(backup) || await entryExists(rejected)) throw new Error(`Install unit already contains saved entries: ${unit}`)
  if (existing) {
    if (!registered) throw new Error(`Refusing to replace an unowned package entry: ${entry}`)
    let manifest: { name?: string }
    try { manifest = JSON.parse(await readFile(join(entry, 'package.json'), 'utf8')) as { name?: string } }
    catch (error) { throw new Error(`Cannot verify package entry ${entry}: ${String(error)}`) }
    if (manifest.name !== name) throw new Error(`Package entry ${entry} belongs to ${String(manifest.name)}, not ${name}`)
    await rename(entry, backup)
  }
  let placed = false
  try {
    if (install) {
      const target = packageEntry(unit, name)
      if (!await entryExists(target)) throw new Error(`Installed package entry is missing: ${target}`)
      const manifest = JSON.parse(await readFile(join(target, 'package.json'), 'utf8')) as { name?: string }
      if (manifest.name !== name) throw new Error(`Installed entry ${target} belongs to ${String(manifest.name)}, not ${name}`)
      await mkdir(dirname(entry), { recursive: true })
      await symlink(resolve(target), entry, 'junction')
      placed = true
    }
  } catch (error) {
    if (existing) {
      if (await entryExists(entry)) {
        throw new AggregateError([error], `Cannot restore ${entry}: another entry appeared; the previous entry remains at ${backup}`)
      }
      await rename(backup, entry)
    }
    throw error
  }
  let rolledBack = false
  return {
    async rollback() {
      if (rolledBack) throw new Error(`Package entry has already been restored: ${entry}`)
      if (placed) {
        const stat = await lstat(entry)
        if (!stat.isSymbolicLink() || await readlink(entry) !== resolve(packageEntry(unit, name))) {
          throw new Error(`Package entry changed before rollback: ${entry}`)
        }
        if (await entryExists(rejected)) throw new Error(`Saved entry already exists: ${rejected}`)
        await rename(entry, rejected)
      } else if (await entryExists(entry)) {
        throw new Error(`Package entry was created by another operation: ${entry}`)
      }
      if (existing) await rename(backup, entry)
      rolledBack = true
    },
  }
}
