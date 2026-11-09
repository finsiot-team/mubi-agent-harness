/** Profile 文件锁内的持久事务；异常或进程退出后由持锁调用方恢复。 */
import { randomBytes } from 'node:crypto'
import { link, lstat, mkdir, readFile, readlink, realpath, rename, symlink, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { z } from 'zod'
import { parseInstallSpec } from './install-spec.ts'

const FILES = { manifest: 'package.json', registries: '.plugin-manager/registries.json' } as const
const JOURNAL = 'transaction.json'
const identity = z.object({ dev: z.number().int().nonnegative(), ino: z.number().int().nonnegative() }).strict()
const fileStep = z.object({ kind: z.literal('file'), file: z.enum(['manifest', 'registries']), before: z.string().nullable(), mode: z.number().int().min(0).max(0o777).nullable(), after: z.string(), saved: z.string().regex(/^recovered-[a-f0-9]{24}-\d+$/) }).strict()
const entryStep = z.object({ kind: z.literal('entry'), name: z.string(), unit: z.string().regex(/^unit-[a-zA-Z0-9]+$/), before: identity.nullable(), install: z.boolean() }).strict()
const journalSchema = z.object({ version: z.literal(1), id: z.string().regex(/^[a-f0-9]{24}$/), status: z.enum(['pending', 'committed']), steps: z.array(z.discriminatedUnion('kind', [fileStep, entryStep])) }).strict()
type Journal = z.infer<typeof journalSchema>
type FileStep = z.infer<typeof fileStep>
type EntryStep = z.infer<typeof entryStep>

/** 入口元数据用于区分原文件和后来出现的用户文件，rename 不改变其设备号和 inode。 */
async function entryIdentity(path: string): Promise<{ dev: number; ino: number } | null> {
  try { const info = await lstat(path); return { dev: info.dev, ino: info.ino } }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error }
}
function sameIdentity(a: { dev: number; ino: number } | null, b: { dev: number; ino: number } | null): boolean {
  return a === null ? b === null : b !== null && a.dev === b.dev && a.ino === b.ino
}

/** 所有受管理目录必须是真目录，禁止通过目录链接逃离 Profile。 */
async function directory(path: string, create = false): Promise<void> {
  if (create) {
    try { await mkdir(path, { mode: 0o700 }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  }
  const info = await lstat(path)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`Unsafe transaction directory: ${path}`)
}
async function roots(profileDir: string): Promise<{ root: string; manager: string; journal: string }> {
  const root = await realpath(profileDir)
  const manager = join(root, '.plugin-manager')
  await directory(manager, true)
  return { root, manager, journal: join(manager, JOURNAL) }
}
async function unitPath(root: string, unit: string): Promise<string> {
  const isolated = join(root, '.plugin-manager', 'isolated')
  await directory(isolated)
  const path = join(isolated, unit)
  await directory(path)
  return path
}
function checkedName(name: string): void {
  const parsed = parseInstallSpec(name)
  if (parsed.kind !== 'registry' || parsed.name !== name || parsed.range !== undefined) throw new Error(`Invalid package name: ${name}`)
}
async function entryPath(root: string, name: string, create: boolean): Promise<string> {
  checkedName(name)
  const modules = join(root, 'node_modules')
  await directory(modules, create)
  const parts = name.split('/')
  const scope = parts[0]
  if (parts.length === 2 && scope !== undefined) await directory(join(modules, scope), create)
  return join(modules, ...parts)
}
async function fileContent(path: string): Promise<string | null> {
  let info
  try { info = await lstat(path) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error }
  if (!info.isFile() || info.isSymbolicLink()) throw new Error(`Unsafe transaction file: ${path}`)
  const bytes = await readFile(path)
  const text = bytes.toString('utf8')
  if (!Buffer.from(text, 'utf8').equals(bytes)) throw new Error(`Transaction file is not UTF-8: ${path}`)
  return text
}
async function readJournal(path: string): Promise<Journal | undefined> {
  const text = await fileContent(path)
  if (text === null) return undefined
  try { return journalSchema.parse(JSON.parse(text)) }
  catch (error) { throw new Error(`Invalid transaction journal ${path}: ${String(error)}`) }
}
async function saveJournal(path: string, journal: Journal): Promise<void> {
  await writeFileAtomic(path, `${JSON.stringify(journal)}\n`, { mode: 0o600 })
}
async function installedLink(entry: string, target: string): Promise<boolean> {
  try { return (await lstat(entry)).isSymbolicLink() && await readlink(entry) === target }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
}
async function rollbackFile(root: string, manager: string, step: FileStep): Promise<void> {
  const path = join(root, FILES[step.file])
  const current = await fileContent(path)
  if (current === step.before) return
  if (current !== step.after) throw new Error(`Transaction file changed independently: ${path}`)
  if (step.before !== null) {
    if (step.mode === null) throw new Error(`Transaction file mode is missing: ${path}`)
    await writeFileAtomic(path, step.before, { mode: step.mode })
    return
  }
  // 原文件不存在时保留本事务写入的文件，避免删除可能含有用户信息的内容。
  const saved = join(manager, step.saved)
  if (await entryIdentity(saved) !== null) throw new Error(`Transaction saved file already exists: ${saved}`)
  await rename(path, saved)
}
async function rollbackEntry(root: string, step: EntryStep): Promise<void> {
  const unit = await unitPath(root, step.unit)
  const entry = await entryPath(root, step.name, true)
  const backup = join(unit, 'previous-entry')
  const rejected = join(unit, 'rejected-entry')
  const current = await entryIdentity(entry)
  const saved = await entryIdentity(backup)
  if (sameIdentity(current, step.before) && saved === null) return
  if (step.before !== null && !sameIdentity(saved, step.before)) throw new Error(`Transaction backup changed or missing: ${backup}`)
  if (step.before === null && saved !== null) throw new Error(`Unexpected transaction backup: ${backup}`)
  if (current !== null) {
    const target = resolve(join(unit, 'node_modules', step.name))
    if (!step.install || !await installedLink(entry, target)) throw new Error(`Transaction package entry changed independently: ${entry}`)
    if (await entryIdentity(rejected) !== null) throw new Error(`Transaction rejected entry already exists: ${rejected}`)
    await rename(entry, rejected)
  }
  if (step.before !== null) await rename(backup, entry)
}
async function finish(manager: string, journalPath: string, journal: Journal): Promise<void> {
  const archive = join(manager, 'transactions')
  await directory(archive, true)
  const destination = join(archive, `${journal.id}.json`)
  if (await entryIdentity(destination) !== null) throw new Error(`Transaction archive already exists: ${destination}`)
  await rename(journalPath, destination)
}

/**
 * 恢复上次未提交的文件和入口；必须由调用方持有 Profile package.json 的跨进程锁。
 * @param profileDir Profile 目录。
 * @returns 无事务、已回滚或已提交；恢复冲突会抛错并保留日志及备份。
 */
export async function recoverProfileTransaction(profileDir: string): Promise<'none' | 'rolled-back' | 'committed'> {
  const { root, manager, journal: path } = await roots(profileDir)
  const journal = await readJournal(path)
  if (journal === undefined) return 'none'
  if (journal.status === 'pending') {
    while (journal.steps.length > 0) {
      const step = journal.steps[journal.steps.length - 1]
      if (step === undefined) throw new Error(`Transaction step is missing: ${path}`)
      if (step.kind === 'file') await rollbackFile(root, manager, step)
      else await rollbackEntry(root, step)
      // 每一步恢复后先持久化进度，再触碰更早的步骤；相同文件可在一个事务中多次修改。
      journal.steps.pop()
      await saveJournal(path, journal)
    }
  }
  await finish(manager, path, journal)
  return journal.status === 'committed' ? 'committed' : 'rolled-back'
}

/** 持锁事务的唯一写入口；任何失败后调用 recoverProfileTransaction 恢复。 */
export interface ProfileTransaction {
  /** 将 Profile 清单或来源文件替换为预先计算好的完整内容。 */
  write(file: keyof typeof FILES, content: string): Promise<void>
  /** 切换包入口，旧入口保存在指定安装单元。 */
  switchEntry(name: string, unit: string, registered: boolean, install: boolean): Promise<void>
  /** 将所有写入标记为已提交并归档日志。 */
  commit(): Promise<void>
}

/**
 * 创建事务前先恢复未完成事务；调用期间必须持续持有 Profile package.json 的跨进程锁。
 * @param profileDir Profile 目录。
 * @returns 持锁写入及提交接口。
 */
export async function beginProfileTransaction(profileDir: string): Promise<ProfileTransaction> {
  await recoverProfileTransaction(profileDir)
  const { root, manager, journal: path } = await roots(profileDir)
  const journal: Journal = { version: 1, id: randomBytes(12).toString('hex'), status: 'pending', steps: [] }
  // 先完整写入独占临时文件，再用硬链接发布日志；中断不会留下半截正式日志。
  const temporary = join(manager, `.transaction-${journal.id}.tmp`)
  await writeFile(temporary, `${JSON.stringify(journal)}\n`, { mode: 0o600, flag: 'wx' })
  await link(temporary, path)
  await unlink(temporary)
  let active = true
  const assertActive = (): void => { if (!active) throw new Error(`Transaction is no longer active: ${path}`) }
  return {
    async write(file, content) {
      assertActive()
      const target = join(root, FILES[file])
      const before = await fileContent(target)
      const mode = before === null ? null : (await lstat(target)).mode & 0o777
      const step: FileStep = { kind: 'file', file, before, mode, after: content, saved: `recovered-${journal.id}-${journal.steps.length}` }
      journal.steps.push(step)
      await saveJournal(path, journal)
      await writeFileAtomic(target, content, { mode: 0o600 })
    },
    async switchEntry(name, unit, registered, install) {
      assertActive()
      checkedName(name)
      const unitName = unit.split(/[\\/]/).at(-1) ?? ''
      if (!/^unit-[a-zA-Z0-9]+$/.test(unitName)) throw new Error(`Invalid transaction unit: ${unit}`)
      const unitDir = await unitPath(root, unitName)
      if (await realpath(unit) !== unitDir) throw new Error(`Invalid transaction unit: ${unit}`)
      const entry = await entryPath(root, name, true)
      const before = await entryIdentity(entry)
      if (before !== null) {
        if (!registered) throw new Error(`Refusing to replace an unowned package entry: ${entry}`)
        const manifest = JSON.parse(await readFile(join(entry, 'package.json'), 'utf8')) as { name?: string }
        if (manifest.name !== name) throw new Error(`Package entry ${entry} belongs to ${String(manifest.name)}, not ${name}`)
      }
      if (await entryIdentity(join(unitDir, 'previous-entry')) !== null || await entryIdentity(join(unitDir, 'rejected-entry')) !== null) throw new Error(`Install unit already contains saved entries: ${unitDir}`)
      const target = resolve(join(unitDir, 'node_modules', name))
      if (install) {
        await directory(join(unitDir, 'node_modules'))
        const scope = name.split('/')[0]
        if (name.startsWith('@') && scope !== undefined) await directory(join(unitDir, 'node_modules', scope))
        const manifest = JSON.parse(await readFile(join(target, 'package.json'), 'utf8')) as { name?: string }
        if (manifest.name !== name) throw new Error(`Installed entry ${target} belongs to ${String(manifest.name)}, not ${name}`)
      }
      journal.steps.push({ kind: 'entry', name, unit: unitName, before, install })
      await saveJournal(path, journal)
      if (before !== null) await rename(entry, join(unitDir, 'previous-entry'))
      if (install) await symlink(target, entry, 'junction')
    },
    async commit() {
      assertActive()
      journal.status = 'committed'
      await saveJournal(path, journal)
      active = false
      await finish(manager, path, journal)
    },
  }
}
