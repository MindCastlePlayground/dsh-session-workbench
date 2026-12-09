/**
 * Turn / Selection / Session-to-Image export UI:
 * - Registers an export icon button in `conversation.chat.assistant-actions`
 *   at the bottom of every assistant turn (next to Copy & Fork).
 * - Shows a compact floating "导出选中为图片" pill when the user selects
 *   output text/content inside the chat flow.
 * - Opens a native-DSH-styled preview & export modal with all requested
 *   toggles & defaults (userInput=off, tools=off, duration=off, mermaid=on,
 *   reasoning=off, plus format/theme/width).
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
  filterItemsForTurn,
  rasterizeElementToImageBlob,
  renderSessionExportHtml,
} from './render.js'

export const OPEN_SESSION_IMAGE_EXPORT_EVENT = 'dswb:open-session-image-export'
const STYLE_ATTR = 'data-dswb-session-export-style'

const EXPORT_MODAL_CSS = `
.dswb-se-turn-btn{appearance:none;display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary,#8b95a7);cursor:pointer;flex:none;transition:background-color .14s ease,color .14s ease}
.dswb-se-turn-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14));color:var(--dsw-alias-label-primary,inherit)}
.dswb-se-turn-btn:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4f6ef7);outline-offset:1px}
.dswb-se-sel-pill{position:fixed;z-index:2147483590;appearance:none;display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 10px;border:.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,.3));border-radius:999px;background:var(--dsw-alias-bg-layer-2,#1f232c);color:var(--dsw-alias-label-primary,#f9fafb);font:inherit;font-size:12px;font-weight:500;box-shadow:0 8px 24px rgba(0,0,0,.28);cursor:pointer;transition:background-color .14s ease,transform .1s ease}
.dswb-se-sel-pill:hover{background:var(--dsw-alias-interactive-bg-hover-solid,var(--dsw-alias-bg-layer-3,#2b303c));transform:translateY(-1px)}
.dswb-se-backdrop{position:fixed;inset:0;z-index:99998;display:flex;align-items:center;justify-content:center;padding:20px;background:rgba(10,12,18,.68);backdrop-filter:blur(4px);box-sizing:border-box}
.dswb-se-dialog{display:flex;flex-direction:column;width:min(1160px,96vw);height:min(88vh,920px);border-radius:14px;overflow:hidden;background:var(--dsw-alias-bg-layer-1,#161922);color:var(--dsw-alias-label-primary,#e6ebf5);border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.26));box-shadow:0 24px 64px rgba(0,0,0,.45)}
.dswb-se-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 16px;border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.08))}
.dswb-se-title{font-size:14px;font-weight:600;margin:0;display:flex;align-items:center;gap:8px}
.dswb-se-controls{display:flex;align-items:center;gap:10px 14px;flex-wrap:wrap;padding:10px 16px;border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.18));background:var(--dsw-alias-bg-layer-1,transparent);font-size:12px}
.dswb-se-grp{display:inline-flex;align-items:center;gap:6px}
.dswb-se-label{color:var(--dsw-alias-label-secondary,#94a3b8);font-size:11.5px}
.dswb-se-seg{display:inline-flex;align-items:center;padding:2px;border-radius:7px;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.12));border:.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.2))}
.dswb-se-seg-btn{appearance:none;border:none;background:transparent;color:var(--dsw-alias-label-secondary,#94a3b8);font:inherit;font-size:11.5px;padding:3px 9px;border-radius:5px;cursor:pointer}
.dswb-se-seg-btn--active{background:var(--dsw-alias-button-elevated-fill,var(--dsw-alias-bg-layer-3,rgba(128,128,128,.26)));color:var(--dsw-alias-label-primary,inherit);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.08)}
.dswb-se-check{display:inline-flex;align-items:center;gap:5px;cursor:pointer;user-select:none;color:var(--dsw-alias-label-secondary,#94a3b8);font-size:12px}
.dswb-se-check input{margin:0;accent-color:var(--dsw-alias-state-business-primary,#4f6ef7)}
.dswb-se-body{flex:1;overflow:auto;padding:20px;display:flex;justify-content:center;align-items:flex-start;background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.18))}
.dswb-se-preview-host{flex:none;box-shadow:0 8px 32px rgba(0,0,0,.22);border-radius:10px;overflow:hidden;border:.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.2))}
.dswb-se-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 16px;border-top:.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.08))}
.dswb-se-status{font-size:12px;color:var(--dsw-alias-label-secondary,#94a3b8)}
.dswb-se-status--ok{color:var(--dsw-alias-state-success-secondary,var(--dsw-alias-state-success-primary,#16a34a));font-weight:500}
.dswb-se-status--err{color:var(--dsw-alias-state-error-primary,#ef4444);font-weight:500}
.dswb-se-btns{display:inline-flex;align-items:center;gap:8px}
.dswb-se-btn{appearance:none;display:inline-flex;align-items:center;gap:6px;height:30px;padding:0 12px;border:.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28));border-radius:7px;background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.1));color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:12.5px;font-weight:500;cursor:pointer}
.dswb-se-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.2))}
.dswb-se-btn:disabled{opacity:.48;cursor:default}
.dswb-se-btn--primary{background:var(--dsw-alias-state-business-primary,#4f6ef7);border-color:var(--dsw-alias-state-business-primary,#4f6ef7);color:var(--dsw-alias-label-on-color,#ffffff)}
.dswb-se-btn--primary:hover:not(:disabled){filter:brightness(1.08);background:var(--dsw-alias-state-business-primary,#4f6ef7)}
`

function ensureStyleInjected() {
  if (typeof document === 'undefined') return
  if (document.querySelector(`style[${STYLE_ATTR}]`)) return
  const style = document.createElement('style')
  style.setAttribute(STYLE_ATTR, '1')
  style.textContent = EXPORT_MODAL_CSS
  ;(document.head || document.documentElement).appendChild(style)
}

function ExportImageGlyph({ size = 14 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <rect x="2.2" y="2.8" width="11.6" height="10.4" rx="2" stroke="currentColor" strokeWidth="1.35" />
      <circle cx="5.7" cy="6.1" r="1.1" fill="currentColor" />
      <path d="M3.2 11.4l2.9-3.1a.8.8 0 0 1 1.15-.02l1.8 1.85 1.55-1.6a.8.8 0 0 1 1.16.02l1.24 1.35" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

export function openSessionImageExport(sessionId, extra = {}) {
  if (typeof window === 'undefined' || !sessionId) return false
  window.dispatchEvent(new CustomEvent(OPEN_SESSION_IMAGE_EXPORT_EVENT, {
    detail: { sessionId: String(sessionId), ...extra },
  }))
  return true
}

/**
 * Turn-bottom export button mounted inside `conversation.chat.assistant-actions`
 * right alongside the Copy and Fork buttons.
 */
function TurnExportActionButton({ sessionId, messageId }) {
  const btnRef = useRef(null)
  const sid = sessionId ? String(sessionId) : ''

  const handleClick = useCallback((e) => {
    e.stopPropagation()
    if (!sid) return
    let turnNumber = null
    const el = btnRef.current
    if (el && typeof el.closest === 'function') {
      const tail = el.closest('[data-turn-tail]')
      const raw = tail && tail.getAttribute('data-turn-tail')
      if (raw != null && raw !== '' && Number.isFinite(Number(raw))) {
        turnNumber = Number(raw)
      }
    }
    openSessionImageExport(sid, { turnNumber, messageId: messageId || null })
  }, [sid, messageId])

  if (!sid) return null
  return (
    <button
      ref={btnRef}
      type="button"
      data-dswb-turn-export="1"
      className="dswb-se-turn-btn"
      title="导出本轮为图片"
      aria-label="导出本轮为图片"
      onClick={handleClick}
    >
      <ExportImageGlyph size={14} />
    </button>
  )
}

function SessionImageExportModal({
  sessionId,
  initialTurnNumber = null,
  initialMessageId = null,
  initialSelectionText = null,
  onClose,
}) {
  const isSelectionMode = Boolean(initialSelectionText && initialSelectionText.trim())
  const [loading, setLoading] = useState(!isSelectionMode)
  const [error, setError] = useState(null)
  const [data, setData] = useState(null)
  const [diagramSvgs, setDiagramSvgs] = useState(() => new Map())
  const [diagramPending, setDiagramPending] = useState(false)

  // Target scope: 'turn' | 'all' | 'selection'
  const [scope, setScope] = useState(
    isSelectionMode ? 'selection' : (initialTurnNumber != null || initialMessageId ? 'turn' : 'turn'),
  )
  const [selectedTurn, setSelectedTurn] = useState(initialTurnNumber)

  // Exact defaults per specification:
  // userInput: off, tools: off, duration: off, mermaid: on, reasoning: off
  const [format, setFormat] = useState('png') // 'png' | 'jpg'
  const [themeChoice, setThemeChoice] = useState('auto') // 'auto' | 'light' | 'dark'
  const [width, setWidth] = useState(800) // 480 | 800 | 1080
  const [includeUserInput, setIncludeUserInput] = useState(false)
  const [includeTools, setIncludeTools] = useState(false)
  const [includeDuration, setIncludeDuration] = useState(false)
  const [renderMermaid, setRenderMermaid] = useState(true)
  const [includeReasoning, setIncludeReasoning] = useState(false)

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

  // Load structured session data from host (skipped in pure selection mode unless needed)
  useEffect(() => {
    if (isSelectionMode) {
      setLoading(false)
      return undefined
    }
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
        if (cancelled) return
        setData(json)
        // Resolve turn number from messageId or default to the latest assistant turn
        const items = Array.isArray(json && json.items) ? json.items : []
        if (initialTurnNumber != null) {
          setSelectedTurn(initialTurnNumber)
        } else if (initialMessageId) {
          const hit = items.find((it) => it && it.messageId === initialMessageId)
          if (hit && Number.isFinite(Number(hit.turn))) setSelectedTurn(Number(hit.turn))
        } else {
          const turns = [...new Set(items.map((it) => it && it.turn).filter((t) => Number.isFinite(Number(t))))]
          if (turns.length > 0) setSelectedTurn(turns[turns.length - 1])
        }
        setLoading(false)
      })
      .catch((err) => {
        if (!cancelled) {
          setError(String((err && err.message) || err))
          setLoading(false)
        }
      })
    return () => { cancelled = true }
  }, [sessionId, isSelectionMode, initialTurnNumber, initialMessageId])

  const availableTurns = useMemo(() => {
    const items = Array.isArray(data && data.items) ? data.items : []
    return [...new Set(items.map((it) => it && it.turn).filter((t) => Number.isFinite(Number(t))))].sort((a, b) => a - b)
  }, [data])

  // Pre-render Mermaid / PlantUML blocks in the active scope when renderMermaid is enabled
  useEffect(() => {
    if (!renderMermaid) {
      setDiagramSvgs(new Map())
      setDiagramPending(false)
      return undefined
    }
    const itemsForDiagrams = isSelectionMode
      ? [{ text: initialSelectionText || '' }]
      : (data && Array.isArray(data.items)
        ? (scope === 'turn' && selectedTurn != null ? filterItemsForTurn(data.items, selectedTurn) : data.items)
        : [])
    const diagrams = extractSessionDiagrams(itemsForDiagrams)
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
  }, [data, resolvedTheme, renderMermaid, scope, selectedTurn, isSelectionMode, initialSelectionText])

  const previewHtml = useMemo(() => {
    if (isSelectionMode) {
      return renderSessionExportHtml(
        { meta: { id: sessionId }, items: [] },
        {
          theme: resolvedTheme,
          width,
          renderMermaid,
          diagramSvgs,
          selectionText: initialSelectionText,
        },
      )
    }
    if (!data) return ''
    return renderSessionExportHtml(data, {
      theme: resolvedTheme,
      width,
      turnNumber: scope === 'turn' ? selectedTurn : null,
      includeUserInput,
      includeTools,
      includeDuration,
      renderMermaid,
      includeReasoning,
      diagramSvgs,
    })
  }, [
    isSelectionMode,
    initialSelectionText,
    sessionId,
    data,
    resolvedTheme,
    width,
    scope,
    selectedTurn,
    includeUserInput,
    includeTools,
    includeDuration,
    renderMermaid,
    includeReasoning,
    diagramSvgs,
  ])

  const buildFilename = useCallback(() => {
    const rawTitle = (data && data.meta && data.meta.title) || ''
    const safeTitle = rawTitle.replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
    const suffix = isSelectionMode
      ? 'selection'
      : (scope === 'turn' && selectedTurn != null ? `turn-${selectedTurn}` : 'session')
    const base = safeTitle ? `${safeTitle}-${suffix}` : `dsh-${sessionId.slice(0, 10)}-${suffix}`
    return `${base}.${format}`
  }, [data, sessionId, format, scope, selectedTurn, isSelectionMode])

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

  const modalTitle = isSelectionMode
    ? '导出划区选中内容为图片'
    : (scope === 'turn' && selectedTurn != null ? `导出第 ${selectedTurn} 轮对话为图片` : '导出会话为图片')

  return createPortal(
    <div
      className="dswb-se-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={modalTitle}
      data-dswb-diagram-ignore="1"
      onClick={(e) => { if (e.target === e.currentTarget) onClose() }}
    >
      <div className="dswb-se-dialog">
        <div className="dswb-se-head">
          <h3 className="dswb-se-title">{modalTitle}</h3>
          <button type="button" className="dswb-se-btn" onClick={onClose}>关闭</button>
        </div>

        <div className="dswb-se-controls">
          {!isSelectionMode && availableTurns.length > 0 && (
            <div className="dswb-se-grp">
              <span className="dswb-se-label">范围</span>
              <div className="dswb-se-seg">
                <button
                  type="button"
                  className={`dswb-se-seg-btn${scope === 'turn' ? ' dswb-se-seg-btn--active' : ''}`}
                  onClick={() => setScope('turn')}
                >
                  当前轮{selectedTurn != null ? ` #${selectedTurn}` : ''}
                </button>
                <button
                  type="button"
                  className={`dswb-se-seg-btn${scope === 'all' ? ' dswb-se-seg-btn--active' : ''}`}
                  onClick={() => setScope('all')}
                >
                  全部轮次
                </button>
              </div>
            </div>
          )}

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
              {[
                { id: 'auto', label: '跟随' },
                { id: 'light', label: '浅色' },
                { id: 'dark', label: '深色' },
              ].map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`dswb-se-seg-btn${themeChoice === item.id ? ' dswb-se-seg-btn--active' : ''}`}
                  onClick={() => setThemeChoice(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>

          <div className="dswb-se-grp">
            <span className="dswb-se-label">宽度</span>
            <div className="dswb-se-seg">
              {[
                { w: 480, label: '窄 (480)' },
                { w: 800, label: '标准 (800)' },
                { w: 1080, label: '宽 (1080)' },
              ].map((item) => (
                <button
                  key={item.w}
                  type="button"
                  className={`dswb-se-seg-btn${width === item.w ? ' dswb-se-seg-btn--active' : ''}`}
                  onClick={() => setWidth(item.w)}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>

          {!isSelectionMode && (
            <>
              <label className="dswb-se-check">
                <input type="checkbox" checked={includeUserInput} onChange={(e) => setIncludeUserInput(e.target.checked)} />
                用户输入
              </label>
              <label className="dswb-se-check">
                <input type="checkbox" checked={includeTools} onChange={(e) => setIncludeTools(e.target.checked)} />
                工具调用
              </label>
              <label className="dswb-se-check">
                <input type="checkbox" checked={includeDuration} onChange={(e) => setIncludeDuration(e.target.checked)} />
                耗时显示
              </label>
              <label className="dswb-se-check">
                <input type="checkbox" checked={renderMermaid} onChange={(e) => setRenderMermaid(e.target.checked)} />
                Mermaid 渲染
              </label>
              <label className="dswb-se-check">
                <input type="checkbox" checked={includeReasoning} onChange={(e) => setIncludeReasoning(e.target.checked)} />
                思考过程
              </label>
            </>
          )}

          {isSelectionMode && (
            <label className="dswb-se-check">
              <input type="checkbox" checked={renderMermaid} onChange={(e) => setRenderMermaid(e.target.checked)} />
              Mermaid 渲染
            </label>
          )}
        </div>

        <div className="dswb-se-body">
          {loading ? (
            <div style={{ padding: 40, color: 'var(--dsw-alias-label-secondary,#94a3b8)' }}>正在加载对话数据…</div>
          ) : error ? (
            <div style={{ padding: 40, color: 'var(--dsw-alias-state-error-primary,#ef4444)' }}>加载失败：{error}</div>
          ) : (
            <div
              ref={previewRef}
              className="dswb-se-preview-host"
              dangerouslySetInnerHTML={{ __html: previewHtml }}
            />
          )}
        </div>

        <div className="dswb-se-foot">
          <div className={`dswb-se-status${statusMsg.kind === 'ok' ? ' dswb-se-status--ok' : statusMsg.kind === 'err' ? ' dswb-se-status--err' : ''}`}>
            {diagramPending ? '正在渲染会话内的 Mermaid / PlantUML 图表…' : statusMsg.text}
          </div>
          <div className="dswb-se-btns">
            <button
              type="button"
              className="dswb-se-btn"
              disabled={loading || !!error || exporting || diagramPending}
              onClick={handleCopy}
            >
              复制图片
            </button>
            <button
              type="button"
              className="dswb-se-btn dswb-se-btn--primary"
              disabled={loading || !!error || exporting || diagramPending}
              onClick={handleDownload}
            >
              下载 {format.toUpperCase()}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  )
}

export function SessionImageExportController({ resolveSessionId }) {
  const [modalReq, setModalReq] = useState(null)
  const [selectionPill, setSelectionPill] = useState(null)

  useEffect(() => {
    ensureStyleInjected()
    const onOpen = (e) => {
      const detail = e && e.detail ? e.detail : {}
      const sid = detail.sessionId
      if (sid) {
        setSelectionPill(null)
        setModalReq({
          sessionId: String(sid),
          turnNumber: detail.turnNumber ?? null,
          messageId: detail.messageId ?? null,
          selectionText: detail.selectionText ?? null,
        })
      }
    }
    window.addEventListener(OPEN_SESSION_IMAGE_EXPORT_EVENT, onOpen)
    return () => window.removeEventListener(OPEN_SESSION_IMAGE_EXPORT_EVENT, onOpen)
  }, [])

  // Selection-to-Image floating pill when user highlights output inside the chat flow
  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return undefined
    let timer = null
    const updateSelection = () => {
      if (modalReq) {
        setSelectionPill(null)
        return
      }
      const sel = window.getSelection?.()
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        setSelectionPill(null)
        return
      }
      const text = String(sel.toString() || '').trim()
      if (text.length < 2) {
        setSelectionPill(null)
        return
      }
      const range = sel.getRangeAt(0)
      const anchorEl = range.commonAncestorContainer?.nodeType === 1
        ? range.commonAncestorContainer
        : range.commonAncestorContainer?.parentElement
      if (!anchorEl || typeof anchorEl.closest !== 'function') {
        setSelectionPill(null)
        return
      }
      // Ignore selections inside modals, inputs, or sidebars
      if (anchorEl.closest('.dswb-se-backdrop, [contenteditable="true"], input, textarea, [data-sidebar-list-area]')) {
        setSelectionPill(null)
        return
      }
      // Only show inside the conversation view / chat flow area
      const inChat = anchorEl.closest('[data-slot="conversation.view"], [data-slot="conversation.chat.flow"], [data-turn-tail], main')
      if (!inChat) {
        setSelectionPill(null)
        return
      }
      const rect = range.getBoundingClientRect()
      if (!rect || (rect.width === 0 && rect.height === 0)) {
        setSelectionPill(null)
        return
      }
      const left = Math.max(12, Math.min(window.innerWidth - 150, rect.left + rect.width / 2 - 64))
      const top = rect.top > 48 ? rect.top - 36 : Math.min(window.innerHeight - 40, rect.bottom + 8)
      setSelectionPill({ text, left, top })
    }

    const scheduleCheck = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(updateSelection, 120)
    }
    const onMouseDown = (e) => {
      if (e.target && e.target.closest && e.target.closest('[data-dswb-sel-export="1"]')) return
      setSelectionPill(null)
    }
    document.addEventListener('mouseup', scheduleCheck)
    document.addEventListener('keyup', scheduleCheck)
    document.addEventListener('mousedown', onMouseDown)
    return () => {
      if (timer) clearTimeout(timer)
      document.removeEventListener('mouseup', scheduleCheck)
      document.removeEventListener('keyup', scheduleCheck)
      document.removeEventListener('mousedown', onMouseDown)
    }
  }, [modalReq])

  const handleSelectionExport = useCallback(() => {
    if (!selectionPill) return
    const sid = (typeof resolveSessionId === 'function' ? resolveSessionId() : '') || 'selection'
    const text = selectionPill.text
    setSelectionPill(null)
    try { window.getSelection?.()?.removeAllRanges?.() } catch { /* ignore */ }
    setModalReq({
      sessionId: sid,
      turnNumber: null,
      messageId: null,
      selectionText: text,
    })
  }, [selectionPill, resolveSessionId])

  return (
    <>
      {selectionPill && typeof document !== 'undefined' && document.body && createPortal(
        <button
          type="button"
          data-dswb-sel-export="1"
          className="dswb-se-sel-pill"
          style={{ left: `${selectionPill.left}px`, top: `${selectionPill.top}px` }}
          onMouseDown={(e) => e.preventDefault()}
          onClick={handleSelectionExport}
        >
          <ExportImageGlyph size={13} />
          <span>导出选中为图片</span>
        </button>,
        document.body,
      )}
      {modalReq && (
        <SessionImageExportModal
          sessionId={modalReq.sessionId}
          initialTurnNumber={modalReq.turnNumber}
          initialMessageId={modalReq.messageId}
          initialSelectionText={modalReq.selectionText}
          onClose={() => setModalReq(null)}
        />
      )}
    </>
  )
}

export const inject = ['slots']

export function apply(ctx) {
  if (!ctx || !ctx.slots || typeof ctx.slots.inject !== 'function' || typeof ctx.slots.register !== 'function') {
    return
  }
  const resolveSessionId = () => {
    try {
      const ui = ctx.get?.('uiSession')
      const sid = ui?.selection?.getSnapshot?.()?.sessionId
      if (sid) return String(sid)
    } catch { /* ignore */ }
    try {
      const sessions = ctx.get?.('sessions')
      const cur = sessions?.list?.getSnapshot?.()?.current
      if (cur) return String(cur)
    } catch { /* ignore */ }
    return ''
  }

  ctx.effect(() => {
    const disposeHeader = ctx.slots.inject('conversation.session.header.utilities', () =>
      ctx.slots.register(
        {
          name: 'conversation.session.header.utilities',
          id: 'dswb-session-image-export-controller',
          order: 97,
        },
        () => <SessionImageExportController resolveSessionId={resolveSessionId} />,
      ),
    )
    const disposeTurn = ctx.slots.inject('conversation.chat.assistant-actions', () =>
      ctx.slots.register(
        {
          name: 'conversation.chat.assistant-actions',
          id: 'dswb-turn-image-export',
          order: 5,
          inject: (sessionId) => ({ sessionId }),
        },
        TurnExportActionButton,
      ),
    )
    return () => {
      try { disposeHeader?.() } catch { /* ignore */ }
      try { disposeTurn?.() } catch { /* ignore */ }
    }
  }, 'dswb: session-image-export client')
}
