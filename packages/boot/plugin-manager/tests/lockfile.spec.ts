import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { alignLockedPackageTarball, readLockedPackageResolution } from '../src/lockfile.ts'

const PACKAGE = '@mubi-agent-plugins/edge-memory-mcp'
const INTEGRITY = 'sha512-c2FmZS1hcmNoaXZl'
const ORIGINAL_TARBALL = 'http://172.16.0.60:19480/api/agent-plugin-source/packages/43/package.tgz'

function fixture(): { dir: string; lockfile: string } {
  const dir = mkdtempSync(join(tmpdir(), 'plugin-manager-lockfile-'))
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
  const lockfile = join(dir, 'pnpm-lock.yaml')
  writeFileSync(lockfile, `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      '${PACKAGE}':
        specifier: 0.1.1
        version: 0.1.1
packages:
  '${PACKAGE}@0.1.1':
    resolution:
      integrity: ${INTEGRITY}
      tarball: ${ORIGINAL_TARBALL}
`)
  return { dir, lockfile }
}

it('reads the exact direct package resolution from a Profile lockfile', () => {
  const { dir } = fixture()
  expect(readLockedPackageResolution(dir, PACKAGE, '0.1.1')).toEqual({
    key: `${PACKAGE}@0.1.1`, integrity: INTEGRITY, tarball: ORIGINAL_TARBALL,
  })
})

it('aligns only the tarball URL when published metadata has the saved integrity', async () => {
  const { dir } = fixture()
  const publishedTarball = 'http://172.16.0.60:19480/api/agent-plugin-source/packages/43/package.tgz'
  expect(await alignLockedPackageTarball(dir, PACKAGE, '0.1.1', INTEGRITY, INTEGRITY, publishedTarball)).toBe(false)

  const changedTarball = 'https://registry.example/packages/edge-memory-mcp-0.1.1.tgz'
  expect(await alignLockedPackageTarball(dir, PACKAGE, '0.1.1', INTEGRITY, INTEGRITY, changedTarball)).toBe(true)
  expect(readLockedPackageResolution(dir, PACKAGE, '0.1.1')).toMatchObject({ integrity: INTEGRITY, tarball: changedTarball })
})

it('leaves the lockfile untouched when saved and published integrity differ', async () => {
  const { dir, lockfile } = fixture()
  const before = readFileSync(lockfile, 'utf8')
  await expect(alignLockedPackageTarball(dir, PACKAGE, '0.1.1', INTEGRITY, 'sha512-different', 'https://registry.example/package.tgz'))
    .rejects.toThrow(/published integrity differs/)
  expect(readFileSync(lockfile, 'utf8')).toBe(before)
})

it('rejects credentials and URL decorations before changing the lockfile', async () => {
  const { dir, lockfile } = fixture()
  const before = readFileSync(lockfile, 'utf8')
  for (const tarball of [
    'https://user:secret@registry.example/package.tgz',
    'https://registry.example/package.tgz?token=secret',
    'https://registry.example/package.tgz#fragment',
  ]) {
    await expect(alignLockedPackageTarball(dir, PACKAGE, '0.1.1', INTEGRITY, INTEGRITY, tarball))
      .rejects.toThrow(/credential-free HTTP\(S\) URL/)
  }
  expect(readFileSync(lockfile, 'utf8')).toBe(before)
})
