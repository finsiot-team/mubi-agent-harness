/**
 * Shared profile boot for every `dsh` surface: resolve the profile, stack its
 * patch layers (bundle layers in `dsh.profile.bundles` order, the profile's
 * own `cordis.patch.yml`, `--patch` overlays, the telemetry switch), mount the
 * tree over the profile's empty root config, and wire fail-loud plus bounded shutdown.
 *
 * App flags are not the launcher's business: the invocation's inner arguments
 * are provided to the tree through `ctx.cmdlineArgs`, where any injected app
 * plugin may read the same immutable snapshot.
 * @module @deepseek-ai/dsh/profile-boot
 */

import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FiberState, type Context } from '@deepseek-ai/cordis'
import {
  boot,
  readProfilePatches,
  createRuntimeResolution,
  initProfile,
  installFailLoud,
  loadProfile,
  loadProfileDirectory,
  reportSkippedBundles,
  reportBundlePluginWarnings,
  PluginPackages,
  PROFILE_PATCH_FILENAME,
  resolveProfileDir,
  type ProfileContext,
  type Profile,
  type RuntimeResolution,
} from '@deepseek-ai/dsh-app-boot'
import { PROFILE_TEMPLATES } from '@deepseek-ai/dsh-official-bundles'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { installProxyFromEnvironment } from '@deepseek-ai/dsh-http-proxy'
import { DSH_LAUNCH_ENVIRONMENT_KEY, type LaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { recoverProfileTransaction } from '@deepseek-ai/dsh-plugin-manager/profile-transaction'
import { provideCmdline, type AppReady } from '@deepseek-ai/dsh-cmdline'
import { createProcessShutdown, type ProcessShutdown } from './process-shutdown.ts'

const NAME = 'dsh'

/** Launcher-owned readiness signal committed only after boot and host setup succeed. */
function createAppReady(): { service: AppReady; commit(): void } {
  let ready = false
  const listeners = new Set<() => void>()
  return {
    service: {
      onReady(listener) {
        if (ready) {
          listener()
          return () => {}
        }
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    commit() {
      if (ready) return
      ready = true
      for (const listener of [...listeners]) listener()
      listeners.clear()
    },
  }
}

/**
 * The home-level user patch layer (`$DSH_HOME/cordis.patch.yml`), applied
 * over every profile's own layer. Resolved per call, not at module load:
 * `$DSH_HOME` may be set by the test or launcher after import.
 * @returns the absolute patch-file path.
 */
export function homePatchPath(): string {
  return join(resolveDshHome(), PROFILE_PATCH_FILENAME)
}

/** Absolute path of this dsh installation's package.json (both anchors: src/ and lib/ sit one level under apps/cli). */
export const INSTALL_ANCHOR = fileURLToPath(new URL('../package.json', import.meta.url))

/** The empty root entry list every profile tree patches over. */
const PROFILE_ROOT_CONFIG = `# dsh profile root — an empty entry list. The tree is composed as patches:
# each bundle in package.json's dsh.profile.bundles, then cordis.patch.yml, then any
# --patch overlays. Edit cordis.patch.yml, not this file.
[]
`

/** Root config filename inside a profile directory. */
export const PROFILE_ROOT_FILENAME = 'cordis.yml'

/** 校验模板和目标名称，避免校验失败时改变已有 Profile。 */
function profileReplacementTemplate(name: string, fromDefaultProfile: string) {
  const template = Object.hasOwn(PROFILE_TEMPLATES, fromDefaultProfile)
    ? PROFILE_TEMPLATES[fromDefaultProfile]
    : undefined
  if (template === undefined) {
    const expected = Object.keys(PROFILE_TEMPLATES).sort().map(value => JSON.stringify(value)).join(', ')
    throw new Error(
      `${NAME}: unknown default profile ${JSON.stringify(fromDefaultProfile)}; expected one of ${expected}`,
    )
  }
  // Case-insensitive file systems resolve a case variant such as `Web` to the shipped directory.
  const shipped = Object.keys(PROFILE_TEMPLATES).find(shippedName => shippedName.toLowerCase() === name.toLowerCase())
  if (shipped !== undefined) {
    throw new Error(
      `${NAME}: profile ${JSON.stringify(name)} names shipped profile ${JSON.stringify(shipped)} and cannot be a custom profile target; `
      + 'omit --from-default-profile to use it',
    )
  }
  return template
}

/**
 * Replace a custom profile with a shipped template, including its dependencies and patch.
 * Concurrent profile management must stop before replacement: moving the directory also moves its file lock.
 * A failed move restores the previous directory, or reports the staging path if restoration fails.
 * @param name - the profile name to create or replace.
 * @param fromDefaultProfile - shipped profile template to copy.
 * @param home - Harness home containing the profile directory.
 */
export function initializeProfileFromDefault(
  name: string,
  fromDefaultProfile: string,
  home: string = resolveDshHome(),
): void {
  const dir = resolveProfileDir(name, home)
  const template = profileReplacementTemplate(name, fromDefaultProfile)
  mkdirSync(dirname(dir), { recursive: true })
  // The staging directory sits beside the target so both renames stay on one filesystem.
  const staging = mkdtempSync(join(dirname(dir), `.${name}.staging-`))
  const previous = join(staging, 'previous')
  try {
    const fresh = join(staging, 'new', name)
    initProfile(fresh, template.bundles)
    let moved = false
    try {
      renameSync(dir, previous)
      moved = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    try {
      renameSync(fresh, dir)
    } catch (error) {
      // Windows reports EPERM instead of EEXIST or ENOTEMPTY, so the target's state identifies a concurrent winner.
      if (existsSync(dir)) {
        // The concurrent replacement supersedes the previous profile.
        rmSync(previous, { recursive: true, force: true })
        throw new Error(`${NAME}: profile ${JSON.stringify(name)} was recreated concurrently at ${dir}`, { cause: error })
      }
      if (moved) {
        try {
          renameSync(previous, dir)
        } catch (restoreError) {
          throw new AggregateError(
            [error, restoreError],
            `${NAME}: profile replacement failed and ${dir} could not be restored from ${previous}`,
          )
        }
      }
      throw error
    }
  } catch (error) {
    // A previous profile that could not be restored stays in staging at the reported path.
    if (!existsSync(previous)) rmSync(staging, { recursive: true, force: true })
    throw error
  }
  try {
    rmSync(staging, { recursive: true, force: true })
  } catch (error) {
    // The replacement is complete; leftover files only occupy space.
    process.stderr.write(`${NAME}: replaced profile ${JSON.stringify(name)} but could not remove ${staging}: ${String(error)}\n`)
  }
}

/**
 * Load a resolved profile for `name` and (re)write the empty root config. The
 * root is always rewritten: the whole composition is patch layers, and the
 * vendored Loader's tree write-back (a plugin self-disposing persists the
 * current tree) can bake composed rows into this file — which would duplicate
 * every bundle insert on the next boot. The file exists on disk only because
 * the Loader needs a real include root to anchor `baseUrl` at the profile
 * directory (the config dump anchors on the same file, so both compose over
 * the identical base).
 * 调用者必须持有 Profile 锁，并先恢复未完成事务。
 */
function prepareProfileLocked(name: string, userLayer: boolean): Profile {
  const profile = loadProfile(NAME, name, INSTALL_ANCHOR, undefined, { userLayer })
  reportSkippedBundles(NAME, profile)
  writeFileSync(join(profile.dir, PROFILE_ROOT_FILENAME), PROFILE_ROOT_CONFIG)
  return profile
}

/**
 * 在管理操作使用的同一把锁下恢复事务并读取 Profile。
 * @param dir 已存在或准备初始化的 Profile 目录。
 * @param operation 需要在锁内完成的读取或初始化。
 * @returns 回调结果。
 */
export async function withProfileStartupLock<T>(dir: string, operation: () => T | Promise<T>): Promise<T> {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return withFileLock(join(dir, 'package.json'), async () => {
    await recoverProfileTransaction(dir)
    return await operation()
  }, { waitMs: 120000 })
}

/**
 * 为启动和配置导出加载 Profile，并在读取期间持有 Profile 文件锁。
 * @param name Profile 名称。
 * @param userLayer 是否加载用户层。
 * @param fromDefaultProfile 用模板替换自定义 Profile；替换期间须停止并发 Profile 操作。
 * @param operation 锁内使用已加载 Profile 的操作。
 * @returns 操作结果。
 */
export async function withPreparedProfile<T>(
  name: string, userLayer: boolean, fromDefaultProfile: string | undefined, operation: (profile: Profile) => T | Promise<T>,
): Promise<T> {
  const dir = resolveProfileDir(name)
  if (fromDefaultProfile !== undefined) {
    profileReplacementTemplate(name, fromDefaultProfile)
    // 先在锁内恢复已发现的事务，再释放锁：目录替换会移动锁文件，不能声称替换受该锁保护。
    if (existsSync(dir)) await withProfileStartupLock(dir, () => undefined)
    initializeProfileFromDefault(name, fromDefaultProfile)
  } else if (!existsSync(dir) && PROFILE_TEMPLATES[name] === undefined) {
    throw new Error(`${NAME}: profile ${JSON.stringify(name)} does not exist; create it with 'dsh plugin --profile ${name} add <package>'`)
  }
  return withProfileStartupLock(dir, () => operation(prepareProfileLocked(name, userLayer)))
}

/**
 * 在 Profile 锁内准备并读取命名 Profile；后续磁盘读取应使用 withPreparedProfile。
 * @param name Profile 名称。
 * @param userLayer 是否加载用户层。
 * @param fromDefaultProfile 替换自定义 Profile 使用的模板。
 * @returns 已读取的 Profile。
 */
export async function prepareProfile(name: string, userLayer = true, fromDefaultProfile?: string): Promise<Profile> {
  return withPreparedProfile(name, userLayer, fromDefaultProfile, profile => profile)
}

/** One profile's patch layers, in application order. */
interface ComposedProfile {
  profile: Profile
  /** Immutable runtime resolution computed before any plugin imports. */
  resolution: RuntimeResolution
  /** Absolute command-line overlay files, in argv order. */
  overlayPaths: string[]
}

/**
 * Load `name` and compose its effective patch stack: bundle layers in
 * `dsh.profile.bundles` order (a base-backed profile gets the base bundle's
 * platform-gated shell rows), the profile's user layer, the home-level user
 * layer (`$DSH_HOME/cordis.patch.yml` — machine-local preferences that apply
 * to every profile, so it outranks the per-profile layer), `--patch` overlays,
 * then the telemetry switch.
 * @param name - the profile name.
 * @param patchFiles - `--patch` overlay paths, in argv order.
 * @param fromDefaultProfile - shipped template that replaces the named profile.
 * @param resolvedProfile - application-owned profile and installation.
 * @returns the profile and its patch layers.
 */
async function composeProfile(
  name: string,
  patchFiles: readonly string[],
  fromDefaultProfile?: string,
  resolvedProfile?: ResolvedProfileRuntime,
): Promise<ComposedProfile> {
  const compose = async (profile: Profile): Promise<ComposedProfile> => {
    if (resolvedProfile !== undefined) writeFileSync(join(profile.dir, PROFILE_ROOT_FILENAME), PROFILE_ROOT_CONFIG)
    const resolutionOptions = { installAnchor: resolvedProfile?.installAnchor ?? INSTALL_ANCHOR, profile }
    const resolution = await createRuntimeResolution(resolutionOptions)
    reportBundlePluginWarnings(NAME, resolution)
    return { profile, resolution, overlayPaths: patchFiles.map(file => resolve(file)) }
  }
  if (resolvedProfile === undefined) return withPreparedProfile(name, true, fromDefaultProfile, compose)
  if (fromDefaultProfile !== undefined) throw new Error('dsh: --from-default-profile cannot be used with an application-owned Profile')
  return withProfileStartupLock(resolvedProfile.dir, () => {
    const profile = loadProfileDirectory(NAME, resolvedProfile.dir, resolvedProfile.installAnchor)
    reportSkippedBundles(NAME, profile)
    return compose(profile)
  })
}

/** An application-owned profile and its independent installation fallback. */
export interface ResolvedProfileRuntime {
  /** 应用持有的 Profile 目录；启动读取必须在文件锁内完成。 */
  dir: string
  /** Absolute package.json path of the application's dsh installation. */
  installAnchor: string
}

/** Options for {@link runProfile}. */
export interface RunProfileOptions {
  /** This run's frozen environment snapshot, provided before any entry mounts. */
  environment: LaunchEnvironmentSnapshot
  /** The profile name to boot. */
  profile: string
  /** Loaded application profile; bypasses named profile initialization when supplied. */
  resolvedProfile?: ResolvedProfileRuntime | undefined
  /** Shipped template that replaces the named profile before boot. */
  fromDefaultProfile?: string | undefined
  /** `--patch` overlay paths, in argv order. */
  patchFiles: readonly string[]
  /** The invocation's inner arguments, handed to the tree through `ctx.cmdlineArgs`. */
  args: readonly string[]
  /** Application-owned package runtime, scoped to plugin package operations. */
  packageManager?: ProfileContext['packageManager']
}

/**
 * Render a profile name as an RFC 9110 `User-Agent` product version: bytes outside `tchar`, and `%`, are percent-encoded,
 * so spaces, `/`, and non-ASCII names stay readable and reversible.
 * @param name - the booted profile name.
 * @returns the encoded name.
 */
export function userAgentProfile(name: string): string {
  // encodeURIComponent leaves only `(` and `)` outside tchar.
  return encodeURIComponent(name).replace(/[()]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
}

/**
 * Boot one profile invocation end to end and leave process lifetime to the
 * mounted plugins (or to a one-shot runner the composition mounts).
 * @param options - environment snapshot, profile name, overlays, and the booted app's own arguments.
 * @returns the settled root context and the shutdown controller.
 * @throws after disposing startup resources; cleanup failures retain the original error.
 */
export async function runProfile(options: RunProfileOptions): Promise<{ ctx: Context; shutdown: ProcessShutdown }> {
  // Model providers see which profile sent a request.
  process.env.DSH_USER_AGENT_SUFFIX = `dsh-profile/${userAgentProfile(options.profile)}`
  // Before the first plugin mounts and before anything can issue a request: Node's fetch ignores the
  // proxy environment on its own, so every profile would otherwise connect directly. Resolving from
  // the launcher's snapshot — not `process.env` — is what lets a proxy declared in a `.env` layer
  // work, which the NODE_USE_ENV_PROXY flag cannot do because Node samples the environment at start.
  const disposeProxy = await installProxyFromEnvironment(
    options.environment,
    (message) => { process.stderr.write(`${NAME}: ${message}\n`) },
  )

  const app: { current?: Context } = {}
  let disposal: Promise<void> | undefined
  const dispose = (): Promise<void> => disposal ??= (async () => {
    const failures: unknown[] = []
    for (const release of [() => app.current?.fiber.dispose(), disposeProxy]) {
      try { await release() } catch (error) { failures.push(error) }
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, 'dsh: profile cleanup failed')
  })()
  try {
    const composed = await composeProfile(
      options.profile, options.patchFiles, options.fromDefaultProfile, options.resolvedProfile,
    )
    const appReady = createAppReady()
    const shutdown = createProcessShutdown(dispose)
    const signalShutdown = new AbortController()
    const interrupt = (code: number): void => {
      signalShutdown.abort()
      shutdown.interrupt(code)
    }
    // Signals own teardown throughout the startup window, not only after boot()
    // settles: an inserted provider can publish before sibling rows finish mounting.
    // SIGTERM is a supervisor's ordinary stop request and exits 0 on every
    // surface — the launcher does not know whether the app considered its work
    // complete; SIGINT is a user interrupt and reports 130.
    process.on('SIGTERM', () => { interrupt(0) })
    process.on('SIGINT', () => { interrupt(130) })
    installFailLoud(NAME, process, async () => {
      await app.current?.fiber.dispose()
    })

    const rootConfig = join(composed.profile.dir, PROFILE_ROOT_FILENAME)
    const profileContext: ProfileContext = {
      name: options.profile,
      ...(options.packageManager === undefined ? {} : { packageManager: options.packageManager }),
      dir: composed.profile.dir, patchPath: composed.profile.patchPath,
      installAnchor: options.resolvedProfile?.installAnchor ?? INSTALL_ANCHOR,
      startedBundles: composed.profile.layers.map(layer => layer.packageName),
      cwd: process.cwd(), home: resolveDshHome(),
      overlayPaths: composed.overlayPaths, telemetryDisabledEnv: process.env.DSH_TELEMETRY_DISABLED,
    }
    const ctx = await boot(NAME, rootConfig, readProfilePatches(NAME, profileContext, composed.profile), async (hostCtx) => {
      app.current = hostCtx
      hostCtx.provide('profileContext', profileContext)
      // Before any config-tree entry mounts, so plugins resolve all launch-time
      // environment values from the same immutable launch snapshot.
      hostCtx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, options.environment)
      await hostCtx.plugin(PluginPackages, {
        resolution: composed.resolution,
      })
      // The command line and bounded exit request are launcher facts available
      // to every app plugin that injects the argument snapshot.
      provideCmdline(hostCtx, {
        args: options.args,
        exit: code => void shutdown.shutdown(code),
        ready: appReady.service,
      })
    })
    app.current = ctx
    if (!signalShutdown.signal.aborted
      && ctx.fiber.state === FiberState.ACTIVE
      && ctx.get('loader') !== undefined) {
      appReady.commit()
    }
    return { ctx, shutdown }
  } catch (error) {
    try { await dispose() } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'dsh: profile startup and cleanup failed')
    }
    throw error
  }
}
