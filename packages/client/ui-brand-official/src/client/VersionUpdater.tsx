/**
 * Harness 左上角 Logo 下方的版本号展示与在线更新交互组件。
 * 展开态渲染在 sidebar.brand.version 插槽，折叠态通过 sidebar.toggle.badge 展示新版本提示圆点。
 */
import { useEffect, useState, useSyncExternalStore } from 'react'

interface UpdateTaskState {
  state?: string
  fromVersion?: string
  toVersion?: string
  progress?: number
  message?: string
  error?: string
  updatedAt?: string
}

interface UpdateInfoPayload {
  currentVersion: string
  harnessVersion: string
  platform: string
  packaged: boolean
  bound: boolean
  nodeId: string
  updatable: boolean
  reason: string
  updateState?: UpdateTaskState
}

interface UpdateCheckPayload {
  currentVersion: string
  latestVersion: string
  hasRelease: boolean
  hasUpdate: boolean
  forceUpdate: boolean
  releaseNotes: string
  checkedAt: string
}

interface SharedUpdateSnapshot {
  info: UpdateInfoPayload | null
  check: UpdateCheckPayload | null
  checking: boolean
  applying: boolean
  reconnecting: boolean
  error: string
}

let snapshot: SharedUpdateSnapshot = {
  info: null,
  check: null,
  checking: false,
  applying: false,
  reconnecting: false,
  error: '',
}

const listeners = new Set<() => void>()

function setSnapshot(patch: Partial<SharedUpdateSnapshot>): void {
  snapshot = { ...snapshot, ...patch }
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function getSnapshot(): SharedUpdateSnapshot {
  return snapshot
}

const ACTIVE_STATES = new Set(['checking', 'downloading', 'verifying', 'applying', 'restarting'])

async function fetchUpdateInfo(): Promise<UpdateInfoPayload | null> {
  try {
    const resp = await fetch('api/mubi/update/info', { credentials: 'same-origin' })
    if (!resp.ok) return null
    const data = await resp.json() as UpdateInfoPayload
    setSnapshot({ info: data })
    return data
  } catch {
    return null
  }
}

async function triggerUpdateCheck(): Promise<void> {
  setSnapshot({ checking: true, error: '' })
  try {
    const resp = await fetch('api/mubi/update/check', { method: 'POST', credentials: 'same-origin' })
    const data = await resp.json() as UpdateCheckPayload & { error?: string }
    if (!resp.ok || data.error) {
      setSnapshot({ checking: false, error: data.error || `检查更新失败（HTTP ${resp.status}）` })
      return
    }
    setSnapshot({ checking: false, check: data, error: '' })
  } catch (error) {
    setSnapshot({
      checking: false,
      error: error instanceof Error ? error.message : '检查更新请求失败',
    })
  }
}

/** 折叠侧栏时在左上角图标上渲染新版本提示点。 */
export function BrandUpdateToggleBadge() {
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  if (!state.check?.hasUpdate) return null
  return (
    <span
      aria-label={`发现新版本 ${state.check.latestVersion}`}
      style={{
        position: 'absolute',
        top: 5,
        right: 5,
        width: 7,
        height: 7,
        borderRadius: '50%',
        backgroundColor: '#f53f3f',
        pointerEvents: 'none',
      }}
    />
  )
}

/** 左上角 Logo 正下方的紧凑版本栏与在线更新弹窗。 */
export function BrandVersionBar() {
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const [modalOpen, setModalOpen] = useState(false)

  useEffect(() => {
    let disposed = false
    void (async () => {
      const info = await fetchUpdateInfo()
      if (!disposed && info?.bound) {
        await triggerUpdateCheck()
      }
    })()
    const timer = window.setInterval(() => {
      if (snapshot.info?.bound && !snapshot.applying) {
        void triggerUpdateCheck()
      }
    }, 30 * 60 * 1000)
    return () => {
      disposed = true
      window.clearInterval(timer)
    }
  }, [])

  // 更新进行中时轮询 /api/mubi/update/info；服务重启短暂断连时自动退避重连并在新版本就绪后刷新页面。
  useEffect(() => {
    if (!state.applying) return
    const beforeVersion = state.info?.currentVersion || ''
    const targetVersion = state.check?.latestVersion || ''
    let cancelled = false

    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const resp = await fetch('api/mubi/update/info', { credentials: 'same-origin' })
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
          const info = await resp.json() as UpdateInfoPayload
          if (cancelled) return
          const taskState = info.updateState?.state || 'idle'
          setSnapshot({ info, reconnecting: false })

          if (
            (targetVersion && info.currentVersion === targetVersion)
            || (beforeVersion && info.currentVersion && info.currentVersion !== beforeVersion)
            || taskState === 'succeeded'
          ) {
            setSnapshot({ applying: false, reconnecting: false, error: '' })
            window.setTimeout(() => { window.location.reload() }, 800)
            return
          }
          if (taskState === 'failed') {
            setSnapshot({
              applying: false,
              reconnecting: false,
              error: info.updateState?.error || '在线更新失败',
            })
          }
        } catch {
          if (!cancelled) {
            setSnapshot({ reconnecting: true })
          }
        }
      })()
    }, 1500)

    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [state.applying, state.info?.currentVersion, state.check?.latestVersion])

  const versionLabel = state.info?.currentVersion || ''
  const hasUpdate = Boolean(state.check?.hasUpdate)
  const taskState = state.info?.updateState
  const isTaskActive = state.applying || (taskState?.state ? ACTIVE_STATES.has(taskState.state) : false)

  if (!versionLabel) return null

  const startApply = async () => {
    setSnapshot({ applying: true, error: '' })
    try {
      const resp = await fetch('api/mubi/update/apply', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ version: state.check?.latestVersion || '' }),
      })
      const data = await resp.json() as { accepted?: boolean; error?: string }
      if (!resp.ok || data.error) {
        setSnapshot({ applying: false, error: data.error || `触发更新失败（HTTP ${resp.status}）` })
      }
    } catch (error) {
      setSnapshot({
        applying: false,
        error: error instanceof Error ? error.message : '触发在线更新失败',
      })
    }
  }

  return (
    <>
      <button
        type="button"
        onClick={() => { setModalOpen(true) }}
        title="查看版本信息与在线更新"
        style={{
          flex: '0 1 auto',
          minWidth: 0,
          display: 'inline-flex',
          alignItems: 'center',
          gap: 4,
          padding: '1px 6px',
          border: '1px solid var(--dsh-border-subtle, rgba(128,128,128,0.22))',
          borderRadius: 999,
          background: 'transparent',
          color: 'var(--dsh-text-secondary, #6b7280)',
          fontSize: 11,
          lineHeight: '16px',
          whiteSpace: 'nowrap',
          cursor: 'pointer',
        }}
      >
        <span style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {versionLabel}
        </span>
        {hasUpdate && (
          <span
            aria-label={`有新版本 ${state.check?.latestVersion || ''}`}
            style={{ width: 6, height: 6, flex: 'none', borderRadius: '50%', backgroundColor: '#f53f3f' }}
          />
        )}
      </button>

      {modalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="版本与在线更新"
          onClick={(event) => {
            if (event.target === event.currentTarget && !isTaskActive) setModalOpen(false)
          }}
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 9999,
            backgroundColor: 'rgba(0, 0, 0, 0.45)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 16,
          }}
        >
          <div
            style={{
              width: 440,
              maxWidth: '100%',
              borderRadius: 12,
              background: 'var(--dsh-bg-elevated, #ffffff)',
              color: 'var(--dsh-text-primary, #1f2937)',
              border: '1px solid var(--dsh-border-subtle, rgba(128,128,128,0.2))',
              boxShadow: '0 12px 36px rgba(0, 0, 0, 0.24)',
              padding: 20,
              fontSize: 13,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
              <strong style={{ fontSize: 15 }}>Mubi Agent Harness 版本与更新</strong>
              {!isTaskActive && (
                <button
                  type="button"
                  onClick={() => { setModalOpen(false) }}
                  aria-label="关闭"
                  style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: 'inherit', fontSize: 16 }}
                >
                  ×
                </button>
              )}
            </div>

            <div style={{ display: 'grid', gap: 6, marginBottom: 14, color: 'var(--dsh-text-secondary, #4b5563)' }}>
              <div>当前版本：<strong style={{ color: 'inherit' }}>{state.info?.currentVersion || '-'}</strong></div>
              <div>运行平台：{state.info?.platform || '-'}</div>
              <div>绑定节点：{state.info?.bound ? state.info.nodeId : '未绑定 Mubi Server'}</div>
            </div>

            {state.info && !state.info.updatable && (
              <div style={{ padding: '8px 10px', borderRadius: 8, background: 'rgba(245, 158, 11, 0.12)', marginBottom: 12 }}>
                {state.info.reason === 'source-dev'
                  ? '当前为源码开发运行模式，不支持页面在线覆盖更新。'
                  : '当前实例尚未绑定 Mubi Server 节点，请先使用 Server 一键安装命令部署。'}
              </div>
            )}

            {hasUpdate && state.check && (
              <div style={{ padding: '10px 12px', borderRadius: 8, background: 'rgba(22, 93, 255, 0.08)', marginBottom: 12 }}>
                <div style={{ fontWeight: 600, marginBottom: 4 }}>
                  发现新版本：{state.check.latestVersion}{state.check.forceUpdate ? '（建议立即更新）' : ''}
                </div>
                {state.check.releaseNotes && (
                  <pre style={{ margin: 0, whiteSpace: 'pre-wrap', fontFamily: 'inherit', fontSize: 12, maxHeight: 140, overflowY: 'auto' }}>
                    {state.check.releaseNotes}
                  </pre>
                )}
              </div>
            )}

            {!hasUpdate && state.check && !state.checking && !state.error && (
              <div style={{ padding: '8px 10px', borderRadius: 8, background: 'rgba(16, 185, 129, 0.1)', marginBottom: 12 }}>
                当前已是最新版本。
              </div>
            )}

            {isTaskActive && (
              <div style={{ padding: '10px 12px', borderRadius: 8, background: 'rgba(22, 93, 255, 0.08)', marginBottom: 12 }}>
                <div style={{ marginBottom: 6 }}>
                  {state.reconnecting
                    ? '服务正在重启并加载新版本，正在自动重连...'
                    : (taskState?.message || '正在执行在线更新...')}
                </div>
                <div style={{ height: 6, borderRadius: 3, background: 'rgba(128,128,128,0.2)', overflow: 'hidden' }}>
                  <div
                    style={{
                      width: `${Math.max(10, Math.min(100, taskState?.progress ?? 20))}%`,
                      height: '100%',
                      background: '#165dff',
                      transition: 'width 0.3s ease',
                    }}
                  />
                </div>
              </div>
            )}

            {state.error && (
              <div style={{ padding: '8px 10px', borderRadius: 8, background: 'rgba(245, 63, 63, 0.12)', color: '#d93025', marginBottom: 12 }}>
                {state.error}
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button
                type="button"
                disabled={state.checking || isTaskActive || !state.info?.bound}
                onClick={() => { void triggerUpdateCheck() }}
                style={{
                  padding: '6px 12px',
                  borderRadius: 6,
                  border: '1px solid var(--dsh-border-subtle, rgba(128,128,128,0.3))',
                  background: 'transparent',
                  color: 'inherit',
                  cursor: state.checking || isTaskActive || !state.info?.bound ? 'not-allowed' : 'pointer',
                }}
              >
                {state.checking ? '检查中...' : '检查更新'}
              </button>
              {hasUpdate && state.info?.updatable && (
                <button
                  type="button"
                  disabled={isTaskActive}
                  onClick={() => { void startApply() }}
                  style={{
                    padding: '6px 14px',
                    borderRadius: 6,
                    border: 'none',
                    background: '#165dff',
                    color: '#ffffff',
                    cursor: isTaskActive ? 'not-allowed' : 'pointer',
                  }}
                >
                  {isTaskActive ? '更新中...' : '立即更新'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  )
}
