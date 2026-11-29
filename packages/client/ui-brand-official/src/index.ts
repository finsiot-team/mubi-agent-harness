/**
 * Official browser-brand plugin, node half.
 * 承载 Mubi Agent Harness 的 Host 侧在线更新桥接接口（/api/mubi/update/*）与周期心跳上报，
 * 复用 Harness 原生登录鉴权边界，不暴露节点明文密钥，不引入独立更新服务进程。
 * 本文件仅在 Node Host 进程运行，通过动态导入 Node 内置模块以兼容纯客户端 tsconfig 编译边界。
 */

interface ConnectionFetchRegistration {
  path: string
  methods: readonly string[]
  requestBody: 'buffered' | 'streaming'
  fetch: (request: Request) => Promise<Response> | Response
}

interface HostConnectionLike {
  fetch: {
    register: (route: ConnectionFetchRegistration) => () => void
  }
}

interface HostContextLike {
  inject?: (deps: readonly string[], callback: (ctx: HostContextLike) => void) => void
  effect?: (callback: () => (() => void) | void, label?: string) => void
  on?: (event: string, listener: () => void) => void
  connection?: HostConnectionLike
}

interface NodeProcessLike {
  env: Record<string, string | undefined>
  cwd: () => string
  platform: string
  arch: string
  execPath: string
  pid: number
}

interface NodeFsPromisesLike {
  access: (path: string) => Promise<void>
  readFile: (path: string, encoding: 'utf8') => Promise<string>
}

interface NodePathLike {
  dirname: (p: string) => string
  join: (...paths: string[]) => string
  resolve: (...paths: string[]) => string
}

interface NodeUrlLike {
  pathToFileURL: (p: string) => { href: string }
}

interface NodeChildProcessLike {
  spawn: (
    command: string,
    args: readonly string[],
    options: { cwd: string; detached: boolean; stdio: 'ignore' },
  ) => { unref: () => void }
}

interface InstalledInfo {
  currentVersion: string
  harnessVersion: string
  platform: string
  packaged: boolean
}

interface AgentNodePublicMeta {
  bound: boolean
  nodeId: string
  serverUrl: string
  platform: string
}

const dynamicImport = <T>(specifier: string): Promise<T> => import(specifier) as Promise<T>

function nodeProcess(): NodeProcessLike {
  return (globalThis as unknown as { process: NodeProcessLike }).process
}

async function nodeModules(): Promise<{
  fs: NodeFsPromisesLike
  path: NodePathLike
  url: NodeUrlLike
  cp: NodeChildProcessLike
}> {
  const [fs, path, url, cp] = await Promise.all([
    dynamicImport<NodeFsPromisesLike>('node:fs/promises'),
    dynamicImport<NodePathLike>('node:path'),
    dynamicImport<NodeUrlLike>('node:url'),
    dynamicImport<NodeChildProcessLike>('node:child_process'),
  ])
  return { fs, path, url, cp }
}

async function fileExists(fs: NodeFsPromisesLike, target: string): Promise<boolean> {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}

/** 定位 Harness 安装根目录：优先读取 HARNESS_APP_DIR，否则从当前工作目录向上查找运行包或源码版本清单。 */
async function resolveHarnessAppDir(): Promise<string> {
  const proc = nodeProcess()
  const { fs, path } = await nodeModules()
  const fromEnv = proc.env.HARNESS_APP_DIR?.trim()
  if (fromEnv) return path.resolve(fromEnv)
  let dir = proc.cwd()
  for (let depth = 0; depth < 6; depth += 1) {
    if (
      await fileExists(fs, path.join(dir, 'runtime', 'manifest.json'))
      || await fileExists(fs, path.join(dir, 'deploy', 'version.json'))
    ) {
      return dir
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return proc.cwd()
}

/** 读取当前已安装版本；运行包模式读取 runtime/manifest.json，源码开发态读取 deploy/version.json。 */
async function readInstalledInfo(appDir: string): Promise<InstalledInfo> {
  const proc = nodeProcess()
  const { fs, path } = await nodeModules()
  const defaultPlatform = `${proc.platform}-${proc.arch}`
  try {
    const manifest = JSON.parse(await fs.readFile(path.join(appDir, 'runtime', 'manifest.json'), 'utf8')) as {
      mubiVersion?: string
      harnessVersion?: string
      platform?: string
    }
    const rawVer = (manifest.mubiVersion || manifest.harnessVersion || '').trim()
    return {
      currentVersion: rawVer ? (rawVer.startsWith('v') ? rawVer : `v${rawVer}`) : '',
      harnessVersion: (manifest.harnessVersion || '').trim(),
      platform: (manifest.platform || defaultPlatform).trim(),
      packaged: true,
    }
  } catch {
    try {
      const versionDoc = JSON.parse(await fs.readFile(path.join(appDir, 'deploy', 'version.json'), 'utf8')) as {
        version?: string
        upstreamVersion?: string
      }
      const rawVer = (versionDoc.version || '').trim()
      return {
        currentVersion: rawVer ? (rawVer.startsWith('v') ? rawVer : `v${rawVer}`) : '',
        harnessVersion: (versionDoc.upstreamVersion || '').trim(),
        platform: defaultPlatform,
        packaged: false,
      }
    } catch {
      return {
        currentVersion: '',
        harnessVersion: '',
        platform: defaultPlatform,
        packaged: false,
      }
    }
  }
}

/** 读取已绑定节点的脱敏元数据，绝不返回 nodeSecret。 */
async function readNodePublicMeta(appDir: string): Promise<AgentNodePublicMeta> {
  const proc = nodeProcess()
  const { fs, path } = await nodeModules()
  const defaultPlatform = `${proc.platform}-${proc.arch}`
  try {
    const parsed = JSON.parse(await fs.readFile(path.join(appDir, 'deploy', '.agent-node.json'), 'utf8')) as {
      serverUrl?: string
      nodeId?: string
      nodeSecret?: string
      platform?: string
    }
    const bound = Boolean(parsed?.serverUrl?.trim() && parsed?.nodeId?.trim() && parsed?.nodeSecret?.trim())
    return {
      bound,
      nodeId: bound ? String(parsed.nodeId).trim() : '',
      serverUrl: bound ? String(parsed.serverUrl).trim() : '',
      platform: String(parsed?.platform || defaultPlatform).trim(),
    }
  } catch {
    return { bound: false, nodeId: '', serverUrl: '', platform: defaultPlatform }
  }
}

async function readUpdateStateFile(appDir: string): Promise<Record<string, unknown>> {
  const { fs, path } = await nodeModules()
  try {
    return JSON.parse(
      await fs.readFile(path.join(appDir, 'deploy', '.service', 'update-state.json'), 'utf8'),
    ) as Record<string, unknown>
  } catch {
    return { state: 'idle', progress: 0, message: '', error: '' }
  }
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  })
}

async function loadDeployModule(appDir: string, fileName: string): Promise<Record<string, unknown>> {
  const { path, url } = await nodeModules()
  const fullPath = path.join(appDir, 'deploy', fileName)
  return await dynamicImport<Record<string, unknown>>(url.pathToFileURL(fullPath).href)
}

/**
 * Host 插件入口：挂载 /api/mubi/update/{info,check,apply} 路由，并在运行包绑定节点时启动定时心跳。
 * @param ctx - Cordis Host 上下文。
 */
export function apply(ctx?: HostContextLike): void {
  if (!ctx?.inject) return

  ctx.inject(['connection'], (innerCtx) => {
    const connection = innerCtx.connection
    if (!connection?.fetch?.register) return

    let stopHeartbeat: (() => void) | undefined
    void (async () => {
      try {
        const appDir = await resolveHarnessAppDir()
        const nodeMeta = await readNodePublicMeta(appDir)
        if (!nodeMeta.bound) return
        const mod = await loadDeployModule(appDir, 'heartbeat.mjs')
        const startLoop = mod.startHeartbeatLoop as ((opts: { appDir: string }) => Promise<{ stop: () => void }>) | undefined
        if (startLoop) {
          const handle = await startLoop({ appDir })
          stopHeartbeat = handle.stop
        }
      } catch {
        // 心跳初始化异常不阻塞主服务启动
      }
    })()

    innerCtx.on?.('dispose', () => {
      stopHeartbeat?.()
      stopHeartbeat = undefined
    })

    const register = (route: ConnectionFetchRegistration): void => {
      if (innerCtx.effect) {
        innerCtx.effect(() => connection.fetch.register(route), `mubi-update: ${route.path}`)
      } else {
        const dispose = connection.fetch.register(route)
        innerCtx.on?.('dispose', dispose)
      }
    }

    register({
      path: '/api/mubi/update/info',
      methods: ['GET'],
      requestBody: 'buffered',
      async fetch() {
        const appDir = await resolveHarnessAppDir()
        const installed = await readInstalledInfo(appDir)
        const nodeMeta = await readNodePublicMeta(appDir)
        const updateState = await readUpdateStateFile(appDir)
        let reason = ''
        if (!installed.packaged) reason = 'source-dev'
        else if (!nodeMeta.bound) reason = 'unbound'
        return jsonResponse({
          currentVersion: installed.currentVersion,
          harnessVersion: installed.harnessVersion,
          platform: installed.platform,
          packaged: installed.packaged,
          bound: nodeMeta.bound,
          nodeId: nodeMeta.nodeId,
          updatable: installed.packaged && nodeMeta.bound,
          reason,
          updateState,
        })
      },
    })

    register({
      path: '/api/mubi/update/check',
      methods: ['POST'],
      requestBody: 'buffered',
      async fetch() {
        try {
          const appDir = await resolveHarnessAppDir()
          const mod = await loadDeployModule(appDir, 'updater.mjs')
          const checkForUpdate = mod.checkForUpdate as ((dir: string) => Promise<unknown>) | undefined
          if (!checkForUpdate) {
            return jsonResponse({ error: '未找到 deploy/updater.mjs 中的 checkForUpdate 方法' }, 500)
          }
          const result = await checkForUpdate(appDir)
          return jsonResponse(result)
        } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 400)
        }
      },
    })

    register({
      path: '/api/mubi/update/apply',
      methods: ['POST'],
      requestBody: 'buffered',
      async fetch(request) {
        try {
          const proc = nodeProcess()
          const { fs, path, cp } = await nodeModules()
          const appDir = await resolveHarnessAppDir()
          const installed = await readInstalledInfo(appDir)
          if (!installed.packaged) {
            return jsonResponse({ error: '当前为源码开发态，不支持在线更新' }, 400)
          }
          const nodeMeta = await readNodePublicMeta(appDir)
          if (!nodeMeta.bound) {
            return jsonResponse({ error: '当前节点未绑定 Mubi Server，请先使用一键安装命令绑定' }, 400)
          }
          let targetVersion = ''
          try {
            const body = await request.json() as { version?: string }
            targetVersion = typeof body?.version === 'string' ? body.version.trim() : ''
          } catch {
            // 空请求体表示更新到最新版本
          }
          const updaterPath = path.join(appDir, 'deploy', 'updater.mjs')
          if (!await fileExists(fs, updaterPath)) {
            return jsonResponse({ error: '缺少更新器脚本 deploy/updater.mjs' }, 500)
          }
          const bundledNode = path.join(appDir, 'runtime', 'node', 'bin', 'node')
          const nodeBin = await fileExists(fs, bundledNode) ? bundledNode : proc.execPath
          const args = [updaterPath, '--apply', '--from-web', '--app-dir', appDir, '--target-pid', String(proc.pid)]
          if (targetVersion) {
            args.push('--version', targetVersion)
          }
          // 以 detached 子进程启动事务更新器，确保 Harness 自身优雅退出重启时更新流程不被连带中断。
          const child = cp.spawn(nodeBin, args, {
            cwd: appDir,
            detached: true,
            stdio: 'ignore',
          })
          child.unref()
          return jsonResponse({ accepted: true, status: 'checking' })
        } catch (error) {
          return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 500)
        }
      },
    })
  })
}
