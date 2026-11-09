/** Desktop 壳初始化前在插件管理器的 Profile 锁下恢复中断事务。 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { beginProfileTransaction } from '@deepseek-ai/dsh-plugin-manager/profile-transaction'
import { resolveDesktopPaths } from '../src/paths.ts'
import { DesktopProjectManager } from '../src/project-manager.ts'
import { runtimeFixture } from './runtime-fixture.ts'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

it('Desktop 初始化前恢复退出的卸载事务', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-desktop-transaction-'))
  roots.push(root)
  const dsh = join(root, 'runtime')
  runtimeFixture(dsh)
  const manager = new DesktopProjectManager(resolveDesktopPaths(join(root, 'home')), { dsh })
  await manager.applyRelease()
  const profile = manager.paths.profile
  const entry = join(profile, 'node_modules', 'example')
  const unit = join(profile, '.plugin-manager', 'isolated', 'unit-Desktop')
  mkdirSync(entry, { recursive: true })
  mkdirSync(unit, { recursive: true })
  writeFileSync(join(entry, 'package.json'), '{"name":"example","version":"1"}')
  const manifestPath = join(profile, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { dependencies: Record<string, string> }
  manifest.dependencies.example = '1'
  const previous = JSON.stringify(manifest)
  writeFileSync(manifestPath, previous)
  await withFileLock(manifestPath, async () => {
    const tx = await beginProfileTransaction(profile)
    await tx.switchEntry('example', unit, true, false)
    await tx.write('manifest', '{"dependencies":{}}')
  })
  await manager.applyRelease()
  expect(readFileSync(manifestPath, 'utf8')).toBe(previous)
  expect(readFileSync(join(entry, 'package.json'), 'utf8')).toBe('{"name":"example","version":"1"}')
})
