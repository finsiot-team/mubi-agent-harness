/** CLI 首次读取必须等待 Profile 写入并在锁内恢复。 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { withPreparedProfile } from '../src/profile-boot.ts'

const homes: string[] = []
afterEach(() => {
  vi.unstubAllEnvs()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})
function home(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-startup-profile-'))
  homes.push(dir)
  vi.stubEnv('DSH_HOME', dir)
  return dir
}

it('模板初始化空 Profile，并在持锁读取时暴露锁文件', async () => {
  const root = home()
  const result = await withPreparedProfile('new-profile', true, 'web', profile => ({
    dir: profile.dir,
    lock: readFileSync(join(profile.dir, 'package.json.lock'), 'utf8'),
  }))
  expect(result.dir).toBe(join(root, 'profiles', 'new-profile'))
  expect(result.lock).toBe(`${process.pid}\n`)
  const manifest = JSON.parse(readFileSync(join(result.dir, 'package.json'), 'utf8')) as { dsh: { profile: { bundles: string[] } } }
  expect(manifest.dsh.profile.bundles.length).toBeGreaterThan(0)
})

it('模板选项恢复替换已有自定义 Profile 的能力', async () => {
  const root = home()
  const dir = join(root, 'profiles', 'existing')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), '{"private":true,"dependencies":{}}')
  writeFileSync(join(dir, 'user-file'), 'keep')
  await withPreparedProfile('existing', true, 'web', () => undefined)
  expect(existsSync(join(dir, 'user-file'))).toBe(false)
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { dsh: { profile: { bundles: string[] } } }
  expect(manifest.dsh.profile.bundles).toContain('@deepseek-ai/dsh-web-app')
})

it('恢复事务遇到损坏日志时不替换已有 Profile', async () => {
  const root = home()
  const dir = join(root, 'profiles', 'existing')
  mkdirSync(join(dir, '.plugin-manager'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), '{"private":true}')
  writeFileSync(join(dir, 'user-file'), 'keep')
  writeFileSync(join(dir, '.plugin-manager', 'transaction.json'), 'invalid')
  await expect(withPreparedProfile('existing', true, 'web', () => undefined)).rejects.toThrow('Invalid transaction journal')
  expect(readFileSync(join(dir, 'user-file'), 'utf8')).toBe('keep')
})
