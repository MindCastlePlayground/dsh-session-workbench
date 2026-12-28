/**
 * Manual GitHub updater UI for the「设置 → 会话管理」panel.
 *
 * Strictly manual: mounting only reads local host state (GET /dswb-updater/status)
 * and never contacts GitHub until the user clicks "检查更新".
 */
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { INSTALL_SOURCE, UPDATER_ROUTES, UPDATER_STATE } from './constants.js'

export const UPDATER_CSS = `
.dswb-upd-btn,.dswb-upd-act{box-sizing:border-box;appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:4px;min-height:28px;padding:0 10px;border:none;border-radius:var(--dsw-radius-sm,8px);background:transparent;box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;font-weight:500;line-height:18px;cursor:pointer;white-space:nowrap;transition:background-color .14s ease,box-shadow .14s ease,color .14s ease}
@media (hover:hover){.dswb-upd-btn:hover:not(:disabled),.dswb-upd-act:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}
.dswb-upd-btn:active:not(:disabled),.dswb-upd-act:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover))}
.dswb-upd-btn:disabled,.dswb-upd-close:disabled,.dswb-upd-act:disabled{opacity:.4;cursor:default}
.dswb-upd-btn:focus-visible,.dswb-upd-close:focus-visible,.dswb-upd-act:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4f6ef7));outline-offset:1px}
.dswb-upd-btn-accent{color:var(--dsw-alias-state-business-primary);box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) color-mix(in srgb,var(--dsw-alias-state-business-primary) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 10%,transparent)}
@media (hover:hover){.dswb-upd-btn-accent:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 16%,transparent);color:var(--dsw-alias-state-business-primary)}}
.dswb-upd-btn-ok{color:var(--dsw-alias-state-success-primary);box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) color-mix(in srgb,var(--dsw-alias-state-success-primary) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 10%,transparent)}
.dswb-upd-btn-err{color:var(--dsw-alias-state-error-primary);box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent)}
.dswb-upd-card{display:flex;flex-direction:column;gap:8px;padding:12px 14px;margin:0 0 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsm-radius-card,12px);background:var(--dsw-alias-bg-layer-2);font-size:12px;color:var(--dsw-alias-label-primary)}
.dswb-upd-card-accent{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 40%,transparent)}
.dswb-upd-card-ok{border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 40%,transparent)}
.dswb-upd-card-err{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 40%,transparent)}
.dswb-upd-top{display:flex;align-items:center;gap:8px;min-width:0}
.dswb-upd-title{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary);margin:0}
.dswb-upd-meta{font-size:11px;color:var(--dsw-alias-label-tertiary);display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dswb-upd-close{box-sizing:border-box;appearance:none;margin-left:auto;width:28px;height:28px;padding:0;border:none;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;display:inline-flex;align-items:center;justify-content:center;font-size:15px;line-height:1;flex:none;transition:background-color .14s ease,color .14s ease}
@media (hover:hover){.dswb-upd-close:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}
.dswb-upd-close:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover))}
.dswb-upd-desc{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary);margin:0}
.dswb-upd-warn{font-size:11.5px;line-height:1.45;color:var(--dsw-alias-state-warn-primary);padding:6px 9px;border-radius:8px;background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 10%,transparent);border:1px solid color-mix(in srgb,var(--dsw-alias-state-warn-primary) 30%,transparent)}
.dswb-upd-errtext{font-size:12px;line-height:1.5;color:var(--dsw-alias-state-error-primary);margin:0}
.dswb-upd-bar{height:6px;border-radius:999px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);overflow:hidden}
.dswb-upd-bar-fill{height:100%;border-radius:999px;background:var(--dsw-alias-state-business-primary);transition:width .2s ease}
.dswb-upd-bar-indet{width:38%;animation:dswb-upd-slide 1.2s ease-in-out infinite}
@keyframes dswb-upd-slide{0%{transform:translateX(-110%)}100%{transform:translateX(290%)}}
.dswb-upd-acts{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding-top:2px}
.dswb-upd-act-primary{background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-state-business-primary));box-shadow:none;color:var(--dsw-alias-label-primary-foreground,#fff);font-weight:600}
@media (hover:hover){.dswb-upd-act-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,var(--dsw-alias-state-business-primary))}}
.dswb-upd-act-primary:active:not(:disabled){background:var(--dsw-alias-button-primary-hover,var(--dsw-alias-state-business-primary));opacity:.92}
.dswb-upd-link{font-size:11.5px;color:var(--dsw-alias-state-business-primary);text-decoration:none}
.dswb-upd-link:hover{text-decoration:underline}
.dswb-upd-details{border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);padding:6px 10px}
.dswb-upd-details summary{cursor:pointer;font-size:11.5px;font-weight:550;color:var(--dsw-alias-label-secondary);user-select:none}
.dswb-upd-pre{margin:6px 0 0;padding:8px;border-radius:6px;background:var(--dsw-alias-bg-layer-2);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;line-height:1.5;color:var(--dsw-alias-label-secondary);white-space:pre-wrap;word-break:break-word;max-height:180px;overflow:auto}
.dswb-upd-cmd{display:flex;align-items:center;gap:8px;padding:6px 9px;border-radius:8px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;color:var(--dsw-alias-label-secondary)}
.dswb-upd-cmd code{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
`

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function formatDate(iso) {
  if (!iso) return ''
  try {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return ''
    return d.toLocaleDateString()
  } catch {
    return ''
  }
}

async function apiJson(path, method = 'GET', body = undefined) {
  const init = { method, headers: { Accept: 'application/json' } }
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(body)
  }
  const res = await fetch(path, init)
  let data = null
  try { data = await res.json() } catch { data = null }
  if (!res.ok) {
    const msg = (data && (data.error || (data.error && data.error.message))) || `HTTP ${res.status}`
    throw new Error(typeof msg === 'string' ? msg : `HTTP ${res.status}`)
  }
  return data
}

export function useWorkbenchUpdater() {
  const [status, setStatus] = useState(null)
  const [open, setOpen] = useState(false)
  const [reqError, setReqError] = useState(null)
  const [diagnosing, setDiagnosing] = useState(false)
  const [diagSummary, setDiagSummary] = useState(null)
  const [analyzing, setAnalyzing] = useState(false)
  const pollRef = useRef(null)

  const fetchStatus = useCallback(async () => {
    try {
      const data = await apiJson(UPDATER_ROUTES.STATUS, 'GET')
      if (data && data.ok) {
        const loadingClient = data.state === UPDATER_STATE.INSTALLED && !data.restartRequired &&
          typeof __PLUGIN_VERSION__ !== 'undefined' && data.currentVersion !== __PLUGIN_VERSION__
        setStatus(loadingClient ? { ...data, state: UPDATER_STATE.INSTALLING } : data)
        setReqError(null)
        if (
          data.state === UPDATER_STATE.DOWNLOADING
          || data.state === UPDATER_STATE.INSTALLING
          || data.state === UPDATER_STATE.INSTALLED
        ) {
          setOpen(true)
        }
      }
    } catch {
      // Host might not expose updater routes yet (e.g. older host build)
    }
  }, [])

  useEffect(() => {
    fetchStatus()
  }, [fetchStatus])

  const isPollingState = Boolean(
    status && (
      status.state === UPDATER_STATE.CHECKING
      || status.state === UPDATER_STATE.DOWNLOADING
      || status.state === UPDATER_STATE.INSTALLING
    )
  )

  useEffect(() => {
    if (!isPollingState) {
      if (pollRef.current) {
        clearInterval(pollRef.current)
        pollRef.current = null
      }
      return undefined
    }
    pollRef.current = setInterval(() => {
      fetchStatus()
    }, 350)
    return () => {
      if (pollRef.current) {
        clearInterval(pollRef.current)
        pollRef.current = null
      }
    }
  }, [isPollingState, fetchStatus])

  const checkForUpdates = useCallback(async () => {
    setOpen(true)
    setReqError(null)
    setStatus((prev) => (prev ? { ...prev, state: UPDATER_STATE.CHECKING, error: null } : { state: UPDATER_STATE.CHECKING }))
    try {
      const data = await apiJson(UPDATER_ROUTES.CHECK, 'POST')
      if (data && data.ok) setStatus(data)
    } catch (err) {
      setReqError(String(err.message || err))
      await fetchStatus()
    }
  }, [fetchStatus])

  const startDownload = useCallback(async ({ force = false, autoInstall = false } = {}) => {
    setOpen(true)
    setReqError(null)
    try {
      const data = await apiJson(UPDATER_ROUTES.DOWNLOAD, 'POST', { force, autoInstall })
      if (data && data.ok) setStatus(data)
    } catch (err) {
      setReqError(String(err.message || err))
      await fetchStatus()
    }
  }, [fetchStatus])

  const startInstall = useCallback(async () => {
    setOpen(true)
    setReqError(null)
    try {
      const data = await apiJson(UPDATER_ROUTES.INSTALL, 'POST')
      if (data && data.ok) setStatus(data)
    } catch (err) {
      setReqError(String(err.message || err))
      await fetchStatus()
    }
  }, [fetchStatus])

  const cancelDownload = useCallback(async () => {
    setReqError(null)
    try {
      const data = await apiJson(UPDATER_ROUTES.CANCEL, 'POST')
      if (data && data.ok) setStatus(data)
    } catch (err) {
      setReqError(String(err.message || err))
    }
  }, [])

  const diagnoseNetwork = useCallback(async () => {
    setOpen(true)
    setReqError(null)
    setDiagnosing(true)
    setDiagSummary(null)
    try {
      const data = await apiJson(UPDATER_ROUTES.DIAGNOSE, 'POST')
      if (data && data.ok) {
        setStatus(data)
        if (data.diagnostic && data.diagnostic.summary) {
          setDiagSummary({ ok: Boolean(data.diagnostic.ok), text: data.diagnostic.summary })
        }
      }
      return data
    } catch (err) {
      setReqError(String(err.message || err))
      return null
    } finally {
      setDiagnosing(false)
    }
  }, [])

  const analyzeWithDsh = useCallback(async (sessionId = null) => {
    setOpen(true)
    setReqError(null)
    setAnalyzing(true)
    try {
      const data = await apiJson(UPDATER_ROUTES.ANALYZE, 'POST', sessionId ? { sessionId } : {})
      await fetchStatus()
      return data
    } catch (err) {
      setReqError(String(err.message || err))
      return null
    } finally {
      setAnalyzing(false)
    }
  }, [fetchStatus])

  return {
    status,
    open,
    setOpen,
    reqError,
    diagnosing,
    diagSummary,
    analyzing,
    checkForUpdates,
    startDownload,
    startInstall,
    cancelDownload,
    diagnoseNetwork,
    analyzeWithDsh,
  }
}

export function UpdaterTrigger({ updater }) {
  const { status, open, setOpen, checkForUpdates } = updater
  const state = (status && status.state) || UPDATER_STATE.IDLE
  const latestVer = status && status.latestRelease && status.latestRelease.version

  let label = '检查更新'
  let cls = 'dswb-upd-btn'
  if (state === UPDATER_STATE.CHECKING) {
    label = '检查中…'
  } else if (state === UPDATER_STATE.AVAILABLE && latestVer) {
    label = `新版本 v${latestVer}`
    cls += ' dswb-upd-btn-accent'
  } else if (state === UPDATER_STATE.DOWNLOADING) {
    const pct = status && status.progress && Number.isFinite(status.progress.percent)
      ? ` ${status.progress.percent}%`
      : ''
    label = `下载中${pct}`
    cls += ' dswb-upd-btn-accent'
  } else if (state === UPDATER_STATE.DOWNLOADED && latestVer) {
    label = `待安装 v${latestVer}`
    cls += ' dswb-upd-btn-accent'
  } else if (state === UPDATER_STATE.INSTALLING) {
    label = '安装中…'
    cls += ' dswb-upd-btn-accent'
  } else if (state === UPDATER_STATE.INSTALLED) {
    label = status.restartRequired ? `已安装 v${status.installedVersion} · 需重启` : `已更新 v${status.installedVersion}`
    cls += ' dswb-upd-btn-ok'
  } else if (state === UPDATER_STATE.ERROR) {
    label = '更新失败'
    cls += ' dswb-upd-btn-err'
  }

  const handleClick = () => {
    if (state === UPDATER_STATE.IDLE || state === UPDATER_STATE.UP_TO_DATE) {
      checkForUpdates()
    } else {
      setOpen(!open)
    }
  }

  return (
    <button
      type="button"
      className={cls}
      data-client-version={typeof __PLUGIN_VERSION__ !== 'undefined' ? __PLUGIN_VERSION__ : undefined}
      disabled={state === UPDATER_STATE.CHECKING}
      aria-expanded={open}
      title="手动从 GitHub Releases 检查、下载并安装更新"
      onClick={handleClick}
    >
      {label}
    </button>
  )
}

export function UpdaterPanel({ updater, onCopy, onOpenSession, currentSessionId }) {
  const {
    status,
    open,
    setOpen,
    reqError,
    diagnosing,
    diagSummary,
    analyzing,
    checkForUpdates,
    startDownload,
    startInstall,
    cancelDownload,
    diagnoseNetwork,
    analyzeWithDsh,
  } = updater
  if (!open || !status) return null

  const state = status.state || UPDATER_STATE.IDLE
  const release = status.latestRelease
  const downloaded = status.downloaded
  const partial = status.partial
  const progress = status.progress
  const busy = state === UPDATER_STATE.CHECKING || state === UPDATER_STATE.DOWNLOADING || state === UPDATER_STATE.INSTALLING
  const errMsg = reqError || (status.error && status.error.message) || null

  let cardCls = 'dswb-upd-card'
  if (state === UPDATER_STATE.AVAILABLE || state === UPDATER_STATE.DOWNLOADED || state === UPDATER_STATE.DOWNLOADING || state === UPDATER_STATE.INSTALLING) {
    cardCls += ' dswb-upd-card-accent'
  } else if (state === UPDATER_STATE.INSTALLED) {
    cardCls += ' dswb-upd-card-ok'
  } else if (state === UPDATER_STATE.ERROR || errMsg) {
    cardCls += ' dswb-upd-card-err'
  }

  const manualCmd = downloaded && downloaded.filePath
    ? `dsh plugin --profile ${status.profileName || 'desktop'} add "${downloaded.filePath}"`
    : null

  const copyCmd = async () => {
    if (!manualCmd) return
    try {
      await navigator.clipboard.writeText(manualCmd)
      if (onCopy) onCopy('已复制安装命令')
    } catch {
      if (onCopy) onCopy('复制失败，请手动选中命令')
    }
  }

  const copyDebugLog = async () => {
    const text = [status.debugLog, status.installLog].filter(Boolean).join('\n\n')
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
      if (onCopy) onCopy('已复制诊断日志')
    } catch {
      if (onCopy) onCopy('复制失败，请手动选中日志')
    }
  }

  const handleAnalyzeWithDsh = async () => {
    const res = await analyzeWithDsh(currentSessionId || null)
    if (!res || !res.ok) return
    if (res.dispatched && res.sessionId) {
      if (onCopy) onCopy('已调用 DSH 分析诊断日志，正在跳转会话…')
      if (typeof onOpenSession === 'function') {
        onOpenSession(res.sessionId)
      }
      return
    }
    if (res.prompt) {
      try {
        await navigator.clipboard.writeText(res.prompt)
        if (onCopy) onCopy('已复制诊断分析提示词，请粘贴到 DSH 会话中发送')
      } catch {
        if (onCopy) onCopy(res.reason || '请在诊断日志中复制内容发送给 DSH')
      }
    }
  }

  return (
    <div className={cardCls} role="region" aria-label="插件更新">
      <div className="dswb-upd-top">
        <h3 className="dswb-upd-title">
          {state === UPDATER_STATE.CHECKING && '正在检查 GitHub 更新…'}
          {state === UPDATER_STATE.UP_TO_DATE && `当前已是最新版本 v${status.currentVersion}`}
          {state === UPDATER_STATE.AVAILABLE && release && `发现新版本 v${release.version}`}
          {state === UPDATER_STATE.DOWNLOADING && release && `正在下载 v${release.version}…`}
          {state === UPDATER_STATE.DOWNLOADED && release && `已下载 v${release.version}，准备安装`}
          {state === UPDATER_STATE.INSTALLING && release && `正在安装 v${release.version}…`}
          {state === UPDATER_STATE.INSTALLED && `已安装 v${status.installedVersion || (release && release.version) || ''}`}
          {state === UPDATER_STATE.ERROR && '更新失败'}
          {state === UPDATER_STATE.IDLE && '插件更新'}
        </h3>
        {!busy && (
          <button
            type="button"
            className="dswb-upd-close"
            aria-label="关闭更新面板"
            onClick={() => setOpen(false)}
          >×</button>
        )}
      </div>

      {release && (
        <div className="dswb-upd-meta">
          <span>当前版本 v{status.currentVersion}</span>
          {release.publishedAt && <span>发布于 {formatDate(release.publishedAt)}</span>}
          {release.assetSize ? <span>包体积 {formatBytes(release.assetSize)}</span> : null}
          {status.profileName && <span>Profile: {status.profileName}</span>}
          {release.htmlUrl && (
            <a className="dswb-upd-link" href={release.htmlUrl} target="_blank" rel="noreferrer">
              查看 GitHub Release
            </a>
          )}
        </div>
      )}

      {state === UPDATER_STATE.CHECKING && (
        <div className="dswb-upd-bar" aria-label="检查中">
          <div className="dswb-upd-bar-fill dswb-upd-bar-indet" />
        </div>
      )}

      {state === UPDATER_STATE.DOWNLOADING && (
        <>
          <div className="dswb-upd-bar" role="progressbar" aria-valuenow={progress && progress.percent != null ? progress.percent : undefined} aria-valuemin={0} aria-valuemax={100}>
            <div
              className={'dswb-upd-bar-fill' + (progress && progress.percent != null ? '' : ' dswb-upd-bar-indet')}
              style={progress && progress.percent != null ? { width: `${progress.percent}%` } : undefined}
            />
          </div>
          <p className="dswb-upd-desc">
            {release && release.assetName ? `${release.assetName} · ` : ''}
            {progress ? formatBytes(progress.downloadedBytes) : '0 B'}
            {progress && progress.totalBytes ? ` / ${formatBytes(progress.totalBytes)} (${progress.percent}%)` : ''}
          </p>
        </>
      )}

      {state === UPDATER_STATE.INSTALLING && (
        <>
          <div className="dswb-upd-bar" aria-label="安装中">
            <div className="dswb-upd-bar-fill dswb-upd-bar-indet" />
          </div>
          <p className="dswb-upd-desc">
            正在将安装包写入 {status.profileName || '当前'} Profile，请稍候…
          </p>
        </>
      )}

      {state === UPDATER_STATE.DOWNLOADED && downloaded && (
        <p className="dswb-upd-desc" title={downloaded.filePath}>
          已保存到本地：{downloaded.assetName}（{formatBytes(downloaded.size)}）
        </p>
      )}

      {state === UPDATER_STATE.INSTALLED && (
        <p className="dswb-upd-desc">
          {status.restartRequired ? '新版本已安装，当前宿主需要重启才能加载。' : '新版本已生效，无需重启或刷新页面。'}
        </p>
      )}

      {status.installSource === INSTALL_SOURCE.LINK && (state === UPDATER_STATE.AVAILABLE || state === UPDATER_STATE.DOWNLOADED) && (
        <div className="dswb-upd-warn">
          当前插件通过本地 <code>link:</code> 方式挂载。安装更新会将 Profile 依赖切换为下载的 .tgz 安装包。
        </div>
      )}

      {!status.canInstall && (state === UPDATER_STATE.AVAILABLE || state === UPDATER_STATE.DOWNLOADED) && (
        <div className="dswb-upd-warn">
          {status.installBlockedReason || '当前环境无法自动安装，下载后请手动执行 dsh plugin add 安装。'}
        </div>
      )}

      {manualCmd && !status.canInstall && state === UPDATER_STATE.DOWNLOADED && (
        <div className="dswb-upd-cmd">
          <code title={manualCmd}>{manualCmd}</code>
          <button type="button" className="dswb-upd-act" onClick={copyCmd}>复制命令</button>
        </div>
      )}

      {partial && (state === UPDATER_STATE.AVAILABLE || state === UPDATER_STATE.ERROR) && (
        <p className="dswb-upd-desc">
          已保留未完成下载：{formatBytes(partial.downloadedBytes)}
          {partial.totalBytes ? ` / ${formatBytes(partial.totalBytes)} (${partial.percent}%)` : ''}
          ，再次下载将尝试断点续传。
        </p>
      )}

      {errMsg && (
        <p className="dswb-upd-errtext" role="alert">{errMsg}</p>
      )}

      {diagSummary && (
        <p className={diagSummary.ok ? 'dswb-upd-desc' : 'dswb-upd-warn'} role="status">
          诊断结果：{diagSummary.text}
        </p>
      )}

      <div className="dswb-upd-acts">
        {state === UPDATER_STATE.UP_TO_DATE && (
          <>
            <button type="button" className="dswb-upd-act" onClick={checkForUpdates}>重新检查</button>
            {status.releasesUrl && (
              <a className="dswb-upd-link" href={status.releasesUrl} target="_blank" rel="noreferrer">
                GitHub Releases
              </a>
            )}
          </>
        )}

        {state === UPDATER_STATE.AVAILABLE && release && (
          <>
            {release.downloadUrl && status.canInstall && (
              <button type="button" className="dswb-upd-act dswb-upd-act-primary" onClick={() => startDownload({ autoInstall: true })}>
                {partial ? '继续下载并安装' : '下载并安装'}
              </button>
            )}
            {release.downloadUrl && (
              <button
                type="button"
                className={'dswb-upd-act' + (!status.canInstall ? ' dswb-upd-act-primary' : '')}
                onClick={() => startDownload({ autoInstall: false })}
              >
                {partial ? '继续下载' : '仅下载'}
              </button>
            )}
            {partial && release.downloadUrl && (
              <button type="button" className="dswb-upd-act" onClick={() => startDownload({ force: true, autoInstall: false })}>
                重新下载
              </button>
            )}
            <button type="button" className="dswb-upd-act" onClick={checkForUpdates}>重新检查</button>
          </>
        )}

        {state === UPDATER_STATE.DOWNLOADING && (
          <button type="button" className="dswb-upd-act" onClick={cancelDownload}>取消下载</button>
        )}

        {state === UPDATER_STATE.DOWNLOADED && (
          <>
            <button
              type="button"
              className="dswb-upd-act dswb-upd-act-primary"
              disabled={!status.canInstall}
              title={!status.canInstall ? status.installBlockedReason : undefined}
              onClick={startInstall}
            >
              立即安装
            </button>
            <button type="button" className="dswb-upd-act" onClick={() => startDownload({ force: true, autoInstall: false })}>
              重新下载
            </button>
          </>
        )}

        {state === UPDATER_STATE.INSTALLED && (
          <button type="button" className="dswb-upd-act" onClick={checkForUpdates}>再次检查</button>
        )}

        {state === UPDATER_STATE.ERROR && (
          <>
            {release && release.downloadUrl && !downloaded && (
              <button type="button" className="dswb-upd-act dswb-upd-act-primary" onClick={() => startDownload({ autoInstall: false })}>
                {partial ? '继续下载' : '重试下载'}
              </button>
            )}
            {downloaded && status.canInstall && (
              <button type="button" className="dswb-upd-act dswb-upd-act-primary" onClick={startInstall}>重试安装</button>
            )}
            <button
              type="button"
              className={'dswb-upd-act' + (!release && !downloaded ? ' dswb-upd-act-primary' : '')}
              onClick={checkForUpdates}
            >
              重新检查
            </button>
            <button
              type="button"
              className="dswb-upd-act"
              disabled={diagnosing}
              onClick={diagnoseNetwork}
            >
              {diagnosing ? '诊断中…' : '网络诊断'}
            </button>
            <button
              type="button"
              className="dswb-upd-act"
              disabled={analyzing || diagnosing}
              title="将当前更新错误与代理/网络诊断日志直接发送给 DSH 进行分析"
              onClick={handleAnalyzeWithDsh}
            >
              {analyzing ? '正在调用 DSH…' : '调用 DSH 分析日志'}
            </button>
            {status.releasesUrl && (
              <a className="dswb-upd-link" href={status.releasesUrl} target="_blank" rel="noreferrer">
                前往 GitHub 手动下载
              </a>
            )}
          </>
        )}

        {state !== UPDATER_STATE.ERROR && !busy && (
          <>
            <button
              type="button"
              className="dswb-upd-act"
              disabled={diagnosing}
              onClick={diagnoseNetwork}
            >
              {diagnosing ? '诊断中…' : '网络诊断'}
            </button>
            {(status.debugLog || status.installLog) && (
              <button
                type="button"
                className="dswb-upd-act"
                disabled={analyzing || diagnosing}
                onClick={handleAnalyzeWithDsh}
              >
                {analyzing ? '正在调用 DSH…' : '调用 DSH 分析日志'}
              </button>
            )}
          </>
        )}
      </div>

      {status.debugLog && (
        <details className="dswb-upd-details" open={state === UPDATER_STATE.ERROR || Boolean(diagSummary)}>
          <summary>
            诊断日志（Debug）
            {' '}
            <button
              type="button"
              className="dswb-upd-act"
              style={{ minHeight: 20, padding: '0 7px', fontSize: 11, marginLeft: 6 }}
              onClick={(e) => { e.preventDefault(); e.stopPropagation(); copyDebugLog() }}
            >
              复制日志
            </button>
          </summary>
          <pre className="dswb-upd-pre">{status.debugLog}</pre>
        </details>
      )}

      {release && release.body && (state === UPDATER_STATE.AVAILABLE || state === UPDATER_STATE.DOWNLOADED || state === UPDATER_STATE.INSTALLED) && (
        <details className="dswb-upd-details">
          <summary>更新日志</summary>
          <pre className="dswb-upd-pre">{release.body}</pre>
        </details>
      )}

      {status.installLog && (state === UPDATER_STATE.INSTALLED || state === UPDATER_STATE.ERROR) && (
        <details className="dswb-upd-details">
          <summary>安装输出日志</summary>
          <pre className="dswb-upd-pre">{status.installLog}</pre>
        </details>
      )}
    </div>
  )
}
