/**
 * Session-to-Image export modal & global event trigger.
 *
 * Triggered from:
 * - Conversation Header Actions (`header-actions.jsx`)
 * - Session Manager detail export section (`manager/client/index.jsx`)
 *
 * Fetches `/archived-sessions/export-data?sessionId=...`, pre-renders any
 * Mermaid / PlantUML blocks into inline SVGs, previews the full session card,
 * and exports/copies as high-DPI PNG or JPG.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  copyImageBlobToClipboard,
  downloadBlob,
  fetchPlantUmlSvg,
  isDarkThemeActive,
  renderMermaidSvg,
} from '../diagrams/image-utils.js'
import {
  extractSessionDiagrams,
  rasterizeElementToImageBlob,
  renderSessionExportHtml,
} from './render.js'

export const OPEN_SESSION_IMAGE_EXPORT_EVENT = 'dswb:open-session-image-export'
const STYLE_ATTR = 'data-dswb-session-export-style'

const EXPORT_MODAL_CSS = `
.dswb-se-backdrop{position:fixed;inset:0;z-index:99998;display:flex;align-items:center;justify-content:center;padding:20px;background:rgba(10,12,18,.68);backdrop-filter:blur(4px);box-sizing:border-box}
.dswb-se-dialog{display:flex;flex-direction:column;width:min(1160px,96vw);height:min(88vh,920px);border-radius:14px;overflow:hidden;background:var(--dsw-alias-bg-layer-1,#161922);color:var(--dsw-alias-label-primary,#e6ebf5);border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.26));box-shadow:0 24px 64px rgba(0,0,0,.45)}
.dswb-se-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 16px;border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.08))}
.dswb-se-title{font-size:14px;font-weight:600;margin:0;display:flex;align-items:center;gap:8px}
.dswb-se-controls{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:10px 16px;border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.18));background:var(--dsw-alias-bg-layer-1,transparent);font-size:12px}
.dswb-se-grp{display:inline-flex;align-items:center;gap:6px}
.dswb-se-label{color:var(--dsw-alias-label-secondary,#94a3b8);font-size:11.5px}
.dswb-se-seg{display:inline-flex;align-items:center;padding:2px;border-radius:7px;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.12));border:.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.2))}
.dswb-se-seg-btn{appearance:none;border:none;background:transparent;color:var(--dsw-alias-label-secondary,#94a3b8);font:inherit;font-size:11.5px;padding:3px 9px;border-radius:5px;cursor:pointer}
.dswb-se-seg-btn--active{background:var(--dsw-alias-bg-layer-3,rgba(128,128,128,.26));color:var(--dsw-alias-label-primary,inherit);font-weight:600}
.dswb-se-check{display:inline-flex;align-items:center;gap:5px;cursor:pointer;user-select:none;color:var(--dsw-alias-label-secondary,#94a3b8);font-size:12px}
.dswb-se-body{flex:1;overflow:auto;padding:20px;display:flex;justify-content:center;align-items:flex-start;background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.18))}
.dswb-se-preview-host{flex:none;box-shadow:0 8px 32px rgba(0,0,0,.22);border-radius:8px;overflow:hidden}
.dswb-se-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 16px;border-top:.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.08))}
.dswb-se-status{font-size:12px;color:var(--dsw-alias-label-secondary,#94a3b8)}
.dswb-se-status--ok{color:#16a34a;font-weight:500}
.dswb-se-status--err{color:#ef4444;font-weight:500}
.dswb-se-btns{display:inline-flex;align-items:center;gap:8px}
.dswb-se-btn{appearance:none;display:inline-flex;align-items:center;gap:6px;height:30px;padding:0 12px;border:.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28));border-radius:7px;background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.1));color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:12.5px;font-weight:500;cursor:pointer}
.dswb-se-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.2))}
.dswb-se-btn:disabled{opacity:.48;cursor:default}
.dswb-se-btn--primary{background:#4f6ef7;border-color:#4f6ef7;color:#ffffff}
.dswb-se-btn--primary:hover:not(:disabled){background:#3f5de8}
`

function ensureStyleInjected() {
  if (typeof document === 'undefined') return
  if (document.querySelector(`style[${STYLE_ATTR}]`)) return
  const style = document.createElement('style')
  style.setAttribute(STYLE_ATTR, '1')
  style.textContent = EXPORT_MODAL_CSS
  ;(document.head || document.documentElement).appendChild(style)
}

export function openSessionImageExport(sessionId, extra = {}) {
  if (typeof window === 'undefined' || !sessionId) return false
  window.dispatchEvent(new CustomEvent(OPEN_SESSION_IMAGE_EXPORT_EVENT, {
    detail: { sessionId: String(sessionId), ...extra },
  }))
  return true
}

function SessionImageExportModal({ sessionId, onClose }) {
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [data, setData] = useState(null)
  const [diagramSvgs, setDiagramSvgs] = useState(() => new Map())
  const [diagramPending, setDiagramPending] = useState(false)

  const [format, setFormat] = useState('png') // 'png' | 'jpg'
  const [themeChoice, setThemeChoice] = useState('auto') // 'auto' | 'light' | 'dark'
  const [width, setWidth] = useState(800) // 480 | 800 | 1080
  const [includeReasoning, setIncludeReasoning] = useState(false)
  const [includeTools, setIncludeTools] = useState(true)
  const [exporting, setExporting] = useState(false)
  const [statusMsg, setStatusMsg] = useState({ kind: 'idle', text: '' })

  const previewRef = useRef(null)
  const resolvedTheme = themeChoice === 'auto' ? (isDarkThemeActive() ? 'dark' : 'light') : themeChoice

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])

  // Load structured session data from host
  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    setData(null)
    fetch(`/archived-sessions/export-data?sessionId=${encodeURIComponent(sessionId)}`)
      .then(async (res) => {
        if (!res.ok) {
          let msg = `HTTP ${res.status}`
          try {
            const j = await res.json()
            if (j && j.error) msg = j.error
          } catch { /* ignore */ }
          throw new Error(msg)
        }
        return res.json()
      })
      .then((json) => {
        if (!cancelled) {
          setData(json)
          setLoading(false)
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(String((err && err.message) || err))
          setLoading(false)
        }
      })
    return () => { cancelled = true }
  }, [sessionId])

  // Pre-render Mermaid / PlantUML blocks in the session for inline image embedding
  useEffect(() => {
    if (!data || !Array.isArray(data.items)) return undefined
    const diagrams = extractSessionDiagrams(data.items)
    if (diagrams.length === 0) {
      setDiagramSvgs(new Map())
      setDiagramPending(false)
      return undefined
    }
    let cancelled = false
    setDiagramPending(true)
    const run = async () => {
      const next = new Map()
      for (const d of diagrams) {
        if (cancelled) return
        try {
          const svg = d.kind === 'mermaid'
            ? await renderMermaidSvg(d.code, { isDark: resolvedTheme === 'dark' })
            : await fetchPlantUmlSvg(d.code)
          if (svg) next.set(d.key, svg)
        } catch {
          // Keep source code block fallback if one diagram fails
        }
      }
      if (!cancelled) {
        setDiagramSvgs(next)
        setDiagramPending(false)
      }
    }
    run()
    return () => { cancelled = true }
  }, [data, resolvedTheme])

  const previewHtml = useMemo(() => {
    if (!data) return ''
    return renderSessionExportHtml(data, {
      theme: resolvedTheme,
      width,
      includeReasoning,
      includeTools,
      diagramSvgs,
    })
  }, [data, resolvedTheme, width, includeReasoning, includeTools, diagramSvgs])

  const buildFilename = useCallback(() => {
    const rawTitle = (data && data.meta && data.meta.title) || ''
    const safeTitle = rawTitle.replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
    const base = safeTitle ? `${safeTitle}-${sessionId.slice(0, 8)}` : `dsh-session-${sessionId.slice(0, 12)}`
    return `${base}.${format}`
  }, [data, sessionId, format])

  const handleDownload = useCallback(async () => {
    if (!previewRef.current || !previewRef.current.firstElementChild || exporting) return
    setExporting(true)
    setStatusMsg({ kind: 'idle', text: '正在渲染图片…' })
    try {
      const { blob, width: pxW, height: pxH } = await rasterizeElementToImageBlob(
        previewRef.current.firstElementChild,
        { format, theme: resolvedTheme, scale: 2 },
      )
      downloadBlob(blob, buildFilename())
      setStatusMsg({ kind: 'ok', text: `已导出 ${format.toUpperCase()}（${pxW} × ${pxH} px）` })
    } catch (err) {
      setStatusMsg({ kind: 'err', text: `导出失败：${String((err && err.message) || err)}` })
    } finally {
      setExporting(false)
    }
  }, [exporting, format, resolvedTheme, buildFilename])

  const handleCopy = useCallback(async () => {
    if (!previewRef.current || !previewRef.current.firstElementChild || exporting) return
    setExporting(true)
    setStatusMsg({ kind: 'idle', text: '正在渲染并复制…' })
    try {
      const { blob, clipboardPngBlob } = await rasterizeElementToImageBlob(
        previewRef.current.firstElementChild,
        { format, theme: resolvedTheme, scale: 2, includeClipboardPngFallback: format === 'jpg' },
      )
      const res = await copyImageBlobToClipboard(blob, {
        format,
        filename: buildFilename(),
        clipboardPngBlob,
      })
      if (res.mode === 'clipboard') {
        setStatusMsg({ kind: 'ok', text: `已复制 ${format.toUpperCase()} 图片到剪贴板` })
      } else if (res.mode === 'clipboard-jpg-compat') {
        setStatusMsg({ kind: 'ok', text: '已复制图片到剪贴板（JPG 兼容模式）' })
      } else if (res.mode === 'download-fallback') {
        setStatusMsg({ kind: 'ok', text: '当前环境不支持图片剪贴板，已自动下载图片' })
      } else {
        setStatusMsg({ kind: 'err', text: '复制图片失败' })
      }
    } catch (err) {
      setStatusMsg({ kind: 'err', text: `复制失败：${String((err && err.message) || err)}` })
    } finally {
      setExporting(false)
    }
  }, [exporting, format, resolvedTheme, buildFilename])

  if (typeof document === 'undefined' || !document.body) return null

  return createPortal(
    <div
      className="dswb-se-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="导出会话为图片"
      data-dswb-diagram-ignore="1"
      onClick={(e) => { if (e.target === e.currentTarget) onClose() }}
    >
      <div className="dswb-se-dialog">
        <div className="dswb-se-head">
          <h3 className="dswb-se-title">导出会话为图片</h3>
          <button type="button" className="dswb-se-btn" onClick={onClose}>关闭</button>
        </div>

        <div className="dswb-se-controls">
          <div className="dswb-se-grp">
            <span className="dswb-se-label">格式</span>
            <div className="dswb-se-seg">
              {['png', 'jpg'].map((f) => (
                <button
                  key={f}
                  type="button"
                  className={`dswb-se-seg-btn${format === f ? ' dswb-se-seg-btn--active' : ''}`}
                  onClick={() => setFormat(f)}
                >
                  {f.toUpperCase()}
                </button>
              ))}
            </div>
          </div>

          <div className="dswb-se-grp">
            <span className="dswb-se-label">主题</span>
            <div className="dswb-se-seg">
              {[['auto', '跟随'], ['light', '浅色'], ['dark', '深色']].map(([val, label]) => (
                <button
                  key={val}
                  type="button"
                  className={`dswb-se-seg-btn${themeChoice === val ? ' dswb-se-seg-btn--active' : ''}`}
                  onClick={() => setThemeChoice(val)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="dswb-se-grp">
            <span className="dswb-se-label">宽度</span>
            <div className="dswb-se-seg">
              {[[480, '窄版'], [800, '标准'], [1080, '宽屏']].map(([val, label]) => (
                <button
                  key={val}
                  type="button"
                  className={`dswb-se-seg-btn${width === val ? ' dswb-se-seg-btn--active' : ''}`}
                  onClick={() => setWidth(val)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <label className="dswb-se-check">
            <input
              type="checkbox"
              checked={includeReasoning}
              onChange={(e) => setIncludeReasoning(e.target.checked)}
            />
            包含思考过程
          </label>
          <label className="dswb-se-check">
            <input
              type="checkbox"
              checked={includeTools}
              onChange={(e) => setIncludeTools(e.target.checked)}
            />
            包含工具调用
          </label>
        </div>

        <div className="dswb-se-body">
          {loading && <div className="dswb-se-status">正在加载会话内容…</div>}
          {!loading && error && <div className="dswb-se-status dswb-se-status--err">加载失败：{error}</div>}
          {!loading && !error && data && (
            <div
              ref={previewRef}
              className="dswb-se-preview-host"
              dangerouslySetInnerHTML={{ __html: previewHtml }}
            />
          )}
        </div>

        <div className="dswb-se-foot">
          <div className={`dswb-se-status${statusMsg.kind === 'ok' ? ' dswb-se-status--ok' : statusMsg.kind === 'err' ? ' dswb-se-status--err' : ''}`}>
            {diagramPending ? '正在渲染会话中的 Mermaid / PlantUML 图表…' : statusMsg.text}
          </div>
          <div className="dswb-se-btns">
            <button
              type="button"
              className="dswb-se-btn"
              data-dswb-se-act="copy"
              disabled={loading || Boolean(error) || exporting || diagramPending}
              onClick={handleCopy}
            >
              复制图片 ({format.toUpperCase()})
            </button>
            <button
              type="button"
              className="dswb-se-btn dswb-se-btn--primary"
              data-dswb-se-act="download"
              disabled={loading || Boolean(error) || exporting || diagramPending}
              onClick={handleDownload}
            >
              {exporting ? '生成中…' : `导出 ${format.toUpperCase()}`}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  )
}

let activeControllerOwner = null
let controllerSeq = 0

export function SessionImageExportController() {
  const [activeSessionId, setActiveSessionId] = useState(null)
  const ownerIdRef = useRef(null)
  if (!ownerIdRef.current) ownerIdRef.current = ++controllerSeq

  useEffect(() => {
    ensureStyleInjected()
    const myId = ownerIdRef.current
    if (activeControllerOwner === null) activeControllerOwner = myId
    const onOpen = (e) => {
      if (activeControllerOwner !== myId) return
      const sid = e && e.detail && e.detail.sessionId
      if (sid) setActiveSessionId(String(sid))
    }
    window.addEventListener(OPEN_SESSION_IMAGE_EXPORT_EVENT, onOpen)
    return () => {
      window.removeEventListener(OPEN_SESSION_IMAGE_EXPORT_EVENT, onOpen)
      if (activeControllerOwner === myId) activeControllerOwner = null
    }
  }, [])

  if (!activeSessionId) return null
  return (
    <SessionImageExportModal
      sessionId={activeSessionId}
      onClose={() => setActiveSessionId(null)}
    />
  )
}

export const inject = ['slots']

export function apply(ctx) {
  if (!ctx || !ctx.slots || typeof ctx.slots.inject !== 'function' || typeof ctx.slots.register !== 'function') {
    return
  }
  ctx.effect(() => {
    const dispose = ctx.slots.inject('conversation.session.header.utilities', () =>
      ctx.slots.register(
        {
          name: 'conversation.session.header.utilities',
          id: 'dswb-session-image-export-controller',
          order: 97,
        },
        () => <SessionImageExportController />,
      ),
    )
    return () => {
      try { dispose?.() } catch { /* ignore */ }
    }
  }, 'dswb: session-image-export client')
}
