/**
 * Client-side Mermaid & PlantUML diagram renderer for DSH Markdown code blocks.
 *
 * Official DeepSeek Harness renders fenced `mermaid` and `plantuml`/`puml`
 * blocks as plain text `.md-code-block` cards. This module observes the live
 * conversation DOM, detects Mermaid and PlantUML blocks via React Fiber `lang`
 * props (with DOM + content heuristics fallback), and mounts a non-destructive
 * interactive diagram panel inside each block:
 *
 * - Live SVG rendering (Mermaid locally via `/dswb-diagrams/vendor/mermaid.min.js`,
 *   PlantUML via same-origin host proxy `/dswb-diagrams/plantuml`)
 * - Diagram / Source view toggle (defaulting to Diagram once rendered)
 * - Copy raw source (`复制 Mermaid` / `复制 PUML`)
 * - Direct Copy as Image (`复制 PNG` / `复制 JPG`) + Download PNG / JPG
 * - Fullscreen zoom lightbox preview
 */
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { inspectCodeBlockElement } from './detect.js'
import {
  copyDiagramSvgAsImage,
  copyTextToClipboard,
  downloadDiagramSvgAsImage,
  fetchPlantUmlSvg,
  isDarkThemeActive,
  renderMermaidSvg,
} from './image-utils.js'

const STYLE_ATTR = 'data-dswb-diagrams-style'
const MOUNT_ATTR = 'data-dswb-diagram-mount'
const ACTIVE_ATTR = 'data-dswb-diagram-active'
const KIND_ATTR = 'data-dswb-diagram-kind'
const IGNORE_ANCESTOR_ATTR = 'data-dswb-diagram-ignore'

const DIAGRAMS_CSS = `
.md-code-block[${ACTIVE_ATTR}="1"] > [data-code-block-content]{display:none !important}
.md-code-block[${ACTIVE_ATTR}="1"] > [data-code-block-banner],
.md-code-block[${ACTIVE_ATTR}="1"] > :has(> [data-code-block-banner]){display:none !important}
[${MOUNT_ATTR}]{width:100%;box-sizing:border-box}
.dswb-dg-wrap{display:flex;flex-direction:column;width:100%;border-radius:10px;overflow:hidden;background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.04))}
.dswb-dg-bar{display:flex;align-items:center;justify-content:space-between;gap:8px 10px;flex-wrap:wrap;padding:8px 12px;border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.2));background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.08));font-size:12px;line-height:1.2}
.dswb-dg-left{display:inline-flex;align-items:center;gap:8px;min-width:0}
.dswb-dg-badge{display:inline-flex;align-items:center;gap:4px;font-weight:600;font-size:11.5px;color:var(--dsw-alias-label-primary,inherit);letter-spacing:.01em}
.dswb-dg-dot{width:7px;height:7px;border-radius:999px;flex:none}
.dswb-dg-dot--mermaid{background:#ff3670}
.dswb-dg-dot--plantuml{background:#4f6ef7}
.dswb-dg-seg{box-sizing:border-box;display:inline-flex;align-items:center;gap:2px;height:28px;padding:2px;border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.12));border:none;box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l2,rgba(128,128,128,.18))}
.dswb-dg-seg-btn{box-sizing:border-box;appearance:none;display:inline-flex;align-items:center;justify-content:center;height:24px;border:none;background:transparent;color:var(--dsw-alias-label-secondary,#8b95a7);font:inherit;font-size:12px;font-weight:500;line-height:18px;padding:0 8px;border-radius:var(--dsw-radius-xs,6px);cursor:pointer;transition:background-color .12s ease,color .12s ease}
@media (hover:hover){.dswb-dg-seg-btn:hover:not(.dswb-dg-seg-btn--active){color:var(--dsw-alias-label-primary,inherit)}}
.dswb-dg-seg-btn--active{background:var(--dsw-alias-button-elevated-fill,var(--dsw-alias-bg-layer-3,rgba(128,128,128,.22)));color:var(--dsw-alias-label-primary,inherit);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.08)}
.dswb-dg-actions{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap}
.dswb-dg-btn{box-sizing:border-box;appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:4px;height:28px;padding:0 10px;border:none;border-radius:var(--dsw-radius-sm,8px);background:transparent;box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3,rgba(128,128,128,.24));color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:12px;font-weight:500;line-height:18px;cursor:pointer;white-space:nowrap;transition:background-color .14s ease,color .14s ease,box-shadow .14s ease}
@media (hover:hover){.dswb-dg-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.16))}}
.dswb-dg-btn:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.2)))}
.dswb-dg-btn:disabled{opacity:.4;cursor:default}
.dswb-dg-btn:focus-visible,.dswb-dg-seg-btn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4f6ef7));outline-offset:1px}
.dswb-dg-btn--ok{color:var(--dsw-alias-state-success-secondary,var(--dsw-alias-state-success-primary,#16a34a)) !important;box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 45%,transparent) !important}
.dswb-dg-btn--icon{min-width:28px;padding:0 8px}
.dswb-dg-stage{position:relative;display:flex;align-items:center;justify-content:center;padding:16px;overflow:auto;min-height:72px;max-height:560px;background:var(--dsw-alias-bg-layer-1,transparent)}
.dswb-dg-stage--light-surface{background:#ffffff}
.dswb-dg-svg{display:flex;align-items:center;justify-content:center;width:100%;cursor:zoom-in}
.dswb-dg-svg svg{max-width:100%;height:auto;display:block}
.dswb-dg-status{display:flex;align-items:center;justify-content:center;gap:8px;padding:18px 14px;font-size:12.5px;color:var(--dsw-alias-label-secondary,#8b95a7)}
.dswb-dg-error{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 12px;font-size:12px;color:#ef4444;background:rgba(239,68,68,.08);border-bottom:.5px solid rgba(239,68,68,.24)}
.dswb-dg-error-msg{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.dswb-dg-toast{font-size:11px;color:#16a34a;font-weight:500;padding:0 4px}
.dswb-dg-lightbox{position:fixed;inset:0;z-index:99999;display:flex;flex-direction:column;background:rgba(10,12,18,.82);backdrop-filter:blur(4px)}
.dswb-dg-lb-bar{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 16px;background:rgba(20,24,33,.92);border-bottom:1px solid rgba(255,255,255,.1);color:#f1f5f9;font-size:12.5px}
.dswb-dg-lb-bar .dswb-dg-btn{background:rgba(255,255,255,.08);color:#e2e8f0;box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) rgba(255,255,255,.22)}
@media (hover:hover){.dswb-dg-lb-bar .dswb-dg-btn:hover:not(:disabled){background:rgba(255,255,255,.16);color:#ffffff;box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) rgba(255,255,255,.34)}}
.dswb-dg-lb-bar .dswb-dg-btn:active:not(:disabled){background:rgba(255,255,255,.22);color:#ffffff}
.dswb-dg-lb-body{flex:1;overflow:auto;display:flex;align-items:center;justify-content:center;padding:24px}
.dswb-dg-lb-canvas{background:#ffffff;border-radius:12px;padding:20px;box-shadow:0 20px 60px rgba(0,0,0,.45);transform-origin:center center;transition:transform .12s ease}
.dswb-dg-lb-canvas--dark{background:#181b22}
.dswb-dg-lb-canvas svg{display:block;max-width:none;height:auto}
`

const COPY = Object.freeze({
  zh: {
    diagram: '图表',
    code: '源码',
    copyMermaid: '复制 Mermaid',
    copyPuml: '复制 PUML',
    copyPng: '复制 PNG',
    copyJpg: '复制 JPG',
    downloadPng: '下载 PNG',
    downloadJpg: '下载 JPG',
    zoom: '放大预览',
    close: '关闭',
    retry: '重试',
    copiedCode: '已复制代码',
    copiedPng: '已复制 PNG',
    copiedJpg: '已复制 JPG',
    copiedJpgCompat: '已复制图片（JPG 兼容剪贴板）',
    downloadedFallback: '剪贴板受限，已下载图片',
    downloaded: '已下载',
    rendering: '正在渲染图表…',
    streaming: '图表生成中…',
    renderFailed: '图表渲染失败',
    copyFailed: '复制失败',
  },
  en: {
    diagram: 'Diagram',
    code: 'Code',
    copyMermaid: 'Copy Mermaid',
    copyPuml: 'Copy PUML',
    copyPng: 'Copy PNG',
    copyJpg: 'Copy JPG',
    downloadPng: 'Save PNG',
    downloadJpg: 'Save JPG',
    zoom: 'Zoom',
    close: 'Close',
    retry: 'Retry',
    copiedCode: 'Code copied',
    copiedPng: 'PNG copied',
    copiedJpg: 'JPG copied',
    copiedJpgCompat: 'Copied (JPG clipboard compat)',
    downloadedFallback: 'Clipboard unavailable, saved file',
    downloaded: 'Saved',
    rendering: 'Rendering diagram…',
    streaming: 'Generating diagram…',
    renderFailed: 'Failed to render diagram',
    copyFailed: 'Copy failed',
  },
})

function activeLanguage() {
  try {
    const lang = (typeof document !== 'undefined' && document.documentElement && document.documentElement.lang)
      || (typeof navigator !== 'undefined' && navigator.language)
      || 'zh'
    return /^en\b/i.test(lang) ? 'en' : 'zh'
  } catch {
    return 'zh'
  }
}

function ensureStyleInjected() {
  if (typeof document === 'undefined') return
  if (document.querySelector(`style[${STYLE_ATTR}]`)) return
  const style = document.createElement('style')
  style.setAttribute(STYLE_ATTR, '1')
  style.textContent = DIAGRAMS_CSS
  ;(document.head || document.documentElement).appendChild(style)
}

function cleanupDomArtifacts() {
  if (typeof document === 'undefined') return
  try {
    document.querySelectorAll(`[${ACTIVE_ATTR}]`).forEach((el) => el.removeAttribute(ACTIVE_ATTR))
    document.querySelectorAll(`[${KIND_ATTR}]`).forEach((el) => el.removeAttribute(KIND_ATTR))
    document.querySelectorAll(`[${MOUNT_ATTR}]`).forEach((el) => el.remove())
  } catch { /* best-effort */ }
}

function DiagramLightbox({ title, svg, isDark, kind, t, onCopyCode, onCopyImg, onDownloadImg, onClose }) {
  const [zoom, setZoom] = useState(1)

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

  if (typeof document === 'undefined' || !document.body) return null
  const useLightCard = kind === 'plantuml' || !isDark

  return createPortal(
    <div
      className="dswb-dg-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      data-dswb-diagram-ignore="1"
      onClick={(e) => { if (e.target === e.currentTarget) onClose() }}
    >
      <div className="dswb-dg-lb-bar">
        <div className="dswb-dg-left">
          <span className={`dswb-dg-dot dswb-dg-dot--${kind}`} />
          <strong>{title}</strong>
          <span style={{ opacity: 0.7 }}>{Math.round(zoom * 100)}%</span>
        </div>
        <div className="dswb-dg-actions">
          <button type="button" className="dswb-dg-btn" onClick={() => setZoom((z) => Math.max(0.4, +(z - 0.25).toFixed(2)))}>−</button>
          <button type="button" className="dswb-dg-btn" onClick={() => setZoom(1)}>100%</button>
          <button type="button" className="dswb-dg-btn" onClick={() => setZoom((z) => Math.min(3, +(z + 0.25).toFixed(2)))}>+</button>
          <button type="button" className="dswb-dg-btn" onClick={onCopyCode}>
            {kind === 'mermaid' ? t.copyMermaid : t.copyPuml}
          </button>
          <button type="button" className="dswb-dg-btn" onClick={() => onCopyImg('png')}>{t.copyPng}</button>
          <button type="button" className="dswb-dg-btn" onClick={() => onCopyImg('jpg')}>{t.copyJpg}</button>
          <button type="button" className="dswb-dg-btn" onClick={() => onDownloadImg('png')}>{t.downloadPng}</button>
          <button type="button" className="dswb-dg-btn" onClick={() => onDownloadImg('jpg')}>{t.downloadJpg}</button>
          <button type="button" className="dswb-dg-btn" onClick={onClose}>{t.close}</button>
        </div>
      </div>
      <div className="dswb-dg-lb-body" onClick={(e) => { if (e.target === e.currentTarget) onClose() }}>
        <div
          className={`dswb-dg-lb-canvas${useLightCard ? '' : ' dswb-dg-lb-canvas--dark'}`}
          style={{ transform: `scale(${zoom})` }}
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      </div>
    </div>,
    document.body,
  )
}

export function DiagramBlockPortal({ blockEl, mountEl, kind, code, streaming }) {
  const t = COPY[activeLanguage()]
  const [mode, setMode] = useState('diagram') // 'diagram' | 'code'
  const [svg, setSvg] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const [notice, setNotice] = useState('')
  const [busyAction, setBusyAction] = useState(null)
  const [lightboxOpen, setLightboxOpen] = useState(false)
  const [renderAttempt, setRenderAttempt] = useState(0)
  const noticeTimerRef = useRef(null)
  const isDark = isDarkThemeActive()

  const flashNotice = useCallback((msg) => {
    setNotice(msg)
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current)
    noticeTimerRef.current = setTimeout(() => setNotice(''), 2200)
  }, [])

  useEffect(() => () => {
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current)
  }, [])

  // Render diagram whenever code settles (not streaming) or user hits Retry.
  useEffect(() => {
    if (streaming || !code) return undefined
    let cancelled = false
    setLoading(true)
    setError(null)
    const run = async () => {
      try {
        const resultSvg = kind === 'mermaid'
          ? await renderMermaidSvg(code, { isDark })
          : await fetchPlantUmlSvg(code)
        if (!cancelled) {
          setSvg(resultSvg)
          setError(null)
          setLoading(false)
        }
      } catch (err) {
        if (!cancelled) {
          setSvg('')
          setError(String((err && err.message) || err) || t.renderFailed)
          setLoading(false)
        }
      }
    }
    run()
    return () => { cancelled = true }
  }, [kind, code, streaming, isDark, renderAttempt, t.renderFailed])

  // Sync native code-block visibility: hide native code only when showing rendered diagram without error.
  const showDiagramBody = mode === 'diagram' && !streaming && !error && Boolean(svg)
  useEffect(() => {
    if (!blockEl) return
    if (showDiagramBody) {
      blockEl.setAttribute(ACTIVE_ATTR, '1')
    } else {
      blockEl.removeAttribute(ACTIVE_ATTR)
    }
    return () => {
      try { blockEl.removeAttribute(ACTIVE_ATTR) } catch { /* ignore */ }
    }
  }, [blockEl, showDiagramBody])

  const handleCopyCode = useCallback(async () => {
    const ok = await copyTextToClipboard(code)
    flashNotice(ok ? t.copiedCode : t.copyFailed)
  }, [code, flashNotice, t])

  const handleCopyImage = useCallback(async (format) => {
    if (!svg || busyAction) return
    setBusyAction(`copy-${format}`)
    try {
      const res = await copyDiagramSvgAsImage(svg, {
        format,
        isDark: kind === 'mermaid' ? isDark : false,
        filename: `${kind}-diagram.${format}`,
      })
      if (res.mode === 'clipboard') {
        flashNotice(format === 'jpg' ? t.copiedJpg : t.copiedPng)
      } else if (res.mode === 'clipboard-jpg-compat') {
        flashNotice(t.copiedJpgCompat)
      } else if (res.mode === 'download-fallback') {
        flashNotice(t.downloadedFallback)
      } else {
        flashNotice(t.copyFailed)
      }
    } catch (err) {
      flashNotice(`${t.copyFailed}: ${String((err && err.message) || err)}`)
    } finally {
      setBusyAction(null)
    }
  }, [svg, busyAction, kind, isDark, flashNotice, t])

  const handleDownloadImage = useCallback(async (format) => {
    if (!svg || busyAction) return
    setBusyAction(`dl-${format}`)
    try {
      await downloadDiagramSvgAsImage(svg, {
        format,
        isDark: kind === 'mermaid' ? isDark : false,
        filename: `${kind}-diagram.${format}`,
      })
      flashNotice(`${t.downloaded} ${format.toUpperCase()}`)
    } catch (err) {
      flashNotice(`${t.copyFailed}: ${String((err && err.message) || err)}`)
    } finally {
      setBusyAction(null)
    }
  }, [svg, busyAction, kind, isDark, flashNotice, t])

  const label = kind === 'mermaid' ? 'Mermaid' : 'PlantUML'
  const copyCodeLabel = kind === 'mermaid' ? t.copyMermaid : t.copyPuml
  const stageNeedsLightBg = kind === 'plantuml'

  return createPortal(
    <div className="dswb-dg-wrap" data-dswb-diagram-card={kind}>
      <div className="dswb-dg-bar">
        <div className="dswb-dg-left">
          <span className="dswb-dg-badge">
            <span className={`dswb-dg-dot dswb-dg-dot--${kind}`} />
            {label}
          </span>
          <div className="dswb-dg-seg" role="tablist" aria-label={label}>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'diagram'}
              className={`dswb-dg-seg-btn${mode === 'diagram' ? ' dswb-dg-seg-btn--active' : ''}`}
              onClick={() => setMode('diagram')}
            >
              {t.diagram}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'code'}
              className={`dswb-dg-seg-btn${mode === 'code' ? ' dswb-dg-seg-btn--active' : ''}`}
              onClick={() => setMode('code')}
            >
              {t.code}
            </button>
          </div>
          {notice && <span className="dswb-dg-toast" role="status">{notice}</span>}
        </div>
        <div className="dswb-dg-actions">
          <button
            type="button"
            className="dswb-dg-btn"
            data-dswb-dg-act="copy-code"
            onClick={handleCopyCode}
          >
            {copyCodeLabel}
          </button>
          <button
            type="button"
            className="dswb-dg-btn"
            data-dswb-dg-act="copy-png"
            disabled={!svg || Boolean(busyAction)}
            onClick={() => handleCopyImage('png')}
          >
            {t.copyPng}
          </button>
          <button
            type="button"
            className="dswb-dg-btn"
            data-dswb-dg-act="copy-jpg"
            disabled={!svg || Boolean(busyAction)}
            onClick={() => handleCopyImage('jpg')}
          >
            {t.copyJpg}
          </button>
          <button
            type="button"
            className="dswb-dg-btn dswb-dg-btn--icon"
            data-dswb-dg-act="download-png"
            title={t.downloadPng}
            disabled={!svg || Boolean(busyAction)}
            onClick={() => handleDownloadImage('png')}
          >
            ↓PNG
          </button>
          <button
            type="button"
            className="dswb-dg-btn dswb-dg-btn--icon"
            data-dswb-dg-act="download-jpg"
            title={t.downloadJpg}
            disabled={!svg || Boolean(busyAction)}
            onClick={() => handleDownloadImage('jpg')}
          >
            ↓JPG
          </button>
          <button
            type="button"
            className="dswb-dg-btn dswb-dg-btn--icon"
            data-dswb-dg-act="zoom"
            title={t.zoom}
            disabled={!svg}
            onClick={() => setLightboxOpen(true)}
          >
            ⤢
          </button>
        </div>
      </div>

      {mode === 'diagram' && streaming && (
        <div className="dswb-dg-status">{t.streaming}</div>
      )}

      {mode === 'diagram' && !streaming && loading && !svg && (
        <div className="dswb-dg-status">{t.rendering}</div>
      )}

      {mode === 'diagram' && !streaming && error && (
        <div className="dswb-dg-error" role="alert">
          <span className="dswb-dg-error-msg" title={error}>
            {t.renderFailed}: {error}
          </span>
          <button
            type="button"
            className="dswb-dg-btn"
            onClick={() => setRenderAttempt((n) => n + 1)}
          >
            {t.retry}
          </button>
        </div>
      )}

      {showDiagramBody && (
        <div className={`dswb-dg-stage${stageNeedsLightBg ? ' dswb-dg-stage--light-surface' : ''}`}>
          <div
            className="dswb-dg-svg"
            title={t.zoom}
            onClick={() => setLightboxOpen(true)}
            dangerouslySetInnerHTML={{ __html: svg }}
          />
        </div>
      )}

      {lightboxOpen && svg && (
        <DiagramLightbox
          title={label}
          svg={svg}
          isDark={isDark}
          kind={kind}
          t={t}
          onCopyCode={handleCopyCode}
          onCopyImg={handleCopyImage}
          onDownloadImg={handleDownloadImage}
          onClose={() => setLightboxOpen(false)}
        />
      )}
    </div>,
    mountEl,
  )
}

let blockIdSeq = 0

export function DiagramsController() {
  const [targets, setTargets] = useState([])
  const blockIdMapRef = useRef(new WeakMap())

  useEffect(() => {
    ensureStyleInjected()
    let rafId = null
    let timer = null

    const scan = () => {
      if (typeof document === 'undefined') return
      const blocks = document.querySelectorAll('.md-code-block')
      const nextTargets = []
      const liveMounts = new Set()

      for (const blockEl of blocks) {
        if (typeof blockEl.closest === 'function' && blockEl.closest(`[${IGNORE_ANCESTOR_ATTR}]`)) {
          continue
        }
        const info = inspectCodeBlockElement(blockEl)
        if (!info) {
          const staleMount = blockEl.querySelector(`:scope > [${MOUNT_ATTR}]`)
          if (staleMount) staleMount.remove()
          blockEl.removeAttribute(ACTIVE_ATTR)
          blockEl.removeAttribute(KIND_ATTR)
          continue
        }

        let bid = blockIdMapRef.current.get(blockEl)
        if (!bid) {
          bid = `dg-${++blockIdSeq}`
          blockIdMapRef.current.set(blockEl, bid)
        }

        let mountEl = blockEl.querySelector(`:scope > [${MOUNT_ATTR}]`)
        if (!mountEl) {
          mountEl = document.createElement('div')
          mountEl.setAttribute(MOUNT_ATTR, bid)
          if (blockEl.firstChild) {
            blockEl.insertBefore(mountEl, blockEl.firstChild)
          } else {
            blockEl.appendChild(mountEl)
          }
        }
        blockEl.setAttribute(KIND_ATTR, info.kind)
        liveMounts.add(mountEl)

        nextTargets.push({
          id: bid,
          blockEl,
          mountEl,
          kind: info.kind,
          code: info.code,
          streaming: info.streaming,
        })
      }

      document.querySelectorAll(`[${MOUNT_ATTR}]`).forEach((el) => {
        if (!liveMounts.has(el)) el.remove()
      })

      setTargets((prev) => {
        if (prev.length === nextTargets.length) {
          let same = true
          for (let i = 0; i < prev.length; i++) {
            const a = prev[i]
            const b = nextTargets[i]
            if (a.id !== b.id || a.mountEl !== b.mountEl || a.kind !== b.kind || a.code !== b.code || a.streaming !== b.streaming) {
              same = false
              break
            }
          }
          if (same) return prev
        }
        return nextTargets
      })
    }

    const scheduleScan = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        if (typeof requestAnimationFrame === 'function') {
          if (rafId) cancelAnimationFrame(rafId)
          rafId = requestAnimationFrame(() => {
            rafId = null
            scan()
          })
        } else {
          scan()
        }
      }, 120)
    }

    scan()
    let obs = null
    if (typeof MutationObserver === 'function' && document.body) {
      obs = new MutationObserver((mutations) => {
        for (const m of mutations) {
          const target = m.target
          if (target && typeof target.closest === 'function' && target.closest(`[${MOUNT_ATTR}], [${IGNORE_ANCESTOR_ATTR}]`)) {
            continue
          }
          scheduleScan()
          return
        }
      })
      obs.observe(document.body, { childList: true, subtree: true, characterData: true })
    }

    return () => {
      if (timer) clearTimeout(timer)
      if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
      if (obs) obs.disconnect()
    }
  }, [])

  return (
    <>
      {targets.map((item) => (
        <DiagramBlockPortal
          key={item.id}
          blockEl={item.blockEl}
          mountEl={item.mountEl}
          kind={item.kind}
          code={item.code}
          streaming={item.streaming}
        />
      ))}
    </>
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
          id: 'dswb-diagrams-controller',
          order: 96,
        },
        () => <DiagramsController />,
      ),
    )
    return () => {
      try { dispose?.() } catch { /* ignore */ }
      cleanupDomArtifacts()
    }
  }, 'dswb: diagrams client')
}
