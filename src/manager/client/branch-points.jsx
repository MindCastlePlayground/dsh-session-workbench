/**
 * Source-conversation fork branch disclosures (official conversation slots +
 * strictly scoped active-conversation DOM sync).
 *
 * Design invariants:
 * - Bounded cache for the active conversation only (single slot, cleared on
 *   session change / unload).
 * - Never guesses an anchor and never indexes rendered DOM by raw recordIndex.
 * - Prefers official `conversation.chat.assistant-actions` when available; falls
 *   back to exact `[data-chat-node-key]` turn-tail anchors scoped inside the
 *   active conversation scrollport, deduplicating by `branchPointKey`.
 * - Any `unanchored` child or currently unloaded / unconfirmed point stays in
 *   the explicit session-level disclosure in `conversation.session.header.utilities`.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  branchPointKey,
  matchPointToActionSlot,
  partitionBranchPoints,
  pathTail,
  resolveBranchPointAnchor,
  sameWorkspacePath,
  shortId,
} from './logic.js'

const BRANCH_POINTS_CSS = `
.dsm-bp-hdr{position:relative;display:inline-flex;align-items:center;flex:none}
.dsm-bp-hdr-btn,.dsm-bp-icon-btn,.dsm-bp-group-link,.dsm-bp-child,.dsm-bp-pill{appearance:none;box-sizing:border-box;font:inherit;border:0;background:transparent;cursor:pointer;transition:background-color .14s ease,color .14s ease,box-shadow .14s ease}
.dsm-bp-hdr-btn,.dsm-bp-icon-btn,.dsm-bp-group-link,.dsm-bp-pill{display:inline-flex;align-items:center;justify-content:center;gap:4px;line-height:1}
.dsm-bp-hdr-btn:focus-visible,.dsm-bp-icon-btn:focus-visible,.dsm-bp-group-link:focus-visible,.dsm-bp-child:focus-visible,.dsm-bp-pill:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4f6ef7));outline-offset:1px}
.dsm-bp-hdr-btn{height:28px;padding:0 10px;border-radius:var(--dsw-radius-sm,8px);box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3);color:var(--dsw-alias-label-primary);font-size:12px;font-weight:500;line-height:18px;white-space:nowrap;font-variant-numeric:tabular-nums}
.dsm-bp-hdr-btn svg:first-child{color:var(--dsw-alias-state-success-primary,#2f8f4e)}
@media (hover:hover){.dsm-bp-hdr-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}
.dsm-bp-hdr-btn:active:not(:disabled),.dsm-bp-hdr-btn[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover))}
.dsm-bp-hdr-dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-warn-primary,#EAB308);flex:none}
.dsm-bp-pop{position:fixed;z-index:1200;width:min(360px,calc(100vw - 24px));max-height:min(420px,calc(100vh - 80px));overflow-y:auto;scrollbar-width:thin;padding:10px;border:0;border-radius:var(--dsw-radius-lg,12px);background:var(--dsw-menu-surface-fill,var(--dsw-alias-bg-layer-2));backdrop-filter:var(--dsw-menu-backdrop-filter,blur(24px) saturate(140%));--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent,var(--dsw-elevation-panel,0 8px 24px #0002));color:var(--dsw-alias-label-primary);display:flex;flex-direction:column;gap:10px;box-sizing:border-box;animation:dsm-bp-in .15s cubic-bezier(.16,1,.3,1)}
@keyframes dsm-bp-in{from{opacity:0;transform:translateY(-4px)}}
.dsm-bp-pop-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding-bottom:6px;border-bottom:.5px solid var(--dsw-alias-border-l1)}
.dsm-bp-pop-title{font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-primary);margin:0;display:inline-flex;align-items:center;gap:6px}
.dsm-bp-pop-acts{display:inline-flex;align-items:center;gap:4px}
.dsm-bp-icon-btn{width:28px;height:28px;padding:0;border-radius:var(--dsw-radius-sm,8px);color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));font-size:16px}
@media (hover:hover){.dsm-bp-icon-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}
.dsm-bp-icon-btn:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover))}
.dsm-bp-icon-btn:disabled{opacity:.4;cursor:not-allowed}
.dsm-bp-sec{display:flex;flex-direction:column;gap:5px}
.dsm-bp-sec-head{display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:11px;font-weight:600;color:var(--dsw-alias-label-secondary)}
.dsm-bp-sec-note{font-size:11px;line-height:1.45;color:var(--dsw-alias-label-tertiary);margin:0}
.dsm-bp-unloc-tag{display:inline-flex;align-items:center;gap:4px;padding:1px 7px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#EAB308) 14%,transparent);color:var(--dsw-alias-label-primary);border:.5px solid color-mix(in srgb,var(--dsw-alias-state-warn-primary,#EAB308) 45%,transparent);font-size:10.5px;font-weight:500}
.dsm-bp-group{display:flex;flex-direction:column;gap:4px;padding:7px 8px;border:.5px solid var(--dsw-alias-border-l2);border-radius:9px;background:var(--dsw-alias-bg-layer-1)}
.dsm-bp-group--warn{border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#EAB308) 42%,var(--dsw-alias-border-l2));background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#EAB308) 5%,var(--dsw-alias-bg-layer-1))}
.dsm-bp-group-head{display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:11px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.dsm-bp-group-link{height:22px;padding:0 8px;border-radius:var(--dsw-radius-xs,6px);box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3);color:var(--dsw-alias-label-secondary);font-size:11px;font-weight:500}
@media (hover:hover){.dsm-bp-group-link:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}
.dsm-bp-group-link:active{background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover))}
.dsm-bp-list{display:flex;flex-direction:column;gap:2px}
.dsm-bp-child{display:flex;align-items:center;gap:7px;width:100%;min-height:32px;padding:6px 8px;border-radius:var(--dsw-radius-sm,8px);color:var(--dsw-alias-label-primary);font-size:12px;text-align:left}
@media (hover:hover){.dsm-bp-child:hover{background:var(--dsw-alias-interactive-bg-hover)}}
.dsm-bp-child:active{background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover))}
.dsm-bp-child:focus-visible{outline-offset:-1px}
.dsm-bp-child-ico{flex:none;color:var(--dsw-alias-state-success-primary,#2f8f4e);display:inline-flex}
.dsm-bp-child-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}
.dsm-bp-child-rel{flex:none;padding:1px 6px;border-radius:999px;border:.5px solid color-mix(in srgb,var(--dsw-alias-state-business-primary,#4f6ef7) 35%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4f6ef7) 10%,transparent);color:var(--dsw-alias-state-business-primary,#4f6ef7);font-size:10px;font-weight:500}
.dsm-bp-child-ws{flex:none;max-width:110px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:1px 6px;border-radius:999px;border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-tertiary);font-size:10.5px}
.dsm-bp-child-go{flex:none;color:var(--dsw-alias-label-tertiary);font-size:11px}
@media (hover:hover){.dsm-bp-child:hover .dsm-bp-child-go{color:var(--dsw-alias-state-success-primary,#2f8f4e)}}
.dsm-bp-slot{position:relative;display:inline-flex;align-items:center}
.dsm-bp-inline{display:flex;flex-direction:column;align-items:flex-start;gap:6px;margin:8px 0 2px;padding-top:6px;border-top:.5px dashed color-mix(in srgb,var(--dsw-alias-state-success-primary,#2f8f4e) 28%,var(--dsw-alias-border-l1))}
.dsm-bp-pill{height:calc(28px + var(--dsh-content-font-delta,0px));padding:0 9px;border-radius:var(--dsw-radius-sm,8px);box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3);color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:500;line-height:18px;white-space:nowrap;font-variant-numeric:tabular-nums}
.dsm-bp-pill.dsm-bp-side svg:first-child,.dsm-bp-side + .dsm-bp-pop .dsm-bp-child-ico,.dsm-bp-side + .dsm-bp-tray .dsm-bp-child-ico{color:var(--dsw-alias-label-link,#4785dc)}
.dsm-bp-inline:has(> .dsm-bp-pill:only-child){display:inline-flex;margin-inline-end:6px}
@media (max-width:480px){.dsm-bp-pill{padding-inline:6px;gap:3px}.dsm-bp-pill .dsm-bp-caret{display:none}}
.dsm-bp-pill svg:first-child{color:var(--dsw-alias-state-success-primary,#2f8f4e)}
@media (hover:hover){.dsm-bp-pill:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}
.dsm-bp-pill:active,.dsm-bp-pill[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-label-primary)}
.dsm-bp-caret{transition:transform .14s ease;flex:none}
.dsm-bp-pill[aria-expanded="true"] .dsm-bp-caret{transform:rotate(90deg)}
.dsm-bp-tray{display:flex;flex-direction:column;gap:3px;width:min(420px,100%);padding:6px;border:0;box-shadow:var(--dsw-elevation-panel,0 4px 16px rgba(0,0,0,.08)),inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md,10px);background:var(--dsw-alias-bg-layer-1);box-sizing:border-box}
.dsm-bp-tray-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:1px 4px 4px;font-size:11px;color:var(--dsw-alias-label-secondary);border-bottom:.5px solid var(--dsw-alias-border-l1)}
.dsm-bp-flash{outline:2px solid var(--dsw-alias-state-success-primary,#2f8f4e);outline-offset:2px;border-radius:10px;transition:outline-color .5s ease}
.dsm-bp-err{font-size:11.5px;color:var(--dsw-alias-state-error-primary);padding:4px 2px}
[data-turn-tail]:has(.dsm-bp-side){flex-wrap:wrap;height:auto;row-gap:4px}
[data-turn-tail] > :has(.dsm-bp-side){flex-wrap:wrap;min-width:0;height:auto;row-gap:4px}
[data-turn-tail][data-actions-reveal="hover"] > :has(.dsm-bp-pill){opacity:1 !important}
@media (prefers-reduced-motion:reduce){.dsm-bp-pop{animation:none}.dsm-bp-hdr-btn,.dsm-bp-icon-btn,.dsm-bp-group-link,.dsm-bp-pill,.dsm-bp-caret,.dsm-bp-child,.dsm-bp-flash{transition:none}}
`

const SIDE_SVG_STR = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3 12V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H7l-4 3zM6 6h6M6 9h4" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round"/></svg>'
function SideIcon({ size = 13 }) {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3 12V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H7l-4 3zM6 6h6M6 9h4" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" strokeLinecap="round" /></svg>
}

const FORK_SVG_STR = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="5" cy="3.5" r="1.6" stroke="currentColor" stroke-width="1.4"/><circle cx="5" cy="12.5" r="1.6" stroke="currentColor" stroke-width="1.4"/><circle cx="11.5" cy="7.5" r="1.6" stroke="currentColor" stroke-width="1.4"/><path d="M5 5.1v5.8M5 8.5c0-1.6 1.5-2.6 4.9-1.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>'
const CARET_SVG_STR = '<svg class="dsm-bp-caret" width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M6 4l4 4-4 4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>'

function ForkIcon({ size = 13 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <circle cx="5" cy="3.5" r="1.6" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="5" cy="12.5" r="1.6" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="11.5" cy="7.5" r="1.6" stroke="currentColor" strokeWidth="1.4" />
      <path d="M5 5.1v5.8M5 8.5c0-1.6 1.5-2.6 4.9-1.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  )
}

function CaretIcon({ open }) {
  return (
    <svg
      className="dsm-bp-caret"
      width="11"
      height="11"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      focusable="false"
      style={open ? { transform: 'rotate(90deg)' } : undefined}
    >
      <path d="M6 4l4 4-4 4" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function RefreshIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M13 8a5 5 0 1 1-1.4-3.5M13 3.2v2.4h-2.4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function escapeAttr(val) {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(String(val))
  return String(val).replace(/["\\]/g, '\\$&')
}

function findMainChatRow(nodeKey) {
  if (typeof document === 'undefined' || !nodeKey) return null
  try {
    const rows = document.querySelectorAll(`[data-chat-node-key="${escapeAttr(nodeKey)}"]`)
    for (const row of rows) {
      if (row.closest('[data-sidebar-right-tab]')) continue
      return row
    }
    return null
  } catch (e) {
    return null
  }
}

function findConversationScope(order) {
  if (typeof document === 'undefined') return null
  try {
    const direct = document.querySelector('[data-conversation-scroll]')
    if (direct) return direct
    if (Array.isArray(order) && order.length) {
      for (let i = order.length - 1; i >= 0; i--) {
        const row = findMainChatRow(order[i])
        if (row) {
          return row.closest('[data-conversation-scroll]') || row.parentElement || null
        }
      }
    }
  } catch (e) { /* ignore */ }
  return null
}

function pointHeadingLabel(point) {
  if (!point || typeof point !== 'object') return '分支点'
  if (Number.isSafeInteger(point.turn)) return `第 ${point.turn} 轮处`
  if (Number.isSafeInteger(point.atSeq)) return `事件 #${point.atSeq} 处`
  if (Number.isSafeInteger(point.recordIndex)) return `记录 #${point.recordIndex} 处`
  return '此处分支'
}

export function installBranchPointsIntegration(ctx, {
  openSideTarget,
  landTreeTurn,
  postJSON,
  openSessionById,
  notify,
  subscribeLineageChange,
  getAuthoritativeTitle,
  getSessionCwd,
}) {
  // Single-entry bounded cache: holds ONLY the currently active conversation.
  const store = {
    sessionId: null,
    status: 'idle',
    points: [],
    unanchored: [],
    sidePoints: [],
    sideUnanchored: [],
    error: null,
    reqSeq: 0,
    controller: null,
    pendingRefresh: false,
    slotKeys: new Set(),
    slotKeyCounts: new Map(),
    pendingJump: null,
    listeners: new Set(),
  }

  const emit = () => {
    for (const fn of store.listeners) {
      try { fn() } catch (e) { /* listener error isolated */ }
    }
  }

  const subscribe = (fn) => {
    store.listeners.add(fn)
    return () => store.listeners.delete(fn)
  }

  const removeAllDomAnchors = () => {
    if (typeof document === 'undefined') return
    try {
      document.querySelectorAll('[data-dsm-branch-anchor]').forEach((el) => el.remove())
    } catch (e) { /* best-effort */ }
  }

  const clearStoreFor = (sid) => {
    if (sid != null && store.sessionId !== String(sid)) return
    if (store.controller) {
      try { store.controller.abort() } catch (e) {}
      store.controller = null
    }
    store.reqSeq += 1
    store.sessionId = null
    store.status = 'idle'
    store.points = []
    store.unanchored = []
    store.sidePoints = []
    store.sideUnanchored = []
    store.error = null
    store.pendingRefresh = false
    store.slotKeys.clear()
    store.slotKeyCounts.clear()
    if (sid == null) store.pendingJump = null
    removeAllDomAnchors()
    emit()
  }

  const fetchBranchPoints = async (sid, { force = false } = {}) => {
    const id = sid ? String(sid) : ''
    if (!id) return
    if (!force && store.sessionId === id && store.status === 'loading') {
      store.pendingRefresh = true
      return
    }
    if (store.controller) {
      try { store.controller.abort() } catch (e) {}
      store.controller = null
    }
    const isSwitch = store.sessionId !== id
    const reqId = ++store.reqSeq
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    store.controller = controller
    store.sessionId = id
    store.status = 'loading'
    store.error = null
    store.pendingRefresh = false
    if (isSwitch) {
      store.points = []
      store.unanchored = []
      store.sidePoints = []
      store.sideUnanchored = []
      store.slotKeys.clear()
      store.slotKeyCounts.clear()
      removeAllDomAnchors()
    }
    emit()
    try {
      const res = await fetch('/archived-sessions/branch-points', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ sessionId: id }),
        signal: controller ? controller.signal : undefined,
      })
      const data = await res.json().catch(() => null)
      if (reqId !== store.reqSeq || store.sessionId !== id) return
      if (!res.ok || !data) {
        throw new Error((data && (data.error || data.message)) || `HTTP ${res.status}`)
      }
      store.points = Array.isArray(data.points) ? data.points : []
      store.unanchored = Array.isArray(data.unanchored) ? data.unanchored : []
      store.sidePoints = Array.isArray(data.sidePoints) ? data.sidePoints : []
      store.sideUnanchored = Array.isArray(data.sideUnanchored) ? data.sideUnanchored : []
      store.status = 'ready'
      store.error = null
      store.controller = null
      emit()
    } catch (e) {
      if ((controller && controller.signal.aborted) || reqId !== store.reqSeq || store.sessionId !== id) return
      store.status = 'error'
      store.error = String((e && e.message) || e)
      store.controller = null
      emit()
    } finally {
      if (store.pendingRefresh && reqId === store.reqSeq && store.sessionId === id && store.status !== 'loading') {
        store.pendingRefresh = false
        fetchBranchPoints(id, { force: false })
      }
    }
  }

  const registerSlotKey = (sid, key) => {
    if (!key || store.sessionId !== String(sid)) return () => {}
    const sidStr = String(sid)
    const nextCount = (store.slotKeyCounts.get(key) || 0) + 1
    store.slotKeyCounts.set(key, nextCount)
    if (nextCount === 1) {
      store.slotKeys.add(key)
      emit()
    }
    let released = false
    return () => {
      if (released) return
      released = true
      if (store.sessionId !== sidStr) return
      const cur = store.slotKeyCounts.get(key) || 0
      if (cur <= 1) {
        store.slotKeyCounts.delete(key)
        if (store.slotKeys.delete(key)) emit()
      } else {
        store.slotKeyCounts.set(key, cur - 1)
      }
    }
  }

  const childTitle = child => {
    if (!child) return ''
    const auth = typeof getAuthoritativeTitle === 'function' ? getAuthoritativeTitle(String(child.id)) : null
    return String(child.title || auth || '').trim() || shortId(child.id) || String(child.id)
  }

  const labelForChild = (child, siblings) => {
    const title = childTitle(child)
    if (child?.origin === 'side' && siblings?.some(other => other.id !== child.id && childTitle(other) === title)) {
      return title + ' · ' + shortId(child.id)
    }
    return title
  }

  const crossProjectLabel = (child, sourceCwd) => {
    if (!child || !child.cwd) return ''
    if (sourceCwd && sameWorkspacePath(child.cwd, sourceCwd)) return ''
    return pathTail(child.cwd) || child.cwd
  }

  const relationLabel = (child) => {
    if (!child || typeof child !== 'object') return ''
    if (child.relation === 'parent') return '源会话'
    if (child.relation === 'source') return '源'
    return ''
  }

  const loadThroughSeq = (sessionId, seq) => {
    if (!Number.isSafeInteger(seq)) return false
    try {
      const sessions = ctx.get('sessions')
      const binding = sessions && typeof sessions.binding === 'function' ? sessions.binding(sessionId) : null
      const session = binding && binding.session
      if (session && typeof session.loadThrough === 'function') {
        const pending = session.loadThrough(seq)
        if (pending && typeof pending.catch === 'function') pending.catch(() => {})
        return true
      }
    } catch (e) { /* best-effort */ }
    return false
  }

  const handleOpenChild = async (child, parentSessionId, point = null) => {
    if (!child || !child.id) return
    const targetId = String(child.id)
    if (child.origin === 'side') {
      store.pendingJump = null
      const target = point?.treeTurn ? { ...point, kind: 'side-turn', words: [], seq: point.atSeq } : null
      if (!openSideTarget?.(ctx, targetId, child, target, labelForChild(child))) {
        notify?.('无法打开侧聊，请在「会话管理 → 侧聊」中查看归档状态', 'err')
      }
      return
    }
    const hasAnchor = Boolean(
      point && (
        Number.isSafeInteger(point.atSeq) ||
        Number.isSafeInteger(point.turn) ||
        (typeof point.messageId === 'string' && point.messageId)
      ),
    )
    if (hasAnchor) {
      store.pendingJump = {
        sessionId: targetId,
        atSeq: Number.isSafeInteger(point.atSeq) ? point.atSeq : null,
        recordIndex: Number.isSafeInteger(point.recordIndex) ? point.recordIndex : null,
        turn: Number.isSafeInteger(point.turn) ? point.turn : null,
        messageId: typeof point.messageId === 'string' && point.messageId ? point.messageId : null,
        treeTurn: point.treeTurn === true,
        opening: point.treeTurn === true,
        requestedAt: Date.now(),
        loadRequested: false,
      }
      emit()
    } else {
      store.pendingJump = null
    }

    const request = store.pendingJump
    let currentActiveId = store.sessionId
    if (!currentActiveId) {
      try {
        const ui = ctx.get?.('uiWorkspace')
        const snap = ui?.selection?.getSnapshot?.()
        if (snap?.sessionId != null) currentActiveId = String(snap.sessionId)
      } catch { /* ignore */ }
    }
    const isAlreadyCurrent = Boolean(currentActiveId && currentActiveId === targetId)
    let opened = isAlreadyCurrent
    if (!opened) {
      try {
        const res = await openSessionById(targetId, parentSessionId)
        if (res === 'ok') opened = true
      } catch (e) { /* fall through to uiWorkspace fallback */ }
    }
    if (request && store.pendingJump !== request) return
    if (!opened) {
      try {
        const ui = ctx.get('uiWorkspace')
        if (ui && typeof ui.openSession === 'function') {
          ui.openSession(targetId)
          opened = true
        }
      } catch (e) { /* fall through */ }
    }
    if (!opened) {
      if (store.pendingJump && store.pendingJump.sessionId === targetId) store.pendingJump = null
      if (typeof notify === 'function') {
        notify(`无法打开分支「${labelForChild(child)}」，请在左侧会话列表中手动切换`, 'err')
      }
      return
    }
    if (hasAnchor && Number.isSafeInteger(point.atSeq)) {
      if (loadThroughSeq(targetId, point.atSeq) && store.pendingJump && store.pendingJump.sessionId === targetId) {
        store.pendingJump.loadRequested = true
      }
    }
    // DSH restores the previous scroll position while opening the chat.
    // Wait for the session switch before landing on the requested turn.
    if (request?.opening && store.pendingJump === request) {
      store.pendingJump = { ...request, opening: false }
      emit()
    }
  }

  const scrollToAnchoredNode = (nodeKey) => {
    const row = findMainChatRow(nodeKey)
    if (!row) return false
    try {
      const reduced = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches
      row.scrollIntoView({ block: 'center', behavior: reduced ? 'auto' : 'smooth' })
      row.classList.add('dsm-bp-flash')
      setTimeout(() => row.classList.remove('dsm-bp-flash'), 1200)
      return true
    } catch (e) {
      return false
    }
  }

  // ---- Official slot 1: conversation.chat.assistant-actions ----------------
  function AssistantActionsBranchSeat(props) {
    const sid = props && props.sessionId != null ? String(props.sessionId) : store.sessionId
    const [, setTick] = useState(0)
    const [open, setOpen] = useState(false)
    const [popStyle, setPopStyle] = useState(null)
    const wrapRef = useRef(null)
    const popRef = useRef(null)
    const btnRef = useRef(null)

    useEffect(() => subscribe(() => setTick((n) => n + 1)), [])

    const { side, aggregate } = props || {}
    const points = side ? store.sidePoints : store.points
    const matchedPoint = useMemo(() => {
      if (!sid || store.sessionId !== sid) return null
      if (aggregate) {
        const children = points.flatMap(point => point.children.map(child => ({ ...child, sourceTurn: point.turn })))
        return { children: children.concat(store.sideUnanchored) }
      }
      return points.length ? matchPointToActionSlot(points, props) : null
    }, [sid, points, props, aggregate, store.sideUnanchored])

    const pointKey = matchedPoint && !aggregate ? (side ? 'side:' : '') + branchPointKey(matchedPoint) : ''

    useEffect(() => {
      if (!sid || !pointKey) return undefined
      return registerSlotKey(sid, pointKey)
    }, [sid, pointKey])

    const hasVisiblePoint = Boolean(matchedPoint && Array.isArray(matchedPoint.children) && matchedPoint.children.length > 0)

    useEffect(() => {
      if (!hasVisiblePoint && open) setOpen(false)
    }, [hasVisiblePoint, open])

    useEffect(() => {
      if (!open || !hasVisiblePoint) return undefined
      const place = () => {
        const btn = btnRef.current
        if (!btn) return
        const r = btn.getBoundingClientRect()
        const width = Math.min(340, window.innerWidth - 24)
        const left = Math.max(12, Math.min(r.left, window.innerWidth - width - 12))
        const spaceBelow = window.innerHeight - r.bottom - 12
        const top = spaceBelow >= 140 ? r.bottom + 6 : Math.max(12, r.top - Math.min(260, r.top - 12))
        setPopStyle({ top: `${Math.round(top)}px`, left: `${Math.round(left)}px`, width: `${Math.round(width)}px` })
      }
      place()
      const onDown = (e) => {
        if (wrapRef.current && wrapRef.current.contains(e.target)) return
        if (popRef.current && popRef.current.contains(e.target)) return
        setOpen(false)
      }
      const onKey = (e) => {
        if (e.key === 'Escape') {
          e.stopPropagation()
          setOpen(false)
          if (btnRef.current) btnRef.current.focus()
        }
      }
      document.addEventListener('mousedown', onDown)
      document.addEventListener('keydown', onKey)
      window.addEventListener('resize', place)
      window.addEventListener('scroll', place, true)
      return () => {
        document.removeEventListener('mousedown', onDown)
        document.removeEventListener('keydown', onKey)
        window.removeEventListener('resize', place)
        window.removeEventListener('scroll', place, true)
      }
    }, [open, hasVisiblePoint])

    if (!hasVisiblePoint) return null
    const sourceCwd = typeof getSessionCwd === 'function' ? getSessionCwd(sid) : null
    const count = matchedPoint.children.length
    const kind = side ? '侧聊' : '分支'
    const heading = aggregate ? '当前会话' : side && Number.isSafeInteger(matchedPoint.turn) ? `第 ${matchedPoint.turn} 轮` : pointHeadingLabel(matchedPoint)
    const Icon = side ? SideIcon : ForkIcon
    const trayId = `dsm-bp-slot-${aggregate ? "all-sides" : pointKey.replace(/[^a-zA-Z0-9_-]/g, '_')}`

    return (
      <span ref={wrapRef} className="dsm-bp-slot">
        <button
          ref={btnRef}
          type="button"
          className={side ? 'dsm-bp-pill dsm-bp-side' : 'dsm-bp-pill'}
          aria-expanded={open}
          aria-controls={trayId}
          aria-label={side ? `${heading}的 ${count} 个侧聊` : `${heading}创建了 ${count} 个分支会话`}
          title={`${heading}的 ${count} 个${kind}`}
          onClick={(e) => {
            e.stopPropagation()
            setOpen((v) => !v)
          }}
        >
          <Icon size={12} />
          <span>{count} {kind}</span>
          <CaretIcon open={open} />
        </button>
        {open && (
          <div
            ref={popRef}
            id={trayId}
            className="dsm-bp-pop"
            role="region"
            aria-label={`${heading}的${kind}会话`}
            style={popStyle || undefined}
          >
            <div className="dsm-bp-tray-head">
              <span>{heading} · {count} 个{kind}</span>
            </div>
            <div className="dsm-bp-list">
              {matchedPoint.children.map((child) => {
                const ws = crossProjectLabel(child, sourceCwd)
                const rel = aggregate && child.sourceTurn ? `第 ${child.sourceTurn} 轮` : relationLabel(child)
                const title = labelForChild(child, matchedPoint.children)
                return (
                  <button
                    key={String(child.id)}
                    type="button"
                    className="dsm-bp-child"
                    title={child.cwd ? `${title} · ${child.cwd}` : title}
                    onClick={() => {
                      setOpen(false)
                      handleOpenChild(child, sid, matchedPoint)
                    }}
                  >
                    <span className="dsm-bp-child-ico"><Icon size={12} /></span>
                    <span className="dsm-bp-child-title">{title}</span>
                    {rel && <span className="dsm-bp-child-rel">{rel}</span>}
                    {ws && <span className="dsm-bp-child-ws" title={child.cwd}>{ws}</span>}
                    <span className="dsm-bp-child-go" aria-hidden="true">↗</span>
                  </button>
                )
              })}
            </div>
          </div>
        )}
      </span>
    )
  }

  // ---- Official slot 2: conversation.session.header.utilities --------------
  function BranchPointsHeaderSeat(props) {
    const sid = props && props.sessionId != null ? String(props.sessionId) : ''
    // A cold branch scan can open the same two logs that the host is
    // restoring. Wait for the initial history and its side list to arrive.
    const opening = props.useSession?.(s => s?.openState === 'cold' || s?.openState === 'loading')
    const useChat = props && typeof props.useChat === 'function' ? props.useChat : null
    const order = useChat ? useChat((s) => (s ? s.order : null)) : null
    const nodes = useChat ? useChat((s) => (s ? s.nodes : null)) : null

    const [, setTick] = useState(0)
    const [open, setOpen] = useState(false)
    const [popStyle, setPopStyle] = useState(null)
    const btnRef = useRef(null)
    const popRef = useRef(null)
    const openInlineKeysRef = useRef(new Set())

    useEffect(() => subscribe(() => setTick((n) => n + 1)), [])

    // Fetch for active conversation and clean up completely on switch/unload.
    useEffect(() => {
      if (!sid || opening) return undefined
      openInlineKeysRef.current.clear()
      setOpen(false)
      fetchBranchPoints(sid, { force: true })
      return () => {
        openInlineKeysRef.current.clear()
        clearStoreFor(sid)
      }
    }, [sid, opening])

    // Refresh when new native forks appear (via lineage updates or host session events).
    useEffect(() => {
      if (!sid || opening) return undefined
      let timer = null
      const scheduleRefresh = () => {
        if (timer) clearTimeout(timer)
        timer = setTimeout(() => {
          timer = null
          fetchBranchPoints(sid, { force: false })
        }, 250)
      }
      const unsubs = []
      if (typeof subscribeLineageChange === 'function') {
        unsubs.push(subscribeLineageChange(sid, scheduleRefresh))
      }
      try {
        if (typeof ctx.on === 'function') {
          const off = ctx.on('session/created', (session) => {
            if (session && session.header && (session.header.parentSession || session.header.isSeeded) && session.header.origin !== 'subagent') {
              scheduleRefresh()
            }
          })
          if (typeof off === 'function') unsubs.push(off)
        }
      } catch (e) { /* event hook optional */ }
      try {
        const sessionsSvc = ctx.get('sessions')
        if (sessionsSvc && sessionsSvc.list && typeof sessionsSvc.list.subscribe === 'function') {
          const signature = () => {
            const snap = sessionsSvc.list.getSnapshot?.()
            const ids = snap?.projectionsBySession?.[sid]?.values?.sideConversations ?? []
            const rows = snap?.byId
            if (!rows) return String(snap?.items?.length ?? -1)
            return JSON.stringify([Object.keys(rows).length, ids.map(id => [id, rows[id]?.title, rows[id]?.running])])
          }
          let previous = signature()
          const off = sessionsSvc.list.subscribe(() => {
            const next = signature()
            if (next !== previous) scheduleRefresh()
            previous = next
          })
          if (typeof off === 'function') unsubs.push(off)
        }
      } catch (e) { /* subscription optional */ }
      const onVis = () => {
        if (typeof document !== 'undefined' && !document.hidden) scheduleRefresh()
      }
      if (typeof document !== 'undefined' && document.addEventListener) {
        document.addEventListener('visibilitychange', onVis)
        unsubs.push(() => document.removeEventListener('visibilitychange', onVis))
      }
      return () => {
        if (timer) clearTimeout(timer)
        for (const fn of unsubs) {
          try { fn() } catch (e) {}
        }
      }
    }, [sid, opening])

    // Complete pending cross-session jump to the exact shared branch message.
    useEffect(() => {
      const pending = store.pendingJump
      if (!sid || !pending || pending.opening || pending.sessionId !== sid) return undefined
      if (Date.now() - pending.requestedAt > 15000) {
        if (store.pendingJump === pending) store.pendingJump = null
        return undefined
      }

      let cancelled = false
      let rafId = 0
      let retryTimer = null
      let attempts = 0
      const giveUp = () => {
        if (store.pendingJump !== pending) return
        store.pendingJump = null
        if (pending.treeTurn) notify?.(`未能定位到第 ${pending.turn} 轮，请检查该轮记录是否可见`, 'err')
      }
      const timeout = setTimeout(giveUp, 15000 - (Date.now() - pending.requestedAt))

      const tryScroll = (nodeKey) => {
        if (cancelled || store.pendingJump !== pending) return
        if (pending.treeTurn ? landTreeTurn(sid, nodeKey) : scrollToAnchoredNode(nodeKey)) {
          if (store.pendingJump === pending) store.pendingJump = null
          return
        }
        attempts += 1
        if (attempts < 120 && typeof requestAnimationFrame === 'function') {
          rafId = requestAnimationFrame(() => tryScroll(nodeKey))
        } else giveUp()
      }

      const resolved = resolveBranchPointAnchor(pending, order, nodes)
      if (resolved && resolved.nodeKey) {
        if (pending.treeTurn && typeof requestAnimationFrame === 'function') {
          rafId = requestAnimationFrame(() => tryScroll(resolved.nodeKey))
        } else tryScroll(resolved.nodeKey)
      } else if (Number.isSafeInteger(pending.atSeq) && !pending.loadRequested) {
        const triggerLoad = (triesLeft) => {
          if (cancelled || store.pendingJump !== pending) return
          if (loadThroughSeq(sid, pending.atSeq)) {
            pending.loadRequested = true
            return
          }
          if (triesLeft > 0) {
            retryTimer = setTimeout(() => triggerLoad(triesLeft - 1), 150)
          }
        }
        triggerLoad(10)
      }

      return () => {
        cancelled = true
        if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
        if (retryTimer) clearTimeout(retryTimer)
        clearTimeout(timeout)
      }
    }, [sid, order, nodes, store.pendingJump])

    const activeData = store.sessionId === sid
      ? { points: store.points, unanchored: store.unanchored }
      : { points: [], unanchored: [] }

    const slotKeysSig = [...store.slotKeys].sort().join(',')
    const partitioned = useMemo(
      () => partitionBranchPoints(activeData, order, nodes, store.slotKeys),
      [activeData.points, activeData.unanchored, order, nodes, slotKeysSig],
    )

    const inlineItems = useMemo(() => {
      if (store.sessionId !== sid || !store.sidePoints.length) return partitioned.domAnchored
      const sideKeys = new Set([...store.slotKeys].filter(key => key.startsWith('side:')).map(key => key.slice(5)))
      const side = partitionBranchPoints({ points: store.sidePoints, unanchored: [] }, order, nodes, sideKeys)
      return partitioned.domAnchored.concat(side.domAnchored.map(item => ({
        ...item, side: true, pointKey: 'side:' + item.pointKey,
      })))
    }, [sid, partitioned, store.sidePoints, order, nodes, slotKeysSig])

    // Scoped DOM sync for exact `domAnchored` points (fallback when official
    // assistant-actions slot did not render that point).
    useEffect(() => {
      if (!sid || typeof document === 'undefined') return undefined
      const sourceCwd = typeof getSessionCwd === 'function' ? getSessionCwd(sid) : null
      let raf = 0
      let obs = null

      const renderInlineDisclosure = (container, item) => {
        const { point, pointKey, side } = item
        const kind = side ? '侧聊' : '分支'
        const icon = side ? SIDE_SVG_STR : FORK_SVG_STR
        const kids = Array.isArray(point.children) ? point.children : []
        const isOpen = openInlineKeysRef.current.has(pointKey)
        const sig = `${pointKey}|${isOpen ? 1 : 0}|${kids.map((c) => `${c.id}:${c.relation || ''}:${labelForChild(c, kids)}:${c.cwd || ''}`).join(';')}`
        if (container.dataset.dsmBpSig === sig) return
        container.dataset.dsmBpSig = sig
        container.textContent = ''

        const trayId = `dsm-bp-dom-${pointKey.replace(/[^a-zA-Z0-9_-]/g, '_')}`
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = side ? 'dsm-bp-pill dsm-bp-side' : 'dsm-bp-pill'
        btn.setAttribute('aria-expanded', String(isOpen))
        btn.setAttribute('aria-controls', trayId)
        btn.setAttribute('aria-label', side ? `${pointHeadingLabel(point)}的 ${kids.length} 个侧聊` : `${pointHeadingLabel(point)}创建了 ${kids.length} 个分支会话`)
        btn.innerHTML = `${icon}<span>${kids.length} 个${kind}</span>${CARET_SVG_STR}`
        btn.addEventListener('click', (e) => {
          e.stopPropagation()
          if (openInlineKeysRef.current.has(pointKey)) openInlineKeysRef.current.delete(pointKey)
          else openInlineKeysRef.current.add(pointKey)
          renderInlineDisclosure(container, item)
        })
        container.appendChild(btn)

        if (isOpen) {
          const tray = document.createElement('div')
          tray.id = trayId
          tray.className = 'dsm-bp-tray'
          tray.setAttribute('role', 'region')
          tray.setAttribute('aria-label', `${pointHeadingLabel(point)}的${kind}会话`)
          tray.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
              e.stopPropagation()
              openInlineKeysRef.current.delete(pointKey)
              renderInlineDisclosure(container, item)
              container.querySelector('.dsm-bp-pill')?.focus()
            }
          })
          const head = document.createElement('div')
          head.className = 'dsm-bp-tray-head'
          head.textContent = `${pointHeadingLabel(point)} · 全部 ${kids.length} 个${kind}`
          tray.appendChild(head)

          const list = document.createElement('div')
          list.className = 'dsm-bp-list'
          for (const child of kids) {
            const rowBtn = document.createElement('button')
            rowBtn.type = 'button'
            rowBtn.className = 'dsm-bp-child'
            const title = labelForChild(child, kids)
            const rel = relationLabel(child)
            const ws = crossProjectLabel(child, sourceCwd)
            rowBtn.title = child.cwd ? `${title} · ${child.cwd}` : title
            const ico = document.createElement('span')
            ico.className = 'dsm-bp-child-ico'
            ico.innerHTML = icon
            rowBtn.appendChild(ico)
            const nameEl = document.createElement('span')
            nameEl.className = 'dsm-bp-child-title'
            nameEl.textContent = title
            rowBtn.appendChild(nameEl)
            if (rel) {
              const relEl = document.createElement('span')
              relEl.className = 'dsm-bp-child-rel'
              relEl.textContent = rel
              rowBtn.appendChild(relEl)
            }
            if (ws) {
              const wsEl = document.createElement('span')
              wsEl.className = 'dsm-bp-child-ws'
              wsEl.textContent = ws
              wsEl.title = child.cwd
              rowBtn.appendChild(wsEl)
            }
            const goEl = document.createElement('span')
            goEl.className = 'dsm-bp-child-go'
            goEl.setAttribute('aria-hidden', 'true')
            goEl.textContent = '↗'
            rowBtn.appendChild(goEl)
            rowBtn.addEventListener('click', (e) => {
              e.stopPropagation()
              openInlineKeysRef.current.delete(pointKey)
              renderInlineDisclosure(container, item)
              handleOpenChild(child, sid, point)
            })
            list.appendChild(rowBtn)
          }
          tray.appendChild(list)
          container.appendChild(tray)
        }
      }

      const syncDom = () => {
        const expected = new Map()
        for (const item of inlineItems) expected.set(item.pointKey, item)

        // Remove stale anchors first.
        document.querySelectorAll('[data-dsm-branch-anchor]').forEach((el) => {
          const key = el.getAttribute('data-dsm-branch-anchor') || ''
          const ownerSid = el.getAttribute('data-dsm-branch-session') || ''
          const match = ownerSid === sid ? expected.get(key) : null
          if (!match) {
            el.remove()
            return
          }
          const targetRow = findMainChatRow(match.nodeKey)
          if (!targetRow || el.parentElement !== targetRow) el.remove()
        })

        for (const [key, item] of expected) {
          const row = findMainChatRow(item.nodeKey)
          if (!row) continue
          let box = row.querySelector(`[data-dsm-branch-anchor="${escapeAttr(key)}"]`)
          if (!box) {
            box = document.createElement('div')
            box.className = 'dsm-bp-inline'
            box.setAttribute('data-dsm-branch-anchor', key)
            box.setAttribute('data-dsm-branch-session', sid)
            row.appendChild(box)
          }
          renderInlineDisclosure(box, item)
        }
      }

      const scheduleSync = () => {
        if (raf) return
        raf = requestAnimationFrame(() => {
          raf = 0
          syncDom()
        })
      }

      let obsTarget = null
      const ensureObserver = () => {
        if (typeof MutationObserver !== 'function' || inlineItems.length === 0) return
        const nextScope = findConversationScope(order) || (typeof document !== 'undefined' ? document.body : null)
        if (!nextScope || nextScope === obsTarget) return
        if (obs) {
          try { obs.disconnect() } catch (e) {}
        }
        obsTarget = nextScope
        obs = new MutationObserver(() => {
          ensureObserver()
          scheduleSync()
        })
        obs.observe(nextScope, { childList: true, subtree: true })
      }

      syncDom()
      ensureObserver()

      return () => {
        if (raf) cancelAnimationFrame(raf)
        if (obs) {
          try { obs.disconnect() } catch (e) {}
          obs = null
        }
        removeAllDomAnchors()
      }
    }, [sid, inlineItems, order])

    const totalBranchChildren =
      activeData.points.reduce((sum, p) => sum + ((p && Array.isArray(p.children) ? p.children.length : 0)), 0) +
      activeData.unanchored.length
    const hasVisibleHeader = Boolean(sid && store.sessionId === sid && (totalBranchChildren > 0 || store.status === 'error'))

    useEffect(() => {
      if (!hasVisibleHeader && open) setOpen(false)
    }, [hasVisibleHeader, open])

    // Popover placement & dismissal.
    useEffect(() => {
      if (!open || !hasVisibleHeader) return undefined
      const place = () => {
        const btn = btnRef.current
        if (!btn) return
        const r = btn.getBoundingClientRect()
        const width = Math.min(360, window.innerWidth - 24)
        const left = Math.max(12, Math.min(r.right - width, window.innerWidth - width - 12))
        const top = Math.min(r.bottom + 6, Math.max(12, window.innerHeight - 180))
        setPopStyle({ top: `${Math.round(top)}px`, left: `${Math.round(left)}px` })
      }
      place()
      const onDown = (e) => {
        if (popRef.current && popRef.current.contains(e.target)) return
        if (btnRef.current && btnRef.current.contains(e.target)) return
        setOpen(false)
      }
      const onKey = (e) => {
        if (e.key === 'Escape') {
          e.stopPropagation()
          setOpen(false)
          if (btnRef.current) btnRef.current.focus()
        }
      }
      document.addEventListener('mousedown', onDown)
      document.addEventListener('keydown', onKey)
      window.addEventListener('resize', place)
      return () => {
        document.removeEventListener('mousedown', onDown)
        document.removeEventListener('keydown', onKey)
        window.removeEventListener('resize', place)
      }
    }, [open, hasVisibleHeader])

    if (!hasVisibleHeader) return null

    const unresolvedCount =
      activeData.unanchored.length +
      partitioned.unloadedPoints.reduce((sum, item) => sum + item.point.children.length, 0)
    const anchoredList = [
      ...partitioned.slotAnchored.map((x) => ({ ...x, nodeKey: null })),
      ...partitioned.domAnchored,
    ]
    const sourceCwd = typeof getSessionCwd === 'function' ? getSessionCwd(sid) : null
    const popId = `dsm-bp-hdr-pop-${sid.replace(/[^a-zA-Z0-9_-]/g, '_')}`

    return (
      <span className="dsm-bp-hdr">
        <button
          ref={btnRef}
          type="button"
          className="dsm-bp-hdr-btn"
          aria-expanded={open}
          aria-controls={popId}
          aria-label={unresolvedCount > 0 ? `会话分支（共 ${totalBranchChildren} 个，其中 ${unresolvedCount} 个未在当前视口定位）` : `会话分支（共 ${totalBranchChildren} 个）`}
          title={unresolvedCount > 0 ? `共 ${totalBranchChildren} 个分支 · ${unresolvedCount} 个未定位或尚未加载` : `共 ${totalBranchChildren} 个分支会话`}
          onClick={() => setOpen((v) => !v)}
        >
          <ForkIcon size={13} />
          <span>{totalBranchChildren} 分支</span>
          {unresolvedCount > 0 && <span className="dsm-bp-hdr-dot" aria-hidden="true" />}
        </button>
        {open && (
          <div
            ref={popRef}
            id={popId}
            className="dsm-bp-pop"
            role="dialog"
            aria-label="当前会话分支列表"
            style={popStyle || undefined}
          >
            <div className="dsm-bp-pop-head">
              <h4 className="dsm-bp-pop-title">
                <ForkIcon size={14} />
                <span>会话分支 · {totalBranchChildren}</span>
              </h4>
              <span className="dsm-bp-pop-acts">
                <button
                  type="button"
                  className="dsm-bp-icon-btn"
                  disabled={store.status === 'loading'}
                  title="刷新分支点"
                  aria-label="刷新分支点"
                  onClick={() => fetchBranchPoints(sid, { force: true })}
                >
                  <RefreshIcon />
                </button>
                <button
                  type="button"
                  className="dsm-bp-icon-btn"
                  title="关闭"
                  aria-label="关闭分支列表"
                  onClick={() => {
                    setOpen(false)
                    if (btnRef.current) btnRef.current.focus()
                  }}
                >
                  ×
                </button>
              </span>
            </div>

            {store.status === 'error' && (
              <div className="dsm-bp-err" role="alert">
                读取分支点失败：{store.error}
              </div>
            )}

            {activeData.unanchored.length > 0 && (
              <div className="dsm-bp-sec">
                <div className="dsm-bp-sec-head">
                  <span>未定位分支 · {activeData.unanchored.length}</span>
                  <span className="dsm-bp-unloc-tag">未记录精确位置</span>
                </div>
                <p className="dsm-bp-sec-note">以下分支缺少可验证的源消息锚点，不猜测挂载到具体消息，可直接在此打开。</p>
                <div className="dsm-bp-group dsm-bp-group--warn">
                  <div className="dsm-bp-list">
                    {activeData.unanchored.map((child) => {
                      const title = labelForChild(child)
                      const ws = crossProjectLabel(child, sourceCwd)
                      return (
                        <button
                          key={String(child.id)}
                          type="button"
                          className="dsm-bp-child"
                          title={child.cwd ? `${title} · ${child.cwd}` : title}
                          onClick={() => {
                            setOpen(false)
                            handleOpenChild(child, sid)
                          }}
                        >
                          <span className="dsm-bp-child-ico"><ForkIcon size={12} /></span>
                          <span className="dsm-bp-child-title">{title}</span>
                          {ws && <span className="dsm-bp-child-ws" title={child.cwd}>{ws}</span>}
                          <span className="dsm-bp-child-go" aria-hidden="true">↗</span>
                        </button>
                      )
                    })}
                  </div>
                </div>
              </div>
            )}

            {partitioned.unloadedPoints.length > 0 && (
              <div className="dsm-bp-sec">
                <div className="dsm-bp-sec-head">
                  <span>当前未加载 / 未定位锚点 · {partitioned.unloadedPoints.length}</span>
                  <span className="dsm-bp-unloc-tag">未在视口中</span>
                </div>
                <p className="dsm-bp-sec-note">对应历史消息尚未加载到当前对话或无法确信定位，不猜测挂载到其他消息。</p>
                {partitioned.unloadedPoints.map(({ point, pointKey }) => (
                  <div key={pointKey} className="dsm-bp-group dsm-bp-group--warn">
                    <div className="dsm-bp-group-head">
                      <span>{pointHeadingLabel(point)} · {point.children.length} 个分支</span>
                      {Number.isSafeInteger(point.atSeq) && (
                        <button
                          type="button"
                          className="dsm-bp-group-link"
                          title="加载更早历史以定位到该分支点"
                          onClick={() => {
                            const ok = loadThroughSeq(sid, point.atSeq)
                            if (!ok && typeof notify === 'function') notify('当前版本暂不支持自动加载该段历史', 'warn')
                          }}
                        >
                          加载历史
                        </button>
                      )}
                    </div>
                    <div className="dsm-bp-list">
                      {point.children.map((child) => {
                        const title = labelForChild(child)
                        const rel = relationLabel(child)
                        const ws = crossProjectLabel(child, sourceCwd)
                        return (
                          <button
                            key={String(child.id)}
                            type="button"
                            className="dsm-bp-child"
                            title={child.cwd ? `${title} · ${child.cwd}` : title}
                            onClick={() => {
                              setOpen(false)
                              handleOpenChild(child, sid, point)
                            }}
                          >
                            <span className="dsm-bp-child-ico"><ForkIcon size={12} /></span>
                            <span className="dsm-bp-child-title">{title}</span>
                            {rel && <span className="dsm-bp-child-rel">{rel}</span>}
                            {ws && <span className="dsm-bp-child-ws" title={child.cwd}>{ws}</span>}
                            <span className="dsm-bp-child-go" aria-hidden="true">↗</span>
                          </button>
                        )
                      })}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {anchoredList.length > 0 && (
              <div className="dsm-bp-sec">
                <div className="dsm-bp-sec-head">
                  <span>已定位到对话 · {anchoredList.length} 处</span>
                </div>
                {anchoredList.map(({ point, pointKey, nodeKey }) => (
                  <div key={pointKey} className="dsm-bp-group">
                    <div className="dsm-bp-group-head">
                      <span>{pointHeadingLabel(point)} · {point.children.length} 个分支</span>
                      {nodeKey && (
                        <button
                          type="button"
                          className="dsm-bp-group-link"
                          onClick={() => {
                            setOpen(false)
                            scrollToAnchoredNode(nodeKey)
                          }}
                        >
                          定位消息
                        </button>
                      )}
                    </div>
                    <div className="dsm-bp-list">
                      {point.children.map((child) => {
                        const title = labelForChild(child)
                        const rel = relationLabel(child)
                        const ws = crossProjectLabel(child, sourceCwd)
                        return (
                          <button
                            key={String(child.id)}
                            type="button"
                            className="dsm-bp-child"
                            title={child.cwd ? `${title} · ${child.cwd}` : title}
                            onClick={() => {
                              setOpen(false)
                              handleOpenChild(child, sid, point)
                            }}
                          >
                            <span className="dsm-bp-child-ico"><ForkIcon size={12} /></span>
                            <span className="dsm-bp-child-title">{title}</span>
                            {rel && <span className="dsm-bp-child-rel">{rel}</span>}
                            {ws && <span className="dsm-bp-child-ws" title={child.cwd}>{ws}</span>}
                            <span className="dsm-bp-child-go" aria-hidden="true">↗</span>
                          </button>
                        )
                      })}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </span>
    )
  }

  // Inject styles and register both official conversation slots inside ctx.effect
  // so everything tears down cleanly on plugin unload / HMR.
  ctx.effect(() => {
    if (typeof document === 'undefined') return () => {}
    const tag = document.createElement('style')
    tag.dataset.dsm = 'branch-points'
    tag.textContent = BRANCH_POINTS_CSS
    document.head.appendChild(tag)
    return () => {
      clearStoreFor(null)
      tag.remove()
    }
  }, 'dsm: branch-points styles')

  ctx.effect(
    () =>
      ctx.slots.inject('conversation.session.header.utilities', () =>
        ctx.slots.register(
          {
            name: 'conversation.session.header.utilities',
            id: 'dsm-branch-points-header',
            order: 25,
          },
          BranchPointsHeaderSeat,
        ),
      ),
    'dsm: branch-points header seat',
  )

  ctx.effect(
    () =>
      ctx.slots.inject('conversation.chat.assistant-actions', () =>
        ctx.slots.register(
          {
            name: 'conversation.chat.assistant-actions',
            id: 'dsm-branch-points-inline',
            order: 60,
          },
          AssistantActionsBranchSeat,
        ),
      ),
    'dsm: branch-points assistant-actions seat',
  )
  for (const [name, id, order, aggregate] of [
    ['conversation.session.header.utilities', 'dsm-side-points-header', 26, true],
    ['conversation.chat.assistant-actions', 'dsm-side-points-inline', 61, false],
  ]) {
    ctx.effect(() => ctx.slots.inject(name, () => ctx.slots.register(
      { name, id, order },
      props => <AssistantActionsBranchSeat {...props} side aggregate={aggregate} />,
    )), id)
  }
  return {
    openBranch: (node, turn) => handleOpenChild(node, null, turn ? {
      turn: turn.rawTurn ?? turn.turn,
      logicalTurn: turn.turn,
      messageId: turn.messageId,
      atSeq: turn.startSeq ?? 0,
      treeTurn: true,
    } : null),
    pendingFor: sid => store.pendingJump?.treeTurn && store.pendingJump.sessionId === sid,
  }
}
