/** Read and safely align the exact package resolution recorded in a Profile lockfile. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseDocument } from 'yaml'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'

/** The direct package resolution pnpm saved for an installed dependency. */
export interface LockedPackageResolution {
  readonly key: string
  readonly integrity?: string
  readonly tarball?: string
}

type RecordValue = Record<string, unknown>

function recordOf(value: unknown): RecordValue | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as RecordValue : undefined
}

function packageKey(document: ReturnType<typeof parseDocument>, name: string, version: string): string | undefined {
  const root = recordOf(document.toJS())
  const importers = recordOf(root?.importers)
  const project = recordOf(importers?.['.']) ?? recordOf(importers?.[''])
  let reference: string | undefined
  for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    const dependency = recordOf(project?.[section])?.[name]
    const value = typeof dependency === 'string' ? dependency : recordOf(dependency)?.version
    if (typeof value === 'string') {
      reference = value
      break
    }
  }

  const packages = recordOf(root?.packages)
  if (packages === undefined) return undefined
  const keys = Object.keys(packages)
  const versions = [...new Set([reference, version].filter((value): value is string => value !== undefined))]
  for (const candidateVersion of versions) {
    const bases = [`${name}@${candidateVersion}`, `/${name}@${candidateVersion}`]
    for (const base of bases) if (Object.hasOwn(packages, base)) return base
    const suffixed = keys.filter(key => bases.some(base => key.startsWith(`${base}(`)))
    if (suffixed.length === 1) return suffixed[0]
    if (suffixed.length > 1) throw new Error(`Ambiguous pnpm lockfile entries for ${name}@${candidateVersion}`)
  }
  return undefined
}

function parsedLockfile(profileDir: string): { path: string; document: ReturnType<typeof parseDocument> } | undefined {
  const path = join(profileDir, 'pnpm-lock.yaml')
  let text: string
  try { text = readFileSync(path, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  const document = parseDocument(text, { uniqueKeys: true })
  const parseError = document.errors[0]
  if (parseError !== undefined) throw parseError
  return { path, document }
}

/**
 * Read one installed package's exact lockfile integrity and tarball without interpreting unrelated entries.
 * @param profileDir Directory containing the Profile lockfile.
 * @param name Installed dependency name.
 * @param version Installed version used when no direct dependency reference is recorded.
 * @returns The saved resolution, or undefined when the lockfile or package entry is absent.
 */
export function readLockedPackageResolution(profileDir: string, name: string, version: string): LockedPackageResolution | undefined {
  const parsed = parsedLockfile(profileDir)
  if (parsed === undefined) return undefined
  const key = packageKey(parsed.document, name, version)
  if (key === undefined) return undefined
  const root = recordOf(parsed.document.toJS())
  const resolution = recordOf(recordOf(root?.packages)?.[key])?.resolution
  const fields = recordOf(resolution)
  return {
    key,
    ...(typeof fields?.integrity === 'string' ? { integrity: fields.integrity } : {}),
    ...(typeof fields?.tarball === 'string' ? { tarball: fields.tarball } : {}),
  }
}

/**
 * Change only a package's tarball URL after its published integrity exactly matches the saved integrity.
 * @param profileDir Directory containing the Profile lockfile.
 * @param name Installed dependency name.
 * @param version Installed version used to locate the saved resolution.
 * @param savedIntegrity Integrity recorded before the source registry changed.
 * @param publishedIntegrity Integrity reported by the selected registry.
 * @param publishedTarball Credential-free HTTP(S) archive URL from that registry.
 * @returns Whether the lockfile changed.
 * @throws when the package entry is ambiguous, missing, or has a different integrity.
 */
export async function alignLockedPackageTarball(
  profileDir: string, name: string, version: string, savedIntegrity: string, publishedIntegrity: string, publishedTarball: string,
): Promise<boolean> {
  const parsed = parsedLockfile(profileDir)
  if (parsed === undefined) throw new Error(`Cannot verify ${name}@${version}: pnpm-lock.yaml is missing`)
  const key = packageKey(parsed.document, name, version)
  if (key === undefined) throw new Error(`Cannot verify ${name}@${version}: its pnpm lockfile entry is missing`)
  const root = recordOf(parsed.document.toJS())
  const resolution = recordOf(recordOf(root?.packages)?.[key])?.resolution
  const fields = recordOf(resolution)
  if (typeof fields?.integrity !== 'string' || typeof fields.tarball !== 'string') {
    throw new Error(`Cannot verify ${name}@${version}: its lockfile integrity or tarball URL is missing`)
  }
  if (normalizeIntegrity(fields.integrity) !== normalizeIntegrity(savedIntegrity)
    || normalizeIntegrity(fields.integrity) !== normalizeIntegrity(publishedIntegrity)) {
    throw new Error(`Refusing to change the ${name}@${version} lockfile tarball because its published integrity differs`)
  }
  let target: URL
  try { target = new URL(publishedTarball) }
  catch { throw new Error(`Cannot verify ${name}@${version}: published tarball URL is invalid`) }
  if ((target.protocol !== 'http:' && target.protocol !== 'https:') || target.username !== '' || target.password !== ''
    || target.search !== '' || target.hash !== '') {
    throw new Error(`Cannot verify ${name}@${version}: published tarball URL must be a credential-free HTTP(S) URL`)
  }
  if (fields.tarball === publishedTarball) return false
  parsed.document.setIn(['packages', key, 'resolution', 'tarball'], publishedTarball)
  await writeFileAtomic(parsed.path, String(parsed.document), { mode: 0o600 })
  return true
}

function normalizeIntegrity(value: string): string {
  return [...new Set(value.trim().split(/\s+/).filter(Boolean))].sort().join(' ')
}
