import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type { Registry } from './types.ts'
import { normalizeRegistry } from './registry.ts'

const FILE_NAME = 'registries.json'

/**
 * 从 Profile 中读取插件各自使用的 registry，供 Harness 重启后继续检查更新。
 * @param profileDir 当前 Profile 的目录。
 * @returns 按包名记录的来源；尚无来源记录时返回空 Map。
 */
export function readInstalledRegistries(profileDir: string): Map<string, Registry> {
  const path = join(profileDir, '.plugin-manager', FILE_NAME)
  let text: string
  try { text = readFileSync(path, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map()
    throw error
  }

  const parsed: unknown = JSON.parse(text)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Invalid plugin registry state in ${path}`)
  }
  const registries = new Map<string, Registry>()
  for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (name === '' || (value !== null && typeof value !== 'string')) {
      throw new Error(`Invalid registry entry for ${name || '(empty package name)'} in ${path}`)
    }
    registries.set(name, value === null ? null : normalizeRegistry(value))
  }
  return registries
}

/**
 * 原子保存插件来源并限制文件权限，避免更新或恢复流程因进程重启丢失 registry。
 * @param profileDir 当前 Profile 的目录。
 * @param registries 按包名记录的完整来源集合。
 */
export async function writeInstalledRegistries(profileDir: string, registries: ReadonlyMap<string, Registry>): Promise<void> {
  const path = join(profileDir, '.plugin-manager', FILE_NAME)
  const document = Object.fromEntries([...registries].sort(([left], [right]) => left.localeCompare(right)))
  await writeFileAtomic(path, `${JSON.stringify(document, undefined, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
}
