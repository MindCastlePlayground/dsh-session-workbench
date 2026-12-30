/**
 * Live Request Trajectory Enhancement for DSH's `[data-chat-running]` indicator.
 *
 * Supports two selectable presentation modes (plus 'off'), defaulting to Scheme A:
 * - Scheme A (`bar`, default): Inline phase pill + compact single-line breadcrumb
 *   trail + expandable per-step trajectory breakdown.
 * - Scheme B (`inline`): Strict single-line inline phase pill (zero vertical
 *   growth) + hover/click body-portaled trajectory popover.
 *
 * Works independently in both Main Chat and SideChat via `conversation.composer.dock`,
 * strictly scoped to the owning conversation container and active only while running.
 */

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  RequestTraceTracker,
  TRACE_MODES,
  TRACE_MODE_STORAGE_KEY,
  TRACE_PHASE,
  formatPhaseDuration,
  normalizeTraceMode,
} from './model.js'

export { TRACE_MODES, TRACE_MODE_STORAGE_KEY, normalizeTraceMode }

const STYLE_ID = 'dswb-request-trace-css'
const ATTR_ROOT = 'data-dswb-rt'
const ATTR_MODE = 'data-dswb-rt-mode'
const ATTR_ROW = 'data-dswb-rt-row'
const ATTR_INLINE = 'data-dswb-rt-inline'
const ATTR_BELOW = 'data-dswb-rt-below'
const DOCK_SLOT = 'conversation.composer.dock'
const SETTINGS_DISPLAY_SLOT = 'settings.general.group.display.item'

const MODE_LABELS = Object.freeze({
  [TRACE_MODES.BAR]: '双层轨迹',
  [TRACE_MODES.INLINE]: '极简同行',
  [TRACE_MODES.OFF]: '关闭',
})

// ---- Reactive preference store (localStorage + cross-tab sync) --------------

const modeListeners = new Set()
let cachedMode = null

export function getRequestTraceMode() {
  if (cachedMode !== null) return cachedMode
  try {
    if (typeof localStorage !== 'undefined') {
      cachedMode = normalizeTraceMode(localStorage.getItem(TRACE_MODE_STORAGE_KEY))
      return cachedMode
    }
  } catch { /* ignore storage errors */ }
  cachedMode = TRACE_MODES.BAR
  return cachedMode
}

export function setRequestTraceMode(nextMode) {
  const normalized = normalizeTraceMode(nextMode)
  if (cachedMode === normalized) return normalized
  cachedMode = normalized
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(TRACE_MODE_STORAGE_KEY, normalized)
    }
  } catch { /* ignore storage errors */ }
  for (const fn of modeListeners) {
    try { fn(normalized) } catch { /* ignore listener errors */ }
  }
  return normalized
}

export function subscribeRequestTraceMode(listener) {
  modeListeners.add(listener)
  return () => modeListeners.delete(listener)
}

function useRequestTraceMode() {
  const [mode, setMode] = useState(getRequestTraceMode)
  useEffect(() => {
    setMode(getRequestTraceMode())
    const unsub = subscribeRequestTraceMode(setMode)
    const onStorage = (ev) => {
      if (ev.key === TRACE_MODE_STORAGE_KEY) {
        const next = normalizeTraceMode(ev.newValue)
        cachedMode = next
        setMode(next)
      }
    }
    if (typeof window !== 'undefined') window.addEventListener('storage', onStorage)
    return () => {
      unsub()
      if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage)
    }
  }, [])
  return [mode, setRequestTraceMode]
}

// ---- Scoped CSS (DSH native theme tokens + compositor-only animation) -------

export const REQUEST_TRACE_CSS = `
[${ATTR_ROOT}="1"]{width:100%;max-width:100%;box-sizing:border-box}
[${ATTR_ROOT}="1"][${ATTR_MODE}="bar"] [${ATTR_ROW}="1"]{display:flex !important;align-items:center !important;flex-wrap:wrap;width:100%;height:auto !important;min-height:calc(28px + var(--dsh-content-font-delta,0px));column-gap:8px;row-gap:4px}
[${ATTR_ROOT}="1"][${ATTR_MODE}="inline"] [${ATTR_ROW}="1"]{display:inline-flex !important;align-items:center !important;flex-wrap:wrap;max-width:100%;height:auto !important;min-height:calc(28px + var(--dsh-content-font-delta,0px));column-gap:6px;row-gap:2px}
[${ATTR_INLINE}]{display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:100%;vertical-align:middle}
[${ATTR_ROOT}="1"][${ATTR_MODE}="bar"] [${ATTR_INLINE}]{flex:1 1 auto}
[${ATTR_ROOT}="1"][${ATTR_MODE}="inline"] [${ATTR_INLINE}]{flex:0 1 auto}
[${ATTR_BELOW}]{width:100%;max-width:100%;box-sizing:border-box;contain:layout style}
[${ATTR_BELOW}]:empty{display:none}

.dswb-rt-vsep{display:inline-block;width:1px;height:11px;flex:none;background:var(--dsw-alias-border-l2,rgba(128,128,128,.24));border-radius:1px}

.dswb-rt-pill{--rt-fg:var(--dsw-alias-state-business-primary,#4176e6);--rt-bg:color-mix(in srgb,var(--rt-fg) 11%,transparent);box-sizing:border-box;display:inline-flex;align-items:center;gap:5px;height:calc(22px + var(--dsh-content-font-delta,0px) * 0.5);padding:0 8px;margin:0;border:none;border-radius:999px;background:var(--rt-bg);color:var(--rt-fg);font-family:inherit;font-size:calc(var(--dsh-content-font-size,14px) - 2.5px);font-weight:500;line-height:1;font-variant-numeric:tabular-nums;white-space:nowrap;min-width:0;max-width:100%;overflow:hidden;vertical-align:middle}
.dswb-rt-pill[data-tone="ttft"]{--rt-fg:var(--dsw-alias-state-business-primary,#4176e6)}
.dswb-rt-pill[data-tone="reason"]{--rt-fg:var(--dsw-static-violet-600,#7c3aed)}
.dswb-rt-pill[data-tone="tool"]{--rt-fg:var(--dsw-alias-state-warn-label,#c97814)}
.dswb-rt-pill[data-tone="gen"]{--rt-fg:var(--dsw-alias-state-success-primary,#169049)}
.dswb-rt-pill[data-tone="retry"]{--rt-fg:var(--dsw-alias-state-error-primary,#d92d20)}

body[data-ds-dark-theme] .dswb-rt-pill{--rt-bg:color-mix(in srgb,var(--rt-fg) 15%,transparent)}
body[data-ds-dark-theme] .dswb-rt-pill[data-tone="reason"]{--rt-fg:var(--dsw-static-violet-400,#b69cff)}
body[data-ds-dark-theme] .dswb-rt-pill[data-tone="tool"]{--rt-fg:var(--dsw-alias-state-warn-secondary,#f7ad31)}
body[data-ds-dark-theme] .dswb-rt-pill[data-tone="gen"]{--rt-fg:var(--dsw-alias-state-success-secondary,#4ed17e)}

.dswb-rt-pill--btn{appearance:none;cursor:pointer;transition:background-color .14s ease,box-shadow .14s ease}
@media (hover:hover){.dswb-rt-pill--btn:hover{background:color-mix(in srgb,var(--rt-fg) 18%,transparent)}}
.dswb-rt-pill--btn[aria-expanded="true"]{box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--rt-fg) 58%,transparent)}
.dswb-rt-pill--btn:focus-visible,.dswb-rt-toggle:focus-visible,.dswb-rt-seg-btn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4176e6));outline-offset:1px}

.dswb-rt-dot{width:6px;height:6px;border-radius:999px;background:currentColor;flex:none;display:block;animation:dswb-rt-pulse 1.6s ease-in-out infinite;will-change:transform,opacity}
.dswb-rt-dot--static{animation:none;will-change:auto}
@keyframes dswb-rt-pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.42;transform:scale(.76)}}

.dswb-rt-pill-label{display:inline-flex;align-items:center;line-height:1;flex:none;white-space:nowrap}
.dswb-rt-pill-detail{display:inline-block;line-height:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.dswb-rt-mid{display:inline-block;line-height:1;opacity:.55;flex:none}

.dswb-rt-meta{display:inline-flex;align-items:center;gap:4px;font-size:calc(var(--dsh-content-font-size,14px) - 3px);line-height:1;color:var(--dsw-alias-label-tertiary,#81858c);font-variant-numeric:tabular-nums;white-space:nowrap;flex:none}

.dswb-rt-toggle{box-sizing:border-box;appearance:none;margin-left:auto;display:inline-flex;align-items:center;justify-content:center;gap:3px;height:calc(22px + var(--dsh-content-font-delta,0px) * 0.5);padding:0 7px;border-radius:6px;border:none;box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l2,rgba(128,128,128,.2));background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.08));color:var(--dsw-alias-label-secondary,#61666b);font-family:inherit;font-size:calc(var(--dsh-content-font-size,14px) - 3px);font-weight:500;line-height:1;font-variant-numeric:tabular-nums;white-space:nowrap;flex:none;cursor:pointer;transition:background-color .14s ease,color .14s ease}
@media (hover:hover){.dswb-rt-toggle:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14));color:var(--dsw-alias-label-primary,inherit)}}
.dswb-rt-toggle svg{width:11px;height:11px;display:block;flex:none;transition:transform .14s ease}
.dswb-rt-toggle[aria-expanded="true"] svg{transform:rotate(180deg)}

.dswb-rt-trail{display:flex;align-items:center;flex-wrap:wrap;gap:4px 5px;margin-top:4px;padding-left:calc(20px + var(--dsh-content-font-delta,0px));font-size:calc(var(--dsh-content-font-size,14px) - 3px);line-height:1.35;color:var(--dsw-alias-label-tertiary,#81858c);font-variant-numeric:tabular-nums}
.dswb-rt-prev{display:inline-flex;align-items:center;gap:3px;height:18px;padding:0 6px;border-radius:5px;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.1));color:var(--dsw-alias-label-tertiary,#81858c);font-size:calc(var(--dsh-content-font-size,14px) - 3.5px);line-height:1;white-space:nowrap}
.dswb-rt-prev svg{width:10px;height:10px;display:block;flex:none}
.dswb-rt-node{display:inline-flex;align-items:center;gap:3.5px;line-height:1.25;white-space:nowrap;color:var(--dsw-alias-label-tertiary,#81858c)}
.dswb-rt-node svg{width:10px;height:10px;display:block;flex:none}
.dswb-rt-node[data-active="1"]{font-weight:600}
.dswb-rt-node[data-active="1"][data-tone="ttft"]{color:var(--dsw-alias-state-business-primary,#4176e6)}
.dswb-rt-node[data-active="1"][data-tone="reason"]{color:var(--dsw-static-violet-600,#7c3aed)}
.dswb-rt-node[data-active="1"][data-tone="tool"]{color:var(--dsw-alias-state-warn-label,#c97814)}
.dswb-rt-node[data-active="1"][data-tone="gen"]{color:var(--dsw-alias-state-success-primary,#169049)}
.dswb-rt-node[data-active="1"][data-tone="retry"]{color:var(--dsw-alias-state-error-primary,#d92d20)}
body[data-ds-dark-theme] .dswb-rt-node[data-active="1"][data-tone="reason"]{color:var(--dsw-static-violet-400,#b69cff)}
body[data-ds-dark-theme] .dswb-rt-node[data-active="1"][data-tone="tool"]{color:var(--dsw-alias-state-warn-secondary,#f7ad31)}
body[data-ds-dark-theme] .dswb-rt-node[data-active="1"][data-tone="gen"]{color:var(--dsw-alias-state-success-secondary,#4ed17e)}
.dswb-rt-sep{display:inline-flex;align-items:center;color:var(--dsw-alias-label-tertiary,#81858c);opacity:.5;flex:none}
.dswb-rt-sep svg{width:10px;height:10px;display:block}
.dswb-rt-ndot{width:5px;height:5px;border-radius:999px;background:currentColor;display:block;flex:none}

.dswb-rt-card{margin-top:7px;margin-left:calc(20px + var(--dsh-content-font-delta,0px));border-radius:10px;border:var(--dsh-hairline-width,.5px) solid var(--dsw-alias-border-l2,rgba(128,128,128,.2));background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.06));padding:9px 11px;font-size:calc(var(--dsh-content-font-size,14px) - 2.5px);line-height:1.4;color:var(--dsw-alias-label-primary,inherit);font-variant-numeric:tabular-nums;box-sizing:border-box}
.dswb-rt-card-head{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px 10px;margin-bottom:7px;padding-bottom:6px;border-bottom:var(--dsh-hairline-width,.5px) solid var(--dsw-alias-border-l1,rgba(128,128,128,.12))}
.dswb-rt-card-title{display:inline-flex;align-items:center;gap:8px;min-width:0}
.dswb-rt-card-title strong{font-size:calc(var(--dsh-content-font-size,14px) - 2.5px);font-weight:600;color:var(--dsw-alias-label-primary,inherit);white-space:nowrap}
.dswb-rt-card-summary{font-size:calc(var(--dsh-content-font-size,14px) - 3px);color:var(--dsw-alias-label-tertiary,#81858c);white-space:nowrap}
.dswb-rt-card-list{display:flex;flex-direction:column;max-height:210px;overflow-y:auto;overscroll-behavior:contain}

.dswb-rt-step{display:grid;grid-template-columns:46px minmax(0,1fr) auto;align-items:center;gap:6px 8px;padding:4px 0}
.dswb-rt-step + .dswb-rt-step{border-top:1px dashed var(--dsw-alias-border-l1,rgba(128,128,128,.14))}
.dswb-rt-step-no{font-size:calc(var(--dsh-content-font-size,14px) - 3px);font-weight:600;color:var(--dsw-alias-label-secondary,#61666b);line-height:1.2;white-space:nowrap}
.dswb-rt-step-no[data-live="1"]{color:var(--dsw-alias-state-business-primary,#4176e6)}
.dswb-rt-step-chips{display:flex;align-items:center;flex-wrap:wrap;gap:4px 5px;min-width:0}
.dswb-rt-step-dur{font-size:calc(var(--dsh-content-font-size,14px) - 3px);color:var(--dsw-alias-label-tertiary,#81858c);line-height:1.2;white-space:nowrap;text-align:right}
.dswb-rt-step-dur[data-live="1"]{color:var(--dsw-alias-state-business-primary,#4176e6);font-weight:500}

.dswb-rt-chip{--ch-fg:var(--dsw-alias-state-business-primary,#4176e6);display:inline-flex;align-items:center;gap:3.5px;height:19px;padding:0 6px;border-radius:5px;background:color-mix(in srgb,var(--ch-fg) 11%,transparent);color:var(--ch-fg);font-size:calc(var(--dsh-content-font-size,14px) - 3.5px);font-weight:500;line-height:1;white-space:nowrap;max-width:100%;overflow:hidden;text-overflow:ellipsis}
.dswb-rt-chip[data-tone="ttft"]{--ch-fg:var(--dsw-alias-state-business-primary,#4176e6)}
.dswb-rt-chip[data-tone="reason"]{--ch-fg:var(--dsw-static-violet-600,#7c3aed)}
.dswb-rt-chip[data-tone="tool"]{--ch-fg:var(--dsw-alias-state-warn-label,#c97814)}
.dswb-rt-chip[data-tone="gen"]{--ch-fg:var(--dsw-alias-state-success-primary,#169049)}
.dswb-rt-chip[data-tone="retry"]{--ch-fg:var(--dsw-alias-state-error-primary,#d92d20)}
body[data-ds-dark-theme] .dswb-rt-chip{background:color-mix(in srgb,var(--ch-fg) 15%,transparent)}
body[data-ds-dark-theme] .dswb-rt-chip[data-tone="reason"]{--ch-fg:var(--dsw-static-violet-400,#b69cff)}
body[data-ds-dark-theme] .dswb-rt-chip[data-tone="tool"]{--ch-fg:var(--dsw-alias-state-warn-secondary,#f7ad31)}
body[data-ds-dark-theme] .dswb-rt-chip[data-tone="gen"]{--ch-fg:var(--dsw-alias-state-success-secondary,#4ed17e)}

.dswb-rt-seg{display:inline-flex;align-items:center;padding:2px;gap:2px;border-radius:6px;background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.08));box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l2,rgba(128,128,128,.18));flex:none}
.dswb-rt-seg-btn{box-sizing:border-box;appearance:none;border:none;margin:0;height:18px;padding:0 6px;border-radius:4px;background:transparent;color:var(--dsw-alias-label-tertiary,#81858c);font-family:inherit;font-size:10.5px;font-weight:500;line-height:1;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;white-space:nowrap;transition:background-color .12s ease,color .12s ease}
@media (hover:hover){.dswb-rt-seg-btn:hover:not([aria-pressed="true"]){color:var(--dsw-alias-label-primary,inherit);background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.1))}}
.dswb-rt-seg-btn[aria-pressed="true"]{background:var(--dsw-alias-bg-layer-3,rgba(128,128,128,.2));color:var(--dsw-alias-label-primary,inherit);font-weight:600}

.dswb-rt-popover{position:fixed;z-index:9500;width:min(440px,calc(100vw - 24px));border-radius:12px;border:var(--dsh-hairline-width,.5px) solid var(--dsw-alias-border-l3,rgba(128,128,128,.24));background:var(--dsw-alias-bg-layer-1,#ffffff);box-shadow:var(--dsw-elevation-panel,0 12px 32px rgba(0,0,0,.18));padding:10px 12px;font-family:inherit;font-size:12px;line-height:1.4;color:var(--dsw-alias-label-primary,inherit);font-variant-numeric:tabular-nums;box-sizing:border-box;user-select:none}
body[data-ds-dark-theme] .dswb-rt-popover{background:var(--dsw-alias-bg-layer-2,#252629);box-shadow:0 14px 36px rgba(0,0,0,.48)}
.dswb-rt-pop-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:6px;padding-top:6px;border-top:var(--dsh-hairline-width,.5px) solid var(--dsw-alias-border-l1,rgba(128,128,128,.12));font-size:11px;color:var(--dsw-alias-label-tertiary,#81858c)}

.dswb-rt-set-row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:16px 0;border-bottom:var(--dsh-hairline-width,.5px) solid var(--dsw-alias-border-l2,rgba(128,128,128,.18))}
.dswb-rt-set-text{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:4px;padding-right:16px}
.dswb-rt-set-title{font-size:14px;font-weight:400;line-height:22px;color:var(--dsw-alias-label-primary,inherit)}
.dswb-rt-set-desc{font-size:12px;font-weight:400;line-height:18px;color:var(--dsw-alias-label-tertiary,#81858c)}
.dswb-rt-set-seg{display:inline-flex;align-items:center;padding:3px;gap:2px;border-radius:var(--dsw-radius-md,10px);background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.1));box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l2,rgba(128,128,128,.18));flex:none}
.dswb-rt-set-btn{box-sizing:border-box;appearance:none;border:none;margin:0;height:28px;padding:0 10px;border-radius:var(--dsw-radius-sm,7px);background:transparent;color:var(--dsw-alias-label-secondary,#61666b);font-family:inherit;font-size:12.5px;font-weight:500;line-height:1;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;white-space:nowrap;transition:background-color .14s ease,color .14s ease}
@media (hover:hover){.dswb-rt-set-btn:hover:not([aria-checked="true"]){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));color:var(--dsw-alias-label-primary,inherit)}}
.dswb-rt-set-btn[aria-checked="true"]{background:var(--dsw-alias-bg-layer-1,#ffffff);color:var(--dsw-alias-label-primary,inherit);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.1)}
body[data-ds-dark-theme] .dswb-rt-set-btn[aria-checked="true"]{background:var(--dsw-alias-bg-layer-3,#353638)}

@container (max-width:440px){.dswb-rt-meta{display:none}.dswb-rt-trail{padding-left:0}.dswb-rt-card{margin-left:0}}
@media (max-width:520px){.dswb-rt-meta{display:none}}
@media (prefers-reduced-motion:reduce){.dswb-rt-dot{animation:none;will-change:auto}.dswb-rt-pill--btn,.dswb-rt-toggle,.dswb-rt-toggle svg,.dswb-rt-seg-btn,.dswb-rt-set-btn{transition:none}}
`

// ---- Crisp inline SVG micro-icons (font-independent optical alignment) ------

function CheckIcon() {
  return (
    <svg viewBox="0 0 12 12" fill="none" aria-hidden="true">
      <path d="M2.5 6.3 4.8 8.6 9.5 3.6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function ChevronRightIcon() {
  return (
    <svg viewBox="0 0 12 12" fill="none" aria-hidden="true">
      <path d="M4.5 2.75 7.75 6 4.5 9.25" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function ChevronDownIcon() {
  return (
    <svg viewBox="0 0 12 12" fill="none" aria-hidden="true">
      <path d="M2.75 4.5 6 7.75 9.25 4.5" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

// ---- DOM scoping & mount helpers (zero-subtree-mutation design) -------------

function findConversationScope(anchorEl, sessionId) {
  if (anchorEl && typeof anchorEl.closest === 'function') {
    const direct = anchorEl.closest('[data-conversation-content]')
      || anchorEl.closest('[data-conversation-scroll]')
      || anchorEl.closest('[data-slot="main.conversation"]')
    if (direct) return direct
    // Fallback for older 0.2.x builds without data-conversation-content
    let cur = anchorEl.parentElement
    while (cur && cur !== document.body && cur !== document.documentElement) {
      if (cur.querySelector('[data-chat-flow],[data-slot="conversation.chat.flow"],[data-chat-running]')) {
        return cur
      }
      cur = cur.parentElement
    }
  }
  if (sessionId && typeof document !== 'undefined') {
    const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(String(sessionId))
      : String(sessionId).replace(/["\\]/g, '\\$&')
    const byAttr = document.querySelector(`[data-conversation-session="${escaped}"]`)
    if (byAttr) return byAttr
  }
  return null
}

function findRunningContentRow(runningEl) {
  if (!runningEl) return null
  for (let i = runningEl.children.length - 1; i >= 0; i -= 1) {
    const child = runningEl.children[i]
    if (!child || child.tagName !== 'SPAN') continue
    if (child.getAttribute('role') === 'status') continue
    if (child.hasAttribute(ATTR_INLINE) || child.hasAttribute(ATTR_BELOW)) continue
    if (child.children.length > 0 || (child.textContent && child.textContent.trim())) {
      return child
    }
  }
  return null
}

function findDirectChild(parent, attrName) {
  if (!parent) return null
  for (let i = 0; i < parent.children.length; i += 1) {
    const child = parent.children[i]
    if (child && child.hasAttribute && child.hasAttribute(attrName)) return child
  }
  return null
}

function isNodeConnected(el) {
  if (!el) return false
  if (typeof el.isConnected === 'boolean') return el.isConnected
  return Boolean(el.parentElement)
}

function attachMountNodes(runningEl, mode) {
  if (!isNodeConnected(runningEl)) return null
  const rowEl = findRunningContentRow(runningEl)
  if (!rowEl) return null

  if (runningEl.getAttribute(ATTR_ROOT) !== '1') runningEl.setAttribute(ATTR_ROOT, '1')
  if (runningEl.getAttribute(ATTR_MODE) !== mode) runningEl.setAttribute(ATTR_MODE, mode)
  if (rowEl.getAttribute(ATTR_ROW) !== '1') rowEl.setAttribute(ATTR_ROW, '1')

  let inlineEl = findDirectChild(rowEl, ATTR_INLINE)
  if (!inlineEl) {
    inlineEl = document.createElement('span')
    inlineEl.setAttribute(ATTR_INLINE, '')
    rowEl.appendChild(inlineEl)
  }

  let belowEl = findDirectChild(runningEl, ATTR_BELOW)
  if (!belowEl) {
    belowEl = document.createElement('div')
    belowEl.setAttribute(ATTR_BELOW, '')
    runningEl.appendChild(belowEl)
  }

  return { runningEl, rowEl, inlineEl, belowEl }
}

function detachMountNodes(mounts) {
  if (!mounts) return
  try { mounts.inlineEl?.remove() } catch { /* ignore */ }
  try { mounts.belowEl?.remove() } catch { /* ignore */ }
  try { mounts.rowEl?.removeAttribute(ATTR_ROW) } catch { /* ignore */ }
  try {
    mounts.runningEl?.removeAttribute(ATTR_ROOT)
    mounts.runningEl?.removeAttribute(ATTR_MODE)
  } catch { /* ignore */ }
}

function cleanupAllDomArtifacts(scope = document) {
  if (!scope || typeof scope.querySelectorAll !== 'function') return
  for (const el of scope.querySelectorAll(`[${ATTR_INLINE}],[${ATTR_BELOW}]`)) {
    try { el.remove() } catch { /* ignore */ }
  }
  for (const el of scope.querySelectorAll(`[${ATTR_ROW}]`)) {
    try { el.removeAttribute(ATTR_ROW) } catch { /* ignore */ }
  }
  for (const el of scope.querySelectorAll(`[${ATTR_ROOT}]`)) {
    try {
      el.removeAttribute(ATTR_ROOT)
      el.removeAttribute(ATTR_MODE)
    } catch { /* ignore */ }
  }
}

// ---- Presentational sub-components ------------------------------------------

function ModeQuickSwitch({ mode, onChange }) {
  return (
    <span className="dswb-rt-seg" role="group" aria-label="请求轨迹展示风格">
      {[TRACE_MODES.BAR, TRACE_MODES.INLINE].map((id) => (
        <button
          key={id}
          type="button"
          className="dswb-rt-seg-btn"
          aria-pressed={mode === id}
          onClick={(ev) => {
            ev.stopPropagation()
            onChange(id)
          }}
        >
          {MODE_LABELS[id]}
        </button>
      ))}
    </span>
  )
}

function StepChips({ step, view }) {
  const chips = []
  if (step.retryMs > 0 || (step.isLive && view.phase === TRACE_PHASE.RETRYING)) {
    const label = step.isLive && view.phase === TRACE_PHASE.RETRYING
      ? `重试 ${view.countdownSec !== null ? `${view.countdownSec}s` : formatPhaseDuration(step.retryMs)}`
      : `重试 ${formatPhaseDuration(step.retryMs)}`
    chips.push({ key: 'retry', tone: 'retry', text: label, live: step.isLive && view.phase === TRACE_PHASE.RETRYING })
  }
  if (step.ttftMs !== null) {
    chips.push({
      key: 'ttft',
      tone: 'ttft',
      text: `首字 ${formatPhaseDuration(step.ttftMs)}`,
      live: step.isLive && !step.ttftDone && view.phase === TRACE_PHASE.TTFT,
    })
  }
  if (step.reasoningMs > 0 || (step.isLive && view.phase === TRACE_PHASE.REASONING)) {
    chips.push({
      key: 'reason',
      tone: 'reason',
      text: `思考 ${formatPhaseDuration(step.reasoningMs)}`,
      live: step.isLive && view.phase === TRACE_PHASE.REASONING,
    })
  }
  if (step.preparingToolMs > 0 && step.isLive && view.phase === TRACE_PHASE.PREPARING_TOOL) {
    chips.push({
      key: 'prep-tool',
      tone: 'tool',
      text: `构建 ${view.detail || '工具'} ${formatPhaseDuration(step.preparingToolMs)}`,
      live: true,
    })
  }
  if (step.tools.length > 0) {
    // Group identical completed tools compactly; keep running tools explicit
    const runningTools = step.tools.filter((t) => !t.done)
    const doneTools = step.tools.filter((t) => t.done)
    if (doneTools.length > 0) {
      const byName = new Map()
      for (const t of doneTools) {
        const cur = byName.get(t.name) || { count: 0, maxMs: 0 }
        cur.count += 1
        if (t.durationMs > cur.maxMs) cur.maxMs = t.durationMs
        byName.set(t.name, cur)
      }
      const parts = []
      for (const [name, info] of byName) {
        parts.push(info.count > 1 ? `${name} ×${info.count}` : name)
      }
      const summary = parts.length > 2 ? `${parts.slice(0, 2).join(' · ')} 等${doneTools.length}项` : parts.join(' · ')
      chips.push({
        key: 'tools-done',
        tone: 'tool',
        text: `${summary} ${formatPhaseDuration(step.toolMs)}`,
        live: false,
      })
    }
    for (const rt of runningTools.slice(-2)) {
      chips.push({
        key: `tool-${rt.callId}`,
        tone: 'tool',
        text: `${rt.name} ${formatPhaseDuration(rt.durationMs)}`,
        live: true,
      })
    }
  } else if (step.isLive && (view.phase === TRACE_PHASE.WAITING_APPROVAL || view.phase === TRACE_PHASE.WAITING_USER)) {
    chips.push({
      key: 'wait-user',
      tone: 'tool',
      text: view.label,
      live: true,
    })
  }
  if (step.generatingMs > 0 || (step.isLive && view.phase === TRACE_PHASE.GENERATING)) {
    chips.push({
      key: 'gen',
      tone: 'gen',
      text: step.isLive && view.phase === TRACE_PHASE.GENERATING
        ? `生成输出中 ${formatPhaseDuration(step.generatingMs)}`
        : `输出 ${formatPhaseDuration(step.generatingMs)}`,
      live: step.isLive && view.phase === TRACE_PHASE.GENERATING,
    })
  }

  if (chips.length === 0) {
    chips.push({
      key: 'init',
      tone: view.tone,
      text: step.isLive ? view.label : '已完成',
      live: step.isLive,
    })
  }

  return (
    <div className="dswb-rt-step-chips">
      {chips.map((ch) => (
        <span key={ch.key} className="dswb-rt-chip" data-tone={ch.tone}>
          {ch.live && <span className="dswb-rt-ndot" aria-hidden="true" />}
          <span>{ch.text}</span>
        </span>
      ))}
    </div>
  )
}

function StepBreakdownList({ view }) {
  if (!view.steps.length) {
    return (
      <div className="dswb-rt-step">
        <span className="dswb-rt-step-no" data-live="1">第 1 步</span>
        <div className="dswb-rt-step-chips">
          <span className="dswb-rt-chip" data-tone={view.tone}>
            <span className="dswb-rt-ndot" aria-hidden="true" />
            <span>{view.label}{view.phaseElapsedText ? ` ${view.phaseElapsedText}` : ''}</span>
          </span>
        </div>
        <span className="dswb-rt-step-dur" data-live="1">进行中</span>
      </div>
    )
  }
  return (
    <div className="dswb-rt-card-list">
      {view.steps.map((step) => (
        <div key={step.step} className="dswb-rt-step">
          <span className="dswb-rt-step-no" data-live={step.isLive ? '1' : undefined}>
            第 {step.step} 步
          </span>
          <StepChips step={step} view={view} />
          <span className="dswb-rt-step-dur" data-live={step.isLive ? '1' : undefined}>
            {step.isLive ? '进行中' : formatPhaseDuration(step.totalMs)}
          </span>
        </div>
      ))}
    </div>
  )
}

function buildSummaryLine(view) {
  const parts = []
  if (view.avgTtftMs !== null) parts.push(`均首字 ${formatPhaseDuration(view.avgTtftMs)}`)
  if (view.totalModelMs > 0) parts.push(`模型 ${formatPhaseDuration(view.totalModelMs)}`)
  if (view.totalToolMs > 0) parts.push(`工具 ${formatPhaseDuration(view.totalToolMs)}`)
  if (view.totalRetries > 0) parts.push(`重试 ${view.totalRetries} 次`)
  return parts.join(' · ')
}

function PhasePillContent({ view, paused }) {
  return (
    <>
      <span className={paused ? 'dswb-rt-dot dswb-rt-dot--static' : 'dswb-rt-dot'} aria-hidden="true" />
      <span className="dswb-rt-pill-label">{view.label}</span>
      {view.detail ? (
        <>
          <span className="dswb-rt-mid" aria-hidden="true">·</span>
          <span className="dswb-rt-pill-detail">{view.detail}</span>
        </>
      ) : null}
      {view.phaseElapsedText ? (
        <>
          <span className="dswb-rt-mid" aria-hidden="true">·</span>
          <span className="dswb-rt-pill-label">{view.phaseElapsedText}</span>
        </>
      ) : null}
    </>
  )
}

function SchemeABelow({ view, expanded, mode, onModeChange }) {
  if (expanded) {
    const summary = buildSummaryLine(view)
    return (
      <div className="dswb-rt-card" role="region" aria-label="本轮请求轨迹明细">
        <div className="dswb-rt-card-head">
          <span className="dswb-rt-card-title">
            <strong>本轮请求轨迹（共 {view.stepCount} 步）</strong>
            {summary ? <span className="dswb-rt-card-summary">{summary}</span> : null}
          </span>
          <ModeQuickSwitch mode={mode} onChange={onModeChange} />
        </div>
        <StepBreakdownList view={view} />
      </div>
    )
  }

  // Compact single-line breadcrumb (default Scheme A state)
  const prev = view.previousSteps
  if (!prev.length && view.phase === TRACE_PHASE.TTFT && view.trail.length === 1 && view.trail[0].active) {
    return null
  }
  const collapsedPrevCount = prev.length > 2 ? prev.length - 1 : 0
  const visiblePrev = collapsedPrevCount > 0 ? prev.slice(-1) : prev

  return (
    <div className="dswb-rt-trail" aria-label="当前步骤请求轨迹">
      {collapsedPrevCount > 0 && (
        <>
          <span className="dswb-rt-prev">
            <span>第 1–{collapsedPrevCount} 步</span>
            <CheckIcon />
          </span>
          <span className="dswb-rt-sep" aria-hidden="true"><ChevronRightIcon /></span>
        </>
      )}
      {visiblePrev.map((s) => (
        <React.Fragment key={s.step}>
          <span className="dswb-rt-prev">
            <span>第 {s.step} 步</span>
            <CheckIcon />
            <span>{formatPhaseDuration(s.totalMs)}</span>
          </span>
          <span className="dswb-rt-sep" aria-hidden="true"><ChevronRightIcon /></span>
        </React.Fragment>
      ))}
      {view.trail.map((item, idx) => (
        <React.Fragment key={`${item.kind}-${idx}`}>
          {idx > 0 && <span className="dswb-rt-sep" aria-hidden="true"><ChevronRightIcon /></span>}
          <span
            className="dswb-rt-node"
            data-active={item.active ? '1' : undefined}
            data-tone={item.kind}
          >
            {item.active ? <span className="dswb-rt-ndot" aria-hidden="true" /> : <CheckIcon />}
            <span>{item.text}</span>
          </span>
        </React.Fragment>
      ))}
    </div>
  )
}

function SchemeBPopover({ anchorEl, view, mode, onModeChange, onMouseEnter, onMouseLeave, onClose }) {
  const popRef = useRef(null)
  const [pos, setPos] = useState(null)

  useLayoutEffect(() => {
    if (!anchorEl || !anchorEl.isConnected || typeof window === 'undefined') return
    const pane = anchorEl.closest('[data-conversation-session], [data-sidechat]')
    const composer = pane?.querySelector('[data-composer-card]')
    const flow = anchorEl.closest('[data-chat-flow]') ?? pane?.querySelector('[data-chat-flow]')
    const update = () => {
      const rect = anchorEl.getBoundingClientRect()
      const bounds = pane?.getBoundingClientRect()
      const minX = Math.max(12, (bounds?.left ?? 0) + 12)
      const maxX = Math.min(window.innerWidth, bounds?.right ?? window.innerWidth) - 12
      const popWidth = Math.min(440, Math.max(240, maxX - minX), window.innerWidth - 24)
      const left = Math.min(window.innerWidth - popWidth - 12, Math.max(minX, Math.min(rect.left, maxX - popWidth)))
      const ceiling = Math.max(12, (bounds?.top ?? 0) + 8)
      const floor = Math.min(window.innerHeight, composer?.getBoundingClientRect().top ?? window.innerHeight) - 12
      const above = rect.top - ceiling - 8
      const below = floor - rect.bottom - 8
      const naturalHeight = (popRef.current?.scrollHeight || 154) + 2
      // Use blank space below the live status before covering the preceding reply.
      const placeBelow = below >= naturalHeight || below >= above
      const maxHeight = Math.max(80, placeBelow ? below : above)
      const top = placeBelow ? rect.bottom + 8 : Math.max(ceiling, rect.top - Math.min(naturalHeight, maxHeight) - 8)
      setPos({ left, top, width: popWidth, maxHeight })
    }
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(update) : null
    for (const el of [popRef.current, pane, composer, flow, anchorEl]) if (el) observer?.observe(el)
    update()
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
    }
  }, [anchorEl, view.stepCount, view.phase])

  useEffect(() => {
    if (typeof document === 'undefined') return undefined
    const onKey = (ev) => {
      if (ev.key !== 'Escape') return
      ev.stopPropagation()
      if (popRef.current?.contains(document.activeElement)) anchorEl?.focus({ preventScroll: true })
      onClose()
    }
    const onPointerDown = (ev) => {
      if (popRef.current?.contains(ev.target) || anchorEl?.contains(ev.target)) return
      onClose()
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [anchorEl, onClose])

  if (typeof document === 'undefined' || !document.body) return null
  const summary = buildSummaryLine(view)

  return createPortal(
    <div
      ref={popRef}
      className="dswb-rt-popover"
      role="dialog"
      aria-label="当前轮请求轨迹"
      style={pos ? { left: `${pos.left}px`, top: `${pos.top}px`, width: `${pos.width}px`, maxHeight: pos.maxHeight, overflowY: 'auto' } : { visibility: 'hidden', left: 0, top: 0 }}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      <div className="dswb-rt-card-head">
        <span className="dswb-rt-card-title">
          <strong>当前轮请求轨迹</strong>
          <span className="dswb-rt-card-summary">第 {view.stepNumber} 步</span>
        </span>
        <ModeQuickSwitch mode={mode} onChange={onModeChange} />
      </div>
      <StepBreakdownList view={view} />
      {summary ? (
        <div className="dswb-rt-pop-foot">
          <span>{summary}</span>
          <span>共 {view.stepCount} 步</span>
        </div>
      ) : null}
    </div>,
    document.body,
  )
}

// ---- Per-session live controller (mounted in conversation.composer.dock) ----

export function RequestTraceController({ ctx, sessionId, useSession }) {
  const [mode, setMode] = useRequestTraceMode()
  const running = typeof useSession === 'function' ? Boolean(useSession((s) => s?.running)) : false
  const active = running && mode !== TRACE_MODES.OFF

  const anchorRef = useRef(null)
  const trackerRef = useRef(null)
  if (!trackerRef.current) trackerRef.current = new RequestTraceTracker()

  const fallbackStartRef = useRef(null)
  const mountsRef = useRef(null)
  const pillBtnRef = useRef(null)
  const hoverTimerRef = useRef(null)

  const [mounts, setMounts] = useState(null)
  const [holding, setHolding] = useState(false)
  const [clockNow, setClockNow] = useState(() => Date.now())
  const [, setTraceRev] = useState(0)
  const [expanded, setExpanded] = useState(false)
  const [popoverPinned, setPopoverPinned] = useState(false)
  const [popoverHover, setPopoverHover] = useState(false)

  // Reset per-turn UI expansion & fallback clock when starting/stopping
  useEffect(() => {
    if (active) {
      fallbackStartRef.current = Date.now()
    } else {
      fallbackStartRef.current = null
      setExpanded(false)
      setPopoverPinned(false)
      setPopoverHover(false)
      trackerRef.current.reset()
      trackerRef.current.lastRevision = -1
    }
  }, [active, sessionId])

  // Subscribe to binding.eventSource ONLY while active (idle sessions = 0 cost)
  useEffect(() => {
    if (!active || !sessionId) return undefined
    const sessions = ctx?.get?.('sessions') ?? ctx?.sessions
    const binding = sessions?.binding?.(sessionId)
    const eventSource = binding?.eventSource
    if (!eventSource || typeof eventSource.getSnapshot !== 'function') return undefined

    const tracker = trackerRef.current
    const syncWindow = () => {
      const win = eventSource.getSnapshot()
      if (tracker.acceptWindow(win)) {
        setClockNow(Date.now())
        setTraceRev((v) => v + 1)
      }
    }
    syncWindow()
    const unsubscribe = typeof eventSource.subscribe === 'function'
      ? eventSource.subscribe(syncWindow)
      : undefined
    return () => {
      try { unsubscribe?.() } catch { /* ignore */ }
    }
  }, [active, ctx, sessionId])

  const modeRef = useRef(mode)
  modeRef.current = mode

  // Keep mode attribute synced without detaching/reattaching DOM mounts (zero flicker)
  useEffect(() => {
    const runningEl = mountsRef.current?.runningEl
    if (isNodeConnected(runningEl) && runningEl.getAttribute(ATTR_MODE) !== mode) {
      runningEl.setAttribute(ATTR_MODE, mode)
    }
  }, [mode])

  // Narrow DOM attachment to THIS session's [data-chat-running] (no subtree observation!)
  useEffect(() => {
    if (!active || typeof document === 'undefined') {
      detachMountNodes(mountsRef.current)
      mountsRef.current = null
      setMounts(null)
      setHolding(false)
      return undefined
    }

    let disposed = false
    let flowObserver = null
    let runningObserver = null
    let pollRaf = 0
    let pollAttempts = 0

    const clearRunningObserver = () => {
      if (runningObserver) {
        runningObserver.disconnect()
        runningObserver = null
      }
    }

    const syncMount = () => {
      if (disposed) return false
      const scope = findConversationScope(anchorRef.current, sessionId)
      if (!scope) return false
      const runningEl = scope.querySelector('[data-chat-running]')
      if (!runningEl) {
        if (mountsRef.current) {
          detachMountNodes(mountsRef.current)
          mountsRef.current = null
          setMounts(null)
        }
        clearRunningObserver()
        // Observe direct children of chat flow only (zero subtree churn!)
        const flowEl = scope.querySelector('[data-slot="conversation.chat.flow"]') || scope.querySelector('[data-chat-flow]')
        if (flowEl && !flowObserver && typeof MutationObserver === 'function') {
          flowObserver = new MutationObserver(() => { syncMount() })
          flowObserver.observe(flowEl, { childList: true, subtree: false })
        }
        return false
      }

      const isHolding = runningEl.hasAttribute('data-holding')
      setHolding(isHolding)

      if (mountsRef.current && mountsRef.current.runningEl === runningEl && isNodeConnected(mountsRef.current.inlineEl)) {
        if (runningEl.getAttribute(ATTR_MODE) !== modeRef.current) runningEl.setAttribute(ATTR_MODE, modeRef.current)
        return true
      }

      detachMountNodes(mountsRef.current)
      const next = attachMountNodes(runningEl, modeRef.current)
      mountsRef.current = next
      setMounts(next)

      clearRunningObserver()
      if (typeof MutationObserver === 'function') {
        runningObserver = new MutationObserver(() => {
          if (!isNodeConnected(runningEl)) {
            syncMount()
            return
          }
          setHolding(runningEl.hasAttribute('data-holding'))
        })
        runningObserver.observe(runningEl, { attributes: true, attributeFilter: ['data-holding'] })

        const parent = runningEl.parentElement
        if (parent && !flowObserver) {
          flowObserver = new MutationObserver(() => {
            if (!isNodeConnected(runningEl) || !isNodeConnected(mountsRef.current?.inlineEl)) syncMount()
          })
          flowObserver.observe(parent, { childList: true, subtree: false })
        }
      }
      return Boolean(next)
    }

    const tryAttach = () => {
      if (disposed) return
      if (syncMount()) return
      pollAttempts += 1
      if (pollAttempts <= 20 && typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        pollRaf = window.requestAnimationFrame(tryAttach)
      }
    }

    tryAttach()

    return () => {
      disposed = true
      if (pollRaf && typeof window !== 'undefined') window.cancelAnimationFrame(pollRaf)
      flowObserver?.disconnect()
      clearRunningObserver()
      detachMountNodes(mountsRef.current)
      mountsRef.current = null
      setMounts(null)
    }
  }, [active, sessionId])

  // Compute current view
  const view = active && !holding
    ? trackerRef.current.buildView(clockNow, { running, fallbackStartAt: fallbackStartRef.current })
    : null

  // Adaptive throttled clock: 250ms while <10s or retry countdown, 1000ms after; paused when hidden
  const fastTick = Boolean(view && (view.phaseElapsedMs < 10_000 || view.countdownSec !== null))
  useEffect(() => {
    if (!active || holding || typeof document === 'undefined') return undefined
    let timer = null
    const intervalMs = fastTick ? 250 : 1000
    const start = () => {
      if (timer || document.hidden) return
      setClockNow(Date.now())
      timer = setInterval(() => {
        if (!document.hidden) setClockNow(Date.now())
      }, intervalMs)
    }
    const stop = () => {
      if (timer) {
        clearInterval(timer)
        timer = null
      }
    }
    const onVis = () => {
      if (document.hidden) stop()
      else start()
    }
    start()
    document.addEventListener('visibilitychange', onVis)
    return () => {
      stop()
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [active, holding, fastTick])

  // Cleanup hover timer
  useEffect(() => () => {
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current)
  }, [])

  const openHover = useCallback(() => {
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current)
    hoverTimerRef.current = setTimeout(() => setPopoverHover(true), 120)
  }, [])

  const closeHover = useCallback(() => {
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current)
    hoverTimerRef.current = setTimeout(() => setPopoverHover(false), 160)
  }, [])

  const closePopover = useCallback(() => {
    clearTimeout(hoverTimerRef.current)
    setPopoverPinned(false)
    setPopoverHover(false)
  }, [])

  const handleModeChange = useCallback((nextMode) => {
    setMode(nextMode)
    if (nextMode === TRACE_MODES.INLINE) setExpanded(false)
    else closePopover()
  }, [setMode, closePopover])

  const popoverOpen = mode === TRACE_MODES.INLINE && (popoverPinned || popoverHover)
  const canPortal = typeof createPortal === 'function'

  const inlineMeta = useMemo(() => {
    if (!view || mode !== TRACE_MODES.INLINE) return ''
    const parts = [`第 ${view.stepNumber} 步`]
    if (view.phase === TRACE_PHASE.RETRYING && view.meta?.reason) {
      parts.push(view.meta.reason)
    } else if (view.phase === TRACE_PHASE.TOOL_RUNNING && view.meta?.totalCount > 1) {
      parts.push(`${view.meta.doneCount}/${view.meta.totalCount}`)
    } else if (view.lastSettledTtftMs !== null && view.phase !== TRACE_PHASE.TTFT) {
      parts.push(`首字 ${formatPhaseDuration(view.lastSettledTtftMs)}`)
    }
    return parts.join(' · ')
  }, [view, mode])

  return (
    <>
      <span ref={anchorRef} hidden aria-hidden="true" data-dswb-rt-anchor={sessionId} />
      {canPortal && mounts && view && mode === TRACE_MODES.BAR && createPortal(
        <>
          <span className="dswb-rt-pill" data-tone={view.tone}>
            <PhasePillContent view={view} paused={false} />
          </span>
          <button
            type="button"
            className="dswb-rt-toggle"
            aria-expanded={expanded}
            aria-label={expanded ? '收起请求轨迹明细' : '展开请求轨迹明细'}
            onClick={() => setExpanded((v) => !v)}
          >
            <span>第 {view.stepNumber} 步</span>
            <ChevronDownIcon />
          </button>
        </>,
        mounts.inlineEl,
      )}
      {canPortal && mounts && view && mode === TRACE_MODES.BAR && createPortal(
        <SchemeABelow
          view={view}
          expanded={expanded}
          mode={mode}
          onModeChange={handleModeChange}
        />,
        mounts.belowEl,
      )}
      {canPortal && mounts && view && mode === TRACE_MODES.INLINE && createPortal(
        <>
          <span className="dswb-rt-vsep" aria-hidden="true" />
          <button
            ref={pillBtnRef}
            type="button"
            className="dswb-rt-pill dswb-rt-pill--btn"
            data-tone={view.tone}
            aria-haspopup="dialog"
            aria-expanded={popoverOpen}
            title="悬停或点击查看本轮请求轨迹"
            onMouseEnter={openHover}
            onMouseLeave={closeHover}
            onClick={() => setPopoverPinned((v) => !v)}
          >
            <PhasePillContent view={view} paused={false} />
          </button>
          {inlineMeta ? <span className="dswb-rt-meta">{inlineMeta}</span> : null}
          {popoverOpen && (
            <SchemeBPopover
              anchorEl={pillBtnRef.current}
              view={view}
              mode={mode}
              onModeChange={handleModeChange}
              onMouseEnter={() => {
                if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current)
                setPopoverHover(true)
              }}
              onMouseLeave={closeHover}
              onClose={closePopover}
            />
          )}
        </>,
        mounts.inlineEl,
      )}
    </>
  )
}

// ---- Native DSH General -> Display Settings Row -----------------------------

export function RequestTraceSettingsRow() {
  const [mode, setMode] = useRequestTraceMode()
  return (
    <div className="dswb-rt-set-row" data-dswb-rt-settings="">
      <div className="dswb-rt-set-text">
        <div className="dswb-rt-set-title">请求轨迹状态</div>
        <div className="dswb-rt-set-desc">
          在「深度求索中」实时展示首字延迟、思考、工具返回与生成输出等阶段轨迹（主会话与侧聊通用）
        </div>
      </div>
      <div className="dswb-rt-set-seg" role="radiogroup" aria-label="请求轨迹状态展示风格">
        {[
          { id: TRACE_MODES.BAR, label: '双层轨迹' },
          { id: TRACE_MODES.INLINE, label: '极简同行' },
          { id: TRACE_MODES.OFF, label: '关闭' },
        ].map((opt) => (
          <button
            key={opt.id}
            type="button"
            role="radio"
            className="dswb-rt-set-btn"
            aria-checked={mode === opt.id}
            onClick={() => setMode(opt.id)}
          >
            {opt.label}
          </button>
        ))}
      </div>
    </div>
  )
}

// ---- Plugin registration ----------------------------------------------------

export const inject = ['slots']

export function apply(ctx) {
  if (!ctx?.slots?.inject || !ctx?.slots?.register) return

  ctx.effect(() => {
    if (typeof document === 'undefined') return undefined
    let tag = document.getElementById(STYLE_ID)
    if (!tag) {
      tag = document.createElement('style')
      tag.id = STYLE_ID
      tag.textContent = REQUEST_TRACE_CSS
      document.head.appendChild(tag)
    }
    return () => {
      try { document.getElementById(STYLE_ID)?.remove() } catch { /* ignore */ }
      cleanupAllDomArtifacts(document)
    }
  }, 'dswb: request-trace styles')

  ctx.effect(
    () => ctx.slots.inject(DOCK_SLOT, () =>
      ctx.slots.register(
        {
          name: DOCK_SLOT,
          id: 'dswb-request-trace',
          order: 98,
        },
        (props) => <RequestTraceController key={props.sessionId} ctx={ctx} {...props} />,
      ),
    ),
    'dswb: request-trace controller',
  )

  // Optional native Settings -> General -> Display row (available in DSH 0.3.x+)
  ctx.effect(
    () => ctx.slots.inject(SETTINGS_DISPLAY_SLOT, () =>
      ctx.slots.register(
        {
          name: SETTINGS_DISPLAY_SLOT,
          id: 'dswb-request-trace-mode',
          order: 85,
        },
        RequestTraceSettingsRow,
      ),
    ),
    'dswb: request-trace settings row',
  )
}
