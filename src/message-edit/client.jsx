/**
 * Plan A Client UI: Codex / ChatGPT-style inline bubble editing & `< 1 / 2 >`
 * in-session version switcher, isolated from DSH native fork branches.
 *
 * Architecture:
 * - Registers a zero-footprint controller in `conversation.session.header.utilities`
 *   to access `sessionId` and `useChat` (`order`, `nodes`).
 * - Never replaces DSH's native user-message renderer; instead attaches a light
 *   portal mount inside each visible real user message row.
 * - Hides inactive edit-version rows via `data-dswb-edit-hidden="1"` and dims
 *   subsequent rows while editing via `data-dswb-edit-dim="1"`.
 */

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

const API_BASE = '/dswb-msg-edit'
const STYLE_ATTR = 'data-dswb-msg-edit-style'
const MOUNT_ATTR = 'data-dswb-edit-mount'
const CARD_MOUNT_ATTR = 'data-dswb-edit-card-mount'
const INLINE_ATTR = 'data-dswb-edit-inline'
const HAS_VER_ATTR = 'data-dswb-has-ver'
const VER_REVEAL_ATTR = 'data-dswb-ver-reveal'
const HIDDEN_ATTR = 'data-dswb-edit-hidden'
const DIM_ATTR = 'data-dswb-edit-dim'
const EDITING_ATTR = 'data-dswb-editing'

const MESSAGE_EDIT_CSS = `
[${HIDDEN_ATTR}="1"]{display:none !important}
[${DIM_ATTR}="1"]{opacity:.38;filter:saturate(.55);transition:opacity .15s ease}
[${EDITING_ATTR}="1"] > :not([${CARD_MOUNT_ATTR}]){display:none !important}
[${CARD_MOUNT_ATTR}]{display:flex;flex-direction:column;align-items:flex-end;width:100%;margin-top:4px;box-sizing:border-box}
[${CARD_MOUNT_ATTR}]:empty{display:none}
[${MOUNT_ATTR}]:not([${INLINE_ATTR}="1"]){display:flex;justify-content:flex-end;align-items:center;width:100%;margin-top:4px;box-sizing:border-box}
[${MOUNT_ATTR}][${INLINE_ATTR}="1"]{display:inline-flex;align-items:center;align-self:center;gap:2px;flex:none;height:var(--dswb-native-btn-h,calc(28px + var(--dsh-content-font-delta,0px)));margin:0;padding:0;line-height:0;vertical-align:var(--dswb-native-v-align,middle)}
.dswb-me-bar{display:inline-flex;align-items:center;gap:2px;height:var(--dswb-native-btn-h,calc(28px + var(--dsh-content-font-delta,0px)));margin:0;padding:0;line-height:0}
.dswb-me-edit-btn{box-sizing:border-box;appearance:none;display:inline-flex;align-items:center;justify-content:center;flex:none;width:var(--dswb-native-btn-w,calc(28px + var(--dsh-content-font-delta,0px)));height:var(--dswb-native-btn-h,calc(28px + var(--dsh-content-font-delta,0px)));margin:0;padding:var(--dswb-native-btn-p,6px);border:none;border-radius:var(--dswb-native-btn-r,var(--dsw-radius-sm,8px));background:transparent;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary,#8b95a7));font:inherit;line-height:0;vertical-align:middle;cursor:pointer;transition:opacity .14s ease,background-color .14s ease,color .14s ease}
.dswb-me-edit-btn svg{width:var(--dswb-native-icon-size,15px);height:var(--dswb-native-icon-size,15px);min-width:var(--dswb-native-icon-size,15px);min-height:var(--dswb-native-icon-size,15px);display:block;flex:none}
@media (hover:hover){.dswb-me-edit-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14));color:var(--dsw-alias-label-secondary,var(--dsw-alias-label-primary,inherit))}}
.dswb-me-edit-btn:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.18)));color:var(--dsw-alias-label-primary,inherit)}
.dswb-me-edit-btn:disabled{opacity:.4;cursor:default}
.dswb-me-edit-btn:focus-visible,.dswb-me-ver-btn:focus-visible,.dswb-me-att-rm:focus-visible,.dswb-me-btn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4f6ef7));outline-offset:1px}
[${MOUNT_ATTR}]:not([${INLINE_ATTR}="1"]) .dswb-me-edit-btn{opacity:0;pointer-events:none}
[data-chat-node-key]:hover [${MOUNT_ATTR}]:not([${INLINE_ATTR}="1"]) .dswb-me-edit-btn,[data-chat-node-key]:focus-within [${MOUNT_ATTR}]:not([${INLINE_ATTR}="1"]) .dswb-me-edit-btn,[data-chat-flow-key]:hover [${MOUNT_ATTR}]:not([${INLINE_ATTR}="1"]) .dswb-me-edit-btn,[data-chat-flow-key]:focus-within [${MOUNT_ATTR}]:not([${INLINE_ATTR}="1"]) .dswb-me-edit-btn,.dswb-me-bar:hover .dswb-me-edit-btn,.dswb-me-edit-btn:focus-visible{opacity:1;pointer-events:auto}
[${VER_REVEAL_ATTR}="1"]{opacity:1 !important;visibility:visible !important}
[${HAS_VER_ATTR}="1"] > :not([${MOUNT_ATTR}]),[${HAS_VER_ATTR}="1"] .dswb-me-edit-btn{opacity:0;pointer-events:none;transition:opacity .14s ease}
[data-chat-node-key]:hover [${HAS_VER_ATTR}="1"] > :not([${MOUNT_ATTR}]),[data-chat-node-key]:focus-within [${HAS_VER_ATTR}="1"] > :not([${MOUNT_ATTR}]),[data-chat-flow-key]:hover [${HAS_VER_ATTR}="1"] > :not([${MOUNT_ATTR}]),[data-chat-flow-key]:focus-within [${HAS_VER_ATTR}="1"] > :not([${MOUNT_ATTR}]),[${HAS_VER_ATTR}="1"]:hover > :not([${MOUNT_ATTR}]),[${HAS_VER_ATTR}="1"]:focus-within > :not([${MOUNT_ATTR}]),[data-chat-node-key]:hover [${HAS_VER_ATTR}="1"] .dswb-me-edit-btn,[data-chat-node-key]:focus-within [${HAS_VER_ATTR}="1"] .dswb-me-edit-btn,[data-chat-flow-key]:hover [${HAS_VER_ATTR}="1"] .dswb-me-edit-btn,[data-chat-flow-key]:focus-within [${HAS_VER_ATTR}="1"] .dswb-me-edit-btn,[${HAS_VER_ATTR}="1"]:hover .dswb-me-edit-btn,[${HAS_VER_ATTR}="1"]:focus-within .dswb-me-edit-btn{opacity:1;pointer-events:auto}
@media (hover:none){[${MOUNT_ATTR}]:not([${INLINE_ATTR}="1"]) .dswb-me-edit-btn,[${HAS_VER_ATTR}="1"] > :not([${MOUNT_ATTR}]),[${HAS_VER_ATTR}="1"] .dswb-me-edit-btn{opacity:.85;pointer-events:auto}}
.dswb-me-ver{display:inline-flex;align-items:center;gap:0;height:var(--dswb-native-btn-h,calc(28px + var(--dsh-content-font-delta,0px)));padding:0;border:none;border-radius:var(--dswb-native-btn-r,var(--dsw-radius-sm,8px));background:transparent;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary,#8b95a7));font-size:11.5px;font-weight:500;line-height:1;font-variant-numeric:tabular-nums;user-select:none}
.dswb-me-ver-btn{box-sizing:border-box;appearance:none;display:inline-flex;align-items:center;justify-content:center;width:22px;height:calc(var(--dswb-native-btn-h,calc(28px + var(--dsh-content-font-delta,0px))) - 4px);padding:0;border:none;border-radius:var(--dsw-radius-xs,6px);background:transparent;color:inherit;font:inherit;line-height:0;cursor:pointer;transition:background-color .14s ease,color .14s ease,opacity .14s ease}
.dswb-me-ver-btn svg{width:13px;height:13px;display:block;flex:none}
@media (hover:hover){.dswb-me-ver-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14));color:var(--dsw-alias-label-secondary,var(--dsw-alias-label-primary,inherit))}}
.dswb-me-ver-btn:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.18)));color:var(--dsw-alias-label-primary,inherit)}
.dswb-me-ver-btn:disabled{opacity:.4;cursor:default}
.dswb-me-ver-label{padding:0 2px;font-size:11.5px;letter-spacing:.01em;line-height:1}
.dswb-me-card{width:min(680px,92%);border-radius:14px;background:var(--dsw-alias-bg-layer-1,#1c202c);border:1.5px solid var(--dsw-alias-state-business-primary,#5b7cfa);box-shadow:0 10px 28px rgba(0,0,0,.22),0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-business-primary,#5b7cfa) 16%,transparent);overflow:hidden;display:flex;flex-direction:column;color:var(--dsw-alias-label-primary,inherit);text-align:left;box-sizing:border-box}
.dswb-me-card-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 12px;background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#5b7cfa) 10%,transparent);border-bottom:.5px solid color-mix(in srgb,var(--dsw-alias-state-business-primary,#5b7cfa) 22%,transparent);font-size:11.5px;color:var(--dsw-alias-label-secondary,#a5adbe)}
.dswb-me-card-head strong{color:var(--dsw-alias-state-business-primary,#5b7cfa);font-weight:600}
.dswb-me-ta{display:block;width:100%;min-height:68px;max-height:42vh;padding:11px 14px;border:none;background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:13.5px;line-height:1.58;resize:none;outline:none;box-sizing:border-box;overflow-y:auto}
.dswb-me-att-row{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:0 14px 8px}
.dswb-me-att-chip{display:inline-flex;align-items:center;gap:5px;height:22px;padding:0 8px;border-radius:6px;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.16));border:.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.26));font-size:11px;color:var(--dsw-alias-label-secondary,inherit)}
.dswb-me-att-rm{box-sizing:border-box;appearance:none;display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;border:none;border-radius:4px;background:transparent;color:inherit;cursor:pointer;padding:0;font-size:12px;line-height:1;opacity:.75;transition:background-color .12s ease,color .12s ease,opacity .12s ease}
@media (hover:hover){.dswb-me-att-rm:hover:not(:disabled){opacity:1;color:var(--dsw-alias-state-error-primary,#f06262);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#f06262) 12%,transparent)}}
.dswb-me-att-rm:disabled{opacity:.4;cursor:default}
.dswb-me-warn{display:inline-flex;align-items:center;gap:5px;padding:3px 8px;border-radius:6px;background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#eab308) 12%,transparent);border:.5px solid color-mix(in srgb,var(--dsw-alias-state-warn-primary,#eab308) 40%,transparent);color:var(--dsw-alias-state-warn-primary,#eab308);font-size:11px;line-height:1.35;max-width:100%}
.dswb-me-err{padding:0 14px 6px;font-size:11.5px;color:var(--dsw-alias-state-error-primary,#f06262)}
.dswb-me-foot{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;padding:8px 12px;background:color-mix(in srgb,var(--dsw-alias-bg-layer-2,rgba(0,0,0,.15)) 60%,transparent);border-top:.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.16))}
.dswb-me-btns{display:inline-flex;align-items:center;gap:8px;margin-left:auto}
.dswb-me-btn{box-sizing:border-box;appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:4px;height:28px;padding:0 10px;border-radius:var(--dsw-radius-sm,8px);border:none;box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3,rgba(128,128,128,.3));background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:12px;font-weight:500;line-height:18px;cursor:pointer;white-space:nowrap;transition:background-color .12s ease,opacity .12s ease}
@media (hover:hover){.dswb-me-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.18))}}
.dswb-me-btn:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.22)))}
.dswb-me-btn:disabled{opacity:.4;cursor:default}
.dswb-me-btn.primary{box-shadow:none;background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-state-business-primary,#5b7cfa));color:var(--dsw-alias-label-primary-foreground,#fff);font-weight:600}
@media (hover:hover){.dswb-me-btn.primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,var(--dsw-alias-state-business-primary,#5b7cfa))}}
.dswb-me-btn.primary:active:not(:disabled){background:var(--dsw-alias-button-primary-hover,var(--dsw-alias-state-business-primary,#5b7cfa));opacity:.92}
.dswb-me-kbd{font-size:10px;padding:1px 4px;border-radius:4px;background:color-mix(in srgb,currentColor 12%,transparent);font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
@media (prefers-reduced-motion:reduce){[${DIM_ATTR}="1"],.dswb-me-edit-btn,.dswb-me-ver-btn,.dswb-me-btn,[${HAS_VER_ATTR}="1"] > :not([${MOUNT_ATTR}]){transition:none}}
`

function escapeAttr(val) {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(String(val))
  return String(val).replace(/["\\]/g, '\\$&')
}

function getNode(nodes, key) {
  if (!nodes) return null
  return typeof nodes.get === 'function' ? nodes.get(key) : nodes[key]
}

export function extractClientNodeInfo(node, key) {
  if (!node || typeof node !== 'object') {
    return { key: String(key), seq: null, isRealUser: false, messageId: null, text: '', attachments: [] }
  }
  const data = node.data && typeof node.data === 'object' ? node.data : null
  const seqCandidates = [
    node.anchorSeq,
    data?.seq,
    node.seq,
    node.startSeq,
    node.location?.turn?.start?.seq,
    node.endSeq,
  ]
  let seq = null
  for (const c of seqCandidates) {
    if (Number.isSafeInteger(c) && c >= 0) {
      seq = c
      break
    }
  }
  const source = data?.source
  const isUserKind = node.kind === 'user'
  const isRealUser = Boolean(
    isUserKind && (
      source?.kind === 'user' ||
      (!source && isUserKind && node.flowKind !== 'turn-trigger')
    )
  )
  const messageId =
    (typeof node.messageId === 'string' && node.messageId) ||
    (typeof data?.id === 'string' && data.id) ||
    (typeof data?.messageId === 'string' && data.messageId) ||
    null

  let text = ''
  const attachments = []
  const content = data?.content
  if (typeof content === 'string') {
    text = content
  } else if (Array.isArray(content)) {
    const parts = []
    for (let i = 0; i < content.length; i++) {
      const b = content[i]
      if (!b || typeof b !== 'object') continue
      if (b.type === 'text' && typeof b.text === 'string') {
        parts.push(b.text)
      } else if (b.type === 'image' && b.attachment && typeof b.attachment === 'object') {
        attachments.push({
          index: i,
          attachmentId: b.attachment.attachmentId != null ? String(b.attachment.attachmentId) : `img-${i}`,
          name: b.attachment.name || `image-${attachments.length + 1}`,
          mediaType: b.attachment.mediaType || 'image/png',
        })
      }
    }
    text = parts.join('')
  }

  return {
    key: String(node.key || key),
    seq,
    isRealUser,
    messageId,
    text,
    attachments,
  }
}

export function isSeqInRanges(seq, ranges) {
  if (!Number.isSafeInteger(seq) || !Array.isArray(ranges) || ranges.length === 0) return false
  for (const r of ranges) {
    if (r && seq >= r.start && seq <= r.end) return true
  }
  return false
}

/**
 * Pure row-visibility solver: stamps known rows by seq against `hiddenRanges`,
 * then brackets any unstamped rows using the nearest preceding stamped row
 * (keeping assistant/tool output attached to its preceding prompt).
 */
export function computeRowVisibility(rowInfos, hiddenRanges) {
  const n = Array.isArray(rowInfos) ? rowInfos.length : 0
  if (n === 0) return []
  if (!Array.isArray(hiddenRanges) || hiddenRanges.length === 0) {
    return new Array(n).fill(false)
  }
  const direct = new Array(n)
  for (let i = 0; i < n; i++) {
    const seq = rowInfos[i]?.seq
    direct[i] = Number.isSafeInteger(seq) ? isSeqInRanges(seq, hiddenRanges) : null
  }
  const before = new Array(n)
  let seen = null
  for (let i = 0; i < n; i++) {
    if (direct[i] !== null) seen = direct[i]
    before[i] = seen
  }
  const after = new Array(n)
  seen = null
  for (let i = n - 1; i >= 0; i--) {
    if (direct[i] !== null) seen = direct[i]
    after[i] = seen
  }
  const out = new Array(n)
  for (let i = 0; i < n; i++) {
    if (direct[i] !== null) out[i] = direct[i]
    else if (before[i] !== null) out[i] = before[i]
    else if (after[i] !== null) out[i] = after[i]
    else out[i] = false
  }
  return out
}

export function matchSwitcherToRow(switchers, rowInfo) {
  if (!Array.isArray(switchers) || switchers.length === 0 || !rowInfo) return null
  if (rowInfo.messageId) {
    const byId = switchers.find((s) => s && s.messageId && s.messageId === rowInfo.messageId)
    if (byId) return byId
  }
  if (Number.isSafeInteger(rowInfo.seq)) {
    const bySeq = switchers.find((s) => s && s.userMsgSeq === rowInfo.seq)
    if (bySeq) return bySeq
  }
  return null
}

function findMainChatRow(nodeKey) {
  if (typeof document === 'undefined' || !nodeKey) return null
  const esc = escapeAttr(nodeKey)
  const selectors = [
    `[data-chat-node-key="${esc}"]`,
    `[data-chat-flow-key="${esc}"]`,
    `[data-chat-anchor-key="${esc}"]`,
  ]
  for (const sel of selectors) {
    try {
      const rows = document.querySelectorAll(sel)
      for (const row of rows) {
        if (row.closest('[data-sidebar-right-tab]')) continue
        return row
      }
    } catch { /* ignore */ }
  }
  return null
}

function findNativeCopyContext(rowEl) {
  if (!rowEl || typeof rowEl.querySelectorAll !== 'function') return null
  const buttons = rowEl.querySelectorAll('button')
  let matchedCopyBtn = null
  let fallbackIconBtn = null
  for (const btn of buttons) {
    if (!btn || btn.closest(`[${MOUNT_ATTR}], [${CARD_MOUNT_ATTR}]`)) continue
    if (btn.closest('pre, code, [data-code-block], .code-block')) continue
    const label = [
      btn.getAttribute('aria-label') || '',
      btn.getAttribute('title') || '',
      btn.getAttribute('data-tooltip') || '',
      btn.getAttribute('data-action') || '',
      btn.getAttribute('data-testid') || '',
    ].join(' ')
    if (/copy|复制/i.test(label)) {
      matchedCopyBtn = btn
      continue
    }
    const text = (btn.textContent || '').trim()
    if (!text && btn.querySelector('svg')) {
      fallbackIconBtn = btn
    }
  }
  const copyBtn = matchedCopyBtn || fallbackIconBtn
  if (!copyBtn) return null
  const barEl = copyBtn.parentElement
  if (!barEl || barEl === rowEl) return null
  return { copyBtn, barEl }
}

function mirrorNativeButtonMetrics(copyBtn, mountEl) {
  if (!copyBtn || !mountEl || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return
  try {
    const cs = window.getComputedStyle(copyBtn)
    const w = parseFloat(cs.width)
    const h = parseFloat(cs.height)
    if (Number.isFinite(w) && w >= 20 && w <= 36) {
      mountEl.style.setProperty('--dswb-native-btn-w', `${Number(w.toFixed(2))}px`)
    }
    if (Number.isFinite(h) && h >= 20 && h <= 36) {
      mountEl.style.setProperty('--dswb-native-btn-h', `${Number(h.toFixed(2))}px`)
    }
    const r = parseFloat(cs.borderRadius)
    if (Number.isFinite(r) && r >= 2 && r <= 14) {
      mountEl.style.setProperty('--dswb-native-btn-r', `${Number(r.toFixed(2))}px`)
    }
    const pt = parseFloat(cs.paddingTop)
    const pr = parseFloat(cs.paddingRight)
    const pb = parseFloat(cs.paddingBottom)
    const pl = parseFloat(cs.paddingLeft)
    if ([pt, pr, pb, pl].every((v) => Number.isFinite(v) && v >= 0 && v <= 14)) {
      const pVal = (pt === pr && pt === pb && pt === pl)
        ? `${Number(pt.toFixed(2))}px`
        : `${Number(pt.toFixed(2))}px ${Number(pr.toFixed(2))}px ${Number(pb.toFixed(2))}px ${Number(pl.toFixed(2))}px`
      mountEl.style.setProperty('--dswb-native-btn-p', pVal)
    } else {
      mountEl.style.removeProperty('--dswb-native-btn-p')
    }
    if (cs.verticalAlign && cs.verticalAlign !== 'baseline') {
      mountEl.style.setProperty('--dswb-native-v-align', cs.verticalAlign)
    } else {
      mountEl.style.removeProperty('--dswb-native-v-align')
    }
    const nativeSvg = copyBtn.querySelector('svg')
    if (nativeSvg) {
      const svgCs = window.getComputedStyle(nativeSvg)
      const sw = parseFloat(svgCs.width)
      if (Number.isFinite(sw) && sw >= 13 && sw <= 18) {
        mountEl.style.setProperty('--dswb-native-icon-size', `${Number(sw.toFixed(2))}px`)
      }
    }
  } catch { /* ignore */ }
}

function syncVersionRevealAttrs(rowEl, barEl, hasMultipleVersions) {
  if (!rowEl || !barEl) return
  if (hasMultipleVersions) {
    barEl.setAttribute(HAS_VER_ATTR, '1')
    barEl.setAttribute(VER_REVEAL_ATTR, '1')
    let cur = barEl.parentElement
    let depth = 0
    while (cur && cur !== rowEl && depth < 3) {
      const isRevealWrapper =
        cur.hasAttribute('data-actions-reveal') ||
        (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function' && window.getComputedStyle(cur).opacity === '0')
      if (isRevealWrapper) {
        cur.setAttribute(VER_REVEAL_ATTR, '1')
      }
      cur = cur.parentElement
      depth += 1
    }
  } else {
    barEl.removeAttribute(HAS_VER_ATTR)
    barEl.removeAttribute(VER_REVEAL_ATTR)
    let cur = barEl.parentElement
    let depth = 0
    while (cur && cur !== rowEl && depth < 3) {
      cur.removeAttribute(VER_REVEAL_ATTR)
      cur = cur.parentElement
      depth += 1
    }
  }
}

function ensureStyleTag() {
  if (typeof document === 'undefined') return () => {}
  let tag = document.head.querySelector(`style[${STYLE_ATTR}]`)
  if (!tag) {
    tag = document.createElement('style')
    tag.setAttribute(STYLE_ATTR, '1')
    document.head.appendChild(tag)
  }
  if (tag.textContent !== MESSAGE_EDIT_CSS) {
    tag.textContent = MESSAGE_EDIT_CSS
  }
  return () => {}
}

function PencilIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path
        d="M11.1 2.6a1.63 1.63 0 0 1 2.3 2.3L5.3 13l-3.15.85L3 10.7 11.1 2.6Z"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="M9.7 4 12 6.3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  )
}

function ChevronLeftIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M9.875 4.25 6.125 8l3.75 3.75" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function ChevronRightIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M6.125 4.25 9.875 8l-3.75 3.75" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function UserRowPortal({
  mountEl,
  cardMountEl,
  rowInfo,
  switcher,
  isEditing,
  editDraft,
  setEditDraft,
  editAttachments,
  onRemoveAttachment,
  modifiedFiles,
  running,
  submitting,
  switching,
  error,
  onStartEdit,
  onCancelEdit,
  onSubmitEdit,
  onSwitchVersion,
}) {
  const taRef = useRef(null)

  useEffect(() => {
    if (!isEditing) return undefined
    const ta = taRef.current
    if (ta) {
      ta.focus()
      const end = ta.value.length
      ta.setSelectionRange(end, end)
      ta.style.height = 'auto'
      ta.style.height = `${Math.min(Math.max(ta.scrollHeight, 68), 320)}px`
    }
    return undefined
  }, [isEditing])

  const handleChange = (e) => {
    const val = e.target.value
    setEditDraft(val)
    const ta = e.target
    ta.style.height = 'auto'
    ta.style.height = `${Math.min(Math.max(ta.scrollHeight, 68), 320)}px`
  }

  const handleKeyDown = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onCancelEdit()
    } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault()
      e.stopPropagation()
      onSubmitEdit()
    }
  }

  const content = isEditing ? (
    <div className="dswb-me-card" role="region" aria-label="原地编辑用户消息">
      <div className="dswb-me-card-head">
        <span>
          <strong>✎ 编辑重发</strong>
          {' · '}
          {running
            ? '提交将立即打断当前回复并重新发送（原版本保留）'
            : '提交后保留原版本，可通过 ‹ 1/2 › 随时切回'}
        </span>
        <span>Esc 取消</span>
      </div>
      <textarea
        ref={taRef}
        className="dswb-me-ta"
        value={editDraft}
        disabled={submitting}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        placeholder="修改消息内容…"
      />
      {editAttachments.length > 0 && (
        <div className="dswb-me-att-row">
          {editAttachments.map((att) => (
            <span key={att.attachmentId} className="dswb-me-att-chip">
              <span>🖼 {att.name}</span>
              <button
                type="button"
                className="dswb-me-att-rm"
                aria-label={`移除附件 ${att.name}`}
                disabled={submitting}
                onClick={() => onRemoveAttachment(att.attachmentId)}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}
      {error && <div className="dswb-me-err" role="alert">{error}</div>}
      <div className="dswb-me-foot">
        {modifiedFiles.length > 0 && (
          <span
            className="dswb-me-warn"
            title={`后续轮次改动文件：\n${modifiedFiles.join('\n')}`}
          >
            ⚠ 后续改动了 {modifiedFiles.length} 个工作区文件（重发不回滚磁盘文件）
          </span>
        )}
        <div className="dswb-me-btns">
          <button
            type="button"
            className="dswb-me-btn"
            disabled={submitting}
            onClick={onCancelEdit}
          >
            取消 <span className="dswb-me-kbd">Esc</span>
          </button>
          <button
            type="button"
            className="dswb-me-btn primary"
            disabled={submitting || (!editDraft.trim() && editAttachments.length === 0)}
            onClick={onSubmitEdit}
          >
            {submitting ? '发送中…' : (running ? '打断并重发' : '重发')}
            {!submitting && <span className="dswb-me-kbd">⌘↵</span>}
          </button>
        </div>
      </div>
    </div>
  ) : (
    <span className="dswb-me-bar">
      <button
        type="button"
        className="dswb-me-edit-btn"
        aria-label="编辑并重发此消息"
        title="编辑并重发"
        onClick={() => onStartEdit(rowInfo)}
      >
        <PencilIcon />
      </button>
      {switcher && switcher.total > 1 && (
        <span className="dswb-me-ver" role="group" aria-label="编辑版本切换">
          <button
            type="button"
            className="dswb-me-ver-btn"
            aria-label="上一个编辑版本"
            disabled={switching || switcher.activeIndex <= 0}
            title={switcher.activeIndex > 0 ? (switcher.versions[switcher.activeIndex - 1]?.preview || '上一版本') : '已是第一版'}
            onClick={() => {
              const target = switcher.versions[switcher.activeIndex - 1]
              if (target) onSwitchVersion(switcher.branchPointId, target.id)
            }}
          >
            <ChevronLeftIcon />
          </button>
          <span className="dswb-me-ver-label">
            {switcher.activeIndex + 1}/{switcher.total}
          </span>
          <button
            type="button"
            className="dswb-me-ver-btn"
            aria-label="下一个编辑版本"
            disabled={switching || switcher.activeIndex >= switcher.total - 1}
            title={switcher.activeIndex < switcher.total - 1 ? (switcher.versions[switcher.activeIndex + 1]?.preview || '下一版本') : '已是最新版'}
            onClick={() => {
              const target = switcher.versions[switcher.activeIndex + 1]
              if (target) onSwitchVersion(switcher.branchPointId, target.id)
            }}
          >
            <ChevronRightIcon />
          </button>
        </span>
      )}
    </span>
  )

  return createPortal(content, isEditing && cardMountEl ? cardMountEl : mountEl)
}

function cleanupDomArtifacts() {
  if (typeof document === 'undefined') return
  try {
    document.querySelectorAll(`[${HIDDEN_ATTR}]`).forEach((el) => el.removeAttribute(HIDDEN_ATTR))
    document.querySelectorAll(`[${DIM_ATTR}]`).forEach((el) => el.removeAttribute(DIM_ATTR))
    document.querySelectorAll(`[${EDITING_ATTR}]`).forEach((el) => el.removeAttribute(EDITING_ATTR))
    document.querySelectorAll(`[${HAS_VER_ATTR}]`).forEach((el) => el.removeAttribute(HAS_VER_ATTR))
    document.querySelectorAll(`[${VER_REVEAL_ATTR}]`).forEach((el) => el.removeAttribute(VER_REVEAL_ATTR))
    document.querySelectorAll(`[${MOUNT_ATTR}]`).forEach((el) => el.remove())
    document.querySelectorAll(`[${CARD_MOUNT_ATTR}]`).forEach((el) => el.remove())
  } catch { /* best-effort */ }
}

function MessageEditController(props) {
  const sid = props && props.sessionId != null ? String(props.sessionId) : ''
  const useChat = props && typeof props.useChat === 'function' ? props.useChat : null
  const order = useChat ? useChat((s) => (s ? s.order : null)) : null
  const nodes = useChat ? useChat((s) => (s ? s.nodes : null)) : null

  const [hiddenRanges, setHiddenRanges] = useState([])
  const [hiddenTurns, setHiddenTurns] = useState([])
  const [switchers, setSwitchers] = useState([])
  const [running, setRunning] = useState(false)
  const [editing, setEditing] = useState(null) // { key, seq }
  const [editDraft, setEditDraft] = useState('')
  const [editAttachments, setEditAttachments] = useState([])
  const [modifiedFiles, setModifiedFiles] = useState([])
  const [submitting, setSubmitting] = useState(false)
  const [switching, setSwitching] = useState(false)
  const [error, setError] = useState(null)
  const [portalTargets, setPortalTargets] = useState([]) // [{ key, mountEl, rowInfo }]

  const reqSeqRef = useRef(0)
  const sessionRef = useRef(sid)
  sessionRef.current = sid

  const applyVersionState = useCallback((data) => {
    if (String(data.sessionId) !== sessionRef.current) return
    ++reqSeqRef.current
    setHiddenRanges(Array.isArray(data.hiddenRanges) ? data.hiddenRanges : [])
    setHiddenTurns(Array.isArray(data.hiddenTurns) ? data.hiddenTurns : [])
    setSwitchers(Array.isArray(data.switchers) ? data.switchers : [])
    setRunning(Boolean(data.running))
  }, [])

  useEffect(() => ensureStyleTag(), [])

  const fetchState = useCallback(async (sessionId) => {
    if (!sessionId || sessionId !== sessionRef.current) return
    const reqId = ++reqSeqRef.current
    try {
      const res = await fetch(`${API_BASE}/state?sessionId=${encodeURIComponent(sessionId)}`)
      const data = await res.json().catch(() => null)
      if (reqId !== reqSeqRef.current || !data || data.ok !== true) return
      applyVersionState(data)
    } catch { /* ignore transient network errors */ }
  }, [applyVersionState])

  // Reset & load state when switching sessions.
  useEffect(() => {
    setEditing(null)
    setError(null)
    setSubmitting(false)
    setSwitching(false)
    setModifiedFiles([])
    setEditAttachments([])
    setHiddenRanges([])
    setHiddenTurns([])
    setSwitchers([])
    cleanupDomArtifacts()
    if (!sid) return undefined
    return () => {
      ++reqSeqRef.current
      cleanupDomArtifacts()
    }
  }, [sid, fetchState])

  const rowInfos = useMemo(() => {
    if (!Array.isArray(order) || order.length === 0 || !nodes) return []
    return order.map((k) => extractClientNodeInfo(getNode(nodes, k), k))
  }, [order, nodes])

  // A cold chat may mount before its session has been attached to the host.
  const hasRows = rowInfos.length > 0
  useEffect(() => {
    if (sid && hasRows) fetchState(sid)
  }, [sid, hasRows, fetchState])

  const unbound = switchers.some((s) => s.userMsgSeq === null)
  useEffect(() => {
    if (!sid || !unbound) return
    const timer = setTimeout(() => fetchState(sid), 200)
    return () => clearTimeout(timer)
  }, [sid, rowInfos.length, unbound, fetchState])

  // Apply DOM visibility, dimming, and mount portal anchors on visible real user rows.
  useLayoutEffect(() => {
    if (typeof document === 'undefined' || !sid) {
      setPortalTargets([])
      return undefined
    }

    const syncDom = () => {
      const hiddenFlags = computeRowVisibility(rowInfos, hiddenRanges)
      const editingIndex = editing ? rowInfos.findIndex((r) => r.key === editing.key) : -1
      const nextTargets = []
      const liveMounts = new Set()
      const liveCardMounts = new Set()
      const hiddenRows = new Set()
      // Interrupted steps and tool groups can retain DOM seats without a current node.
      if (hiddenTurns.length) {
        const turns = new Set(hiddenTurns.map(String))
        for (const row of document.querySelectorAll('[data-chat-flow] [data-chat-turn]')) {
          if (turns.has(row.dataset.chatTurn)) hiddenRows.add(row)
        }
      }

      for (let i = 0; i < rowInfos.length; i++) {
        const info = rowInfos[i]
        const rowEl = findMainChatRow(info.key)
        if (!rowEl) continue

        if (hiddenFlags[i] || hiddenRows.has(rowEl)) {
          hiddenRows.add(rowEl)
          rowEl.removeAttribute(DIM_ATTR)
          rowEl.removeAttribute(EDITING_ATTR)
          continue
        }

        if (editingIndex >= 0 && i > editingIndex) {
          rowEl.setAttribute(DIM_ATTR, '1')
        } else {
          rowEl.removeAttribute(DIM_ATTR)
        }

        if (editing && editing.key === info.key) {
          rowEl.setAttribute(EDITING_ATTR, '1')
        } else {
          rowEl.removeAttribute(EDITING_ATTR)
        }

        if (info.isRealUser && Number.isSafeInteger(info.seq)) {
          const rowSwitcher = matchSwitcherToRow(switchers, info)
          const hasMultipleVersions = Boolean(rowSwitcher && rowSwitcher.total > 1)
          const nativeCtx = findNativeCopyContext(rowEl)
          const escKey = escapeAttr(info.key)

          let cardMountEl = rowEl.querySelector(`:scope > [${CARD_MOUNT_ATTR}="${escKey}"]`)
          if (!cardMountEl) {
            cardMountEl = document.createElement('div')
            cardMountEl.setAttribute(CARD_MOUNT_ATTR, info.key)
            rowEl.appendChild(cardMountEl)
          }
          liveCardMounts.add(cardMountEl)

          let mountEl = rowEl.querySelector(`[${MOUNT_ATTR}="${escKey}"]`)
          if (nativeCtx) {
            const { copyBtn, barEl } = nativeCtx
            if (!mountEl || mountEl.tagName !== 'SPAN') {
              if (mountEl) mountEl.remove()
              mountEl = document.createElement('span')
              mountEl.setAttribute(MOUNT_ATTR, info.key)
            }
            mountEl.setAttribute(INLINE_ATTR, '1')
            if (mountEl.parentElement !== barEl || mountEl.previousElementSibling !== copyBtn) {
              if (copyBtn.nextSibling) {
                barEl.insertBefore(mountEl, copyBtn.nextSibling)
              } else {
                barEl.appendChild(mountEl)
              }
            }
            mirrorNativeButtonMetrics(copyBtn, mountEl)
            syncVersionRevealAttrs(rowEl, barEl, hasMultipleVersions)
          } else {
            if (!mountEl || mountEl.tagName !== 'DIV' || mountEl.parentElement !== rowEl) {
              if (mountEl) mountEl.remove()
              mountEl = document.createElement('div')
              mountEl.setAttribute(MOUNT_ATTR, info.key)
              rowEl.insertBefore(mountEl, cardMountEl)
            }
            mountEl.removeAttribute(INLINE_ATTR)
          }

          liveMounts.add(mountEl)
          nextTargets.push({ key: info.key, mountEl, cardMountEl, rowInfo: info })
        }
      }

      for (const row of hiddenRows) row.setAttribute(HIDDEN_ATTR, '1')
      for (const row of document.querySelectorAll(`[${HIDDEN_ATTR}]`)) {
        if (!hiddenRows.has(row)) row.removeAttribute(HIDDEN_ATTR)
      }
      // Remove stale mounts from rows no longer active.
      document.querySelectorAll(`[${MOUNT_ATTR}]`).forEach((el) => {
        if (!liveMounts.has(el)) el.remove()
      })
      document.querySelectorAll(`[${CARD_MOUNT_ATTR}]`).forEach((el) => {
        if (!liveCardMounts.has(el)) el.remove()
      })

      setPortalTargets(nextTargets)
    }

    syncDom()
    const scrollRoot = document.querySelector('[data-conversation-scroll]') || document.body
    let timer = null
    const obs = typeof MutationObserver === 'function'
      ? new MutationObserver(() => {
        if (timer) clearTimeout(timer)
        timer = setTimeout(syncDom, 60)
      })
      : null
    if (obs && scrollRoot) {
      obs.observe(scrollRoot, { childList: true, subtree: true })
    }
    return () => {
      if (timer) clearTimeout(timer)
      if (obs) obs.disconnect()
    }
  }, [sid, rowInfos, hiddenRanges, hiddenTurns, switchers, editing])

  const handleStartEdit = useCallback(async (rowInfo) => {
    if (!sid || !rowInfo || !Number.isSafeInteger(rowInfo.seq)) return
    setEditing({ key: rowInfo.key, seq: rowInfo.seq })
    setEditDraft(rowInfo.text || '')
    setEditAttachments(rowInfo.attachments || [])
    setModifiedFiles([])
    setError(null)
    try {
      const res = await fetch(`${API_BASE}/inspect`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ sessionId: sid, seq: rowInfo.seq }),
      })
      const data = await res.json().catch(() => null)
      if (!data || data.ok !== true) {
        if (data?.error) setError(data.error)
        return
      }
      setEditDraft(typeof data.text === 'string' ? data.text : rowInfo.text || '')
      setEditAttachments(Array.isArray(data.attachments) ? data.attachments : [])
      setModifiedFiles(Array.isArray(data.modifiedFiles) ? data.modifiedFiles : [])
      setRunning(Boolean(data.running))
    } catch { /* keep prefilled draft */ }
  }, [sid])

  const handleCancelEdit = useCallback(() => {
    setEditing(null)
    setError(null)
    setModifiedFiles([])
    setEditAttachments([])
  }, [])

  const handleRemoveAttachment = useCallback((attachmentId) => {
    setEditAttachments((prev) => prev.filter((a) => a.attachmentId !== attachmentId))
  }, [])

  const handleSubmitEdit = useCallback(async () => {
    if (!sid || !editing || submitting) return
    if (!editDraft.trim() && editAttachments.length === 0) {
      setError('消息内容不能为空')
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      const res = await fetch(`${API_BASE}/submit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          sessionId: sid,
          seq: editing.seq,
          text: editDraft,
          keepAttachmentIds: editAttachments.map((a) => a.attachmentId),
        }),
      })
      const data = await res.json().catch(() => null)
      if (!res.ok || !data || data.ok !== true) {
        setError((data && data.error) || `重发失败 (HTTP ${res.status})`)
        return
      }
      applyVersionState(data)
      setEditing(null)
      setModifiedFiles([])
      setEditAttachments([])
    } catch (err) {
      setError(String(err?.message || err || '重发失败'))
    } finally {
      setSubmitting(false)
    }
  }, [sid, editing, submitting, editDraft, editAttachments, applyVersionState])

  const handleSwitchVersion = useCallback(async (branchPointId, targetVersionId) => {
    if (!sid || switching) return
    setSwitching(true)
    setEditing(null)
    setError(null)
    try {
      const res = await fetch(`${API_BASE}/switch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ sessionId: sid, branchPointId, targetVersionId }),
      })
      const data = await res.json().catch(() => null)
      if (res.ok && data && data.ok === true) {
        applyVersionState(data)
      }
    } finally {
      setSwitching(false)
    }
  }, [sid, switching, applyVersionState])

  return (
    <>
      {portalTargets.map(({ key, mountEl, cardMountEl, rowInfo }) => (
        <UserRowPortal
          key={key}
          mountEl={mountEl}
          cardMountEl={cardMountEl}
          rowInfo={rowInfo}
          switcher={matchSwitcherToRow(switchers, rowInfo)}
          isEditing={Boolean(editing && editing.key === key)}
          editDraft={editDraft}
          setEditDraft={setEditDraft}
          editAttachments={editAttachments}
          onRemoveAttachment={handleRemoveAttachment}
          modifiedFiles={modifiedFiles}
          running={running}
          submitting={submitting}
          switching={switching}
          error={error}
          onStartEdit={handleStartEdit}
          onCancelEdit={handleCancelEdit}
          onSubmitEdit={handleSubmitEdit}
          onSwitchVersion={handleSwitchVersion}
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
          id: 'dswb-message-edit-controller',
          order: 95,
        },
        (props) => <MessageEditController {...props} />,
      ),
    )
    return () => {
      try { dispose?.() } catch { /* ignore */ }
      cleanupDomArtifacts()
    }
  }, 'dswb: message-edit client')
}
