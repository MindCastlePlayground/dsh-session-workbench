/**
 * Fork Family Tree view registered into DSH's `conversation.view` slot
 * (appears in the top "More conversation views" `...` menu by default).
 *
 * Design highlights:
 * - Plan B Horizontal Flow Canvas: branches fan out smoothly via cubic Bezier
 *   curves (supporting 4+ branches from a single node without overlap).
 * - Long branchless turn runs (>= 3 turns) collapse by default into a
 *   multi-card stacked deck visual; clicking unfolds them in place with a
 *   staggered slide/fade animation (respecting `prefers-reduced-motion`).
 * - Zero idle overhead: before the tab is opened (or while hidden), no style
 *   tag, no fetch, no layout computation, and no canvas subtree are mounted.
 * - Short-delay teardown: 8 seconds after the tab is closed/hidden, all cached
 *   data, canvas DOM/SVG, and injected styles are unloaded automatically.
 */

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { switchEdits, VERSION_CHANGE } from '../../message-edit/switch.js'
import { activeSidechatId, requestSidechat } from '../../sidechat/navigation.js'

const VIEW_SLOT_NAME = 'conversation.view'
const VIEW_SLOT_ID = 'dswb-fork-family-tree'
const STYLE_ATTR = 'data-dswb-fft-style'
const API_URL = '/archived-sessions/fork-family-tree'
const RENAME_TITLE_API_URL = '/archived-sessions/rename-title'
const REFRESH_TITLE_API_URL = '/archived-sessions/refresh-title'
const FOLD_THRESHOLD = 3
const PAGE_SIZE = 4
const UNLOAD_DELAY_MS = 8000

const BRANCH_PALETTE = [
  { stroke: '#5b7cfa', tint: 'rgba(91,124,250,0.12)', border: 'rgba(91,124,250,0.42)', text: '#93aefb' },
  { stroke: '#4ade80', tint: 'rgba(74,222,128,0.11)', border: 'rgba(74,222,128,0.40)', text: '#86efac' },
  { stroke: '#c084fc', tint: 'rgba(192,132,252,0.11)', border: 'rgba(192,132,252,0.40)', text: '#d8b4fe' },
  { stroke: '#38bdf8', tint: 'rgba(56,189,248,0.11)', border: 'rgba(56,189,248,0.40)', text: '#7dd3fc' },
  { stroke: '#fb7185', tint: 'rgba(251,113,133,0.11)', border: 'rgba(251,113,133,0.40)', text: '#fda4af' },
  { stroke: '#fbbf24', tint: 'rgba(251,191,36,0.11)', border: 'rgba(251,191,36,0.40)', text: '#fde68a' },
]

// Single-slot short-lived warm cache (cleared automatically after UNLOAD_DELAY_MS).
let warmCache = null // { sessionId, data, expandedIds, memberIds }
const WARM_FAMILY_LRU_MAX = 5
const treePositions = new Map()
const warmFamilyLru = new Map() // rootId -> { data, memberIds, expandedIds }
let warmTeardownTimer = null
let activeStyleUsers = 0

function collectTreeMemberIds(root, out = new Set()) {
  if (!root || typeof root !== 'object') return out
  if (root.id && !root.virtual) out.add(root.id)
  if (Array.isArray(root.children)) {
    for (const c of root.children) collectTreeMemberIds(c, out)
  }
  return out
}

function patchClientTreeCurrent(tree, targetSid) {
  if (!tree || !tree.root) return tree
  if (tree.currentSessionId === targetSid) return tree
  const cloneNode = (node) => ({
    ...node,
    isCurrent: node.id === targetSid,
    children: Array.isArray(node.children) ? node.children.map(cloneNode) : [],
  })
  return { ...tree, currentSessionId: targetSid, root: cloneNode(tree.root) }
}

function lookupWarmFamily(sid) {
  if (!sid) return null
  if (warmCache && warmCache.memberIds?.has(sid) && warmCache.data) {
    return {
      data: patchClientTreeCurrent(warmCache.data, sid),
      expandedIds: warmCache.expandedIds,
    }
  }
  for (const [rootId, entry] of warmFamilyLru.entries()) {
    if (entry.memberIds?.has(sid) && entry.data) {
      warmFamilyLru.delete(rootId)
      warmFamilyLru.set(rootId, entry)
      return {
        data: patchClientTreeCurrent(entry.data, sid),
        expandedIds: entry.expandedIds,
      }
    }
  }
  return null
}

function storeWarmFamily(sid, data, expandedIds = new Set()) {
  const memberIds = collectTreeMemberIds(data?.root)
  if (sid) memberIds.add(sid)
  warmCache = { sessionId: sid, data, expandedIds, memberIds }
  const rootId = data?.root?.id || sid
  if (rootId) {
    if (warmFamilyLru.has(rootId)) warmFamilyLru.delete(rootId)
    warmFamilyLru.set(rootId, { data, memberIds, expandedIds })
    while (warmFamilyLru.size > WARM_FAMILY_LRU_MAX) {
      const oldest = warmFamilyLru.keys().next().value
      warmFamilyLru.delete(oldest)
    }
  }
}

function acquireStyleTag() {
  activeStyleUsers += 1
  if (typeof document === 'undefined') return
  let tag = document.head.querySelector(`style[${STYLE_ATTR}]`)
  if (!tag) {
    tag = document.createElement('style')
    tag.setAttribute(STYLE_ATTR, '1')
    tag.textContent = FORK_TREE_CSS
    document.head.appendChild(tag)
  }
}

function releaseStyleTag() {
  activeStyleUsers = Math.max(0, activeStyleUsers - 1)
  if (activeStyleUsers > 0 || typeof document === 'undefined') return
  try {
    document.head.querySelector(`style[${STYLE_ATTR}]`)?.remove()
  } catch { /* ignore */ }
}

function scheduleWarmTeardown() {
  if (warmTeardownTimer) clearTimeout(warmTeardownTimer)
  warmTeardownTimer = setTimeout(() => {
    warmTeardownTimer = null
    if (activeStyleUsers === 0) {
      warmCache = null
      releaseStyleTag()
    }
  }, UNLOAD_DELAY_MS)
}

function cancelWarmTeardown() {
  if (warmTeardownTimer) {
    clearTimeout(warmTeardownTimer)
    warmTeardownTimer = null
  }
}

const FORK_TREE_CSS = `
.dswb-fft-host{position:relative;display:flex;flex-direction:column;width:100%;height:100%;min-height:240px;color:var(--dsw-alias-label-primary,#e6eaf2);background:var(--dsw-alias-bg-base,transparent);overflow:hidden;box-sizing:border-box}
.dswb-fft-tb{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;padding:10px 14px;border-bottom:.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.18));background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.04));font-size:12px;flex:none}
.dswb-fft-tb-left{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.dswb-fft-stat{display:inline-flex;align-items:center;gap:4px;height:28px;padding:0 9px;border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.1));box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l2,rgba(128,128,128,.18));color:var(--dsw-alias-label-secondary,#9aa4b6);font-size:11.5px;line-height:18px;font-variant-numeric:tabular-nums}
.dswb-fft-tb-right{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.dswb-fft-btn,.dswb-fft-collapse-btn,.dswb-fft-fork-pill,.dswb-fft-menu button{appearance:none;box-sizing:border-box;font:inherit;border:0;background:transparent;cursor:pointer;transition:background-color .14s ease,color .14s ease,box-shadow .14s ease}
.dswb-fft-btn{display:inline-flex;align-items:center;justify-content:center;gap:4px;height:28px;padding:0 10px;border-radius:var(--dsw-radius-sm,8px);box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3,rgba(128,128,128,.24));color:var(--dsw-alias-label-primary,inherit);font-size:12px;font-weight:500;line-height:18px;white-space:nowrap}
@media (hover:hover){.dswb-fft-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.18))}}
.dswb-fft-btn:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.22)))}
.dswb-fft-btn:disabled{opacity:.4;cursor:not-allowed}
.dswb-fft-btn.primary{box-shadow:none;background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-state-business-primary,#5b7cfa));color:var(--dsw-alias-label-primary-foreground,#fff);font-weight:500}
@media (hover:hover){.dswb-fft-btn.primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,var(--dsw-alias-state-business-primary,#5b7cfa))}}
.dswb-fft-btn.primary:active:not(:disabled){background:var(--dsw-alias-button-primary-active,var(--dsw-alias-button-primary-hover,var(--dsw-alias-state-business-primary,#5b7cfa)))}
.dswb-fft-viewport{position:relative;flex:1;overflow:auto;cursor:grab;background-image:radial-gradient(color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 18%,transparent) 1px,transparent 1px);background-size:18px 18px}
.dswb-fft-viewport:active{cursor:grabbing}
.dswb-fft-body{position:relative;display:flex;flex:1;min-height:0}
.dswb-fft-size{position:relative;overflow:clip}
.dswb-fft-stage{position:relative;transform-origin:0 0}
.dswb-fft-map{position:absolute;right:16px;bottom:16px;display:grid;justify-items:end;gap:6px}
.dswb-fft-map-box{position:relative;width:clamp(136px,17vw,226px);height:clamp(72px,12vh,124px);background:var(--dsw-alias-bg-layer-1,Canvas);border:1px solid var(--dsw-alias-border-l2,#8884);border-radius:10px;box-shadow:0 3px 16px #0002;overflow:hidden;touch-action:none;cursor:crosshair}
.dswb-fft-map canvas{display:block;width:100%;height:100%}
.dswb-fft-map-window{position:absolute;top:0;left:0;box-sizing:border-box;border:1.5px solid var(--dsw-alias-state-business-primary,#506bda);border-radius:4px;background:#5878ed1c;box-shadow:0 0 0 240px #79859a16;cursor:grab}
.dswb-fft-map-box:active .dswb-fft-map-window{cursor:grabbing}
.dswb-fft-map button{width:28px;height:28px;padding:0;justify-content:center;background:var(--dsw-alias-bg-layer-1,Canvas);box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3,#8884),0 2px 8px #0002}
@media (hover:hover){.dswb-fft-map button:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-interactive-bg-hover))}}
.dswb-fft-map :focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#506bda));outline-offset:2px}
@media(max-width:640px){.dswb-fft-map{right:9px;bottom:9px}}
.dswb-fft-svg{position:absolute;inset:0;pointer-events:none;overflow:visible}
.dswb-fft-host *{box-sizing:border-box}
.dswb-fft-host :focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#5b7cfa));outline-offset:2px}
.dswb-fft-jump{display:flex;align-items:center;gap:6px;flex:none}
.dswb-fft-jump input{width:66px;padding:0 8px;height:28px;color:inherit;font:inherit;font-variant-numeric:tabular-nums;background:var(--dsw-alias-bg-base,transparent);border:0;box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3,#8885);border-radius:var(--dsw-radius-sm,8px)}
@media(max-width:640px){.dswb-fft-footer{flex-wrap:wrap;gap:6px}.dswb-fft-preview-text{flex-basis:100%!important}.dswb-fft-host .dswb-fft-btn{min-height:32px}.dswb-fft-tb-right{gap:4px}}
.dswb-fft-node{position:absolute;box-sizing:border-box;user-select:none}
.dswb-fft-branch-card{position:relative;display:flex;flex-direction:column;justify-content:center;gap:3px;width:100%;height:100%;padding:6px 10px 6px 13px;border-radius:10px;border:1px solid var(--fft-border);background:var(--dsw-alias-bg-layer-1,#161b26);box-shadow:0 2px 10px rgba(0,0,0,.12);color:var(--dsw-alias-label-primary,inherit);cursor:pointer;transition:box-shadow .14s ease,border-color .14s ease;overflow:hidden;text-align:left}
.dswb-fft-branch-card::before{content:"";position:absolute;left:0;top:0;bottom:0;width:3.5px;background:var(--fft-stroke)}
@media (hover:hover){.dswb-fft-branch-card:hover{box-shadow:0 5px 16px rgba(0,0,0,.2)}}
.dswb-fft-branch-card.is-current{background:color-mix(in srgb,var(--fft-stroke) 12%,var(--dsw-alias-bg-layer-1,#161b26));box-shadow:0 0 0 1.5px var(--fft-stroke),0 6px 18px rgba(0,0,0,.2)}
.dswb-fft-branch-card.is-selected{outline:2px solid var(--dsw-alias-state-business-primary,#5b7cfa);outline-offset:1px}
.dswb-fft-branch-top{display:flex;align-items:center;gap:5px;min-width:0;width:100%}
.dswb-fft-branch-idx{flex:none;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10px;font-weight:700;padding:0 5px;height:16px;line-height:16px;border-radius:4px;background:var(--fft-tint);color:var(--fft-text);border:.5px solid var(--fft-border)}
.dswb-fft-branch-title{flex:1;min-width:0;font-size:12px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dswb-fft-branch-meta{font-size:10.5px;color:var(--dsw-alias-label-tertiary,#8b95a7);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-variant-numeric:tabular-nums}
.dswb-fft-cur-tag{flex:none;font-size:10px;font-weight:600;padding:1px 5px;border-radius:4px;background:var(--dsw-alias-state-business-primary,#5b7cfa);color:var(--dsw-alias-label-on-color,#fff)}
.dswb-fft-fork-card{position:relative;display:flex;flex-direction:column;justify-content:center;gap:3px;width:100%;height:100%;padding:5px 9px;border-radius:10px;border:1.5px solid var(--fft-stroke);background:color-mix(in srgb,var(--fft-stroke) 10%,var(--dsw-alias-bg-layer-1,#161b26));color:var(--dsw-alias-label-primary,inherit);cursor:pointer;transition:box-shadow .14s ease,border-color .14s ease;overflow:hidden;text-align:left}
@media (hover:hover){.dswb-fft-fork-card:hover{box-shadow:0 4px 14px color-mix(in srgb,var(--fft-stroke) 22%,transparent)}}
.dswb-fft-fork-card.is-selected{box-shadow:0 0 0 2.5px var(--dsw-alias-state-business-primary,#5b7cfa)}
.dswb-fft-fork-top{display:flex;align-items:center;justify-content:space-between;gap:5px;width:100%}
.dswb-fft-fork-turn{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10.5px;font-weight:700;color:var(--fft-text)}
.dswb-fft-fork-pill{display:inline-flex;align-items:center;gap:3px;font-size:10px;font-weight:600;padding:1px 6px;border-radius:999px;background:color-mix(in srgb,var(--fft-stroke) 20%,var(--dsw-alias-bg-layer-1,#161b26));box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--fft-border);color:var(--fft-text);font-variant-numeric:tabular-nums;line-height:1.3}
@media (hover:hover){.dswb-fft-fork-pill:hover{background:color-mix(in srgb,var(--fft-stroke) 30%,var(--dsw-alias-bg-layer-1,#161b26))}}
.dswb-fft-origin{color:var(--dsw-alias-label-link,#4785dc);font-size:11px;font-weight:500;white-space:nowrap}
.dswb-fft-side{display:inline-flex;align-items:center;gap:4px;white-space:nowrap;flex:none;font:inherit;font-size:11px;font-weight:500;line-height:1.35;cursor:pointer;border:0;border-radius:6px;padding:2px 6px;color:var(--dsw-alias-label-link,#4785dc);background:color-mix(in srgb,currentColor 10%,transparent)}
.dswb-fft-side:hover,.dswb-fft-side[aria-expanded=true]{background:color-mix(in srgb,currentColor 19%,transparent)}
.dswb-fft-side:focus-visible{outline:2px solid currentColor;outline-offset:1px}
.dswb-fft-tb-left .dswb-fft-side{height:28px;padding:0 9px;font-size:12px}
.dswb-fft-menu-origin{display:flex;align-items:center;gap:7px;font-size:12px;padding:7px 10px 3px;font-weight:500;color:var(--dsw-alias-label-secondary,#8190a5)}
.dswb-fft-menu-origin span:first-child{flex:none;font-variant-numeric:tabular-nums}
.dswb-fft-menu-origin:not(:first-child){border-top:1px solid var(--dsw-alias-border-l1,#8883);margin-top:4px}
.dswb-fft-fork-prev{font-size:11px;line-height:1.3;color:var(--dsw-alias-label-primary,inherit);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;width:100%}
.dswb-fft-fork-group{position:absolute;border-radius:12px;border:1px dashed color-mix(in srgb,var(--fft-stroke) 32%,transparent);background:color-mix(in srgb,var(--fft-stroke) 4%,transparent);pointer-events:none;box-sizing:border-box}
.dswb-fft-fork-group-lbl{position:absolute;top:-9px;left:12px;padding:0 6px;border-radius:4px;background:var(--dsw-alias-bg-base,#111520);color:var(--fft-text);font-size:10px;font-weight:600;letter-spacing:.01em;font-variant-numeric:tabular-nums}
.dswb-fft-turn-card{display:flex;flex-direction:column;justify-content:center;gap:2px;width:100%;height:100%;padding:5px 9px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.24));background:var(--dsw-alias-bg-layer-1,#161b26);color:var(--dsw-alias-label-primary,inherit);cursor:pointer;transition:border-color .14s ease,background-color .14s ease;overflow:hidden;text-align:left}
@media (hover:hover){.dswb-fft-turn-card:hover{border-color:var(--fft-stroke)}}
.dswb-fft-turn-card.is-selected{border-color:var(--dsw-alias-state-business-primary,#5b7cfa);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-business-primary,#5b7cfa) 26%,transparent)}
.dswb-fft-turn-head{display:flex;align-items:center;justify-content:space-between;gap:4px;font-size:10px;color:var(--dsw-alias-label-tertiary,#8b95a7);font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.dswb-fft-turn-badges{display:inline-flex;align-items:center;gap:3px;min-width:0;max-width:100%}
.dswb-fft-interrupted{color:var(--dsw-alias-state-warn-primary,#c0782a);font-size:10px;line-height:16px;font-weight:600;white-space:nowrap}
.dswb-fft-turn-badges .dswb-fft-side{padding:1px 3px;font-size:10px;gap:2px}
.dswb-fft-turn-badges .dswb-fft-edit-pill{padding:0 4px;color:var(--dsw-alias-label-primary);background:var(--fft-tint)}
.dswb-fft-turn-badges .dswb-fft-goal-pill{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dswb-fft-stack-top-row .dswb-fft-stack-range{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dswb-fft-stack-top-row .dswb-fft-stack-count,.dswb-fft-stack-top-row .dswb-fft-stack-badges{flex:none}
.dswb-fft-stack-top-row .dswb-fft-stack-count{padding:1px 3px;gap:1px}
.dswb-fft-stack-top .dswb-fft-stack-top-row{gap:3px}
.dswb-fft-turn-card.is-edited,.dswb-fft-fork-card.is-edited{border-color:color-mix(in srgb,#f59e0b 65%,var(--dsw-alias-border-l2,#8885));box-shadow:3px 3px 0 color-mix(in srgb,#f59e0b 24%,var(--dsw-alias-bg-layer-1,#161b26)),6px 6px 0 color-mix(in srgb,#f59e0b 12%,var(--dsw-alias-bg-layer-1,#161b26))}
.dswb-fft-edit-pill{appearance:none;display:inline-flex;align-items:center;gap:2px;font-size:9.5px;font-weight:600;padding:0 5px;height:16px;line-height:16px;border-radius:999px;border:.5px solid color-mix(in srgb,#f59e0b 48%,transparent);background:color-mix(in srgb,#f59e0b 16%,transparent);color:color-mix(in srgb,#fbbf24 82%,var(--dsw-alias-label-primary,inherit));cursor:pointer;white-space:nowrap}
@media (hover:hover){.dswb-fft-edit-pill:hover{background:color-mix(in srgb,#f59e0b 28%,transparent)}}
.dswb-fft-goal-pill{display:inline-flex;align-items:center;gap:2px;font-size:9.5px;font-weight:600;padding:0 5px;height:16px;line-height:16px;border-radius:999px;border:.5px solid color-mix(in srgb,#14b8a6 46%,transparent);background:color-mix(in srgb,#14b8a6 15%,transparent);color:color-mix(in srgb,#2dd4bf 82%,var(--dsw-alias-label-primary,inherit));white-space:nowrap}
.dswb-fft-stack-badges{display:inline-flex;align-items:center;gap:3px;flex-wrap:nowrap;overflow:hidden}
.dswb-fft-stack-badge{display:inline-flex;align-items:center;gap:1px;font-size:9px;font-weight:600;padding:0 4px;height:14px;line-height:14px;border-radius:999px;border:.5px solid color-mix(in srgb,#14b8a6 44%,transparent);background:color-mix(in srgb,#14b8a6 14%,transparent);color:color-mix(in srgb,#2dd4bf 82%,var(--dsw-alias-label-primary,inherit));white-space:nowrap}
.dswb-fft-stack-badge.is-edit{border-color:color-mix(in srgb,#f59e0b 46%,transparent);background:color-mix(in srgb,#f59e0b 15%,transparent);color:color-mix(in srgb,#fbbf24 84%,var(--dsw-alias-label-primary,inherit))}
@keyframes dswb-fft-flow{from{stroke-dashoffset:36}to{stroke-dashoffset:0}}
.dswb-fft-flow-line{stroke-dasharray:8 10;animation:dswb-fft-flow 1.25s linear infinite;filter:drop-shadow(0 0 3px color-mix(in srgb,var(--dsw-alias-state-business-primary,#5b7cfa) 70%,transparent))}
@keyframes dswb-fft-working-pulse{0%,100%{border-color:var(--dsw-alias-state-business-primary,#5b7cfa);box-shadow:0 0 0 1.5px var(--dsw-alias-state-business-primary,#5b7cfa),0 0 12px color-mix(in srgb,var(--dsw-alias-state-business-primary,#5b7cfa) 55%,transparent)}50%{border-color:#38bdf8;box-shadow:0 0 0 2.5px #38bdf8,0 0 20px color-mix(in srgb,#38bdf8 75%,transparent)}}
.dswb-fft-branch-card.is-working,.dswb-fft-turn-card.is-working,.dswb-fft-fork-card.is-working,.dswb-fft-stack.is-working .dswb-fft-stack-top{border-color:var(--dsw-alias-state-business-primary,#5b7cfa)!important;animation:dswb-fft-working-pulse 1.5s ease-in-out infinite}
.dswb-fft-working-dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:#38bdf8;box-shadow:0 0 0 2px color-mix(in srgb,#38bdf8 30%,transparent);flex:none;animation:dswb-fft-working-pulse 1.5s ease-in-out infinite}
@media (prefers-reduced-motion:reduce){.dswb-fft-flow-line{stroke-dasharray:none;animation:none}.dswb-fft-branch-card.is-working,.dswb-fft-turn-card.is-working,.dswb-fft-fork-card.is-working,.dswb-fft-stack.is-working .dswb-fft-stack-top,.dswb-fft-working-dot{animation:none;box-shadow:0 0 0 2px var(--dsw-alias-state-business-primary,#5b7cfa)}}
.dswb-fft-edit-pop{position:fixed;box-sizing:border-box;z-index:2147483610;width:min(320px,calc(100vw - 24px));max-height:min(340px,calc(100vh - 80px));overflow-y:auto;padding:8px;border-radius:12px;background:var(--dsw-menu-surface-fill,var(--dsw-alias-bg-layer-2,#1b2230));backdrop-filter:var(--dsw-menu-backdrop-filter,blur(20px) saturate(140%));box-shadow:var(--dsw-elevation-prominent,0 10px 28px rgba(0,0,0,.38)),inset 0 0 0 1px color-mix(in srgb,#f59e0b 42%,var(--dsw-alias-border-l2,#8884));color:var(--dsw-alias-label-primary,#e6eaf2);display:flex;flex-direction:column;gap:5px}
.dswb-fft-edit-pop-hdr{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:2px 4px 5px;font-size:11px;font-weight:600;color:color-mix(in srgb,#fbbf24 80%,var(--dsw-alias-label-primary,inherit));border-bottom:.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.2))}
.dswb-fft-edit-ver{display:flex;flex:none;box-sizing:border-box;align-items:center;justify-content:space-between;gap:8px;width:100%;padding:6px 8px;border-radius:8px;border:.5px solid transparent;background:color-mix(in srgb,var(--dsw-alias-bg-layer-1,#161b26) 75%,transparent);color:inherit;font:inherit;font-size:11.5px;text-align:left;cursor:pointer;transition:background-color .14s ease,border-color .14s ease}
@media (hover:hover){.dswb-fft-edit-ver:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.16))}}
.dswb-fft-edit-ver.is-latest{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#5b7cfa) 42%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#5b7cfa) 12%,transparent)}
.dswb-fft-edit-ver-main{flex:1;min-width:0;display:flex;align-items:center;gap:5px;overflow:hidden}
.dswb-fft-edit-ver-idx{flex:none;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10px;font-weight:700;color:color-mix(in srgb,#fbbf24 80%,var(--dsw-alias-label-primary,inherit))}
.dswb-fft-edit-ver-prev{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dswb-fft-edit-ver-tag{flex:none;font-size:10px;padding:1px 6px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#5b7cfa) 20%,transparent);color:var(--dsw-alias-state-business-primary,#8da6ff);font-weight:600}
.dswb-fft-edit-ver-fork{flex:none;font-size:10px;color:#4ade80;font-weight:600}
.dswb-fft-turn-prev{font-size:11px;line-height:1.3;color:var(--dsw-alias-label-primary,inherit);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}

/* Keep the front card aligned with the branch rail. The two sheets sit in the row gap. */
.dswb-fft-deck{isolation:isolate;--sheet:var(--dsw-alias-bg-layer-1,#161b26);--edge:color-mix(in srgb,var(--fft-stroke) 60%,var(--dsw-alias-label-secondary,#9aa4b6))}
.dswb-fft-deck::before,.dswb-fft-deck::after{content:"";position:absolute;inset:0;z-index:-1;pointer-events:none;border-radius:10px;border:1px solid color-mix(in srgb,var(--edge) 65%,var(--sheet));box-shadow:0 2px 4px #0001;transition:transform .2s cubic-bezier(.22,1,.36,1)}
.dswb-fft-deck::before{transform:translate(12px,10px);background:color-mix(in srgb,var(--fft-stroke) 28%,var(--sheet))}
.dswb-fft-deck::after{transform:translate(6px,5px);background:color-mix(in srgb,var(--fft-stroke) 13%,var(--sheet))}
.dswb-fft-deck:is(:hover,:focus-within)::before{transform:translate(16px,13px)}
.dswb-fft-deck:is(:hover,:focus-within)::after{transform:translate(8px,6px)}
.dswb-fft-stack{appearance:none;display:block;position:relative;width:100%;height:100%;cursor:pointer;border:none;border-radius:10px;background:transparent;padding:0;text-align:left;color:inherit;font:inherit;overflow:visible}
.dswb-fft-stack::after{content:"";position:absolute;inset:0 -16px -13px 0;border-radius:10px}
.dswb-fft-stack-top{display:flex;flex-direction:column;justify-content:center;width:100%;height:100%;padding:5px 10px;gap:3px;border-radius:10px;border:1px solid var(--edge);background:var(--sheet);box-shadow:0 2px 5px #0001;transition:transform .2s cubic-bezier(.22,1,.36,1),border-color .16s ease}
.dswb-fft-stack:is(:hover,:focus-visible) .dswb-fft-stack-top{transform:translate(-1px,-2px);border-color:var(--fft-stroke)}
.dswb-fft-stack-top-row{display:flex;align-items:center;justify-content:space-between;gap:6px}
.dswb-fft-stack-range{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10px;font-weight:600;color:var(--fft-text)}
.dswb-fft-stack-count{display:inline-flex;align-items:center;gap:4px;font-size:10px;line-height:14px;font-weight:600;padding:1px 6px;border-radius:5px;background:var(--fft-tint);color:var(--fft-text);font-variant-numeric:tabular-nums;white-space:nowrap}
.dswb-fft-stack-prev{font-size:11px;color:var(--dsw-alias-label-secondary,#9aa4b6);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}

/* Expanded envelope + staggered card unfold animation */
@keyframes dswb-fft-envelope-in{from{opacity:0;transform:scaleX(.86)}to{opacity:1;transform:scaleX(1)}}
@keyframes dswb-fft-card-unfold{from{opacity:0;transform:translateX(-16px) scale(.92)}to{opacity:1;transform:translateX(0) scale(1)}}
.dswb-fft-expanded{position:relative;width:100%;height:100%;padding:26px 10px 8px;border-radius:11px;border:1px dashed var(--fft-border);background:color-mix(in srgb,var(--fft-stroke) 6%,transparent);display:flex;align-items:center;gap:8px;transform-origin:left center;animation:dswb-fft-envelope-in .22s cubic-bezier(.22,1,.36,1) both;box-sizing:border-box}
.dswb-fft-expanded-hdr{position:absolute;top:3px;left:10px;right:8px;display:flex;align-items:center;justify-content:space-between;font-size:10px;color:var(--fft-text)}
.dswb-fft-collapse-btn{display:inline-flex;align-items:center;justify-content:center;gap:4px;box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--fft-border);background:var(--dsw-alias-bg-layer-1,#161b26);color:var(--fft-text);border-radius:var(--dsw-radius-xs,5px);padding:0 7px;height:20px;font-size:11px;line-height:1}
@media (hover:hover){.dswb-fft-collapse-btn:hover:not(:disabled){background:var(--fft-tint)}}
.dswb-fft-collapse-btn:disabled{opacity:.4;cursor:not-allowed}
.dswb-fft-unfold-item{width:132px;height:44px;flex:none;animation:dswb-fft-card-unfold .26s cubic-bezier(.22,1,.36,1) both}

/* Bottom Preview Bar */
.dswb-fft-footer{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 14px;border-top:.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.18));background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.04));font-size:12px;min-height:48px;flex:none}
@media(max-width:640px){.dswb-fft-footer{padding-bottom:28px}}
.dswb-fft-preview-text{flex:1;min-width:0;color:var(--dsw-alias-label-secondary,#9aa4b6);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dswb-fft-preview-text strong{color:var(--dsw-alias-label-primary,inherit);font-weight:600}
.dswb-fft-empty{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;color:var(--dsw-alias-label-secondary,#8b95a7);font-size:13px;padding:24px;text-align:center}
.dswb-fft-menu{position:fixed;z-index:2147483600;box-sizing:border-box;max-width:calc(100vw - 16px);max-height:calc(100vh - 16px);overflow:auto;overscroll-behavior:contain;padding:4px;border:0;border-radius:var(--dsw-radius-md,10px);background:var(--dsw-menu-surface-fill,var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1,#161b26)));backdrop-filter:var(--dsw-menu-backdrop-filter,blur(20px) saturate(140%));color:var(--dsw-alias-label-primary,#eee);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent,var(--dsw-elevation-panel,0 8px 24px #0002));font-size:13px}
.dswb-fft-menu button{display:flex;align-items:center;gap:9px;width:100%;padding:7px 10px;min-height:34px;border-radius:var(--dsw-radius-sm,8px);color:inherit;text-align:left}
@media (hover:hover){.dswb-fft-menu button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,#8882)}}
.dswb-fft-menu button:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover,#8882))}
.dswb-fft-menu button:focus-visible{background:var(--dsw-alias-interactive-bg-hover,#8882);outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#5b7cfa));outline-offset:-2px}
.dswb-fft-menu button:disabled{opacity:.4;cursor:not-allowed}
.dswb-fft-menu svg{flex:none;color:var(--dsw-alias-state-business-primary,#5b7cfa)}
.dswb-fft-menu-num{flex:none;color:var(--dsw-alias-state-business-primary,#5b7cfa);font-size:12px;font-weight:600;font-variant-numeric:tabular-nums}
.dswb-fft-menu-text{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dswb-fft-menu-label{padding:5px 10px;font-size:11px;color:var(--dsw-alias-label-secondary,#9aa4b6);border-bottom:1px solid var(--dsw-alias-border-l1,#8883);margin-bottom:3px}
.dswb-fft-menu-sep{height:var(--dsh-hairline-width,.5px);margin:4px 6px;background:var(--dsw-alias-border-l1,rgba(128,128,128,.2))}
.dswb-fft-menu-sub{padding:4px 10px 2px;font-size:10.5px;font-weight:600;color:var(--dsw-alias-label-tertiary,#8b95a7);letter-spacing:.02em}
.dswb-fft-menu-pages{display:flex;align-items:center;justify-content:space-between;font-size:12px;border-top:1px solid var(--dsw-alias-border-l1,#8883);margin-top:3px}
.dswb-fft-menu-pages button{width:auto}
.dswb-fft-branch-busy{flex:none;display:inline-flex;align-items:center;color:var(--dsw-alias-state-business-primary,#5b7cfa)}
@keyframes dswb-fft-spin{to{transform:rotate(360deg)}}
.dswb-fft-spin{animation:dswb-fft-spin .85s linear infinite;flex:none}
@keyframes dswb-fft-pop-in{from{opacity:0;transform:translateY(-4px) scale(.98)}}
.dswb-fft-rename-pop{position:fixed;z-index:2147483601;width:min(320px,calc(100vw - 16px));max-height:calc(100vh - 16px);overflow:auto;box-sizing:border-box;padding:12px;display:flex;flex-direction:column;gap:10px;border:0;border-radius:var(--dsw-radius-md,10px);background:var(--dsw-menu-surface-fill,var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1,#161b26)));backdrop-filter:var(--dsw-menu-backdrop-filter,blur(20px) saturate(140%));color:var(--dsw-alias-label-primary,#eee);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent,var(--dsw-elevation-panel,0 8px 24px #0002));font-size:13px;animation:dswb-fft-pop-in .14s cubic-bezier(.16,1,.3,1)}
.dswb-fft-rename-pop *{box-sizing:border-box}
.dswb-fft-rename-pop :focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#5b7cfa));outline-offset:2px}
.dswb-fft-rename-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.dswb-fft-rename-title{margin:0;font-size:12.5px;font-weight:600;line-height:18px;color:var(--dsw-alias-label-primary,inherit);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dswb-fft-rename-close{appearance:none;box-sizing:border-box;width:24px;height:24px;padding:0;border:0;border-radius:var(--dsw-radius-xs,6px);background:transparent;color:var(--dsw-alias-label-tertiary,#8b95a7);display:inline-flex;align-items:center;justify-content:center;cursor:pointer;flex:none;transition:background-color .14s ease,color .14s ease}
@media (hover:hover){.dswb-fft-rename-close:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.18));color:var(--dsw-alias-label-primary,inherit)}}
.dswb-fft-rename-close:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.22)))}
.dswb-fft-rename-close:disabled{opacity:.4;cursor:not-allowed}
.dswb-fft-rename-form{display:flex;flex-direction:column;gap:8px;margin:0}
.dswb-fft-rename-input{box-sizing:border-box;appearance:none;width:100%;height:32px;padding:0 10px;border:0;border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-base,var(--dsw-alias-bg-layer-1,transparent));box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3,rgba(128,128,128,.28));color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:13px;line-height:20px;transition:box-shadow .14s ease,background-color .14s ease}
.dswb-fft-rename-input::placeholder{color:var(--dsw-alias-label-tertiary,#8b95a7)}
.dswb-fft-rename-input:focus{outline:none;box-shadow:inset 0 0 0 1.5px var(--dsw-alias-state-business-primary,#5b7cfa),0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-business-primary,#5b7cfa) 16%,transparent)}
.dswb-fft-rename-input:disabled{opacity:.6;cursor:not-allowed}
.dswb-fft-rename-err{padding:6px 9px;border-radius:var(--dsw-radius-sm,8px);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ef4444) 10%,transparent);box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) color-mix(in srgb,var(--dsw-alias-state-error-primary,#ef4444) 42%,transparent);color:var(--dsw-alias-state-error-primary,#ef4444);font-size:11.5px;line-height:1.45;word-break:break-word}
.dswb-fft-rename-acts{display:flex;align-items:center;justify-content:flex-end;gap:6px}
@keyframes dswb-fft-toast-in{from{opacity:0;transform:translate(-50%,-6px)}}
.dswb-fft-toast{position:absolute;top:12px;left:50%;transform:translateX(-50%);z-index:20;display:inline-flex;align-items:center;gap:8px;max-width:min(460px,calc(100% - 24px));padding:7px 8px 7px 12px;border-radius:var(--dsw-radius-md,10px);background:var(--dsw-menu-surface-fill,var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1,#161b26)));backdrop-filter:var(--dsw-menu-backdrop-filter,blur(18px) saturate(140%));box-shadow:var(--dsw-elevation-panel,0 8px 24px rgba(0,0,0,.2)),inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l2,rgba(128,128,128,.24));color:var(--dsw-alias-label-primary,inherit);font-size:12px;line-height:1.4;animation:dswb-fft-toast-in .16s cubic-bezier(.16,1,.3,1)}
.dswb-fft-toast.is-error{color:var(--dsw-alias-state-error-primary,#ef4444);box-shadow:var(--dsw-elevation-panel,0 8px 24px rgba(0,0,0,.2)),inset 0 0 0 1px color-mix(in srgb,var(--dsw-alias-state-error-primary,#ef4444) 45%,transparent)}
.dswb-fft-toast.is-success{box-shadow:var(--dsw-elevation-panel,0 8px 24px rgba(0,0,0,.2)),inset 0 0 0 1px color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 42%,transparent)}
.dswb-fft-toast-ico{flex:none;display:inline-flex}
.dswb-fft-toast.is-success .dswb-fft-toast-ico{color:var(--dsw-alias-state-success-primary,#16a34a)}
.dswb-fft-toast-msg{min-width:0;overflow:hidden;text-overflow:ellipsis;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;word-break:break-word}
@media(max-width:640px){.dswb-fft-rename-pop .dswb-fft-btn{min-height:32px}.dswb-fft-rename-input{height:36px;font-size:14px}.dswb-fft-rename-close{width:30px;height:30px}}
@media (prefers-reduced-motion:reduce){.dswb-fft-stage,.dswb-fft-btn,.dswb-fft-collapse-btn,.dswb-fft-fork-pill,.dswb-fft-menu button,.dswb-fft-deck::before,.dswb-fft-deck::after,.dswb-fft-stack-top,.dswb-fft-expanded,.dswb-fft-unfold-item,.dswb-fft-spin,.dswb-fft-rename-pop,.dswb-fft-rename-close,.dswb-fft-rename-input,.dswb-fft-toast{animation:none !important;transition:none !important}}
`

/**
 * Segment a branch's own turns into individual fork/turn nodes and collapsible
 * stacked-card runs whenever >= `foldThreshold` consecutive turns have no fork.
 */
export function segmentBranchTurns(sessionId, ownTurns, forkTurnsSet, foldThreshold = FOLD_THRESHOLD, sideTurns = null) {
  const turns = Array.isArray(ownTurns) ? ownTurns : []
  const segments = []
  let run = []

  const flushRun = () => {
    if (!run.length) return
    if (run.length >= foldThreshold) {
      segments.push({
        kind: 'fold',
        // A growing deck keeps its expansion and page selection.
        id: `${sessionId}:fold-${run[0].turn}`,
        firstTurn: run[0].turn,
        lastTurn: run[run.length - 1].turn,
        turns: run,
      })
    } else {
      for (const t of run) {
        segments.push({ kind: 'turn', id: `${sessionId}:t${t.turn}`, turn: t })
      }
    }
    run = []
  }

  for (const t of turns) {
    if (forkTurnsSet.has(t.turn)) {
      flushRun()
      segments.push({ kind: 'fork', id: `${sessionId}:fork-${t.turn}`, turn: t })
    } else if (sideTurns?.has(t.turn) || t.editHistory || t.interrupted) {
      flushRun()
      segments.push({ kind: 'turn', id: sessionId + ':t' + t.turn, turn: t })
    } else {
      run.push(t)
    }
  }
  flushRun()
  return segments
}

const LAYOUT = {
  PAD_X: 28,
  PAD_Y: 32,
  ROW_HEIGHT: 86,
  GROUP_GAP_Y: 16,
  GROUP_PAD_TOP: 14,
  GROUP_PAD_BOTTOM: 10,
  GROUP_PAD_X: 12,
  BRANCH_W: 204,
  BRANCH_H: 48,
  TURN_W: 136,
  TURN_H: 46,
  STACK_W: 178,
  STACK_H: 50,
  FORK_W: 156,
  FORK_H: 48,
  EXPANDED_H: 80,
  EXPANDED_CARD_STEP: 140,
  EXPANDED_PAD_X: 22,
  GAP_X: 28,
  TRUNK_OFFSET_X: 22,
  FORK_BRANCH_GAP_X: 44,
  ELBOW_RADIUS: 12,
}

/**
 * Compute deterministic, crossing-free 2D coordinates for all branches, segments,
 * multi-branch fork groups, and metro-rail bus edges.
 *
 * Key properties for single-turn multi-branch clarity:
 * - Fork points render as rich preview cards with a clean bottom trunk exit.
 * - Multiple fork points on the same branch lay out rightmost-first so vertical
 *   bus rails NEVER cross sibling branch cards or horizontal connectors.
 * - Single-turn multi-branch siblings (fanout >= 2) share one vertical metro-rail
 *   trunk framed in a subtle group lane with `#1/#2/...` badges and collapsible toggle.
 */
export function computeHorizontalLayout(root, expandedIds, collapsedForkIds = null, sidesBySession = new Map()) {
  if (!root) return { width: 640, height: 240, items: [], edges: [], groups: [], foldIds: [], currentPos: null }

  const expanded = expandedIds instanceof Set ? expandedIds : new Set()
  const collapsedForks = collapsedForkIds instanceof Set ? collapsedForkIds : new Set()
  const items = []
  const edges = []
  const groups = []
  const foldIds = []
  let currentPos = null
  let colorCounter = 0

  const prepare = (node) => {
    const color = BRANCH_PALETTE[colorCounter % BRANCH_PALETTE.length]
    colorCounter += 1
    const childrenByTurn = new Map()
    const unanchoredChildren = []
    for (const child of node.children || []) {
      if (Number.isSafeInteger(child.forkTurn)) {
        if (!childrenByTurn.has(child.forkTurn)) childrenByTurn.set(child.forkTurn, [])
        childrenByTurn.get(child.forkTurn).push(child)
      } else {
        unanchoredChildren.push(child)
      }
    }

    const forkTurnsSet = new Set(childrenByTurn.keys())
    const sideTurns = sidesBySession.get(node.id)
    const segments = segmentBranchTurns(node.id, node.ownTurns, forkTurnsSet, FOLD_THRESHOLD, sideTurns)
    for (const seg of segments) {
      if (seg.kind === 'fold') foldIds.push(seg.id)
    }

    // Ensure every child group whose forkTurn wasn't in ownTurns still attaches cleanly.
    const placedTurns = new Set(segments.filter((s) => s.kind === 'fork').map((s) => s.turn.turn))
    for (const [turnNum, kids] of childrenByTurn.entries()) {
      if (!placedTurns.has(turnNum)) {
        unanchoredChildren.push(...kids)
      }
    }

    // Compute total vertical height needed by this node and all its visible descendants.
    let childRowsHeight = 0
    const visibleGroupLists = []
    for (const seg of segments) {
      if (seg.kind === 'fork') {
        const kids = childrenByTurn.get(seg.turn.turn) || []
        if (kids.length && !collapsedForks.has(seg.id)) {
          visibleGroupLists.push(kids)
        }
      }
    }
    if (unanchoredChildren.length) visibleGroupLists.push(unanchoredChildren)

    let containsCurrent = Boolean(node.isCurrent)
    for (let gIdx = 0; gIdx < visibleGroupLists.length; gIdx++) {
      const kids = visibleGroupLists[gIdx]
      const isMulti = kids.length >= 2
      if (isMulti) childRowsHeight += LAYOUT.GROUP_PAD_TOP + LAYOUT.GROUP_PAD_BOTTOM
      // Prepare only visible subtrees. Hidden fan-outs need just their count.
      for (let k = 0; k < kids.length; k++) {
        kids[k] = prepare(kids[k])
        if (kids[k].containsCurrent) containsCurrent = true
        childRowsHeight += kids[k].subtreeHeight
      }
      if (gIdx > 0) childRowsHeight += LAYOUT.GROUP_GAP_Y
    }
    let currentForkSegIndex = -1
    if (!node.isCurrent && containsCurrent) {
      for (let i = 0; i < segments.length; i += 1) {
        const seg = segments[i]
        if (seg.kind === 'fork') {
          const kids = childrenByTurn.get(seg.turn.turn) || []
          if (kids.some((k) => k.containsCurrent)) {
            currentForkSegIndex = i
            break
          }
        }
      }
    }
    const ownHeight = LAYOUT.ROW_HEIGHT
    const subtreeHeight = ownHeight + childRowsHeight

    return {
      node,
      color,
      segments,
      childrenByTurn,
      unanchoredChildren,
      subtreeHeight,
      containsCurrent,
      currentForkSegIndex,
    }
  }

  const rootPrep = prepare(root)
  let maxX = 520
  let maxY = 200

  const place = (prep, startX, topY, siblingMeta = null) => {
    const { node, color, segments, childrenByTurn, unanchoredChildren, containsCurrent, currentForkSegIndex } = prep
    const centerY = topY + Math.round(LAYOUT.ROW_HEIGHT / 2)
    let cursorX = startX

    // 1. Branch header card
    items.push({
      kind: 'branch',
      id: `branch:${node.id}`,
      x: cursorX,
      y: centerY - Math.round(LAYOUT.BRANCH_H / 2),
      w: LAYOUT.BRANCH_W,
      h: LAYOUT.BRANCH_H,
      node,
      color,
      isCurrentPath: containsCurrent,
      siblingIndex: siblingMeta ? siblingMeta.index : 0,
      siblingCount: siblingMeta ? siblingMeta.total : 1,
    })
    if (node.isCurrent) {
      currentPos = { x: cursorX, y: centerY }
    }
    let prevRightX = cursorX + LAYOUT.BRANCH_W
    cursorX = prevRightX + LAYOUT.GAP_X

    const forkAnchors = [] // [{ id, turnNum, trunkX, bottomY, color, kids, collapsed }]

    // 2. Place segments horizontally along this branch
    for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
      const seg = segments[segIdx]
      let segW = LAYOUT.TURN_W
      let segH = LAYOUT.TURN_H
      if (seg.kind === 'fork') {
        segW = LAYOUT.FORK_W
        segH = LAYOUT.FORK_H
      } else if (seg.kind === 'fold') {
        if (expanded.has(seg.id)) {
          segW = Math.min(PAGE_SIZE, seg.turns.length) * LAYOUT.EXPANDED_CARD_STEP + LAYOUT.EXPANDED_PAD_X
          segH = LAYOUT.EXPANDED_H
        } else {
          segW = LAYOUT.STACK_W
          segH = LAYOUT.STACK_H
        }
      }

      if (seg.turn && sidesBySession.get(node.id)?.get(seg.turn.turn)?.length) segW += 58
      const edgeOnCurrentPath = Boolean(node.isCurrent || (containsCurrent && currentForkSegIndex >= 0 && segIdx <= currentForkSegIndex))

      // Horizontal connector from previous item to this segment
      edges.push({
        kind: seg.kind === 'fold' && !expanded.has(seg.id) ? 'dashed' : 'solid',
        x1: prevRightX,
        y1: centerY,
        x2: cursorX,
        y2: centerY,
        color: color.stroke,
        isCurrentPath: edgeOnCurrentPath,
      })

      const kids = seg.kind === 'fork' ? (childrenByTurn.get(seg.turn.turn) || []) : []
      const isForkCollapsed = seg.kind === 'fork' && collapsedForks.has(seg.id)
      const segTopY = centerY - Math.round(segH / 2)
      items.push({
        kind: seg.kind === 'fold' ? (expanded.has(seg.id) ? 'expanded' : 'fold') : seg.kind,
        id: seg.id,
        x: cursorX,
        y: segTopY,
        w: segW,
        h: segH,
        seg,
        node,
        color,
        fanout: kids.length,
        collapsed: isForkCollapsed,
        isLastSegment: segIdx === segments.length - 1,
      })

      if (seg.kind === 'fork' && kids.length > 0 && !isForkCollapsed) {
        forkAnchors.push({
          id: seg.id,
          turnNum: seg.turn.turn,
          trunkX: cursorX + LAYOUT.TRUNK_OFFSET_X,
          bottomY: segTopY + segH,
          color,
          kids,
        })
      }

      prevRightX = cursorX + segW
      cursorX = prevRightX + LAYOUT.GAP_X
    }

    if (unanchoredChildren.length > 0) {
      forkAnchors.unshift({
        id: `${node.id}:unanchored`,
        turnNum: null,
        trunkX: startX + LAYOUT.TRUNK_OFFSET_X,
        bottomY: centerY + Math.round(LAYOUT.BRANCH_H / 2),
        color,
        kids: unanchoredChildren,
      })
    }

    let branchMaxRightX = prevRightX
    maxX = Math.max(maxX, prevRightX + LAYOUT.PAD_X)
    maxY = Math.max(maxY, topY + LAYOUT.ROW_HEIGHT + LAYOUT.PAD_Y)

    // 3. Place child fork groups RIGHTMOST-FIRST so vertical bus rails never cross sibling cards
    const orderedAnchors = [...forkAnchors].reverse()
    let childTopY = topY + LAYOUT.ROW_HEIGHT
    for (let aIdx = 0; aIdx < orderedAnchors.length; aIdx++) {
      const anchor = orderedAnchors[aIdx]
      if (aIdx > 0) childTopY += LAYOUT.GROUP_GAP_Y

      const isMulti = anchor.kids.length >= 2
      const groupStartY = childTopY
      if (isMulti) childTopY += LAYOUT.GROUP_PAD_TOP

      const childStartX = anchor.trunkX + LAYOUT.FORK_BRANCH_GAP_X
      let groupMaxRightX = childStartX + LAYOUT.BRANCH_W
      let lastKidCenterY = anchor.bottomY
      const kidCenters = []

      let currentKidCenterY = null
      for (let kIdx = 0; kIdx < anchor.kids.length; kIdx++) {
        const kid = anchor.kids[kIdx]
        const kidCenterY = childTopY + Math.round(LAYOUT.ROW_HEIGHT / 2)
        const kidOnCurrentPath = Boolean(kid.containsCurrent)
        if (kidOnCurrentPath) currentKidCenterY = kidCenterY
        kidCenters.push({ y: kidCenterY, color: kid.color.stroke, isCurrentPath: kidOnCurrentPath })
        lastKidCenterY = kidCenterY

        const subMaxRight = place(
          kid,
          childStartX,
          childTopY,
          { index: kIdx + 1, total: anchor.kids.length },
        )
        groupMaxRightX = Math.max(groupMaxRightX, subMaxRight)
        childTopY += kid.subtreeHeight
      }

      // Single clean vertical bus trunk from fork bottom down to the last sibling's elbow
      edges.push({
        kind: 'trunk',
        x: anchor.trunkX,
        y1: anchor.bottomY,
        y2: Math.max(anchor.bottomY, lastKidCenterY - LAYOUT.ELBOW_RADIUS),
        color: anchor.color.stroke,
        isCurrentPath: false,
      })
      if (currentKidCenterY !== null) {
        edges.push({
          kind: 'trunk',
          x: anchor.trunkX,
          y1: anchor.bottomY,
          y2: Math.max(anchor.bottomY, currentKidCenterY - LAYOUT.ELBOW_RADIUS),
          color: anchor.color.stroke,
          isCurrentPath: true,
        })
      }

      // Crisp rounded-elbow horizontal spurs into each sibling branch card
      for (const kc of kidCenters) {
        edges.push({
          kind: 'elbow',
          x1: anchor.trunkX,
          y1: Math.max(anchor.bottomY, kc.y - LAYOUT.ELBOW_RADIUS),
          x2: childStartX,
          y2: kc.y,
          r: LAYOUT.ELBOW_RADIUS,
          color: kc.color,
          isCurrentPath: kc.isCurrentPath,
        })
      }

      if (isMulti) {
        const groupEndY = childTopY + LAYOUT.GROUP_PAD_BOTTOM
        groups.push({
          id: `group:${anchor.id}`,
          x: childStartX - LAYOUT.GROUP_PAD_X,
          y: groupStartY,
          w: (groupMaxRightX - childStartX) + LAYOUT.GROUP_PAD_X * 2,
          h: groupEndY - groupStartY,
          label: anchor.turnNum != null
            ? `T${anchor.turnNum} · ${anchor.kids.length} 个并行分支`
            : `${anchor.kids.length} 个并行分支`,
          color: anchor.color,
        })
        childTopY = groupEndY
        maxX = Math.max(maxX, groupMaxRightX + LAYOUT.GROUP_PAD_X + LAYOUT.PAD_X)
        maxY = Math.max(maxY, groupEndY + LAYOUT.PAD_Y)
      }
      branchMaxRightX = Math.max(branchMaxRightX, groupMaxRightX)
    }

    return branchMaxRightX
  }

  place(rootPrep, LAYOUT.PAD_X, LAYOUT.PAD_Y, null)

  return {
    width: maxX + 40,
    height: maxY + 24,
    items,
    edges,
    groups,
    foldIds,
    currentPos,
  }
}

/**
 * Immutably update a branch node's title in the fork family tree without
 * changing other nodes' references or layout/collapse state.
 */
export function updateTreeNodeTitle(node, targetId, nextTitle) {
  if (!node || !targetId) return node
  let changed = false
  const nextChildren = Array.isArray(node.children)
    ? node.children.map((child) => {
      const updated = updateTreeNodeTitle(child, targetId, nextTitle)
      if (updated !== child) changed = true
      return updated
    })
    : node.children
  const isTarget = String(node.id) === String(targetId)
  if (!isTarget && !changed) return node
  return {
    ...node,
    ...(isTarget ? { title: nextTitle } : null),
    ...(changed ? { children: nextChildren } : null),
  }
}

async function postTitleAction(url, payload) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(payload),
  })
  let rawText = ''
  let json = null
  try {
    rawText = await res.text()
    json = rawText ? JSON.parse(rawText) : null
  } catch {
    json = null
  }
  if (!res.ok || !json || json.ok !== true || json.error) {
    const errMsg = (json && typeof json.error === 'string' && json.error.trim())
      || (rawText && !rawText.trim().startsWith('<') ? rawText.trim().slice(0, 200) : '')
      || `操作失败 (HTTP ${res.status})`
    throw new Error(errMsg)
  }
  const nextTitle = typeof json.title === 'string' ? json.title.trim() : ''
  if (!nextTitle) {
    throw new Error('服务端未返回有效标题')
  }
  const updatedId = json.sessionId != null && String(json.sessionId)
    ? String(json.sessionId)
    : String(payload.sessionId)
  return { sessionId: updatedId, title: nextTitle }
}

function RenameIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M8.6 2.8H3.8c-.83 0-1.5.67-1.5 1.5v7.9c0 .83.67 1.5 1.5 1.5h7.9c.83 0 1.5-.67 1.5-1.5V7.4" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M11.6 2.4l2 2-5.4 5.4-2.4.4.4-2.4 5.4-5.4z" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function AutoRenameIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M8.5 2.2l.85 2.65a2 2 0 0 0 1.3 1.3l2.65.85-2.65.85a2 2 0 0 0-1.3 1.3L8.5 11.8l-.85-2.65a2 2 0 0 0-1.3-1.3L3.7 7l2.65-.85a2 2 0 0 0 1.3-1.3L8.5 2.2Z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <path d="M3.3 11.4l.4 1.15 1.15.4-1.15.4-.4 1.15-.4-1.15-1.15-.4 1.15-.4.4-1.15Z" fill="currentColor" />
    </svg>
  )
}

function SpinnerIcon({ size = 14 }) {
  return (
    <svg className="dswb-fft-spin" width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeOpacity="0.24" strokeWidth="1.6" />
      <path d="M8 2.5A5.5 5.5 0 0 1 13.5 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  )
}

function CloseIcon({ size = 13 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  )
}

function CheckIcon({ size = 14 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M3.2 8.4l3.1 3.1 6.5-6.6" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function TurnJumpMenu({ menu, onClose, openSession, onRename, onAutoRename, busyKind }) {
  const { node, turns = [], allowRename = false, anchor, x, y, sides } = menu
  const rows = sides ? sides.flatMap(side => side.turns.map(turn => ({ side, turn }))) : turns.map(turn => ({ node, turn }))
  const ref = useRef(null)
  const [page, setPage] = useState(0)
  const pageSize = 8
  const pages = Math.ceil(rows.length / pageSize)
  const hasTurns = turns.length > 0
  const single = !sides && turns.length === 1
  const isBusy = Boolean(busyKind)
  const showHeader = allowRename || turns.length > 1

  useLayoutEffect(() => {
    const popup = ref.current
    if (!popup || typeof window === 'undefined') return
    const { offsetWidth: width, offsetHeight: height } = popup
    popup.style.left = Math.max(8, Math.min(x, window.innerWidth - width - 8)) + 'px'
    popup.style.top = Math.max(8, y + height + 8 <= window.innerHeight ? y : y - height) + 'px'
    popup.scrollTop = 0
    popup.querySelector('[role=menuitem]:not(:disabled)')?.focus({ preventScroll: true })
  }, [page, x, y, allowRename])

  useEffect(() => {
    const outside = e => { if (!ref.current?.contains(e.target)) onClose() }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('scroll', outside, true)
    window.addEventListener('blur', onClose)
    window.addEventListener('resize', onClose)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('scroll', outside, true)
      window.removeEventListener('blur', onClose)
      window.removeEventListener('resize', onClose)
    }
  }, [onClose])

  const handleKey = e => {
    if (e.key === 'Escape' || e.key === 'Tab') {
      if (e.key === 'Escape') e.preventDefault()
      e.stopPropagation()
      onClose()
      anchor?.focus?.({ preventScroll: true })
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
    e.preventDefault()
    e.stopPropagation()
    const items = [...ref.current.querySelectorAll('button:not(:disabled)')]
    if (!items.length) return
    const index = items.indexOf(document.activeElement)
    const step = e.key === 'ArrowDown' ? 1 : -1
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : (index + step + items.length) % items.length
    items[next]?.focus()
  }

  return createPortal(
    <div
      className="dswb-fft-menu"
      role="menu"
      aria-label={sides ? '侧聊轮次' : allowRename ? '分支操作与轮次跳转' : '跳转到轮次'}
      ref={ref}
      style={{
        width: sides ? 320 : turns.length > 1 ? 284 : (allowRename ? undefined : 'max-content'),
        minWidth: allowRename && turns.length <= 1 ? 204 : undefined,
        maxWidth: allowRename && turns.length <= 1 ? 'min(284px, calc(100vw - 16px))' : undefined,
      }}
      onKeyDown={handleKey}
      onContextMenu={e => e.preventDefault()}
    >
      {showHeader && (
        <div className="dswb-fft-menu-label dswb-fft-menu-text" title={node.title}>
          {allowRename ? node.title : `跳转到轮次 · ${node.title}`}
        </div>
      )}
      {allowRename && (
        <>
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            disabled={isBusy}
            onClick={() => {
              onClose()
              onRename?.(node, anchor, x, y)
            }}
          >
            {busyKind === 'rename' ? <SpinnerIcon size={15} /> : <RenameIcon />}
            <span className="dswb-fft-menu-text">{busyKind === 'rename' ? '正在重命名…' : '重命名'}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            disabled={isBusy}
            onClick={() => {
              onClose()
              onAutoRename?.(node)
            }}
          >
            {busyKind === 'refresh' ? <SpinnerIcon size={15} /> : <AutoRenameIcon />}
            <span className="dswb-fft-menu-text">{busyKind === 'refresh' ? '正在生成标题…' : '自动重命名'}</span>
          </button>
        </>
      )}
      {allowRename && hasTurns && (
        <>
          <div className="dswb-fft-menu-sep" role="separator" />
          {!single && <div className="dswb-fft-menu-sub">跳转到轮次</div>}
        </>
      )}
      {rows.slice(page * pageSize, (page + 1) * pageSize).map(({ turn: t, side }, index) => (
        <React.Fragment key={(side?.id ?? node.id) + ':' + t.turn}>
        {side && (!index || rows[page * pageSize + index - 1].side !== side) && (
          <div className="dswb-fft-menu-origin">
            <span>来源 T{side.sourceTurn.turn}</span>
            <span className="dswb-fft-menu-text">{side.title && side.title !== '侧边对话' ? side.title : side.sourceTurn.preview || '侧聊'}</span>
          </div>
        )}
        <button type="button" role="menuitem" tabIndex={-1} title={t.preview}
          aria-label={side ? '侧聊第 ' + t.turn + ' 轮 · ' + t.preview : '跳转到第 ' + t.turn + ' 轮'}
          onClick={() => { onClose(); openSession(side ?? node, t) }}>
          {single ? (
            <>
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M2 13v-3a5 5 0 0 1 5-5h7m-4-4 4 4-4 4" />
              </svg>
              跳转到第 {t.turn} 轮
            </>
          ) : (
            <>
              <span className="dswb-fft-menu-num">第 {t.turn} 轮</span>
              <span className="dswb-fft-menu-text">{t.preview}</span>
            </>
          )}
        </button>
        </React.Fragment>
      ))}
      {pages > 1 && (
        <div className="dswb-fft-menu-pages">
          <button type="button" role="menuitem" tabIndex={-1} disabled={!page} onClick={() => setPage(page - 1)}>上一页</button>
          <span>{page + 1} / {pages}</span>
          <button type="button" role="menuitem" tabIndex={-1} disabled={page + 1 === pages} onClick={() => setPage(page + 1)}>下一页</button>
        </div>
      )}
    </div>,
    document.body,
  )
}

function BranchRenamePopover({ state, busy, onClose, onSubmit }) {
  const { sessionId, initialTitle, anchor, x, y } = state
  const [draft, setDraft] = useState(initialTitle || '')
  const [localError, setLocalError] = useState('')
  const popRef = useRef(null)
  const inputRef = useRef(null)
  const composingRef = useRef(false)
  const busyRef = useRef(busy)
  busyRef.current = busy

  useLayoutEffect(() => {
    const popup = popRef.current
    if (!popup || typeof window === 'undefined') return
    const rect = anchor?.isConnected ? anchor.getBoundingClientRect() : { left: x, top: y, bottom: y }
    const { offsetWidth: width, offsetHeight: height } = popup
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))
    const canBelow = rect.bottom + 6 + height + 8 <= window.innerHeight
    const canAbove = rect.top - 6 - height >= 8
    const top = canBelow
      ? rect.bottom + 6
      : (canAbove ? rect.top - 6 - height : Math.max(8, window.innerHeight - height - 8))
    popup.style.left = Math.round(left) + 'px'
    popup.style.top = Math.round(top) + 'px'
  }, [anchor, x, y, localError])

  useLayoutEffect(() => {
    const input = inputRef.current
    if (!input) return
    input.focus({ preventScroll: true })
    input.select?.()
  }, [])

  useEffect(() => {
    const onPointerDown = (e) => {
      if (busyRef.current) return
      if (!popRef.current?.contains(e.target)) onClose(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [onClose])

  const submitForm = async (e) => {
    if (e) e.preventDefault()
    if (busy) return
    const trimmed = draft.trim()
    if (!trimmed) {
      setLocalError('请输入分支标题')
      inputRef.current?.focus?.({ preventScroll: true })
      return
    }
    if (trimmed === (initialTitle || '').trim()) {
      onClose(true)
      return
    }
    setLocalError('')
    const errMsg = await onSubmit(sessionId, trimmed)
    if (errMsg) {
      setLocalError(errMsg)
      requestAnimationFrame(() => inputRef.current?.focus?.({ preventScroll: true }))
    }
  }

  return createPortal(
    <div
      ref={popRef}
      className="dswb-fft-rename-pop"
      role="dialog"
      aria-modal="false"
      aria-label="重命名分支"
      onPointerDown={e => e.stopPropagation()}
      onClick={e => e.stopPropagation()}
      onContextMenu={e => e.preventDefault()}
      onKeyDown={(e) => {
        if (e.nativeEvent?.isComposing || e.keyCode === 229 || composingRef.current) return
        e.stopPropagation()
        if (e.key === 'Escape') {
          e.preventDefault()
          if (!busy) onClose(true)
        }
      }}
    >
      <div className="dswb-fft-rename-head">
        <h3 className="dswb-fft-rename-title">重命名分支</h3>
        <button
          type="button"
          className="dswb-fft-rename-close"
          disabled={busy}
          aria-label="关闭重命名表单 (Esc)"
          title="关闭 (Esc)"
          onClick={() => !busy && onClose(true)}
        >
          <CloseIcon size={13} />
        </button>
      </div>
      <form className="dswb-fft-rename-form" onSubmit={submitForm}>
        <input
          ref={inputRef}
          type="text"
          className="dswb-fft-rename-input"
          value={draft}
          disabled={busy}
          placeholder="输入分支名称"
          aria-label="分支名称"
          onCompositionStart={() => { composingRef.current = true }}
          onCompositionEnd={() => { composingRef.current = false }}
          onChange={(e) => {
            setDraft(e.target.value)
            if (localError) setLocalError('')
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent?.isComposing || e.keyCode === 229 || composingRef.current) return
            if (e.key === 'Enter') {
              e.preventDefault()
              e.stopPropagation()
              submitForm()
            }
          }}
        />
        {localError && (
          <div className="dswb-fft-rename-err" role="alert">
            {localError}
          </div>
        )}
        <div className="dswb-fft-rename-acts">
          <button
            type="button"
            className="dswb-fft-btn"
            disabled={busy}
            title="取消 (Esc)"
            onClick={() => !busy && onClose(true)}
          >
            取消
          </button>
          <button
            type="submit"
            className="dswb-fft-btn primary"
            disabled={busy || !draft.trim()}
            title="保存 (Enter)"
          >
            {busy ? <SpinnerIcon size={13} /> : null}
            <span>{busy ? '保存中…' : '保存'}</span>
          </button>
        </div>
      </form>
    </div>,
    document.body,
  )
}

function BranchMap({ layout, viewportRef, zoom }) {
  const canvas = useRef(null)
  const frame = useRef(null)
  const drag = useRef(null)
  const scale = useRef(1)
  const metricsRef = useRef({ left: 0, top: 0, ratio: 1 })
  const zoomRef = useRef(zoom)
  zoomRef.current = zoom
  const [visible, setVisible] = useState(true)

  const syncFrame = useCallback(() => {
    const vp = viewportRef.current
    const frameEl = frame.current
    if (!vp || !frameEl) return
    const { left, top, ratio } = metricsRef.current
    const curScale = ratio / (zoomRef.current || 1)
    scale.current = curScale
    const rect = frameEl.style
    rect.width = Math.min(layout.width * ratio, vp.clientWidth * curScale) + 'px'
    rect.height = Math.min(layout.height * ratio, vp.clientHeight * curScale) + 'px'
    rect.transform = `translate(${left + vp.scrollLeft * curScale}px,${top + vp.scrollTop * curScale}px)`
  }, [layout, viewportRef])

  useLayoutEffect(() => {
    const vp = viewportRef.current
    const el = canvas.current
    if (!vp || !el) return
    function draw() {
      const w = el.clientWidth, h = el.clientHeight
      if (!w || !h) return
      const dpr = window.devicePixelRatio || 1
      el.width = Math.round(w * dpr)
      el.height = Math.round(h * dpr)
      const ctx = el.getContext('2d')
      const ratio = Math.min((w - 16) / layout.width, (h - 16) / layout.height)
      const left = (w - layout.width * ratio) / 2
      const top = (h - layout.height * ratio) / 2
      metricsRef.current = { left, top, ratio }
      ctx.scale(dpr, dpr)
      ctx.translate(left, top)
      ctx.scale(ratio, ratio)
      ctx.lineWidth = 1 / ratio
      // Batch edges by color to reduce canvas state switches & stroke calls.
      const edgesByColor = new Map()
      for (const e of layout.edges) {
        let bucket = edgesByColor.get(e.color)
        if (!bucket) { bucket = []; edgesByColor.set(e.color, bucket) }
        bucket.push(e)
      }
      for (const [color, edges] of edgesByColor.entries()) {
        ctx.strokeStyle = color
        ctx.beginPath()
        for (const e of edges) {
          ctx.moveTo(e.x1 ?? e.x, e.y1)
          ctx.lineTo(e.x1 ?? e.x, e.y2)
          ctx.lineTo(e.x2 ?? e.x, e.y2)
        }
        ctx.stroke()
      }
      for (const item of layout.items) {
        ctx.fillStyle = item.color.stroke
        ctx.globalAlpha = item.kind === 'branch' ? 1 : .6
        ctx.fillRect(item.x, item.y, item.w, Math.max(1 / ratio, item.h))
        if (item.kind === 'branch' && item.node.isCurrent) {
          ctx.strokeStyle = item.color.stroke
          const pad = 2 / ratio
          ctx.strokeRect(item.x - pad, item.y - pad, item.w + 2 * pad, item.h + 2 * pad)
        }
      }
      syncFrame()
    }
    draw()
    const observer = new ResizeObserver(draw)
    observer.observe(vp)
    observer.observe(el)
    vp.addEventListener('scroll', syncFrame, { passive: true })
    return () => {
      observer.disconnect()
      vp.removeEventListener('scroll', syncFrame)
    }
  }, [layout, viewportRef, visible, syncFrame])

  useLayoutEffect(() => {
    syncFrame()
  }, [zoom, syncFrame])

  function start(e) {
    if (e.button !== 0 || !e.isPrimary) return
    e.currentTarget.setPointerCapture(e.pointerId)
    const box = frame.current.getBoundingClientRect()
    const offsetX = e.target === frame.current ? e.clientX - box.left : box.width / 2
    const offsetY = e.target === frame.current ? e.clientY - box.top : box.height / 2
    const vp = viewportRef.current
    drag.current = { x: box.left + offsetX, y: box.top + offsetY, left: vp.scrollLeft, top: vp.scrollTop }
    move(e)
  }
  function move(e) {
    const d = drag.current
    if (!d || !e.currentTarget.hasPointerCapture(e.pointerId)) return
    viewportRef.current.scrollTo(d.left + (e.clientX - d.x) / scale.current, d.top + (e.clientY - d.y) / scale.current)
  }
  function key(e) {
    const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key]
    if (!step) return
    e.preventDefault()
    e.stopPropagation()
    const vp = viewportRef.current
    vp.scrollBy(vp.clientWidth * step[0] / 2, vp.clientHeight * step[1] / 2)
  }
  const label = visible ? '收起小地图' : '展开小地图'
  return <div className="dswb-fft-map">
    <button type="button" className="dswb-fft-btn" aria-label={label} title={label}
      aria-expanded={visible} onClick={() => setVisible(v => !v)}>
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" aria-hidden="true">
        <path d="M2 3.5 6 2l4 1.5L14 2v10.5L10 14l-4-1.5L2 14zM6 2v10.5M10 3.5V14" />
      </svg>
    </button>
    {visible && <div className="dswb-fft-map-box" tabIndex={0} role="group" aria-label="分支树小地图，方向键移动视口"
      onPointerDown={start} onPointerMove={move} onLostPointerCapture={() => { drag.current = null }} onKeyDown={key}>
      <canvas ref={canvas} />
      <span className="dswb-fft-map-window" ref={frame} />
    </div>}
  </div>
}

const AUTO_KIND_META = Object.freeze({
  goal: { icon: '🎯', label: '目标模式' },
  job: { icon: '⚡', label: '后台任务' },
  subagent: { icon: '🤖', label: '子代理' },
  notice: { icon: '🔔', label: '通知消息' },
  schedule: { icon: '⏰', label: '定时触发' },
  auto: { icon: '⚙', label: '自动触发' },
})

const AUTO_KIND_ORDER = ['goal', 'job', 'subagent', 'notice', 'schedule', 'auto']

function formatAutoGroupInfo(turn) {
  const ag = turn?.autoGroup
  const gg = turn?.goalGroup
  if (!ag && !gg) return null
  const count = ag?.count ?? gg?.count ?? 1
  const kinds = ag?.kinds ?? (gg ? { goal: gg.goalTurns } : {})
  const startRaw = ag?.startRawTurn ?? gg?.startRawTurn ?? turn?.rawTurn ?? turn?.turn
  const endRaw = ag?.endRawTurn ?? gg?.endRawTurn ?? startRaw
  const icons = AUTO_KIND_ORDER.filter((k) => (kinds[k] || 0) > 0).map((k) => AUTO_KIND_META[k].icon)
  const parts = AUTO_KIND_ORDER
    .filter((k) => (kinds[k] || 0) > 0)
    .map((k) => `${kinds[k]} 轮${AUTO_KIND_META[k].label}`)
  return {
    count,
    badge: `${icons.slice(0, 2).join('') || '⚙'} ${count}轮`,
    title: `聚合共 ${count} 轮（原第 ${startRaw}–${endRaw} 轮${parts.length ? `，含 ${parts.join('、')}` : ''}）`,
    parts,
    startRaw,
    endRaw,
  }
}

function aggregateFoldMeta(turns) {
  let rawTotal = 0
  let autoTurns = 0
  let editedTurns = 0
  const kinds = {}
  for (const t of turns || []) {
    const ag = t?.autoGroup
    const gg = t?.goalGroup
    rawTotal += ag?.count ?? gg?.count ?? 1
    autoTurns += ag?.autoTurns ?? gg?.goalTurns ?? 0
    if (t?.editHistory?.totalVersions >= 2) editedTurns += 1
    const srcKinds = ag?.kinds ?? (gg ? { goal: gg.goalTurns } : null)
    if (srcKinds) {
      for (const [k, v] of Object.entries(srcKinds)) {
        if (v > 0) kinds[k] = (kinds[k] || 0) + v
      }
    }
  }
  const pills = []
  for (const k of AUTO_KIND_ORDER) {
    if ((kinds[k] || 0) > 0) {
      pills.push({ key: k, text: `${AUTO_KIND_META[k].icon}+${kinds[k]}`, isEdit: false, label: `${kinds[k]} 轮${AUTO_KIND_META[k].label}` })
    }
  }
  if (editedTurns > 0) {
    pills.push({ key: 'edit', text: `✎${editedTurns}`, isEdit: true, label: `${editedTurns} 轮含编辑重发` })
  }
  return { rawTotal, autoTurns, editedTurns, pills }
}

export function watchTreeTurns(source, refresh) {
  if (!source?.subscribe) return
  return source.subscribe(() => {
    const change = source.getSnapshot().change
    if (change?.kind === 'replace' || (change?.kind === 'append' && change.entries.some(({ event }) =>
      event.type === 'turn/start' || event.type === 'user/message' || event.type === 'turn/end'
    ))) refresh()
  })
}

function ForkFamilyTreeCanvas({ sessionId, getSideId, openSession, liveRunningIds, eventSource }) {
  const [initialWarm] = useState(() => lookupWarmFamily(sessionId))
  const [position] = useState(() => treePositions.get(sessionId))
  const [data, setData] = useState(() => (initialWarm ? initialWarm.data : null))
  const [loading, setLoading] = useState(() => !initialWarm)
  const [error, setError] = useState(null)
  const [expandedIds, setExpandedIds] = useState(() => new Set(position?.expandedIds ?? initialWarm?.expandedIds))
  const [collapsedForkIds, setCollapsedForkIds] = useState(() => new Set(position?.collapsedForkIds))
  const [selected, setSelected] = useState(null)
  const [sideFocus, setSideFocus] = useState(null)
  const focusRequest = useRef(null)
  const [pages, setPages] = useState(() => position?.pages ?? {})
  const [zoom, setZoom] = useState(() => position?.zoom ?? 1)
  const [menu, setMenu] = useState(null)
  const [editPopover, setEditPopover] = useState(null)
  const editPopoverRef = useRef(null)
  const [renameForm, setRenameForm] = useState(null)
  const [pendingOps, setPendingOps] = useState({})
  const [notice, setNotice] = useState(null)
  const closeMenu = useCallback(() => setMenu(null), [])
  const mountedRef = useRef(true)
  const pendingRef = useRef(new Set())
  const noticeTimerRef = useRef(null)
  const renameSeqRef = useRef(0)
  const renameFormRef = useRef(null)
  renameFormRef.current = renameForm

  const viewportRef = useRef(null)
  const dragRef = useRef(null)
  const restored = useRef(false)
  const currentPosition = useRef(null)
  currentPosition.current = { expandedIds, collapsedForkIds, pages, zoom }
  useLayoutEffect(() => {
    const viewport = viewportRef.current
    if (!viewport) return
    return () => {
      treePositions.delete(sessionId)
      treePositions.set(sessionId, { ...currentPosition.current, left: viewport.scrollLeft, top: viewport.scrollTop })
      if (treePositions.size > WARM_FAMILY_LRU_MAX) treePositions.delete(treePositions.keys().next().value)
    }
  }, [sessionId, Boolean(data)])
  useLayoutEffect(() => {
    if (!data || !position || !viewportRef.current || restored.current) return
    restored.current = true
    viewportRef.current.scrollTo(position.left, position.top)
  }, [data, position])

  useEffect(() => {
    mountedRef.current = true
    cancelWarmTeardown()
    acquireStyleTag()
    return () => {
      mountedRef.current = false
      focusRequest.current?.abort()
      if (noticeTimerRef.current) {
        clearTimeout(noticeTimerRef.current)
        noticeTimerRef.current = null
      }
      releaseStyleTag()
      scheduleWarmTeardown()
    }
  }, [])

  const showNotice = useCallback((kind, text) => {
    if (noticeTimerRef.current) {
      clearTimeout(noticeTimerRef.current)
      noticeTimerRef.current = null
    }
    if (!mountedRef.current) return
    setNotice({ kind, text })
    if (kind === 'success') {
      noticeTimerRef.current = setTimeout(() => {
        noticeTimerRef.current = null
        if (mountedRef.current) setNotice(null)
      }, 3200)
    }
  }, [])

  const applyUpdatedTitle = useCallback((targetId, nextTitle) => {
    if (warmCache && warmCache.sessionId === sessionId && warmCache.data?.root) {
      const nextCacheRoot = updateTreeNodeTitle(warmCache.data.root, targetId, nextTitle)
      if (nextCacheRoot !== warmCache.data.root) {
        warmCache = { ...warmCache, data: { ...warmCache.data, root: nextCacheRoot } }
      }
    }
    if (!mountedRef.current) return
    setData((prev) => {
      if (!prev?.root) return prev
      const nextRoot = updateTreeNodeTitle(prev.root, targetId, nextTitle)
      if (nextRoot === prev.root) return prev
      return { ...prev, root: nextRoot }
    })
    setSelected((prev) => {
      if (!prev?.node || String(prev.node.id) !== String(targetId)) return prev
      return { ...prev, node: { ...prev.node, title: nextTitle } }
    })
    setMenu((prev) => {
      if (!prev?.node || String(prev.node.id) !== String(targetId)) return prev
      return { ...prev, node: { ...prev.node, title: nextTitle } }
    })
  }, [sessionId])

  const setOpBusy = useCallback((targetId, opKind) => {
    if (opKind) pendingRef.current.add(targetId)
    else pendingRef.current.delete(targetId)
    if (!mountedRef.current) return
    setPendingOps((prev) => {
      if (opKind) return { ...prev, [targetId]: opKind }
      if (!(targetId in prev)) return prev
      const next = { ...prev }
      delete next[targetId]
      return next
    })
  }, [])

  const closeRenameForm = useCallback((restoreFocus = false) => {
    const anchor = renameFormRef.current?.anchor
    setRenameForm(null)
    if (restoreFocus && anchor?.isConnected) {
      requestAnimationFrame(() => anchor.focus({ preventScroll: true }))
    }
  }, [])

  const openRenameForm = useCallback((node, anchor, x, y) => {
    const targetSessionId = node?.id ? String(node.id) : ''
    if (!targetSessionId || node.virtual || pendingRef.current.has(targetSessionId)) return
    setNotice(null)
    renameSeqRef.current += 1
    setRenameForm({
      openSeq: renameSeqRef.current,
      sessionId: targetSessionId,
      initialTitle: node.title || '',
      anchor,
      x,
      y,
    })
  }, [])

  const handleSubmitRename = useCallback(async (targetSessionId, nextTitle) => {
    const sid = targetSessionId ? String(targetSessionId) : ''
    if (!sid || pendingRef.current.has(sid)) return null
    setOpBusy(sid, 'rename')
    try {
      const result = await postTitleAction(RENAME_TITLE_API_URL, {
        sessionId: sid,
        title: nextTitle,
      })
      applyUpdatedTitle(result.sessionId, result.title)
      if (mountedRef.current) {
        closeRenameForm(true)
        showNotice('success', `已重命名：${result.title}`)
      }
      return null
    } catch (err) {
      return String(err?.message || err || '重命名失败')
    } finally {
      setOpBusy(sid, null)
    }
  }, [applyUpdatedTitle, closeRenameForm, setOpBusy, showNotice])

  const handleAutoRename = useCallback(async (node) => {
    const targetSessionId = node?.id ? String(node.id) : ''
    if (!targetSessionId || node?.virtual || pendingRef.current.has(targetSessionId)) return
    setOpBusy(targetSessionId, 'refresh')
    setNotice(null)
    try {
      const result = await postTitleAction(REFRESH_TITLE_API_URL, { sessionId: targetSessionId })
      applyUpdatedTitle(result.sessionId, result.title)
      showNotice('success', `已自动重命名：${result.title}`)
    } catch (err) {
      showNotice('error', String(err?.message || err || '自动重命名失败'))
    } finally {
      setOpBusy(targetSessionId, null)
    }
  }, [applyUpdatedTitle, setOpBusy, showNotice])

  const turnMenuProps = (node, turns, allowRename = false) => {
    const safeTurns = Array.isArray(turns) ? turns : []
    if (node.virtual || (!allowRename && !safeTurns.length)) return {}
    const show = (e, keyboard) => {
      e.preventDefault()
      e.stopPropagation()
      const anchor = e.currentTarget
      const rect = anchor.getBoundingClientRect()
      setRenameForm(null)
      setMenu({
        node,
        turns: safeTurns,
        allowRename,
        anchor,
        x: keyboard ? rect.left : e.clientX,
        y: keyboard ? rect.bottom : e.clientY,
      })
    }
    return {
      'aria-haspopup': 'menu',
      onContextMenu: e => show(e, !e.clientX && !e.clientY),
      onKeyDownCapture: e => {
        if (e.key === 'ContextMenu' || (e.shiftKey && (e.key === 'F10' || e.key === 'f10'))) show(e, true)
      },
    }
  }

  const [turnPending, setTurnPending] = useState(false)
  const requestRef = useRef(null)
  const refreshTimer = useRef(null)
  const fetchTree = useCallback(async () => {
    clearTimeout(refreshTimer.current)
    refreshTimer.current = null
    requestRef.current?.abort()
    const controller = new AbortController()
    requestRef.current = controller
    const { signal } = controller
    setLoading(true)
    setError(null)
    try {
      const res = await fetch(API_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ sessionId }),
        signal,
      })
      const json = await res.json().catch(() => null)
      if (signal?.aborted) return
      if (!res.ok || !json || json.error) {
        setError((json && json.error) || `加载分支树失败 (HTTP ${res.status})`)
        return
      }
      setData(json)
      setTurnPending(false)
    } catch (err) {
      if (signal?.aborted) return
      setError(String(err?.message || err || '加载分支树失败'))
    } finally {
      if (!signal?.aborted) setLoading(false)
    }
  }, [sessionId])

  // Revalidate even an exact cache hit: turns can arrive while this tab is hidden.
  useEffect(() => {
    fetchTree()
    return () => {
      clearTimeout(refreshTimer.current)
      refreshTimer.current = null
      requestRef.current?.abort()
    }
  }, [fetchTree])

  useEffect(() => {
    if (data) storeWarmFamily(sessionId, data, expandedIds)
  }, [sessionId, data, expandedIds])

  const scheduleRefresh = useCallback(() => {
    requestRef.current?.abort()
    if (refreshTimer.current === null) refreshTimer.current = setTimeout(fetchTree, 80)
  }, [fetchTree])
  useEffect(() => watchTreeTurns(eventSource, () => {
    setTurnPending(true)
    scheduleRefresh()
  }), [eventSource, scheduleRefresh])

  // Queued turns can arrive without an idle interval. Other branches only
  // expose their running transitions to this view.
  const memberIds = useMemo(() => collectTreeMemberIds(data?.root, new Set([sessionId])), [data, sessionId])
  const runningKey = [...memberIds].filter(id => liveRunningIds?.has(id)).join(',')
  const previousRunning = useRef(runningKey)
  useEffect(() => {
    if (previousRunning.current !== runningKey) scheduleRefresh()
    previousRunning.current = runningKey
  }, [runningKey, scheduleRefresh])

  const sidesBySession = useMemo(() => {
    const sessions = new Map()
    for (const side of data?.sideChats ?? []) {
      if (!side.turns.length || !side.sourceTurn) continue
      const id = side.parentSession
      if (!sessions.has(id)) sessions.set(id, new Map())
      const turns = sessions.get(id)
      const n = side.sourceTurn.turn
      if (!turns.has(n)) turns.set(n, [])
      turns.get(n).push(side)
    }
    // An unsent side has a source but no turns. Reveal just the source card.
    if (sideFocus) {
      if (!sessions.has(sessionId)) sessions.set(sessionId, new Map())
      const turns = sessions.get(sessionId)
      if (!turns.has(sideFocus.turn)) turns.set(sideFocus.turn, [])
    }
    return sessions
  }, [data, sessionId, sideFocus])
  const layout = useMemo(
    () => computeHorizontalLayout(data?.root || null, expandedIds, collapsedForkIds, sidesBySession),
    [data, expandedIds, collapsedForkIds, sidesBySession],
  )

  const openEditPopover = useCallback((ev, node, turn) => {
    ev.stopPropagation()
    const anchor = ev.currentTarget
    setEditPopover(prev => prev?.anchor === anchor ? null : { anchor, node, turn })
  }, [])

  useLayoutEffect(() => {
    const popup = editPopoverRef.current
    const viewport = viewportRef.current
    if (!editPopover || !popup || !viewport) return
    const { anchor } = editPopover
    const close = () => setEditPopover(null)
    const outside = ev => {
      if (!popup.contains(ev.target) && !anchor.contains(ev.target)) close()
    }
    const position = () => {
      if (!anchor.isConnected) return close()
      const bounds = viewport.getBoundingClientRect()
      const card = anchor.closest('.dswb-fft-turn-card, .dswb-fft-fork-card')
      const rect = (card || anchor).getBoundingClientRect()
      if (rect.bottom < bounds.top || rect.top > bounds.bottom || rect.right < bounds.left || rect.left > bounds.right) return close()
      const width = Math.min(320, Math.max(0, bounds.width - 16))
      const below = bounds.bottom - rect.bottom - 14
      const above = rect.top - bounds.top - 14
      popup.style.width = width + 'px'
      popup.style.left = Math.max(bounds.left + 8, Math.min(rect.left, bounds.right - width - 8)) + 'px'
      const down = below >= Math.min(340, popup.scrollHeight) || below >= above
      popup.style.maxHeight = Math.max(0, Math.min(340, down ? below : above)) + 'px'
      popup.style.top = (down ? rect.bottom + 6 : rect.top - popup.offsetHeight - 6) + 'px'
    }
    position()
    popup.querySelector('[aria-current="true"]')?.focus({ preventScroll: true })
    const resize = new ResizeObserver(position)
    resize.observe(viewport)
    viewport.addEventListener('scroll', position)
    document.addEventListener('pointerdown', outside, true)
    return () => {
      resize.disconnect()
      viewport.removeEventListener('scroll', position)
      document.removeEventListener('pointerdown', outside, true)
    }
  }, [editPopover])

  const switchingRef = useRef(false)
  const switchAnchor = useRef(null)
  const switchEditVersion = useCallback(async (node, branchPointId, version) => {
    if (switchingRef.current || !version?.id || !branchPointId || node?.virtual) return
    setEditPopover(null)
    if (version.isActive) return
    switchingRef.current = true
    const previous = layout.items.find(i => i.node.id === node.id && i.seg?.turn?.editHistory?.branchPointId === branchPointId)
    try {
      const state = await switchEdits(node.id, [{ branchPointId, versionId: version.id, index: version.index }])
      if (!state || !mountedRef.current) return
      switchAnchor.current = { previous, branchPointId, id: node.id, version: version.id }
      setMenu(null)
      setSideFocus(null)
      setSelected(null)
      await fetchTree()
    } catch (failure) {
      showNotice('error', failure.message)
    } finally {
      switchingRef.current = false
    }
  }, [layout, fetchTree, showNotice])

  useEffect(() => {
    const onChange = () => { if (!switchingRef.current) scheduleRefresh() }
    window.addEventListener(VERSION_CHANGE, onChange)
    return () => window.removeEventListener(VERSION_CHANGE, onChange)
  }, [scheduleRefresh])

  useLayoutEffect(() => {
    const anchor = switchAnchor.current
    const viewport = viewportRef.current
    if (!anchor || !viewport) return
    const current = layout.items.find(i => i.node.id === anchor.id && i.seg?.turn?.editHistory?.branchPointId === anchor.branchPointId)
    if (current?.seg.turn.editHistory.activeVersionId !== anchor.version) return
    switchAnchor.current = null
    if (anchor.previous) {
      viewport.scrollLeft += (current.x - anchor.previous.x) * zoom
      viewport.scrollTop += (current.y - anchor.previous.y) * zoom
    }
    setSelected({ kind: 'turn', id: current.id, turn: current.seg.turn, node: current.node, fanout: current.fanout })
    if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      viewport.querySelector('.dswb-fft-stage')?.animate?.([{ opacity: .65 }, { opacity: 1 }], { duration: 155, easing: 'ease-out' })
    }
  }, [layout, zoom])

  const renderSideLink = (sides, turn) => {
    if (!sides?.length) return null
    const label = (turn ? '第 ' + turn.turn + ' 轮的' : '分支树中的') + ' ' + sides.length + ' 个侧聊'
    return <button type="button" className="dswb-fft-side" title={label} aria-label={label} aria-haspopup="menu"
      aria-expanded={menu?.sides === sides} onDoubleClick={event => event.stopPropagation()} onClick={event => {
        event.stopPropagation()
        const anchor = event.currentTarget
        const rect = anchor.getBoundingClientRect()
        setMenu({ sides, anchor, x: rect.left, y: rect.bottom + 4 })
      }}>
      <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4">
        <path d="M3.5 2.5h9a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-6L3 14v-2.5A2 2 0 0 1 1.5 9.5v-5a2 2 0 0 1 2-2ZM5 6h6M5 8.5h4" />
      </svg>
      {sides.length}{turn && (turn.editHistory || turn.autoGroup || turn.interrupted) ? '' : ' 侧聊'}
    </button>
  }

  const renderTurnBadges = (node, turn) => {
    const autoInfo = formatAutoGroupInfo(turn)
    const edit = turn?.editHistory
    const sides = sidesBySession.get(node.id)?.get(turn.turn)
    const blankOrigin = sideFocus?.turn === turn.turn && sessionId === node.id && !sides?.length
    if (!autoInfo && !edit && !sides?.length && !blankOrigin && !turn.interrupted) return null
    const compact = Number(Boolean(edit)) + Number(Boolean(sides?.length)) + Number(Boolean(autoInfo)) + Number(Boolean(turn.interrupted)) > 1
    return (
      <span className="dswb-fft-turn-badges">
        {blankOrigin && <span className="dswb-fft-origin">侧聊来源</span>}
        {turn.interrupted && <span className="dswb-fft-interrupted" title="本轮已被打断" aria-label="已打断">{compact ? 'Ⅱ' : '已打断'}</span>}
        {renderSideLink(sides, turn)}
        {autoInfo && (
          <span
            className="dswb-fft-goal-pill"
            title={autoInfo.title}
          >
            {compact ? '×' + autoInfo.count : autoInfo.badge}
          </span>
        )}
        {edit && edit.totalVersions >= 2 && (
          <button
            type="button"
            className="dswb-fft-edit-pill"
            aria-haspopup="dialog"
            aria-expanded={editPopover?.turn === turn && editPopover?.node === node}
            title={`查看 T${turn.turn} 的 ${edit.totalVersions} 个编辑重发版本`}
            onDoubleClick={(ev) => ev.stopPropagation()}
            onClick={(ev) => openEditPopover(ev, node, turn)}
          >
            ✎ {edit.versions.find(v => v.isActive)?.index}/{edit.totalVersions}
          </button>
        )}
      </span>
    )
  }

  const toggleForkGroup = useCallback((forkId) => {
    setCollapsedForkIds((prev) => {
      const next = new Set(prev)
      if (next.has(forkId)) next.delete(forkId)
      else next.add(forkId)
      return next
    })
  }, [])

  const toggleFold = useCallback((foldId) => {
    setExpandedIds((prev) => {
      const next = new Set(prev)
      if (next.has(foldId)) next.delete(foldId)
      else next.add(foldId)
      return next
    })
  }, [])

  const expandAll = useCallback(() => setExpandedIds(new Set(layout.foldIds)), [layout.foldIds])
  const collapseAll = useCallback(() => setExpandedIds(new Set()), [])

  const focusCurrent = async () => {
    focusRequest.current?.abort()
    const request = new AbortController()
    focusRequest.current = request
    const sideId = getSideId()
    setNotice(null)
    if (!sideId) {
      setSideFocus(null)
      setSelected(prev => prev?.sideOrigin ? null : prev)
      const vp = viewportRef.current
      if (!vp || !layout.currentPos) return
      vp.scrollTo({
        left: Math.max(0, layout.currentPos.x * zoom - vp.clientWidth * 0.28),
        top: Math.max(0, layout.currentPos.y * zoom - vp.clientHeight * 0.42),
        behavior: 'smooth',
      })
      return
    }
    try {
      const location = data?.sideChats?.find(side => side.id === sideId)
        ?? await requestSidechat(sideId, { action: 'location' }, request.signal)
      if (request.signal.aborted || getSideId() !== sideId) return
      if (location.parentSession !== sessionId || !location.sourceTurn) {
        showNotice('error', '未找到这条侧聊的来源轮次')
        return
      }
      // Reveal a collapsed ancestor only when it hides the current branch.
      if (!layout.currentPos) setCollapsedForkIds(new Set())
      setSideFocus({ ...location.sourceTurn, request })
    } catch (err) {
      if (!request.signal.aborted) showNotice('error', err.message || '无法读取侧聊来源')
    }
  }

  useLayoutEffect(() => {
    if (!sideFocus || focusRequest.current !== sideFocus.request || !data) return
    focusRequest.current = null
    const item = layout.items.find(i => i.node.id === sessionId && i.seg?.turn?.turn === sideFocus.turn)
    const target = item ?? layout.items.find(i => i.kind === 'branch' && i.node.id === sessionId)
    const vp = viewportRef.current
    if (!target || !vp) {
      showNotice('error', '当前分支树中没有这条侧聊的来源')
      return
    }
    setSelected({ kind: 'turn', id: item?.id ?? sessionId + ':origin-' + sideFocus.turn,
      turn: item?.seg.turn ?? sideFocus, node: target.node, fanout: item?.fanout, sideOrigin: true })
    vp.scrollTo({
      left: Math.max(0, (target.x + target.w / 2) * zoom - vp.clientWidth / 2),
      top: Math.max(0, (target.y + target.h / 2) * zoom - vp.clientHeight / 2),
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
    })
  }, [sideFocus, data, layout, sessionId, showNotice, zoom])

  const fitCanvas = useCallback(() => {
    const vp = viewportRef.current
    if (!vp || layout.width <= 0 || layout.height <= 0) return
    const scaleX = (vp.clientWidth - 24) / layout.width
    const scaleY = (vp.clientHeight - 24) / layout.height
    const nextZoom = Math.max(0.55, Math.min(1, Number(Math.min(scaleX, scaleY).toFixed(2))))
    setZoom(nextZoom)
    vp.scrollTo({ left: 0, top: 0, behavior: 'smooth' })
  }, [layout.width, layout.height])

  const handleMouseDown = (e) => {
    if (e.button !== 0 || e.target.closest('button,[role=button]')) return
    const vp = viewportRef.current
    if (!vp) return
    dragRef.current = { x: e.clientX, y: e.clientY, left: vp.scrollLeft, top: vp.scrollTop }
  }

  const handleMouseMove = (e) => {
    const d = dragRef.current
    const vp = viewportRef.current
    if (!d || !vp) return
    vp.scrollLeft = d.left - (e.clientX - d.x)
    vp.scrollTop = d.top - (e.clientY - d.y)
  }

  const handleMouseUp = () => {
    dragRef.current = null
  }

  const stats = data?.stats || { sessionCount: 0, branchPointCount: 0, totalTurns: 0, maxFanout: 0 }
  const allExpanded = layout.foldIds.length > 0 && layout.foldIds.every((id) => expandedIds.has(id))

  return (
    <>
      <div className="dswb-fft-tb">
        <div className="dswb-fft-tb-left">
          <span className="dswb-fft-stat">{stats.sessionCount} 个会话</span>
          <span className="dswb-fft-stat">
            {stats.branchPointCount} 处分叉{stats.maxFanout > 1 ? `（最大 ${stats.maxFanout} 支）` : ''}
          </span>
          <span className="dswb-fft-stat">共 {stats.totalTurns} 轮</span>
          {renderSideLink(data?.sideChats)}
        </div>
        <div className="dswb-fft-tb-right">
          {layout.foldIds.length > 0 && (
            <button
              type="button"
              className="dswb-fft-btn"
              onClick={allExpanded ? collapseAll : expandAll}
            >
              {allExpanded ? '折叠轮次' : '展开轮次'}
            </button>
          )}
          <button type="button" className="dswb-fft-btn" onClick={() => setZoom((z) => Math.max(0.55, Number((z - 0.15).toFixed(2))))}>−</button>
          <span className="dswb-fft-stat">{Math.round(zoom * 100)}%</span>
          <button type="button" className="dswb-fft-btn" onClick={() => setZoom((z) => Math.min(1.4, Number((z + 0.15).toFixed(2))))}>+</button>
          <button type="button" className="dswb-fft-btn" onClick={fitCanvas}>适配</button>
          <button type="button" className="dswb-fft-btn primary" onClick={focusCurrent}>定位当前</button>
          <button
            type="button"
            className="dswb-fft-btn"
            disabled={loading}
            onClick={fetchTree}
          >
            刷新
          </button>
        </div>
      </div>

      {loading && !data ? (
        <div className="dswb-fft-empty">正在构建 Fork 家族树…</div>
      ) : error && !data ? (
        <div className="dswb-fft-empty">
          <span>{error}</span>
          <button type="button" className="dswb-fft-btn primary" onClick={fetchTree}>重试</button>
        </div>
      ) : !data?.root ? (
        <div className="dswb-fft-empty">暂未找到当前会话的轮次或分支记录</div>
      ) : (
        <div className="dswb-fft-body">
        <div
          ref={viewportRef}
          className="dswb-fft-viewport"
          onMouseDown={handleMouseDown}
          onMouseMove={handleMouseMove}
          onMouseUp={handleMouseUp}
          onMouseLeave={handleMouseUp}
        >
          <div className="dswb-fft-size" style={{ width: layout.width * zoom, height: layout.height * zoom }}>
          <div
            className="dswb-fft-stage"
            style={{
              width: layout.width,
              height: layout.height,
              transform: `scale(${zoom})`,
            }}
          >
            {(layout.groups || []).map((g) => (
              <div
                key={g.id}
                className="dswb-fft-fork-group"
                style={{
                  left: g.x,
                  top: g.y,
                  width: g.w,
                  height: g.h,
                  '--fft-stroke': g.color.stroke,
                  '--fft-text': 'color-mix(in srgb,var(--fft-stroke) 36%,var(--dsw-alias-label-primary,#eee))',
                }}
              >
                <span className="dswb-fft-fork-group-lbl">{g.label}</span>
              </div>
            ))}

            <svg className="dswb-fft-svg" width={layout.width} height={layout.height}>
              {layout.edges.map((e, idx) => {
                const isCur = e.isCurrentPath === true
                const flowColor = 'var(--dsw-alias-state-business-primary,#5b7cfa)'
                if (e.kind === 'trunk') {
                  return (
                    <g key={idx}>
                      <line
                        x1={e.x}
                        y1={e.y1}
                        x2={e.x}
                        y2={e.y2}
                        stroke={isCur ? flowColor : e.color}
                        strokeWidth={isCur ? '2.6' : '2'}
                        strokeLinecap="round"
                        opacity={isCur ? '0.95' : '0.72'}
                      />
                      {isCur && (
                        <line
                          className="dswb-fft-flow-line"
                          x1={e.x}
                          y1={e.y1}
                          x2={e.x}
                          y2={e.y2}
                          stroke="#93c5fd"
                          strokeWidth="2.4"
                          strokeLinecap="round"
                        />
                      )}
                      {!isCur && <circle cx={e.x} cy={e.y1} r="3" fill={e.color} />}
                    </g>
                  )
                }
                if (e.kind === 'elbow') {
                  const r = Math.min(e.r || 12, Math.max(0, e.y2 - e.y1), Math.max(0, e.x2 - e.x1))
                  const d = `M ${e.x1} ${e.y1} Q ${e.x1} ${e.y2}, ${e.x1 + r} ${e.y2} L ${e.x2} ${e.y2}`
                  return (
                    <g key={idx}>
                      <path
                        d={d}
                        fill="none"
                        stroke={isCur ? flowColor : e.color}
                        strokeWidth={isCur ? '2.6' : '2'}
                        strokeLinecap="round"
                        opacity={isCur ? '0.95' : '0.9'}
                      />
                      {isCur && (
                        <path
                          className="dswb-fft-flow-line"
                          d={d}
                          fill="none"
                          stroke="#93c5fd"
                          strokeWidth="2.4"
                          strokeLinecap="round"
                        />
                      )}
                      <circle cx={e.x2} cy={e.y2} r={isCur ? '3' : '2.5'} fill={isCur ? flowColor : e.color} />
                    </g>
                  )
                }
                if (e.kind === 'curve') {
                  const dx = Math.max(24, (e.x2 - e.x1) * 0.55)
                  const d = `M ${e.x1} ${e.y1} C ${e.x1 + dx} ${e.y1}, ${e.x2 - dx} ${e.y2}, ${e.x2} ${e.y2}`
                  return (
                    <g key={idx}>
                      <path d={d} fill="none" stroke={isCur ? flowColor : e.color} strokeWidth={isCur ? '2.6' : '2'} opacity="0.9" />
                      {isCur && <path className="dswb-fft-flow-line" d={d} fill="none" stroke="#93c5fd" strokeWidth="2.4" />}
                    </g>
                  )
                }
                return (
                  <g key={idx}>
                    <line
                      x1={e.x1}
                      y1={e.y1}
                      x2={e.x2}
                      y2={e.y2}
                      stroke={isCur ? flowColor : e.color}
                      strokeWidth={isCur ? '2.6' : '2'}
                      strokeDasharray={e.kind === 'dashed' && !isCur ? '4 4' : undefined}
                      opacity={isCur ? '0.95' : (e.kind === 'dashed' ? '0.68' : '0.9')}
                    />
                    {isCur && (
                      <line
                        className="dswb-fft-flow-line"
                        x1={e.x1}
                        y1={e.y1}
                        x2={e.x2}
                        y2={e.y2}
                        stroke="#93c5fd"
                        strokeWidth="2.4"
                        strokeLinecap="round"
                      />
                    )}
                  </g>
                )
              })}
            </svg>

            {layout.items.map((item) => {
              const nodeWorking = Boolean(item.node && !item.node.virtual && (liveRunningIds?.has(item.node.id) ?? item.node.isRunning))
              // A running signal can precede the new turn. Never pulse the old
              // tail while waiting for the corresponding running snapshot.
              const tailWorking = nodeWorking && item.isLastSegment && item.node.isRunning
                && !(turnPending && item.node.isCurrent)
              const styleVars = {
                left: item.x,
                top: item.y,
                width: item.w,
                height: item.h,
                '--fft-stroke': item.color.stroke,
                '--fft-tint': item.color.tint,
                '--fft-border': item.color.border,
                '--fft-text': 'color-mix(in srgb,var(--fft-stroke) 36%,var(--dsw-alias-label-primary,#eee))',
              }

              if (item.kind === 'branch') {
                const isSel = selected?.kind === 'branch' && selected.id === item.node.id
                const opKind = pendingOps[item.node.id]
                const metaParts = [
                  item.node.forkTurn ? `自 T${item.node.forkTurn}` : '根会话',
                  `+${item.node.ownTurns.length} 轮`,
                  `共 ${item.node.totalTurnCount} 轮`,
                ]
                return (
                  <div key={item.id} className="dswb-fft-node" style={styleVars}>
                    <button
                      type="button"
                      className={`dswb-fft-branch-card${item.node.isCurrent ? ' is-current' : ''}${nodeWorking ? ' is-working' : ''}${isSel ? ' is-selected' : ''}`}
                      aria-busy={opKind ? 'true' : undefined}
                      {...turnMenuProps(item.node, item.node.ownTurns, true)}
                      title={item.node.virtual ? item.node.title : `${item.node.title}（${metaParts.join(' · ')}）· 双击打开`}
                      onClick={() => setSelected({ kind: 'branch', id: item.node.id, node: item.node })}
                      onDoubleClick={() => {
                        openSession(item.node)
                      }}
                    >
                      <span className="dswb-fft-branch-top">
                        {item.siblingCount > 1 && (
                          <span className="dswb-fft-branch-idx">#{item.siblingIndex}</span>
                        )}
                        <span className="dswb-fft-branch-title">{item.node.title}</span>
                        {opKind && (
                          <span
                            className="dswb-fft-branch-busy"
                            title={opKind === 'refresh' ? '正在生成标题…' : '正在保存标题…'}
                          >
                            <SpinnerIcon size={12} />
                          </span>
                        )}
                        {item.node.isCurrent && <span className="dswb-fft-cur-tag">当前</span>}
                      </span>
                      <span className="dswb-fft-branch-meta">{metaParts.join(' · ')}</span>
                    </button>
                  </div>
                )
              }

              if (item.kind === 'fork') {
                const isSel = selected?.kind === 'turn' && selected.id === item.id
                const hasEdit = Boolean(item.seg.turn.editHistory?.totalVersions >= 2)
                return (
                  <div key={item.id} className={`dswb-fft-node${item.collapsed && item.fanout ? ' dswb-fft-deck' : ''}`} style={styleVars}>
                    <div
                      role="button"
                      tabIndex={0}
                      className={`dswb-fft-fork-card${isSel ? ' is-selected' : ''}${hasEdit ? ' is-edited' : ''}${tailWorking ? ' is-working' : ''}`}
                      {...turnMenuProps(item.node, [item.seg.turn])}
                      title={`T${item.seg.turn.turn}（${item.fanout} 分支分叉点）：${item.seg.turn.preview}`}
                      onClick={() => setSelected({ kind: 'turn', id: item.id, turn: item.seg.turn, node: item.node, fanout: item.fanout })}
                      onDoubleClick={() => openSession(item.node, item.seg.turn)}
                      onKeyDown={(ev) => {
                        if (ev.target !== ev.currentTarget) return
                        if (ev.key === 'Enter' || ev.key === ' ') {
                          ev.preventDefault()
                          setSelected({ kind: 'turn', id: item.id, turn: item.seg.turn, node: item.node, fanout: item.fanout })
                        }
                      }}
                    >
                      <span className="dswb-fft-fork-top">
                        <span className="dswb-fft-fork-turn">T{item.seg.turn.turn}</span>
                        {tailWorking && <span className="dswb-fft-working-dot" title="当前正在工作中" />}
                        {renderTurnBadges(item.node, item.seg.turn)}
                        {item.fanout > 0 && (
                          <button
                            type="button"
                            className="dswb-fft-fork-pill"
                            onDoubleClick={ev => ev.stopPropagation()}
                            aria-expanded={!item.collapsed}
                            title={item.collapsed ? `展开 T${item.seg.turn.turn} 的 ${item.fanout} 个分支` : `折叠 T${item.seg.turn.turn} 的 ${item.fanout} 个分支`}
                            onClick={(ev) => {
                              ev.stopPropagation()
                              toggleForkGroup(item.id)
                            }}
                          >
                            {item.collapsed ? '▸' : '▾'} {item.fanout} 分支
                          </button>
                        )}
                      </span>
                      <span className="dswb-fft-fork-prev">{item.seg.turn.preview || `第 ${item.seg.turn.turn} 轮分叉`}</span>
                    </div>
                  </div>
                )
              }

              if (item.kind === 'turn') {
                const isSel = selected?.kind === 'turn' && selected.id === item.id
                const hasEdit = Boolean(item.seg.turn.editHistory?.totalVersions >= 2)
                return (
                  <div key={item.id} className="dswb-fft-node" style={styleVars}>
                    <div
                      role="button"
                      tabIndex={0}
                      className={`dswb-fft-turn-card${isSel ? ' is-selected' : ''}${hasEdit ? ' is-edited' : ''}${tailWorking ? ' is-working' : ''}`}
                      {...turnMenuProps(item.node, [item.seg.turn])}
                      onDoubleClick={() => openSession(item.node, item.seg.turn)}
                      title={`T${item.seg.turn.turn}：${item.seg.turn.preview}`}
                      onClick={() => setSelected({ kind: 'turn', id: item.id, turn: item.seg.turn, node: item.node })}
                      onKeyDown={(ev) => {
                        if (ev.target !== ev.currentTarget) return
                        if (ev.key === 'Enter' || ev.key === ' ') {
                          ev.preventDefault()
                          setSelected({ kind: 'turn', id: item.id, turn: item.seg.turn, node: item.node })
                        }
                      }}
                    >
                      <span className="dswb-fft-turn-head">
                        <span>T{item.seg.turn.turn}</span>
                        {tailWorking && <span className="dswb-fft-working-dot" title="当前正在工作中" />}
                        {renderTurnBadges(item.node, item.seg.turn)}
                      </span>
                      <span className="dswb-fft-turn-prev">{item.seg.turn.preview}</span>
                    </div>
                  </div>
                )
              }

              if (item.kind === 'fold') {
                const firstPreview = item.seg.turns[0]?.preview || ''
                const foldMeta = aggregateFoldMeta(item.seg.turns)
                const foldSummary = foldMeta.pills.length
                  ? `（${foldMeta.pills.map((p) => p.label).join('，')}，原共 ${foldMeta.rawTotal} 轮）`
                  : ''
                return (
                  <div key={item.id} className="dswb-fft-node dswb-fft-deck" style={styleVars}>
                    <button
                      type="button"
                      className={`dswb-fft-stack${tailWorking ? ' is-working' : ''}`}
                      {...turnMenuProps(item.node, item.seg.turns)}
                      aria-expanded="false"
                      title={`点击展开 T${item.seg.firstTurn}–T${item.seg.lastTurn}${foldSummary}，右键选择轮次跳转`}
                      onClick={() => toggleFold(item.id)}
                    >
                      <span className="dswb-fft-stack-top">
                        <span className="dswb-fft-stack-top-row">
                          <span className="dswb-fft-stack-range">T{item.seg.firstTurn}–T{item.seg.lastTurn}</span>
                          {foldMeta.pills.length > 0 && (
                            <span className="dswb-fft-stack-badges">
                              {(foldMeta.pills.length > 1 ? [{ key: 'mixed', text: '+' + foldMeta.autoTurns, label: foldMeta.pills.map(p => p.label).join('、') }] : foldMeta.pills).map((p) => (
                                <span key={p.key} className={`dswb-fft-stack-badge${p.isEdit ? ' is-edit' : ''}`} title={p.label}>
                                  {p.text}
                                </span>
                              ))}
                            </span>
                          )}
                          <span className="dswb-fft-stack-count">{item.seg.turns.length} 轮
                            <svg aria-hidden="true" width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"><path d="m3.5 2 3 3-3 3" /></svg>
                          </span>
                        </span>
                        <span className="dswb-fft-stack-prev">{firstPreview}</span>
                      </span>
                    </button>
                  </div>
                )
              }

              if (item.kind === 'expanded') {
                const total = item.seg.turns.length
                const lastPage = Math.floor((total - 1) / PAGE_SIZE)
                const page = Math.min(pages[item.id] ?? (item.isLastSegment ? lastPage : 0), lastPage)
                const start = page * PAGE_SIZE
                const changePage = next => setPages(prev => ({ ...prev, [item.id]: item.isLastSegment && next === lastPage ? undefined : next }))
                return (
                  <div key={item.id} className="dswb-fft-node" style={styleVars}>
                    <div className="dswb-fft-expanded">
                      <div className="dswb-fft-expanded-hdr">
                        <span>T{item.seg.firstTurn}–T{item.seg.lastTurn} · {total} 轮</span>
                        {total > PAGE_SIZE && (
                          <span className="dswb-fft-jump">
                            <button type="button" className="dswb-fft-collapse-btn" disabled={!page} onClick={() => changePage(page - 1)}>上一页</button>
                            {page + 1} / {Math.ceil(total / PAGE_SIZE)}
                            <button type="button" className="dswb-fft-collapse-btn" disabled={start + PAGE_SIZE >= total} onClick={() => changePage(page + 1)}>下一页</button>
                          </span>
                        )}
                        <button
                          type="button"
                          className="dswb-fft-collapse-btn"
                          onClick={() => toggleFold(item.id)}
                        >
                          收起
                        </button>
                      </div>
                      {item.seg.turns.slice(start, start + PAGE_SIZE).map((t, idx) => {
                        const cardId = `${item.id}:t${t.turn}`
                        const isSel = selected?.kind === 'turn' && selected.id === cardId
                        const hasEdit = Boolean(t.editHistory?.totalVersions >= 2)
                        const isVeryLast = tailWorking && (start + idx === total - 1)
                        return (
                          <div
                            key={cardId}
                            className="dswb-fft-unfold-item"
                            style={{ animationDelay: `${Math.min(idx * 26, 220)}ms` }}
                          >
                            <div
                              role="button"
                              tabIndex={0}
                              className={`dswb-fft-turn-card${isSel ? ' is-selected' : ''}${hasEdit ? ' is-edited' : ''}${isVeryLast ? ' is-working' : ''}`}
                              {...turnMenuProps(item.node, [t])}
                              onDoubleClick={() => openSession(item.node, t)}
                              title={`T${t.turn}：${t.preview}`}
                              onClick={() => setSelected({ kind: 'turn', id: cardId, turn: t, node: item.node })}
                              onKeyDown={(ev) => {
                                if (ev.target !== ev.currentTarget) return
                                if (ev.key === 'Enter' || ev.key === ' ') {
                                  ev.preventDefault()
                                  setSelected({ kind: 'turn', id: cardId, turn: t, node: item.node })
                                }
                              }}
                            >
                              <span className="dswb-fft-turn-head">
                                <span>T{t.turn}</span>
                                {isVeryLast && <span className="dswb-fft-working-dot" title="当前正在工作中" />}
                                {renderTurnBadges(item.node, t)}
                              </span>
                              <span className="dswb-fft-turn-prev">{t.preview}</span>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )
              }

              return null
            })}
          </div>
          </div>
        </div>
        <BranchMap layout={layout} viewportRef={viewportRef} zoom={zoom} />
        {error && <div className="dswb-fft-toast is-error" role="alert">{error}</div>}
        {notice && (
          <div
            className={`dswb-fft-toast ${notice.kind === 'error' ? 'is-error' : 'is-success'}`}
            role={notice.kind === 'error' ? 'alert' : 'status'}
            aria-live={notice.kind === 'error' ? 'assertive' : 'polite'}
          >
            {notice.kind === 'success' && (
              <span className="dswb-fft-toast-ico"><CheckIcon size={13} /></span>
            )}
            <span className="dswb-fft-toast-msg">{notice.text}</span>
            <button
              type="button"
              className="dswb-fft-rename-close"
              aria-label="关闭提示"
              onClick={() => setNotice(null)}
            >
              <CloseIcon size={12} />
            </button>
          </div>
        )}
        </div>
      )}

      {menu && (
        <TurnJumpMenu
          key={`${menu.node?.id || ''}:${menu.allowRename ? 'b' : 't'}:${menu.x}:${menu.y}`}
          menu={menu}
          onClose={closeMenu}
          openSession={openSession}
          onRename={openRenameForm}
          onAutoRename={handleAutoRename}
          busyKind={menu.allowRename && menu.node?.id ? pendingOps[menu.node.id] || null : null}
        />
      )}
      {renameForm && (
        <BranchRenamePopover
          key={`${renameForm.sessionId}:${renameForm.openSeq}`}
          state={renameForm}
          busy={Boolean(pendingOps[renameForm.sessionId])}
          onClose={closeRenameForm}
          onSubmit={handleSubmitRename}
        />
      )}
      <div className="dswb-fft-footer">
        <div className="dswb-fft-preview-text">
          {selected?.kind === 'branch' ? (
            <>
              <strong>{selected.node.title}</strong>
              {' · '}
              {selected.node.forkTurn ? `自 T${selected.node.forkTurn} 分出 · ` : '根会话 · '}
              共 {selected.node.totalTurnCount} 轮（本分支新增 {selected.node.ownTurns.length} 轮）
            </>
          ) : selected?.kind === 'turn' ? (
            <>
              <strong>
                {selected.sideOrigin ? '侧聊来源 · ' : ''}{selected.node.title} · T{selected.turn.turn}
                {formatAutoGroupInfo(selected.turn) ? `（${formatAutoGroupInfo(selected.turn).title}）` : ''}
                {selected.turn.editHistory ? `（✎ ${selected.turn.editHistory.totalVersions} 个编辑版本）` : ''}
                {selected.fanout ? `（${selected.fanout} 分支分叉点）` : ''}：
              </strong>
              {selected.turn.preview}
            </>
          ) : (
            <span>双击轮次直接跳转，也可右键卡片选择轮次</span>
          )}
        </div>
        {selected?.node && !selected.node.virtual && (
          <form className="dswb-fft-jump" key={selected.id} onSubmit={event => {
            event.preventDefault()
            const number = event.currentTarget.elements.turn?.valueAsNumber
            const turn = number && (selected.node.ownTurns.find(t => t.turn === number) || { turn: number })
            openSession(selected.node, turn)
          }}>
            {selected.node.totalTurnCount > 0 && (
              <>
                <label>第 <input name="turn" aria-label="目标轮次" type="number" min="1" max={selected.node.totalTurnCount} required
                  defaultValue={selected.turn?.turn ?? selected.node.ownTurns[0]?.turn ?? 1} /> 轮</label>
                <button className="dswb-fft-btn primary" type="submit">跳转</button>
              </>
            )}
            <button type="button" className="dswb-fft-btn" onClick={() => openSession(selected.node)}>打开会话</button>
          </form>
        )}
      </div>
      {editPopover && editPopover.turn?.editHistory && (
        <div
          className="dswb-fft-edit-pop"
          role="dialog"
          aria-label={`T${editPopover.turn.turn} 编辑历史`}
          ref={editPopoverRef}
          onKeyDown={ev => {
            if (ev.key !== 'Escape') return
            ev.preventDefault()
            ev.stopPropagation()
            setEditPopover(null)
            editPopover.anchor.focus({ preventScroll: true })
          }}
          onClick={(ev) => ev.stopPropagation()}
        >
          <div className="dswb-fft-edit-pop-hdr">
            <span>T{editPopover.turn.turn} 编辑重发历史（{editPopover.turn.editHistory.totalVersions} 个版本）</span>
            <button type="button" className="dswb-fft-collapse-btn" onClick={() => setEditPopover(null)}>关闭</button>
          </div>
          {[...editPopover.turn.editHistory.versions].reverse().map((v) => (
            <button
              key={v.id}
              type="button"
              aria-current={v.isActive ? 'true' : undefined}
              className={`dswb-fft-edit-ver${v.isActive ? ' is-latest' : ''}`}
              onClick={() => switchEditVersion(editPopover.node, editPopover.turn.editHistory.branchPointId, v)}
            >
              <span className="dswb-fft-edit-ver-main">
                <span className="dswb-fft-edit-ver-idx">v{v.index}</span>
                <span className="dswb-fft-edit-ver-prev">{v.preview || '（无预览）'}</span>
                {v.forkCount > 0 && <span className="dswb-fft-edit-ver-fork">⑂{v.forkCount}</span>}
              </span>
              <span className="dswb-fft-edit-ver-tag">{v.isActive ? '当前' : v.isLatest ? '切换到最新' : '切换'}</span>
            </button>
          ))}
        </div>
      )}
    </>
  )
}

/**
 * Ultra-lightweight visibility-gated shell:
 * - Renders nothing heavy until the view container actually has visible size.
 * - Keeps the inner canvas mounted for a brief 8s grace window after the user
 *   switches away, then unmounts it completely to free memory, DOM & styles.
 */
function collectLiveRunningIds(byId, statusMap) {
  const next = new Set()
  if (!byId || typeof byId !== 'object') return null
  const resolveRoot = (session) => {
    let cur = session.parentId
    const seen = new Set([session.id])
    while (cur && !seen.has(cur)) {
      seen.add(cur)
      const parent = byId[cur]
      if (!parent || parent.origin !== 'subagent' || !parent.parentId) return String(cur)
      cur = parent.parentId
    }
    return session.parentId ? String(session.parentId) : null
  }
  for (const [id, session] of Object.entries(byId)) {
    if (!session) continue
    const st = statusMap instanceof Map ? statusMap.get(id) : undefined
    const isRun = st?.running ?? session.running === true
    if (!isRun) continue
    if ((session.origin === 'subagent' || session.origin === 'side') && session.parentId) {
      const root = resolveRoot(session)
      if (root) next.add(root)
    } else {
      next.add(String(id))
    }
  }
  return next
}

function switchToChatTab(hostEl, openView) {
  if (typeof document !== 'undefined') {
    const scope = hostEl?.closest?.('[data-conversation-session]') || document
    const tabs = [...scope.querySelectorAll('[data-conversation-tabs] button[role="tab"]')]
    if (tabs.length > 0) {
      const chatTab =
        tabs.find((btn) => /^(对话|Chat|チャット)$/i.test((btn.textContent || '').trim())) ||
        tabs.find((btn) => btn.getAttribute('aria-selected') !== 'true') ||
        tabs[0]
      if (chatTab) {
        chatTab.click()
        return true
      }
    }
  }
  try {
    openView?.('chat', '')
  } catch { /* ignore */ }
  return false
}

function createForkFamilyTreeShell(ctx, deps = {}) {
  return function ForkFamilyTreeShell(props) {
    const hostRef = useRef(null)
    const sessionsById = typeof props.useSessions === 'function' ? props.useSessions((s) => s?.byId) : null
    const statusMap = typeof props.useSessionStatus === 'function' ? props.useSessionStatus((s) => s) : null
    const liveRunningIds = useMemo(
      () => collectLiveRunningIds(sessionsById, statusMap),
      [sessionsById, statusMap],
    )
    const resolveSid = () => {
      if (props && props.sessionId != null && String(props.sessionId)) return String(props.sessionId)
      try {
        const ui = ctx.get?.('uiSession')
        const s = ui?.selection?.getSnapshot?.()?.sessionId
        if (s) return String(s)
      } catch { /* ignore */ }
      try {
        const sessions = ctx.get?.('sessions')
        const cur = sessions?.list?.getSnapshot?.()?.current
        if (cur) return String(cur)
      } catch { /* ignore */ }
      return ''
    }
    const selectedId = resolveSid()
    const summary = sessionsById?.[selectedId]
    const isSide = summary?.origin === 'side'
    const sid = isSide ? summary.parentId : selectedId
    const getSideId = () => isSide ? selectedId : activeSidechatId(ctx.get('sidebarRight'))
    const eventSource = ctx.get?.('sessions')?.binding?.(sid)?.eventSource

    useEffect(() => {
      if (deps.pendingFor?.(sid)) switchToChatTab(hostRef.current, props.openView)
    }, [sid, props.openView])

    const openSession = (node, turn) => {
      if (node.virtual) return
      const isCurrentTarget = selectedId && String(node.id) === selectedId
      if (isCurrentTarget) {
        if (turn) deps.openBranch(node, turn)
        switchToChatTab(hostRef.current, props.openView)
        return
      }
      deps.openBranch(node, turn)
      switchToChatTab(hostRef.current, props.openView)
    }

    // DSH's `conversation.view` slot mounts only the active view (`{ only: viewId }`),
    // so rendering the canvas directly when `sid` is present guarantees zero idle
    // overhead while hidden AND avoids the 0px height deadlock before styles mount.
    return (
      <div ref={hostRef} className="dswb-fft-host" style={{ width: '100%', height: '100%', minHeight: 240 }}>
        {sid ? <ForkFamilyTreeCanvas key={sid} sessionId={sid} getSideId={getSideId} openSession={openSession} liveRunningIds={liveRunningIds} eventSource={eventSource} /> : null}
      </div>
    )
  }
}

export function installForkFamilyTreeIntegration(ctx, deps = {}) {
  if (!ctx || !ctx.slots || typeof ctx.slots.inject !== 'function' || typeof ctx.slots.register !== 'function') {
    return
  }
  const Shell = createForkFamilyTreeShell(ctx, deps)
  ctx.effect(() => {
    const invalidateEdits = ({ detail }) => {
      if (warmCache?.memberIds.has(detail.sessionId)) warmCache = null
      for (const [key, entry] of warmFamilyLru) {
        if (entry.memberIds.has(detail.sessionId)) warmFamilyLru.delete(key)
      }
    }
    window.addEventListener(VERSION_CHANGE, invalidateEdits)
    const dispose = ctx.slots.inject(VIEW_SLOT_NAME, () =>
      ctx.slots.register(
        {
          name: VIEW_SLOT_NAME,
          id: VIEW_SLOT_ID,
          order: 60,
          pinned: false,
          label: () => '分支树',
          inject: (sessionId) => ({ sessionId }),
        },
        Shell,
      ),
    )
    return () => {
      window.removeEventListener(VERSION_CHANGE, invalidateEdits)
      warmFamilyLru.clear()
      try { dispose?.() } catch { /* ignore */ }
      cancelWarmTeardown()
      warmCache = null
      activeStyleUsers = 0
      releaseStyleTag()
    }
  }, 'dswb: fork-family-tree view')
}
