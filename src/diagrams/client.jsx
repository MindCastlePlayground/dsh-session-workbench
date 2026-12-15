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
.dswb-dg-wrap,.dswb-dg-lightbox{--dswb-dg-ctl-h:calc(28px + var(--dsh-content-font-delta,0px))}
.dswb-dg-wrap{display:flex;flex-direction:column;width:100%;border-radius:var(--dsw-radius-md,10px);overflow:hidden;background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.04))}
.dswb-dg-bar{display:flex;align-items:center;justify-content:space-between;gap:8px 12px;flex-wrap:wrap;padding:8px 12px;border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.2));background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.08));font-size:12px;line-height:1.2}
.dswb-dg-left{display:inline-flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;max-width:100%}
.dswb-dg-badge{display:inline-flex;align-items:center;gap:6px;font-weight:600;font-size:11.5px;color:var(--dsw-alias-label-primary,inherit);letter-spacing:.01em;white-space:nowrap}
.dswb-dg-dot{width:7px;height:7px;border-radius:999px;flex:none}
.dswb-dg-dot--mermaid{background:#ff3670}
.dswb-dg-dot--plantuml{background:#4f6ef7}
.dswb-dg-seg{box-sizing:border-box;display:inline-flex;align-items:center;gap:2px;height:var(--dswb-dg-ctl-h,28px);padding:2px;border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.12));border:none;box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l2,rgba(128,128,128,.18))}
.dswb-dg-seg-btn{box-sizing:border-box;appearance:none;display:inline-flex;align-items:center;justify-content:center;min-width:28px;height:calc(var(--dswb-dg-ctl-h,28px) - 4px);padding:0 7px;border:none;border-radius:var(--dsw-radius-xs,6px);background:transparent;color:var(--dsw-alias-label-secondary,#8b95a7);font:inherit;line-height:0;cursor:pointer;transition:background-color .14s ease,color .14s ease,box-shadow .14s ease}
.dswb-dg-seg-btn svg{width:14px;height:14px;display:block;flex:none}
@media (hover:hover){.dswb-dg-seg-btn:hover:not(.dswb-dg-seg-btn--active){color:var(--dsw-alias-label-primary,inherit);background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.08))}}
.dswb-dg-seg-btn--active{background:var(--dsw-alias-button-elevated-fill,var(--dsw-alias-bg-layer-3,rgba(128,128,128,.22)));color:var(--dsw-alias-label-primary,inherit);box-shadow:0 1px 2px rgba(0,0,0,.08)}
.dswb-dg-actions{display:inline-flex;align-items:center;gap:5px;flex-wrap:wrap;min-width:0;max-width:100%}
.dswb-dg-group{display:inline-flex;align-items:center;gap:4px;flex:none}
.dswb-dg-sep{width:1px;height:14px;margin:0 2px;background:var(--dsw-alias-border-l2,rgba(128,128,128,.22));flex:none}
.dswb-dg-btn{box-sizing:border-box;appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:4px;height:var(--dswb-dg-ctl-h,28px);padding:0 9px;border:none;border-radius:var(--dsw-radius-sm,8px);background:transparent;box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3,rgba(128,128,128,.24));color:var(--dsw-alias-label-secondary,var(--dsw-alias-label-primary,inherit));font:inherit;font-size:12px;font-weight:500;line-height:1;cursor:pointer;white-space:nowrap;flex:none;transition:background-color .14s ease,color .14s ease,box-shadow .14s ease,transform .1s ease}
.dswb-dg-btn svg{display:block;flex:none}
@media (hover:hover){.dswb-dg-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.16));color:var(--dsw-alias-label-primary,inherit)}}
.dswb-dg-btn:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.2)));color:var(--dsw-alias-label-primary,inherit);transform:scale(.96)}
.dswb-dg-btn:disabled{opacity:.38;cursor:default}
.dswb-dg-btn:focus-visible,.dswb-dg-seg-btn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4f6ef7));outline-offset:1px}
.dswb-dg-btn--ok{color:var(--dsw-alias-state-success-secondary,var(--dsw-alias-state-success-primary,#16a34a)) !important;background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 10%,transparent) !important;box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 45%,transparent) !important}
.dswb-dg-btn--icon{width:var(--dswb-dg-ctl-h,28px);min-width:var(--dswb-dg-ctl-h,28px);padding:0;line-height:0}
.dswb-dg-btn--fmt{padding:0 7px;gap:4px}
.dswb-dg-fmt{display:inline-flex;align-items:center;justify-content:center;padding:2px 4px;border-radius:4px;background:color-mix(in srgb,currentColor 11%,transparent);font-size:9.5px;font-weight:700;letter-spacing:.03em;line-height:1;font-variant-numeric:tabular-nums;opacity:.9}
.dswb-dg-stage{position:relative;display:flex;align-items:center;justify-content:center;padding:16px;overflow:auto;min-height:72px;max-height:560px;background:var(--dsw-alias-bg-layer-1,transparent)}
.dswb-dg-stage--light-surface{background:#ffffff}
.dswb-dg-svg{display:flex;align-items:center;justify-content:center;width:100%;cursor:zoom-in}
.dswb-dg-svg svg{max-width:100%;height:auto;display:block}
.dswb-dg-status{display:flex;align-items:center;justify-content:center;gap:8px;padding:18px 14px;font-size:12.5px;color:var(--dsw-alias-label-secondary,#8b95a7)}
.dswb-dg-error{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 12px;font-size:12px;color:var(--dsw-alias-state-error-primary,#ef4444);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ef4444) 8%,transparent);border-bottom:.5px solid color-mix(in srgb,var(--dsw-alias-state-error-primary,#ef4444) 24%,transparent)}
.dswb-dg-error-msg{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.dswb-dg-toast{font-size:11.5px;color:var(--dsw-alias-state-success-secondary,var(--dsw-alias-state-success-primary,#16a34a));font-weight:500;padding:0 2px;min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dswb-dg-lightbox{position:fixed;inset:0;z-index:99999;display:flex;flex-direction:column;background:rgba(10,12,18,.84);backdrop-filter:blur(6px)}
.dswb-dg-lb-bar{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px 12px;padding:10px 16px;background:rgba(20,24,33,.92);border-bottom:1px solid rgba(255,255,255,.1);color:#f1f5f9;font-size:12.5px}
.dswb-dg-lb-zoom{font-size:11.5px;font-weight:500;font-variant-numeric:tabular-nums;padding:2px 7px;border-radius:6px;background:rgba(255,255,255,.08);color:rgba(241,245,249,.82);white-space:nowrap}
.dswb-dg-lb-bar .dswb-dg-sep{background:rgba(255,255,255,.16)}
.dswb-dg-lb-bar .dswb-dg-toast{color:#4ade80}
.dswb-dg-lb-bar .dswb-dg-btn{background:rgba(255,255,255,.08);color:#e2e8f0;box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) rgba(255,255,255,.22)}
@media (hover:hover){.dswb-dg-lb-bar .dswb-dg-btn:hover:not(:disabled){background:rgba(255,255,255,.16);color:#ffffff;box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) rgba(255,255,255,.34)}}
.dswb-dg-lb-bar .dswb-dg-btn:active:not(:disabled){background:rgba(255,255,255,.22);color:#ffffff}
.dswb-dg-lb-bar .dswb-dg-btn--ok{color:#4ade80 !important;background:rgba(74,222,128,.14) !important;box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) rgba(74,222,128,.55) !important}
.dswb-dg-lb-body{flex:1;overflow:auto;display:flex;align-items:center;justify-content:center;padding:24px}
.dswb-dg-lb-canvas{background:#ffffff;border-radius:12px;padding:20px;box-shadow:0 20px 60px rgba(0,0,0,.45);transform-origin:center center;transition:transform .12s ease}
.dswb-dg-lb-canvas--dark{background:#181b22}
.dswb-dg-lb-canvas svg{display:block;max-width:none;height:auto}
@media (max-width:560px){
  .dswb-dg-bar{padding:8px 10px;gap:8px}
  .dswb-dg-actions{gap:3px}
  .dswb-dg-group{gap:2px;flex-wrap:wrap;max-width:100%}
  .dswb-dg-btn--fmt{padding:0 5px;gap:2px}
  .dswb-dg-fmt{padding:2px 3px;font-size:9px;letter-spacing:.01em}
  .dswb-dg-sep{display:none}
  .dswb-dg-lb-bar{padding:8px 12px}
  .dswb-dg-lb-body{padding:14px}
}
@media (prefers-reduced-motion:reduce){.dswb-dg-btn,.dswb-dg-seg-btn,.dswb-dg-lb-canvas{transition:none}}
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
    zoomIn: '放大',
    zoomOut: '缩小',
    zoomReset: '重置缩放 (100%)',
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
    zoomIn: 'Zoom in',
    zoomOut: 'Zoom out',
    zoomReset: 'Reset zoom (100%)',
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
  const existing = document.querySelector(`style[${STYLE_ATTR}]`)
  if (existing) {
    if (existing.textContent !== DIAGRAMS_CSS) {
      existing.textContent = DIAGRAMS_CSS
    }
    return
  }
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

function DiagramModeIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <rect x="5.5" y="2" width="5" height="3.5" rx="1" stroke="currentColor" strokeWidth="1.35" />
      <rect x="2" y="10.5" width="4.5" height="3.5" rx="1" stroke="currentColor" strokeWidth="1.35" />
      <rect x="9.5" y="10.5" width="4.5" height="3.5" rx="1" stroke="currentColor" strokeWidth="1.35" />
      <path d="M8 5.5v2.2M4.25 10.5V8.7a1 1 0 0 1 1-1h5.5a1 1 0 0 1 1 1v1.8" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function CodeModeIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M5.2 4.75 2 8l3.2 3.25M10.8 4.75 14 8l-3.2 3.25M9 3.5l-2 9" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function CopyCodeIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M5.5 4.25V3a1.25 1.25 0 0 1 1.25-1.25h6.5A1.25 1.25 0 0 1 14.5 3v6.5a1.25 1.25 0 0 1-1.25 1.25H12" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
      <rect x="1.75" y="5.25" width="9" height="9" rx="1.4" stroke="currentColor" strokeWidth="1.35" />
      <path d="M4.25 8.5h4M4.25 11h2.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  )
}

function CopyIcon() {
  return (
    <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <rect x="5.25" y="2" width="8.75" height="8.75" rx="1.5" stroke="currentColor" strokeWidth="1.35" />
      <path d="M3.75 5.25H3.5A1.5 1.5 0 0 0 2 6.75v5.75A1.5 1.5 0 0 0 3.5 14h5.75a1.5 1.5 0 0 0 1.5-1.5v-.25" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
    </svg>
  )
}

function DownloadIcon() {
  return (
    <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M8 2.25v7.5M5.25 7.25 8 10l2.75-2.75M2.5 11.25v1.25a1.5 1.5 0 0 0 1.5 1.5h8a1.5 1.5 0 0 0 1.5-1.5v-1.25" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function CheckIcon() {
  return (
    <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M3 8.25 6.25 11.5 13 4.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function ExpandIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M9.75 2.5h3.75v3.75M6.25 13.5H2.5V9.75M13.25 2.75 9.25 6.75M2.75 13.25l4-4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function ZoomOutIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <circle cx="7.25" cy="7.25" r="4.75" stroke="currentColor" strokeWidth="1.35" />
      <path d="M10.75 10.75 13.75 13.75M5.25 7.25h4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  )
}

function ZoomInIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <circle cx="7.25" cy="7.25" r="4.75" stroke="currentColor" strokeWidth="1.35" />
      <path d="M10.75 10.75 13.75 13.75M5.25 7.25h4M7.25 5.25v4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  )
}

function ZoomResetIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M2.5 5.5V3.75A1.25 1.25 0 0 1 3.75 2.5H5.5M10.5 2.5h1.75a1.25 1.25 0 0 1 1.25 1.25V5.5M13.5 10.5v1.75a1.25 1.25 0 0 1-1.25 1.25H10.5M5.5 13.5H3.75a1.25 1.25 0 0 1-1.25-1.25V10.5" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
      <rect x="5.25" y="5.25" width="5.5" height="5.5" rx="1" stroke="currentColor" strokeWidth="1.35" />
    </svg>
  )
}

function CloseIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M3.5 3.5 12.5 12.5M12.5 3.5 3.5 12.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  )
}

function FormatActionButtons({ svgReady, busyAction, okAction, t, onCopyImg, onDownloadImg }) {
  const disabled = !svgReady || Boolean(busyAction)
  return (
    <>
      <div className="dswb-dg-group" role="group" aria-label="PNG / JPG">
        <button
          type="button"
          className={`dswb-dg-btn dswb-dg-btn--fmt${okAction === 'copy-png' ? ' dswb-dg-btn--ok' : ''}`}
          data-dswb-dg-act="copy-png"
          title={t.copyPng}
          aria-label={t.copyPng}
          disabled={disabled}
          onClick={() => onCopyImg('png')}
        >
          {okAction === 'copy-png' ? <CheckIcon /> : <CopyIcon />}
          <span className="dswb-dg-fmt" aria-hidden="true">PNG</span>
        </button>
        <button
          type="button"
          className={`dswb-dg-btn dswb-dg-btn--fmt${okAction === 'copy-jpg' ? ' dswb-dg-btn--ok' : ''}`}
          data-dswb-dg-act="copy-jpg"
          title={t.copyJpg}
          aria-label={t.copyJpg}
          disabled={disabled}
          onClick={() => onCopyImg('jpg')}
        >
          {okAction === 'copy-jpg' ? <CheckIcon /> : <CopyIcon />}
          <span className="dswb-dg-fmt" aria-hidden="true">JPG</span>
        </button>
      </div>
      <span className="dswb-dg-sep" aria-hidden="true" />
      <div className="dswb-dg-group" role="group" aria-label={`${t.downloadPng} / ${t.downloadJpg}`}>
        <button
          type="button"
          className={`dswb-dg-btn dswb-dg-btn--fmt${okAction === 'dl-png' ? ' dswb-dg-btn--ok' : ''}`}
          data-dswb-dg-act="download-png"
          title={t.downloadPng}
          aria-label={t.downloadPng}
          disabled={disabled}
          onClick={() => onDownloadImg('png')}
        >
          {okAction === 'dl-png' ? <CheckIcon /> : <DownloadIcon />}
          <span className="dswb-dg-fmt" aria-hidden="true">PNG</span>
        </button>
        <button
          type="button"
          className={`dswb-dg-btn dswb-dg-btn--fmt${okAction === 'dl-jpg' ? ' dswb-dg-btn--ok' : ''}`}
          data-dswb-dg-act="download-jpg"
          title={t.downloadJpg}
          aria-label={t.downloadJpg}
          disabled={disabled}
          onClick={() => onDownloadImg('jpg')}
        >
          {okAction === 'dl-jpg' ? <CheckIcon /> : <DownloadIcon />}
          <span className="dswb-dg-fmt" aria-hidden="true">JPG</span>
        </button>
      </div>
    </>
  )
}

function DiagramLightbox({ title, svg, isDark, kind, t, notice, busyAction, okAction, onCopyCode, onCopyImg, onDownloadImg, onClose }) {
  const [zoom, setZoom] = useState(1)

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      } else if (!e.metaKey && !e.ctrlKey && !e.altKey) {
        if (e.key === '+' || e.key === '=') {
          e.preventDefault()
          setZoom((z) => Math.min(3, +(z + 0.25).toFixed(2)))
        } else if (e.key === '-') {
          e.preventDefault()
          setZoom((z) => Math.max(0.4, +(z - 0.25).toFixed(2)))
        } else if (e.key === '0') {
          e.preventDefault()
          setZoom(1)
        }
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])

  if (typeof document === 'undefined' || !document.body) return null
  const useLightCard = kind === 'plantuml' || !isDark
  const copyCodeLabel = kind === 'mermaid' ? t.copyMermaid : t.copyPuml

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
          <span className="dswb-dg-lb-zoom">{Math.round(zoom * 100)}%</span>
          {notice && <span className="dswb-dg-toast" role="status">{notice}</span>}
        </div>
        <div className="dswb-dg-actions">
          <div className="dswb-dg-group" role="group" aria-label={t.zoom}>
            <button
              type="button"
              className="dswb-dg-btn dswb-dg-btn--icon"
              data-dswb-dg-act="zoom-out"
              title={t.zoomOut}
              aria-label={t.zoomOut}
              disabled={zoom <= 0.4}
              onClick={() => setZoom((z) => Math.max(0.4, +(z - 0.25).toFixed(2)))}
            >
              <ZoomOutIcon />
            </button>
            <button
              type="button"
              className="dswb-dg-btn dswb-dg-btn--icon"
              data-dswb-dg-act="zoom-reset"
              title={t.zoomReset}
              aria-label={t.zoomReset}
              disabled={zoom === 1}
              onClick={() => setZoom(1)}
            >
              <ZoomResetIcon />
            </button>
            <button
              type="button"
              className="dswb-dg-btn dswb-dg-btn--icon"
              data-dswb-dg-act="zoom-in"
              title={t.zoomIn}
              aria-label={t.zoomIn}
              disabled={zoom >= 3}
              onClick={() => setZoom((z) => Math.min(3, +(z + 0.25).toFixed(2)))}
            >
              <ZoomInIcon />
            </button>
          </div>
          <span className="dswb-dg-sep" aria-hidden="true" />
          <button
            type="button"
            className={`dswb-dg-btn dswb-dg-btn--icon${okAction === 'copy-code' ? ' dswb-dg-btn--ok' : ''}`}
            data-dswb-dg-act="copy-code"
            title={copyCodeLabel}
            aria-label={copyCodeLabel}
            onClick={onCopyCode}
          >
            {okAction === 'copy-code' ? <CheckIcon /> : <CopyCodeIcon />}
          </button>
          <span className="dswb-dg-sep" aria-hidden="true" />
          <FormatActionButtons
            svgReady={Boolean(svg)}
            busyAction={busyAction}
            okAction={okAction}
            t={t}
            onCopyImg={onCopyImg}
            onDownloadImg={onDownloadImg}
          />
          <span className="dswb-dg-sep" aria-hidden="true" />
          <button
            type="button"
            className="dswb-dg-btn dswb-dg-btn--icon"
            data-dswb-dg-act="close"
            title={t.close}
            aria-label={t.close}
            onClick={onClose}
          >
            <CloseIcon />
          </button>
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
  const [okAction, setOkAction] = useState(null)
  const [lightboxOpen, setLightboxOpen] = useState(false)
  const [renderAttempt, setRenderAttempt] = useState(0)
  const noticeTimerRef = useRef(null)
  const okTimerRef = useRef(null)
  const isDark = isDarkThemeActive()

  const flashNotice = useCallback((msg) => {
    setNotice(msg)
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current)
    noticeTimerRef.current = setTimeout(() => setNotice(''), 2200)
  }, [])

  const flashOk = useCallback((act) => {
    setOkAction(act)
    if (okTimerRef.current) clearTimeout(okTimerRef.current)
    okTimerRef.current = setTimeout(() => setOkAction(null), 1800)
  }, [])

  useEffect(() => () => {
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current)
    if (okTimerRef.current) clearTimeout(okTimerRef.current)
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
    if (ok) flashOk('copy-code')
  }, [code, flashNotice, flashOk, t])

  const handleCopyImage = useCallback(async (format) => {
    if (!svg || busyAction) return
    const actKey = `copy-${format}`
    setBusyAction(actKey)
    try {
      const res = await copyDiagramSvgAsImage(svg, {
        format,
        isDark: kind === 'mermaid' ? isDark : false,
        filename: `${kind}-diagram.${format}`,
      })
      if (res.mode === 'clipboard') {
        flashNotice(format === 'jpg' ? t.copiedJpg : t.copiedPng)
        flashOk(actKey)
      } else if (res.mode === 'clipboard-jpg-compat') {
        flashNotice(t.copiedJpgCompat)
        flashOk(actKey)
      } else if (res.mode === 'download-fallback') {
        flashNotice(t.downloadedFallback)
        flashOk(actKey)
      } else {
        flashNotice(t.copyFailed)
      }
    } catch (err) {
      flashNotice(`${t.copyFailed}: ${String((err && err.message) || err)}`)
    } finally {
      setBusyAction(null)
    }
  }, [svg, busyAction, kind, isDark, flashNotice, flashOk, t])

  const handleDownloadImage = useCallback(async (format) => {
    if (!svg || busyAction) return
    const actKey = `dl-${format}`
    setBusyAction(actKey)
    try {
      await downloadDiagramSvgAsImage(svg, {
        format,
        isDark: kind === 'mermaid' ? isDark : false,
        filename: `${kind}-diagram.${format}`,
      })
      flashNotice(`${t.downloaded} ${format.toUpperCase()}`)
      flashOk(actKey)
    } catch (err) {
      flashNotice(`${t.copyFailed}: ${String((err && err.message) || err)}`)
    } finally {
      setBusyAction(null)
    }
  }, [svg, busyAction, kind, isDark, flashNotice, flashOk, t])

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
              title={t.diagram}
              aria-label={t.diagram}
              className={`dswb-dg-seg-btn${mode === 'diagram' ? ' dswb-dg-seg-btn--active' : ''}`}
              onClick={() => setMode('diagram')}
            >
              <DiagramModeIcon />
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'code'}
              title={t.code}
              aria-label={t.code}
              className={`dswb-dg-seg-btn${mode === 'code' ? ' dswb-dg-seg-btn--active' : ''}`}
              onClick={() => setMode('code')}
            >
              <CodeModeIcon />
            </button>
          </div>
          {notice && <span className="dswb-dg-toast" role="status">{notice}</span>}
        </div>
        <div className="dswb-dg-actions">
          <button
            type="button"
            className={`dswb-dg-btn dswb-dg-btn--icon${okAction === 'copy-code' ? ' dswb-dg-btn--ok' : ''}`}
            data-dswb-dg-act="copy-code"
            title={copyCodeLabel}
            aria-label={copyCodeLabel}
            onClick={handleCopyCode}
          >
            {okAction === 'copy-code' ? <CheckIcon /> : <CopyCodeIcon />}
          </button>
          <span className="dswb-dg-sep" aria-hidden="true" />
          <FormatActionButtons
            svgReady={Boolean(svg)}
            busyAction={busyAction}
            okAction={okAction}
            t={t}
            onCopyImg={handleCopyImage}
            onDownloadImg={handleDownloadImage}
          />
          <span className="dswb-dg-sep" aria-hidden="true" />
          <button
            type="button"
            className="dswb-dg-btn dswb-dg-btn--icon"
            data-dswb-dg-act="zoom"
            title={t.zoom}
            aria-label={t.zoom}
            disabled={!svg}
            onClick={() => setLightboxOpen(true)}
          >
            <ExpandIcon />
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
          notice={notice}
          busyAction={busyAction}
          okAction={okAction}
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
