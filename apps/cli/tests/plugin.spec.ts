/** Explicit CLI exemptions use the profile lock and never become pnpm arguments. */
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { getDshRuntimeVersion, initProfile, readProfileVersionExemptions } from '@deepseek-ai/dsh-app-boot'
import { PROFILE_TEMPLATES } from '@deepseek-ai/dsh-official-bundles'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { runPluginCommand } from '@deepseek-ai/dsh-plugin-manager/operations'
import { runPlugin } from '../src/plugin.ts'

vi.mock('../src/profile-boot.ts', () => ({ INSTALL_ANCHOR: '/installation/package.json' }))
vi.mock('@deepseek-ai/dsh-plugin-manager/operations', async importOriginal => ({
  ...await importOriginal<typeof import('@deepseek-ai/dsh-plugin-manager/operations')>(),
  runPluginCommand: vi.fn(),
}))

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'cli-version-exemptions-'))
  vi.stubEnv('DSH_HOME', home)
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  onTestFinished(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    vi.mocked(runPluginCommand).mockReset()
    rmSync(home, { recursive: true, force: true })
  })
  return { home, dir: join(home, 'profiles', 'test'), stdout, stderr }
}

function addProfileDependency(dir: string, field = 'dependencies'): void {
  const path = join(dir, 'package.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8')) as Record<string, object>
  manifest[field] = { ...manifest[field], '@example/plugin': '1.0.0' }
  writeFileSync(path, JSON.stringify(manifest) + '\n')
}

/** 创建与 UI 安装相同的独立单元和 profile 插件链接。 */
function isolatedPlugin(dir: string): string {
  const unit = join(dir, '.plugin-manager', 'isolated', 'unit-test')
  const packageDir = join(unit, 'node_modules', '@example', 'plugin')
  mkdirSync(packageDir, { recursive: true })
  mkdirSync(join(dir, 'node_modules', '@example'), { recursive: true })
  writeFileSync(join(unit, 'installation.json'), '{}\n')
  writeFileSync(join(packageDir, 'package.json'), '{"name":"@example/plugin","version":"1.0.0"}\n')
  const link = join(dir, 'node_modules', '@example', 'plugin')
  symlinkSync(relative(dirname(link), packageDir), link, 'dir')
  addProfileDependency(dir)
  return link
}

async function useRealPackageOperation(): Promise<void> {
  const actual = await vi.importActual<typeof import('@deepseek-ai/dsh-plugin-manager/operations')>('@deepseek-ai/dsh-plugin-manager/operations')
  vi.mocked(runPluginCommand).mockImplementation(actual.runPluginCommand)
}

it('requires explicit acknowledgement, grants only the exact pair, lists and revokes it without pnpm', async () => {
  const { dir, stdout, stderr } = fixture()
  const runtime = getDshRuntimeVersion()
  expect(await runPlugin('test', ['allow-version', '@example/plugin@1.2.3', '--dsh-version', runtime, '--accept-risk'])).toBe(0)
  expect(stderr.mock.calls.map(call => call[0]).join('')).toMatchInlineSnapshot(`
    "dsh: warning: allowing incompatible plugin versions can break the application or corrupt data. Approval applies only to the exact package and DSH versions.
    "
  `)
  expect(stderr.mock.invocationCallOrder[0]).toBeLessThan(stdout.mock.invocationCallOrder[0]!)
  expect(readProfileVersionExemptions(dir)).toEqual({ '@example/plugin@1.2.3': [runtime] })
  expect(JSON.parse(readFileSync(join(dir, 'compatibility.json'), 'utf8'))).toEqual({ '@example/plugin@1.2.3': [runtime] })
  expect(await runPlugin('test', ['version-exemptions'])).toBe(0)
  expect(stdout).toHaveBeenLastCalledWith(JSON.stringify({ '@example/plugin@1.2.3': [runtime] }, undefined, 2) + '\n')
  expect(await runPlugin('test', ['revoke-version', '@example/plugin@1.2.3', `--dsh-version=${runtime}`])).toBe(0)
  expect(readProfileVersionExemptions(dir)).toEqual({})
  expect(runPluginCommand).not.toHaveBeenCalled()
})

it.each([
  ['allow-version', 'plugin@1.2.3', '--dsh-version', 'CURRENT'],
  ['allow-version', 'plugin@1.2.3', '--accept-risk'],
  ['allow-version', 'plugin@^1.2.3', '--dsh-version', 'CURRENT', '--accept-risk'],
  ['allow-version', 'plugin@1.2.3', '--dsh-version', '999.0.0', '--accept-risk'],
  ['allow-version', 'plugin@1.2.3', '--dsh-version', 'CURRENT', '--accept-risk=false'],
  ['allow-version', 'plugin@1.2.3', '--dsh-version', 'CURRENT', '--accept-risk', '--accept-risk'],
  ['revoke-version', 'plugin@1.2.3'],
  ['version-exemptions', 'extra'],
])('rejects malformed or unacknowledged exemption command %j', async (...arguments_) => {
  const { dir, stderr } = fixture()
  const args = arguments_.map(value => value === 'CURRENT' ? getDshRuntimeVersion() : value)
  expect(await runPlugin('test', args)).toBe(1)
  expect(stderr).toHaveBeenCalled()
  expect(existsSync(join(dir, 'compatibility.json'))).toBe(false)
  expect(runPluginCommand).not.toHaveBeenCalled()
})

it('uses shipped profile defaults when listing a missing profile', async () => {
  fixture()
  expect(await runPlugin('web', ['version-exemptions'])).toBe(0)
  expect(runPluginCommand).not.toHaveBeenCalled()
})

it.each([0, 1])('forwards ordinary pnpm output and exit status %s', async (exitCode) => {
  const { dir, stdout, stderr } = fixture()
  initProfile(dir, [])
  vi.mocked(runPluginCommand).mockImplementation(async (_context, _args, options) => {
    options.onOutput?.('pnpm output', 'stdout')
    return { exitCode, output: '', truncated: false, logPath: '/profile/log' }
  })
  expect(await runPlugin('test', ['list'])).toBe(exitCode)
  expect(stdout).toHaveBeenCalledWith('pnpm output')
  if (exitCode === 0) expect(stderr).not.toHaveBeenCalled()
  else expect(stderr).toHaveBeenCalledWith('dsh: plugin command failed; diagnostics: /profile/log\n')
})

it('names the exact grant command for each package a compatibility check refused', async () => {
  const { dir, stderr } = fixture()
  initProfile(dir, [])
  vi.mocked(runPluginCommand).mockResolvedValue({
    exitCode: 1, output: '', truncated: false, logPath: '/profile/log',
    incompatible: [{ name: '@example/plugin', version: '1.2.3', runtimeVersion: '0.1.0', requirements: { '@deepseek-ai/dsh': '^9.0.0' } }],
  })
  expect(await runPlugin('test', ['add', '@example/plugin'])).toBe(1)
  expect(stderr.mock.calls.map(call => call[0])).toEqual([
    'dsh: to accept the risk, run: dsh plugin --profile test allow-version @example/plugin@1.2.3 --dsh-version 0.1.0 --accept-risk\n',
    'dsh: plugin command failed; diagnostics: /profile/log\n',
  ])
})

it('forwards all other commands unchanged and retains package diagnostics', async () => {
  const { stderr } = fixture()
  vi.mocked(runPluginCommand).mockResolvedValue({ exitCode: 127, output: '', truncated: false, logPath: '/profile/log' })
  const args = ['add', 'github:example/plugin']
  expect(await runPlugin('test', args)).toBe(127)
  expect(runPluginCommand).toHaveBeenCalledWith(expect.objectContaining({ profile: 'test' }), args, expect.objectContaining({ execution: 'cli' }))
  expect(stderr.mock.calls.map(call => call[0]).join('')).toContain('pnpm was not found')
})

it('uses the installation package runtime without changing CLI authentication or output policy', async () => {
  fixture()
  vi.mocked(runPluginCommand).mockResolvedValue({ exitCode: 0, output: '', truncated: false, logPath: '/profile/log' })
  const packageManager = {
    command: '/installation/electron',
    args: ['--expose-internals', '/installation/pnpm.mjs'],
    env: { ELECTRON_RUN_AS_NODE: '1', PATH: '/installation/bin' },
  }
  expect(await runPlugin('test', ['list'], packageManager)).toBe(0)
  expect(runPluginCommand).toHaveBeenCalledWith(
    expect.objectContaining({ profile: 'test' }), ['list'],
    expect.objectContaining({ ...packageManager, execution: 'cli' }),
  )
})

it.each([
  ['list'], ['add', 'example-plugin'],
  ['version-exemptions'],
  ['allow-version', 'example-plugin@1.2.3', '--dsh-version', 'CURRENT', '--accept-risk'],
  ['revoke-version', 'example-plugin@1.2.3', '--dsh-version', 'CURRENT'],
])('requires Desktop initialization before %j without creating a profile', async (...arguments_) => {
  const { home, stderr } = fixture()
  const args = arguments_.map(value => value === 'CURRENT' ? getDshRuntimeVersion() : value)
  expect(await runPlugin('desktop', args)).toBe(1)
  expect(stderr.mock.calls.map(call => call[0]).join('')).toMatchInlineSnapshot(`
    "dsh: Error: Open DeepSeek Harness Desktop once to initialize its profile, then fully quit it before running dsh plugin --profile desktop.
    "
  `)
  expect(existsSync(join(home, 'profiles', 'desktop'))).toBe(false)
  expect(runPluginCommand).not.toHaveBeenCalled()
})

it('passes Desktop package operations to the shared writer with bundled pnpm', async () => {
  const { home } = fixture()
  const dir = join(home, 'profiles', 'desktop')
  initProfile(dir, PROFILE_TEMPLATES.web!.bundles)
  const packageManager = { command: '/installation/electron', args: ['/installation/pnpm.mjs'], env: { ELECTRON_RUN_AS_NODE: '1' } }
  vi.mocked(runPluginCommand).mockResolvedValue({ exitCode: 0, output: '', truncated: false, logPath: '/profile/log' })
  expect(await runPlugin('desktop', ['list'], packageManager)).toBe(0)
  expect(runPluginCommand).toHaveBeenCalledWith(
    { profile: 'desktop', dir, installAnchor: '/installation/package.json', cwd: process.cwd() }, ['list'],
    expect.objectContaining({ ...packageManager, execution: 'cli' }),
  )
})

it('applies version approvals to the existing Desktop profile without replacing its bundle selection', async () => {
  const { home } = fixture()
  const dir = join(home, 'profiles', 'desktop')
  initProfile(dir, PROFILE_TEMPLATES.web!.bundles)
  const manifest = readFileSync(join(dir, 'package.json'), 'utf8')
  const runtime = getDshRuntimeVersion()
  expect(await runPlugin('desktop', ['allow-version', 'example-plugin@1.2.3', '--dsh-version', runtime, '--accept-risk'])).toBe(0)
  expect(readProfileVersionExemptions(dir)).toEqual({ 'example-plugin@1.2.3': [runtime] })
  expect(await runPlugin('desktop', ['version-exemptions'])).toBe(0)
  expect(await runPlugin('desktop', ['revoke-version', 'example-plugin@1.2.3', '--dsh-version', runtime])).toBe(0)
  expect(readProfileVersionExemptions(dir)).toEqual({})
  expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe(manifest)
  expect(existsSync(join(dir, 'package.json.lock'))).toBe(false)
  expect(runPluginCommand).not.toHaveBeenCalled()
})

it.each([
  ['add', 'another-plugin'], ['install'], ['remove', '@example/plugin'], ['update'], ['exec', 'node'],
  ['--dir', '.', 'list'], ['list', '--dir', '.'], ['list', '--config.node-linker=hoisted'],
])('blocks potentially modifying pnpm arguments %j before the package manager starts', async (...args) => {
  const { dir, stderr } = fixture()
  initProfile(dir, [])
  const link = isolatedPlugin(dir)
  const target = readlinkSync(link)
  const marker = join(dir, 'pnpm-started')
  const executable = join(dir, 'pnpm-check.cjs')
  writeFileSync(executable, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started')\n`)
  await useRealPackageOperation()
  expect(await runPlugin('test', args, { command: process.execPath, args: [executable], env: {} })).toBe(1)
  expect(stderr.mock.calls.map(call => call[0]).join('')).toContain('profile contains isolated plugins')
  expect(existsSync(marker)).toBe(false)
  expect(lstatSync(link).isSymbolicLink()).toBe(true)
  expect(readlinkSync(link)).toBe(target)
})

it.each(['test', 'desktop'])('permits an actual pnpm list in the isolated %s profile without changing the plugin link', async (profile) => {
  const { home } = fixture()
  const dir = join(home, 'profiles', profile)
  initProfile(dir, [])
  const link = isolatedPlugin(dir)
  const target = readlinkSync(link)
  const manifest = readFileSync(join(dir, 'package.json'), 'utf8')
  await useRealPackageOperation()
  expect(await runPlugin(profile, ['list', '--depth=0', '--json'])).toBe(0)
  expect(lstatSync(link).isSymbolicLink()).toBe(true)
  expect(readlinkSync(link)).toBe(target)
  expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe(manifest)
})

it('blocks a modifying command in the Desktop profile', async () => {
  const { home, stderr } = fixture()
  const dir = join(home, 'profiles', 'desktop')
  initProfile(dir, [])
  const link = isolatedPlugin(dir)
  await useRealPackageOperation()
  expect(await runPlugin('desktop', ['remove', '@example/plugin'], { command: '/nonexistent-pnpm', args: [], env: {} })).toBe(1)
  expect(stderr.mock.calls.map(call => call[0]).join('')).toContain('profile contains isolated plugins')
  expect(lstatSync(link).isSymbolicLink()).toBe(true)
})

it.each([['why', '@example/plugin', '--json'], ['root'], ['config', 'get', 'registry'], ['store', 'path'], ['--version']])(
  'forwards supported read-only arguments %j with isolated units', async (...args) => {
    const { dir } = fixture()
    initProfile(dir, [])
    isolatedPlugin(dir)
    const marker = join(dir, 'pnpm-started')
    const executable = join(dir, 'pnpm-check.cjs')
    writeFileSync(executable, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(2)))\n`)
    await useRealPackageOperation()
    expect(await runPlugin('test', args, { command: process.execPath, args: [executable], env: {} })).toBe(0)
    expect(JSON.parse(readFileSync(marker, 'utf8'))).toEqual(args)
  },
)

it('continues to run modifying commands for a profile without isolated units', async () => {
  const { dir } = fixture()
  initProfile(dir, [])
  const marker = join(dir, 'pnpm-started')
  const executable = join(dir, 'pnpm-check.cjs')
  writeFileSync(executable, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started')\n`)
  await useRealPackageOperation()
  expect(await runPlugin('test', ['install'], { command: process.execPath, args: [executable], env: {} })).toBe(0)
  expect(readFileSync(marker, 'utf8')).toBe('started')
})

it('does not block a failed installation that left an unreferenced unit', async () => {
  const { dir } = fixture()
  initProfile(dir, [])
  const unit = join(dir, '.plugin-manager', 'isolated', 'unit-failed')
  mkdirSync(unit, { recursive: true })
  writeFileSync(join(unit, 'installation.json'), '{}\n')
  const marker = join(dir, 'pnpm-started')
  const executable = join(dir, 'pnpm-check.cjs')
  writeFileSync(executable, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started')\n`)
  await useRealPackageOperation()
  expect(await runPlugin('test', ['install'], { command: process.execPath, args: [executable], env: {} })).toBe(0)
  expect(readFileSync(marker, 'utf8')).toBe('started')
  expect(existsSync(join(unit, 'installation.json'))).toBe(true)
})

it.each(['absolute', 'relative', 'canonical'])('protects a dangling isolated dependency link with an %s target', async (form) => {
  const { dir, stderr } = fixture()
  initProfile(dir, [])
  addProfileDependency(dir)
  const link = join(dir, 'node_modules', '@example', 'plugin')
  mkdirSync(dirname(link), { recursive: true })
  const target = join(form === 'canonical' ? realpathSync(dir) : dir, '.plugin-manager', 'isolated', 'unit-failed', 'node_modules', '@example', 'plugin')
  const linkTarget = form === 'relative' ? relative(dirname(link), target) : target
  symlinkSync(linkTarget, link, 'dir')
  const marker = join(dir, 'pnpm-started')
  const executable = join(dir, 'pnpm-check.cjs')
  writeFileSync(executable, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started')\n`)
  await useRealPackageOperation()
  expect(await runPlugin('test', ['install'], { command: process.execPath, args: [executable], env: {} })).toBe(1)
  expect(stderr.mock.calls.map(call => call[0]).join('')).toContain('profile contains isolated plugins')
  expect(existsSync(marker)).toBe(false)
  expect(readlinkSync(link)).toBe(linkTarget)
})

it('does not block a dangling dependency link outside the isolated directory', async () => {
  const { dir } = fixture()
  initProfile(dir, [])
  addProfileDependency(dir)
  const link = join(dir, 'node_modules', '@example', 'plugin')
  mkdirSync(dirname(link), { recursive: true })
  symlinkSync(join(dir, '.plugin-manager', 'isolated-other', 'plugin'), link, 'dir')
  const marker = join(dir, 'pnpm-started')
  const executable = join(dir, 'pnpm-check.cjs')
  writeFileSync(executable, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started')\n`)
  await useRealPackageOperation()
  expect(await runPlugin('test', ['install'], { command: process.execPath, args: [executable], env: {} })).toBe(0)
  expect(readFileSync(marker, 'utf8')).toBe('started')
})

it('does not protect an isolated link absent from the profile dependencies', async () => {
  const { dir } = fixture()
  initProfile(dir, [])
  isolatedPlugin(dir)
  const path = join(dir, 'package.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8')) as Record<string, Record<string, string>>
  delete manifest.dependencies!['@example/plugin']
  writeFileSync(path, JSON.stringify(manifest) + '\n')
  const marker = join(dir, 'pnpm-started')
  const executable = join(dir, 'pnpm-check.cjs')
  writeFileSync(executable, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started')\n`)
  await useRealPackageOperation()
  expect(await runPlugin('test', ['install'], { command: process.execPath, args: [executable], env: {} })).toBe(0)
  expect(readFileSync(marker, 'utf8')).toBe('started')
})

it('protects a live entry in an isolated unit even if its package is itself a symlink', async () => {
  const { dir, stderr } = fixture()
  initProfile(dir, [])
  addProfileDependency(dir)
  const actual = join(dir, 'external-package')
  const inUnit = join(dir, '.plugin-manager', 'isolated', 'unit-test', 'node_modules', '@example', 'plugin')
  const link = join(dir, 'node_modules', '@example', 'plugin')
  mkdirSync(actual, { recursive: true })
  mkdirSync(dirname(inUnit), { recursive: true })
  mkdirSync(dirname(link), { recursive: true })
  symlinkSync(actual, inUnit, 'dir')
  symlinkSync(relative(dirname(link), inUnit), link, 'dir')
  await useRealPackageOperation()
  expect(await runPlugin('test', ['install'], { command: '/nonexistent-pnpm', args: [], env: {} })).toBe(1)
  expect(stderr.mock.calls.map(call => call[0]).join('')).toContain('profile contains isolated plugins')
})

it.each(['devDependencies', 'optionalDependencies'])('protects isolated entries in %s', async (field) => {
  const { dir, stderr } = fixture()
  initProfile(dir, [])
  isolatedPlugin(dir)
  const path = join(dir, 'package.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8')) as Record<string, Record<string, string>>
  delete manifest.dependencies!['@example/plugin']
  writeFileSync(path, JSON.stringify(manifest) + '\n')
  addProfileDependency(dir, field)
  await useRealPackageOperation()
  expect(await runPlugin('test', ['install'], { command: '/nonexistent-pnpm', args: [], env: {} })).toBe(1)
  expect(stderr.mock.calls.map(call => call[0]).join('')).toContain('profile contains isolated plugins')
})

it('checks for units after acquiring the profile write lock', async () => {
  const { dir, stderr } = fixture()
  initProfile(dir, [])
  await useRealPackageOperation()
  let release!: () => void
  let acquired!: () => void
  const held = new Promise<void>((resolve) => { acquired = resolve })
  const proceed = new Promise<void>((resolve) => { release = resolve })
  const holder = withFileLock(join(dir, 'package.json'), async () => {
    acquired()
    await proceed
  })
  await held
  const run = runPlugin('test', ['install'], { command: '/nonexistent-pnpm', args: [], env: {} })
  isolatedPlugin(dir)
  release()
  await holder
  expect(await run).toBe(1)
  expect(stderr.mock.calls.map(call => call[0]).join('')).toContain('profile contains isolated plugins')
})

it('fails closed when a direct dependency entry cannot be inspected', async () => {
  const { dir, stderr } = fixture()
  initProfile(dir, [])
  addProfileDependency(dir)
  mkdirSync(join(dir, 'node_modules'), { recursive: true })
  writeFileSync(join(dir, 'node_modules', '@example'), 'not a directory')
  await useRealPackageOperation()
  expect(await runPlugin('test', ['install'], { command: '/nonexistent-pnpm', args: [], env: {} })).toBe(1)
  expect(stderr.mock.calls.map(call => call[0]).join('')).toContain('ENOTDIR')
})
