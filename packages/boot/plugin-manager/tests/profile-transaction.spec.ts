/** 使用独立 Profile 验证事务日志、进程中断及恢复冲突。 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { withProfileStartupLock } from '../../../../apps/cli/src/profile-boot.ts'
import { beginProfileTransaction, recoverProfileTransaction } from '../src/profile-transaction.ts'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function fixture(): { dir: string; unit: string; entry: string; manifest: string; registry: string; journal: string } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-profile-transaction-')))
  roots.push(dir)
  const unit = join(dir, '.plugin-manager', 'isolated', 'unit-Abc123')
  const entry = join(dir, 'node_modules', 'example')
  mkdirSync(join(unit, 'node_modules', 'example'), { recursive: true })
  mkdirSync(entry, { recursive: true })
  writeFileSync(join(entry, 'package.json'), '{"name":"example","version":"1"}')
  writeFileSync(join(unit, 'node_modules', 'example', 'package.json'), '{"name":"example","version":"2"}')
  const manifest = join(dir, 'package.json')
  const registry = join(dir, '.plugin-manager', 'registries.json')
  writeFileSync(manifest, '{"dependencies":{"example":"1"}}')
  writeFileSync(registry, '{"example":"https://old.example/"}')
  return { dir, unit, entry, manifest, registry, journal: join(dir, '.plugin-manager', 'transaction.json') }
}

it.each(['entry', 'manifest', 'source'] as const)('进程在 %s 后被强制终止，持锁恢复旧入口和文件', async (point) => {
  const f = fixture()
  const modulePath = resolve('packages/boot/plugin-manager/src/profile-transaction.ts')
  const script = `import { beginProfileTransaction } from ${JSON.stringify(modulePath)};
    const tx = await beginProfileTransaction(${JSON.stringify(f.dir)});
    await tx.switchEntry('example', ${JSON.stringify(f.unit)}, true, true);
    if (${JSON.stringify(point)} !== 'entry') await tx.write('manifest', '{"dependencies":{"example":"2"}}');
    if (${JSON.stringify(point)} === 'source') await tx.write('registries', '{"example":"https://new.example/"}');
    process.kill(process.pid, 'SIGKILL')`
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { encoding: 'utf8' })
  expect(child.signal, child.stderr).toBe('SIGKILL')
  expect(readlinkSync(f.entry)).toBe(join(f.unit, 'node_modules', 'example'))
  expect(await recoverProfileTransaction(f.dir)).toBe('rolled-back')
  expect((JSON.parse(readFileSync(join(f.entry, 'package.json'), 'utf8')) as { version: string }).version).toBe('1')
  expect(readFileSync(f.manifest, 'utf8')).toBe('{"dependencies":{"example":"1"}}')
  expect(readFileSync(f.registry, 'utf8')).toBe('{"example":"https://old.example/"}')
  expect(await recoverProfileTransaction(f.dir)).toBe('none')
})

it('入口移动后尚未创建新链接时可恢复，重复恢复不会丢失原入口', async () => {
  const f = fixture()
  const tx = await beginProfileTransaction(f.dir)
  await tx.switchEntry('example', f.unit, true, true)
  renameSync(f.entry, join(f.unit, 'rejected-entry'))
  await recoverProfileTransaction(f.dir)
  expect((JSON.parse(readFileSync(join(f.entry, 'package.json'), 'utf8')) as { version: string }).version).toBe('1')
  expect(existsSync(join(f.unit, 'rejected-entry'))).toBe(true)
})

it('文件被用户修改时停止恢复并保留日志、备份和用户内容', async () => {
  const f = fixture()
  const tx = await beginProfileTransaction(f.dir)
  await tx.switchEntry('example', f.unit, true, false)
  await tx.write('manifest', 'transaction content')
  writeFileSync(f.manifest, 'user content')
  await expect(recoverProfileTransaction(f.dir)).rejects.toThrow('changed independently')
  expect(readFileSync(f.manifest, 'utf8')).toBe('user content')
  expect(existsSync(f.journal)).toBe(true)
  expect(existsSync(join(f.unit, 'previous-entry'))).toBe(true)
})

it('回滚时保留事务新建的来源文件', async () => {
  const f = fixture()
  rmSync(f.registry)
  const tx = await beginProfileTransaction(f.dir)
  await tx.write('registries', '{"example":null}')
  await recoverProfileTransaction(f.dir)
  expect(existsSync(f.registry)).toBe(false)
  const files = (await import('node:fs/promises')).readdir(join(f.dir, '.plugin-manager'))
  const saved = (await files).find(name => name.startsWith('recovered-'))
  expect(saved).toBeDefined()
  expect(readFileSync(join(f.dir, '.plugin-manager', saved!), 'utf8')).toBe('{"example":null}')
})

it('提交后即使归档前中断也保留已提交的状态', async () => {
  const f = fixture()
  const tx = await beginProfileTransaction(f.dir)
  await tx.switchEntry('example', f.unit, true, true)
  await tx.write('manifest', 'committed content')
  await tx.commit()
  const archived = (await (await import('node:fs/promises')).readdir(join(f.dir, '.plugin-manager', 'transactions')))[0]!
  renameSync(join(f.dir, '.plugin-manager', 'transactions', archived), f.journal)
  expect(await recoverProfileTransaction(f.dir)).toBe('committed')
  expect(readFileSync(f.manifest, 'utf8')).toBe('committed content')
  expect(readlinkSync(f.entry)).toBe(join(f.unit, 'node_modules', 'example'))
})

it('拒绝越界目录链接和无效的日志，不触碰外部目录', async () => {
  const f = fixture()
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-transaction-outside-')))
  roots.push(outside)
  mkdirSync(join(outside, '@scope'))
  symlinkSync(join(outside, '@scope'), join(f.dir, 'node_modules', '@scope'))
  const tx = await beginProfileTransaction(f.dir)
  await expect(tx.switchEntry('@scope/example', f.unit, false, false)).rejects.toThrow('Unsafe transaction directory')
  await expect((await import('node:fs/promises')).readdir(join(outside, '@scope'))).resolves.toEqual([])
  writeFileSync(f.journal, '{"version":1,"id":"invalid"}')
  await expect(recoverProfileTransaction(f.dir)).rejects.toThrow('Invalid transaction journal')
  expect(existsSync(f.journal)).toBe(true)
})

it('一次事务跨卸载和重装，中断后恢复最初的版本', async () => {
  const f = fixture()
  const second = join(f.dir, '.plugin-manager', 'isolated', 'unit-Second')
  mkdirSync(join(second, 'node_modules', 'example'), { recursive: true })
  writeFileSync(join(second, 'node_modules', 'example', 'package.json'), '{"name":"example","version":"3"}')
  const tx = await beginProfileTransaction(f.dir)
  await tx.switchEntry('example', f.unit, true, false)
  await tx.write('manifest', '{"dependencies":{}}')
  await tx.switchEntry('example', second, false, true)
  await tx.write('manifest', '{"dependencies":{"example":"3"}}')
  await recoverProfileTransaction(f.dir)
  expect((JSON.parse(readFileSync(join(f.entry, 'package.json'), 'utf8')) as { version: string }).version).toBe('1')
  expect(readFileSync(f.manifest, 'utf8')).toBe('{"dependencies":{"example":"1"}}')
})

it('同一文件恢复到中间状态后再次中断，重新恢复仍能回到初始状态', async () => {
  const f = fixture()
  const tx = await beginProfileTransaction(f.dir)
  await tx.write('manifest', 'intermediate')
  await tx.write('manifest', 'final')
  // 模拟最后一步已经写回但尚未来得及持久化恢复进度时进程退出。
  writeFileSync(f.manifest, 'intermediate')
  await recoverProfileTransaction(f.dir)
  expect(readFileSync(f.manifest, 'utf8')).toBe('{"dependencies":{"example":"1"}}')
})

it('拒绝非 UTF-8 的原始清单，保留原字节', async () => {
  const f = fixture()
  const bytes = Buffer.from([0xff, 0xfe, 0x00])
  writeFileSync(f.manifest, bytes)
  const tx = await beginProfileTransaction(f.dir)
  await expect(tx.write('manifest', '{}')).rejects.toThrow('not UTF-8')
  expect(readFileSync(f.manifest)).toEqual(bytes)
  await recoverProfileTransaction(f.dir)
})

it('入口在事务期间被替换时不移动或删除新出现的用户文件', async () => {
  const f = fixture()
  const tx = await beginProfileTransaction(f.dir)
  await tx.switchEntry('example', f.unit, true, false)
  mkdirSync(f.entry)
  writeFileSync(join(f.entry, 'user-data'), 'preserve')
  await expect(recoverProfileTransaction(f.dir)).rejects.toThrow('changed independently')
  expect(readFileSync(join(f.entry, 'user-data'), 'utf8')).toBe('preserve')
  expect(existsSync(join(f.unit, 'previous-entry'))).toBe(true)
  expect(existsSync(f.journal)).toBe(true)
})

it('启动等待活跃写入事务提交后再读取 Profile', async () => {
  const f = fixture()
  let release: (() => void) | undefined
  let ready: (() => void) | undefined
  const locked = new Promise<void>((resolve) => { ready = resolve })
  const proceed = new Promise<void>((resolve) => { release = resolve })
  const writer = withFileLock(f.manifest, async () => {
    const tx = await beginProfileTransaction(f.dir)
    await tx.switchEntry('example', f.unit, true, true)
    ready?.()
    await proceed
    await tx.write('manifest', '{"dependencies":{"example":"2"}}')
    await tx.commit()
  })
  await locked
  let read = false
  const startup = withProfileStartupLock(f.dir, () => {
    read = true
    return readFileSync(f.manifest, 'utf8')
  })
  await new Promise(resolve => setTimeout(resolve, 80))
  expect(read).toBe(false)
  release?.()
  await writer
  expect(await startup).toBe('{"dependencies":{"example":"2"}}')
})

it('写入进程持锁时被杀死，下一次启动接管锁并先恢复再读取', async () => {
  const f = fixture()
  const modulePath = resolve('packages/boot/plugin-manager/src/profile-transaction.ts')
  const script = `import { withFileLock } from '@deepseek-ai/dsh-atomic-write';
    import { beginProfileTransaction } from ${JSON.stringify(modulePath)};
    await withFileLock(${JSON.stringify(f.manifest)}, async () => {
      const tx = await beginProfileTransaction(${JSON.stringify(f.dir)});
      await tx.switchEntry('example', ${JSON.stringify(f.unit)}, true, false);
      process.kill(process.pid, 'SIGKILL');
    })`
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { encoding: 'utf8' })
  expect(child.signal, child.stderr).toBe('SIGKILL')
  const version = await withProfileStartupLock(f.dir, () =>
    (JSON.parse(readFileSync(join(f.entry, 'package.json'), 'utf8')) as { version: string }).version)
  expect(version).toBe('1')
  expect(existsSync(f.journal)).toBe(false)
})
