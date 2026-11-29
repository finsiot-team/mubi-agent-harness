/** 通过真实 Loader、管理器和 pnpm 验证 Profile 插件安装的隔离性。 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { boot, initProfile, loadProfileDirectory, readProfileManifest, readProfilePatches, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
import { expect, it, onTestFinished } from 'vitest'
import PluginManager from '../src/index.ts'

const pnpm = fileURLToPath(new URL('../../../../apps/desktop/node_modules/pnpm/bin/pnpm.mjs', import.meta.url))

it.each(['registry', 'local'] as const)('隔离安装 %s 来源的插件和其真实依赖，不触碰失效的既有插件', async (source) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-isolated-install-')))
  let owner: Context | undefined
  const requests: string[] = []
  const archives = new Map<string, Buffer>()
  const manifests = new Map<string, Record<string, unknown>>()
  const registry = createServer((request, response) => {
    const path = decodeURIComponent(request.url ?? '')
    requests.push(path)
    const archive = archives.get(path)
    if (archive !== undefined) {
      response.writeHead(200, { 'content-type': 'application/octet-stream' }).end(archive)
      return
    }
    const manifest = manifests.get(path)
    if (manifest !== undefined) {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(manifest))
      return
    }
    response.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not found"}')
  })
  onTestFinished(async () => {
    try { await owner?.fiber.dispose() }
    finally {
      registry.closeAllConnections()
      if (registry.listening) await new Promise<void>((resolve, reject) => {
        registry.close((error) => {
          if (error === undefined) resolve()
          else reject(error)
        })
      })
      rmSync(root, { recursive: true, force: true })
    }
  })
  registry.listen(0, '127.0.0.1')
  await once(registry, 'listening')
  const address = registry.address()
  if (address === null || typeof address === 'string') throw new Error('registry 未分配 TCP 端口')
  const base = `http://127.0.0.1:${address.port}`
  const targetRegistry = `${base}/new/`
  const oldRegistry = `${base}/old/`
  const packageSource = join(root, 'target-source')
  const targetManifest = {
    name: 'isolated-target', version: '1.0.0', dependencies: { 'isolated-dependency': '1.0.0' },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }
  const packages = [targetManifest, { name: 'isolated-dependency', version: '1.0.0' }]
  for (const manifest of packages) {
    const packageDir = manifest.name === 'isolated-target' ? packageSource : join(root, 'dependency-source')
    mkdirSync(packageDir)
    writeFileSync(join(packageDir, 'package.json'), JSON.stringify(manifest))
    if (manifest.name === 'isolated-target') writeFileSync(join(packageDir, 'cordis.patch.yml'), '[]\n')
    const archivePath = join(root, `${manifest.name}.tgz`)
    const archiveRoot = join(root, `${manifest.name}-archive`)
    mkdirSync(archiveRoot)
    cpSync(packageDir, join(archiveRoot, 'package'), { recursive: true })
    execFileSync('tar', ['-czf', archivePath, '-C', archiveRoot, 'package'])
    const archive = readFileSync(archivePath)
    const tarballPath = `/new/${manifest.name}/-/${manifest.name}-1.0.0.tgz`
    archives.set(tarballPath, archive)
    const version = { ...manifest, dist: { tarball: `${base}${tarballPath}`, integrity: `sha512-${createHash('sha512').update(archive).digest('base64')}` } }
    manifests.set(`/new/${manifest.name}`, { name: manifest.name, 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': version } })
  }

  const dir = join(root, 'profiles', 'test')
  const installAnchor = join(root, 'package.json')
  writeFileSync(installAnchor, '{"name":"installation","dependencies":{}}\n')
  initProfile(dir, ['core'])
  writeFileSync(join(dir, 'cordis.yml'), '[]\n')
  const core = join(dir, 'node_modules', 'core')
  mkdirSync(core, { recursive: true })
  writeFileSync(join(core, 'package.json'), JSON.stringify({ name: 'core', version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  writeFileSync(join(core, 'cordis.patch.yml'), '[{"insert":[{"id":"manager","name":"cordis:manager"}]}]\n')
  const existingDir = join(root, 'existing-entry')
  mkdirSync(existingDir)
  writeFileSync(join(existingDir, 'package.json'), '{"name":"old-registry-plugin","version":"1.0.0"}\n')
  const entry = join(dir, 'node_modules', 'old-registry-plugin')
  symlinkSync(existingDir, entry, 'junction')
  const manifest = readProfileManifest('test', dir)
  manifest.dependencies = { 'old-registry-plugin': '1.0.0', 'old-local-plugin': `file:${join(root, 'unavailable-source')}` }
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest))
  mkdirSync(join(dir, '.plugin-manager'), { recursive: true })
  const registryPath = join(dir, '.plugin-manager', 'registries.json')
  writeFileSync(registryPath, JSON.stringify({ 'old-registry-plugin': oldRegistry }))
  const lockfile = 'lockfileVersion: \'9.0\'\nimporters: {}\n'
  writeFileSync(join(dir, 'pnpm-lock.yaml'), lockfile)
  writeFileSync(join(dir, 'pnpm-workspace.yaml'), `packages:\n  - .\nstoreDir: ${JSON.stringify(join(root, 'cold-store'))}\nnodeLinker: hoisted\nautoInstallPeers: false\nregistry: ${targetRegistry}\nfetchRetries: 0\n`)
  const npmrc = join(root, 'empty.npmrc')
  writeFileSync(npmrc, '')
  const profile: ProfileContext = {
    name: 'test', dir, patchPath: join(dir, 'cordis.patch.yml'), installAnchor, cwd: root, home: root,
    startedBundles: loadProfileDirectory('test', dir, installAnchor).layers.map(layer => layer.packageName),
    overlayPaths: [], telemetryDisabledEnv: undefined,
    packageManager: { command: process.execPath, args: ['--expose-internals', pnpm], env: {
      HOME: root, npm_config_userconfig: npmrc, npm_config_globalconfig: npmrc,
      HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', NO_PROXY: '127.0.0.1',
    } },
  }
  const ctx = await boot('test', join(dir, 'cordis.yml'), readProfilePatches('test', profile), (host) => {
    owner = host
    host.provide('profileContext', profile)
    host.provide('appReady', { onReady(listener) { listener(); return () => {} } })
    host.loader.builtins.manager = PluginManager
  })
  const beforeEntry = readlinkSync(entry)
  const beforePackage = readFileSync(join(entry, 'package.json'), 'utf8')
  const beforeDependencies = { ...manifest.dependencies }
  const spec = source === 'registry' ? 'isolated-target@1.0.0' : `file:${packageSource}`
  const result = await ctx.pluginManager.installBundle(spec, { enabled: false, registry: targetRegistry })
  expect(result, JSON.stringify(result)).toMatchObject({ changed: true, bundle: 'isolated-target', packageResult: { exitCode: 0 } })
  expect(requests).toContain('/new/isolated-dependency')
  expect(requests).toContain('/new/isolated-dependency/-/isolated-dependency-1.0.0.tgz')
  if (source === 'registry') {
    expect(requests).toContain('/new/isolated-target')
    expect(requests).toContain('/new/isolated-target/-/isolated-target-1.0.0.tgz')
  }
  expect(requests.filter(path => path.startsWith('/old/') || path.includes('old-registry-plugin') || path.includes('old-local-plugin'))).toEqual([])
  expect(readlinkSync(entry)).toBe(beforeEntry)
  expect(readFileSync(join(entry, 'package.json'), 'utf8')).toBe(beforePackage)
  const afterDependencies = readProfileManifest('test', dir).dependencies
  expect(afterDependencies).toMatchObject(beforeDependencies)
  expect(afterDependencies?.['isolated-target']).toBe(source === 'registry' ? '1.0.0' : `file:${packageSource}`)
  expect(JSON.parse(readFileSync(registryPath, 'utf8'))).toEqual(source === 'registry'
    ? { 'old-registry-plugin': oldRegistry, 'isolated-target': targetRegistry }
    : { 'old-registry-plugin': oldRegistry })
  expect(readFileSync(join(dir, 'pnpm-lock.yaml'), 'utf8')).toBe(lockfile)
  const targetRequire = createRequire(realpathSync(join(dir, 'node_modules', 'isolated-target', 'package.json')))
  expect(JSON.parse(readFileSync(targetRequire.resolve('isolated-dependency/package.json'), 'utf8'))).toMatchObject({ name: 'isolated-dependency', version: '1.0.0' })
}, 60_000)
