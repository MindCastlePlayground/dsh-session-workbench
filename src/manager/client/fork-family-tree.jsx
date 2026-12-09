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

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'

const VIEW_SLOT_NAME = 'conversation.view'
const VIEW_SLOT_ID = 'dswb-fork-family-tree'
const STYLE_ATTR = 'data-dswb-fft-style'
const API_URL = '/archived-sessions/fork-family-tree'
const FOLD_THRESHOLD = 3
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
let warmCache = null // { sessionId, data, expandedIds }
let warmTeardownTimer = null
let activeStyleUsers = 0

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
.dswb-fft-tb{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;padding:8px 14px;border-bottom:.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.18));background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.04));font-size:12px;flex:none}
.dswb-fft-tb-left{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dswb-fft-stat{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:6px;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.1));border:.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.18));color:var(--dsw-alias-label-secondary,#9aa4b6);font-size:11px;font-variant-numeric:tabular-nums}
.dswb-fft-tb-right{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.dswb-fft-btn{appearance:none;display:inline-flex;align-items:center;gap:4px;height:26px;padding:0 9px;border-radius:6px;border:.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.24));background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.08));color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:11.5px;cursor:pointer;transition:background-color .14s ease,border-color .14s ease}
.dswb-fft-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.18))}
.dswb-fft-btn:disabled{opacity:.45;cursor:default}
.dswb-fft-btn.primary{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#5b7cfa) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#5b7cfa) 14%,transparent);color:var(--dsw-alias-state-business-primary,#7ea0ff);font-weight:500}
.dswb-fft-viewport{position:relative;flex:1;overflow:auto;cursor:grab;background-image:radial-gradient(color-mix(in srgb,var(--dsw-alias-label-tertiary,#888) 18%,transparent) 1px,transparent 1px);background-size:18px 18px}
.dswb-fft-viewport:active{cursor:grabbing}
.dswb-fft-stage{position:relative;transform-origin:0 0;transition:transform .16s ease}
.dswb-fft-svg{position:absolute;inset:0;pointer-events:none;overflow:visible}
.dswb-fft-node{position:absolute;box-sizing:border-box;user-select:none}
.dswb-fft-branch-card{display:flex;align-items:center;gap:6px;width:100%;height:100%;padding:0 10px;border-radius:9px;border:1px solid var(--fft-border);background:var(--dsw-alias-bg-layer-1,#161b26);box-shadow:0 2px 10px rgba(0,0,0,.14);color:var(--dsw-alias-label-primary,inherit);cursor:pointer;transition:transform .14s ease,box-shadow .14s ease,border-color .14s ease;overflow:hidden}
.dswb-fft-branch-card::before{content:"";position:absolute;left:0;top:0;bottom:0;width:3.5px;background:var(--fft-stroke)}
.dswb-fft-branch-card:hover{transform:translateY(-1px);box-shadow:0 5px 16px rgba(0,0,0,.22)}
.dswb-fft-branch-card.is-current{background:color-mix(in srgb,var(--fft-stroke) 12%,var(--dsw-alias-bg-layer-1,#161b26));box-shadow:0 0 0 1.5px var(--fft-stroke),0 6px 18px rgba(0,0,0,.22)}
.dswb-fft-branch-card.is-selected{outline:2px solid var(--dsw-alias-state-business-primary,#5b7cfa);outline-offset:1px}
.dswb-fft-branch-title{flex:1;min-width:0;font-size:12px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding-left:2px}
.dswb-fft-cur-tag{flex:none;font-size:10px;font-weight:600;padding:1px 5px;border-radius:4px;background:var(--dsw-alias-state-business-primary,#5b7cfa);color:#fff}
.dswb-fft-fork-hub{display:flex;align-items:center;justify-content:center;width:100%;height:100%;border-radius:999px;border:2px solid var(--fft-stroke);background:color-mix(in srgb,var(--fft-stroke) 16%,var(--dsw-alias-bg-layer-1,#161b26));color:var(--dsw-alias-label-primary,inherit);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;font-weight:700;cursor:pointer;transition:transform .14s ease,box-shadow .14s ease}
.dswb-fft-fork-hub:hover{transform:scale(1.06);box-shadow:0 0 0 4px color-mix(in srgb,var(--fft-stroke) 20%,transparent)}
.dswb-fft-fork-hub.is-selected{box-shadow:0 0 0 3px var(--dsw-alias-state-business-primary,#5b7cfa)}
.dswb-fft-fanout-badge{position:absolute;top:-19px;left:50%;transform:translateX(-50%);white-space:nowrap;font-size:10px;font-weight:600;padding:1px 6px;border-radius:999px;background:color-mix(in srgb,var(--fft-stroke) 22%,var(--dsw-alias-bg-layer-1,#161b26));border:.5px solid var(--fft-border);color:var(--fft-text);pointer-events:none}
.dswb-fft-turn-card{display:flex;flex-direction:column;justify-content:center;gap:2px;width:100%;height:100%;padding:5px 9px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.24));background:var(--dsw-alias-bg-layer-1,#161b26);color:var(--dsw-alias-label-primary,inherit);cursor:pointer;transition:border-color .14s ease,transform .14s ease,background-color .14s ease;overflow:hidden;text-align:left}
.dswb-fft-turn-card:hover{border-color:var(--fft-stroke);transform:translateY(-1px)}
.dswb-fft-turn-card.is-selected{border-color:var(--dsw-alias-state-business-primary,#5b7cfa);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-business-primary,#5b7cfa) 26%,transparent)}
.dswb-fft-turn-head{display:flex;align-items:center;justify-content:space-between;gap:4px;font-size:10px;color:var(--dsw-alias-label-tertiary,#8b95a7);font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.dswb-fft-turn-prev{font-size:11px;line-height:1.3;color:var(--dsw-alias-label-primary,inherit);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}

/* Multi-card stacked deck fold visual */
.dswb-fft-stack{position:relative;width:100%;height:100%;cursor:pointer;border:none;background:transparent;padding:0;text-align:left;color:inherit;font:inherit}
.dswb-fft-stack-layer{position:absolute;inset:0;border-radius:9px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28));background:var(--dsw-alias-bg-layer-2,#1c2231);pointer-events:none;transition:transform .22s cubic-bezier(.22,1,.36,1),opacity .22s ease}
.dswb-fft-stack-layer.back2{transform:translate(8px,6px) rotate(1.6deg);opacity:.52}
.dswb-fft-stack-layer.back1{transform:translate(4px,3px) rotate(.8deg);opacity:.78}
.dswb-fft-stack:hover .dswb-fft-stack-layer.back2{transform:translate(12px,8px) rotate(2.6deg);opacity:.72}
.dswb-fft-stack:hover .dswb-fft-stack-layer.back1{transform:translate(6px,4px) rotate(1.3deg);opacity:.92}
.dswb-fft-stack-top{position:relative;z-index:2;display:flex;flex-direction:column;justify-content:space-between;width:100%;height:100%;padding:6px 10px;border-radius:9px;border:1px solid color-mix(in srgb,var(--fft-stroke) 42%,var(--dsw-alias-border-l2,rgba(128,128,128,.3)));background:var(--dsw-alias-bg-layer-1,#161b26);box-shadow:0 3px 10px rgba(0,0,0,.18);transition:transform .2s cubic-bezier(.22,1,.36,1),border-color .16s ease}
.dswb-fft-stack:hover .dswb-fft-stack-top{transform:translate(-1px,-2px);border-color:var(--fft-stroke)}
.dswb-fft-stack-top-row{display:flex;align-items:center;justify-content:space-between;gap:6px}
.dswb-fft-stack-range{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10px;font-weight:600;color:var(--fft-text)}
.dswb-fft-stack-count{font-size:10px;font-weight:600;padding:1px 6px;border-radius:999px;background:var(--fft-tint);color:var(--fft-text);border:.5px solid var(--fft-border);font-variant-numeric:tabular-nums}
.dswb-fft-stack-prev{font-size:11px;color:var(--dsw-alias-label-secondary,#9aa4b6);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}

/* Expanded envelope + staggered card unfold animation */
@keyframes dswb-fft-envelope-in{from{opacity:0;transform:scaleX(.86)}to{opacity:1;transform:scaleX(1)}}
@keyframes dswb-fft-card-unfold{from{opacity:0;transform:translateX(-16px) scale(.92)}to{opacity:1;transform:translateX(0) scale(1)}}
.dswb-fft-expanded{position:relative;width:100%;height:100%;padding:20px 10px 8px;border-radius:11px;border:1px dashed var(--fft-border);background:color-mix(in srgb,var(--fft-stroke) 6%,transparent);display:flex;align-items:center;gap:8px;transform-origin:left center;animation:dswb-fft-envelope-in .22s cubic-bezier(.22,1,.36,1) both;box-sizing:border-box}
.dswb-fft-expanded-hdr{position:absolute;top:3px;left:10px;right:8px;display:flex;align-items:center;justify-content:space-between;font-size:10px;color:var(--fft-text)}
.dswb-fft-collapse-btn{appearance:none;border:.5px solid var(--fft-border);background:var(--dsw-alias-bg-layer-1,#161b26);color:var(--fft-text);border-radius:4px;padding:0 6px;height:16px;font-size:10px;line-height:1;cursor:pointer}
.dswb-fft-collapse-btn:hover{background:var(--fft-tint)}
.dswb-fft-unfold-item{width:132px;height:44px;flex:none;animation:dswb-fft-card-unfold .26s cubic-bezier(.22,1,.36,1) both}

/* Bottom Preview Bar */
.dswb-fft-footer{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:8px 14px;border-top:.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.18));background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.04));font-size:12px;min-height:38px;flex:none}
.dswb-fft-preview-text{flex:1;min-width:0;color:var(--dsw-alias-label-secondary,#9aa4b6);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dswb-fft-preview-text strong{color:var(--dsw-alias-label-primary,inherit);font-weight:600}
.dswb-fft-empty{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;color:var(--dsw-alias-label-secondary,#8b95a7);font-size:13px;padding:24px;text-align:center}
@media (prefers-reduced-motion:reduce){.dswb-fft-stage,.dswb-fft-stack-layer,.dswb-fft-stack-top,.dswb-fft-expanded,.dswb-fft-unfold-item{animation:none !important;transition:none !important}}
`

/**
 * Segment a branch's own turns into individual fork/turn nodes and collapsible
 * stacked-card runs whenever >= `foldThreshold` consecutive turns have no fork.
 */
export function segmentBranchTurns(sessionId, ownTurns, forkTurnsSet, foldThreshold = FOLD_THRESHOLD) {
  const turns = Array.isArray(ownTurns) ? ownTurns : []
  const segments = []
  let run = []

  const flushRun = () => {
    if (!run.length) return
    if (run.length >= foldThreshold) {
      segments.push({
        kind: 'fold',
        id: `${sessionId}:${run[0].turn}-${run[run.length - 1].turn}`,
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
    } else {
      run.push(t)
    }
  }
  flushRun()
  return segments
}

const LAYOUT = {
  PAD_X: 28,
  PAD_Y: 36,
  ROW_HEIGHT: 86,
  BRANCH_W: 166,
  BRANCH_H: 40,
  TURN_W: 132,
  TURN_H: 44,
  STACK_W: 164,
  STACK_H: 50,
  FORK_W: 40,
  FORK_H: 40,
  EXPANDED_H: 72,
  EXPANDED_CARD_STEP: 140,
  EXPANDED_PAD_X: 22,
  GAP_X: 30,
  FORK_BRANCH_GAP_X: 52,
}

/**
 * Compute deterministic 2D coordinates for all branches, segments, and Bezier
 * edges so arbitrary fan-out (4+ branches per node) never overlaps.
 */
export function computeHorizontalLayout(root, expandedIds) {
  if (!root) return { width: 640, height: 240, items: [], edges: [], foldIds: [], currentPos: null }

  const expanded = expandedIds instanceof Set ? expandedIds : new Set()
  const items = []
  const edges = []
  const foldIds = []
  let currentPos = null
  let colorCounter = 0

  const prepare = (node) => {
    const color = BRANCH_PALETTE[colorCounter % BRANCH_PALETTE.length]
    colorCounter += 1
    const childrenByTurn = new Map()
    const unanchoredChildren = []
    for (const child of node.children || []) {
      const preparedChild = prepare(child)
      if (Number.isSafeInteger(child.forkTurn)) {
        if (!childrenByTurn.has(child.forkTurn)) childrenByTurn.set(child.forkTurn, [])
        childrenByTurn.get(child.forkTurn).push(preparedChild)
      } else {
        unanchoredChildren.push(preparedChild)
      }
    }

    const forkTurnsSet = new Set(childrenByTurn.keys())
    const segments = segmentBranchTurns(node.id, node.ownTurns, forkTurnsSet)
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

    // Compute total vertical height needed by this node and all its descendants.
    let childRowsHeight = 0
    const allChildLists = []
    for (const seg of segments) {
      if (seg.kind === 'fork') {
        const kids = childrenByTurn.get(seg.turn.turn) || []
        if (kids.length) allChildLists.push(kids)
      }
    }
    if (unanchoredChildren.length) allChildLists.push(unanchoredChildren)

    for (const kids of allChildLists) {
      for (const kid of kids) {
        childRowsHeight += kid.subtreeHeight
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
    }
  }

  const rootPrep = prepare(root)
  let maxX = 480
  let maxY = 200

  const place = (prep, startX, topY) => {
    const { node, color, segments, childrenByTurn, unanchoredChildren } = prep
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
    })
    if (node.isCurrent) {
      currentPos = { x: cursorX, y: centerY }
    }
    let prevRightX = cursorX + LAYOUT.BRANCH_W
    cursorX = prevRightX + LAYOUT.GAP_X

    const forkAnchors = [] // [{ x, y, kids }]

    // 2. Place segments horizontally along this branch
    for (const seg of segments) {
      let segW = LAYOUT.TURN_W
      let segH = LAYOUT.TURN_H
      if (seg.kind === 'fork') {
        segW = LAYOUT.FORK_W
        segH = LAYOUT.FORK_H
      } else if (seg.kind === 'fold') {
        if (expanded.has(seg.id)) {
          segW = seg.turns.length * LAYOUT.EXPANDED_CARD_STEP + LAYOUT.EXPANDED_PAD_X
          segH = LAYOUT.EXPANDED_H
        } else {
          segW = LAYOUT.STACK_W
          segH = LAYOUT.STACK_H
        }
      }

      // Horizontal connector from previous item to this segment
      edges.push({
        kind: seg.kind === 'fold' && !expanded.has(seg.id) ? 'dashed' : 'solid',
        x1: prevRightX,
        y1: centerY,
        x2: cursorX,
        y2: centerY,
        color: color.stroke,
      })

      const kids = seg.kind === 'fork' ? (childrenByTurn.get(seg.turn.turn) || []) : []
      items.push({
        kind: seg.kind === 'fold' ? (expanded.has(seg.id) ? 'expanded' : 'fold') : seg.kind,
        id: seg.id,
        x: cursorX,
        y: centerY - Math.round(segH / 2),
        w: segW,
        h: segH,
        seg,
        node,
        color,
        fanout: kids.length,
      })

      if (seg.kind === 'fork' && kids.length > 0) {
        forkAnchors.push({ x: cursorX + Math.round(segW / 2), y: centerY, kids })
      }

      prevRightX = cursorX + segW
      cursorX = prevRightX + LAYOUT.GAP_X
    }

    if (unanchoredChildren.length > 0) {
      forkAnchors.push({ x: prevRightX, y: centerY, kids: unanchoredChildren })
    }

    maxX = Math.max(maxX, prevRightX + LAYOUT.PAD_X)
    maxY = Math.max(maxY, topY + LAYOUT.ROW_HEIGHT + LAYOUT.PAD_Y)

    // 3. Place child branches below this row, fanning out smoothly from their fork hubs
    let childTopY = topY + LAYOUT.ROW_HEIGHT
    for (const anchor of forkAnchors) {
      const childStartX = anchor.x + LAYOUT.FORK_BRANCH_GAP_X
      for (const kid of anchor.kids) {
        const kidCenterY = childTopY + Math.round(LAYOUT.ROW_HEIGHT / 2)
        edges.push({
          kind: 'curve',
          x1: anchor.x,
          y1: anchor.y,
          x2: childStartX,
          y2: kidCenterY,
          color: kid.color.stroke,
        })
        place(kid, childStartX, childTopY)
        childTopY += kid.subtreeHeight
      }
    }
  }

  place(rootPrep, LAYOUT.PAD_X, LAYOUT.PAD_Y)

  return {
    width: maxX + 40,
    height: maxY + 24,
    items,
    edges,
    foldIds,
    currentPos,
  }
}

function ForkFamilyTreeCanvas({ sessionId, openSession }) {
  const [data, setData] = useState(() => (warmCache && warmCache.sessionId === sessionId ? warmCache.data : null))
  const [loading, setLoading] = useState(() => !(warmCache && warmCache.sessionId === sessionId))
  const [error, setError] = useState(null)
  const [expandedIds, setExpandedIds] = useState(() => (
    warmCache && warmCache.sessionId === sessionId && warmCache.expandedIds
      ? new Set(warmCache.expandedIds)
      : new Set()
  ))
  const [selected, setSelected] = useState(null)
  const [zoom, setZoom] = useState(1)

  const viewportRef = useRef(null)
  const dragRef = useRef(null)

  useEffect(() => {
    cancelWarmTeardown()
    acquireStyleTag()
    return () => {
      releaseStyleTag()
      scheduleWarmTeardown()
    }
  }, [])

  const fetchTree = useCallback(async (sid, signal) => {
    if (!sid) return
    setLoading(true)
    setError(null)
    try {
      const res = await fetch(API_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ sessionId: sid }),
        signal,
      })
      const json = await res.json().catch(() => null)
      if (signal?.aborted) return
      if (!res.ok || !json || json.error) {
        setError((json && json.error) || `加载分支树失败 (HTTP ${res.status})`)
        return
      }
      setData(json)
      warmCache = { sessionId: sid, data: json, expandedIds: new Set() }
    } catch (err) {
      if (signal?.aborted) return
      setError(String(err?.message || err || '加载分支树失败'))
    } finally {
      if (!signal?.aborted) setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!sessionId) {
      setData(null)
      setLoading(false)
      return undefined
    }
    if (warmCache && warmCache.sessionId === sessionId && warmCache.data) {
      setData(warmCache.data)
      setExpandedIds(new Set(warmCache.expandedIds || []))
      setLoading(false)
      return undefined
    }
    const ctrl = new AbortController()
    setExpandedIds(new Set())
    setSelected(null)
    fetchTree(sessionId, ctrl.signal)
    return () => ctrl.abort()
  }, [sessionId, fetchTree])

  const layout = useMemo(
    () => computeHorizontalLayout(data?.root || null, expandedIds),
    [data, expandedIds],
  )

  const toggleFold = useCallback((foldId) => {
    setExpandedIds((prev) => {
      const next = new Set(prev)
      if (next.has(foldId)) next.delete(foldId)
      else next.add(foldId)
      if (warmCache && warmCache.sessionId === sessionId) {
        warmCache.expandedIds = new Set(next)
      }
      return next
    })
  }, [sessionId])

  const expandAll = useCallback(() => {
    const next = new Set(layout.foldIds)
    setExpandedIds(next)
    if (warmCache && warmCache.sessionId === sessionId) warmCache.expandedIds = new Set(next)
  }, [layout.foldIds, sessionId])

  const collapseAll = useCallback(() => {
    setExpandedIds(new Set())
    if (warmCache && warmCache.sessionId === sessionId) warmCache.expandedIds = new Set()
  }, [sessionId])

  const focusCurrent = useCallback(() => {
    const vp = viewportRef.current
    if (!vp || !layout.currentPos) return
    const targetLeft = Math.max(0, layout.currentPos.x * zoom - vp.clientWidth * 0.28)
    const targetTop = Math.max(0, layout.currentPos.y * zoom - vp.clientHeight * 0.42)
    vp.scrollTo({ left: targetLeft, top: targetTop, behavior: 'smooth' })
  }, [layout.currentPos, zoom])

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
    if (e.button !== 0 || e.target.closest('button')) return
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
          {stats.sessionCount <= 1 && !loading && !error && (
            <span style={{ fontSize: 11, color: 'var(--dsw-alias-label-tertiary,#8b95a7)' }}>
              当前会话暂无 Fork 分支，以下为本会话轮次时间线
            </span>
          )}
        </div>
        <div className="dswb-fft-tb-right">
          {layout.foldIds.length > 0 && (
            <button
              type="button"
              className="dswb-fft-btn"
              onClick={allExpanded ? collapseAll : expandAll}
            >
              {allExpanded ? '折叠无分支段' : '展开全部轮次'}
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
            onClick={() => {
              warmCache = null
              fetchTree(sessionId)
            }}
          >
            刷新
          </button>
        </div>
      </div>

      {loading && !data ? (
        <div className="dswb-fft-empty">正在构建 Fork 家族树…</div>
      ) : error ? (
        <div className="dswb-fft-empty">
          <span>{error}</span>
          <button type="button" className="dswb-fft-btn primary" onClick={() => fetchTree(sessionId)}>重试</button>
        </div>
      ) : !data?.root ? (
        <div className="dswb-fft-empty">暂未找到当前会话的轮次或分支记录</div>
      ) : (
        <div
          ref={viewportRef}
          className="dswb-fft-viewport"
          onMouseDown={handleMouseDown}
          onMouseMove={handleMouseMove}
          onMouseUp={handleMouseUp}
          onMouseLeave={handleMouseUp}
        >
          <div
            className="dswb-fft-stage"
            style={{
              width: layout.width,
              height: layout.height,
              transform: `scale(${zoom})`,
            }}
          >
            <svg className="dswb-fft-svg" width={layout.width} height={layout.height}>
              {layout.edges.map((e, idx) => {
                if (e.kind === 'curve') {
                  const dx = Math.max(24, (e.x2 - e.x1) * 0.55)
                  const d = `M ${e.x1} ${e.y1} C ${e.x1 + dx} ${e.y1}, ${e.x2 - dx} ${e.y2}, ${e.x2} ${e.y2}`
                  return <path key={idx} d={d} fill="none" stroke={e.color} strokeWidth="2" opacity="0.88" />
                }
                return (
                  <line
                    key={idx}
                    x1={e.x1}
                    y1={e.y1}
                    x2={e.x2}
                    y2={e.y2}
                    stroke={e.color}
                    strokeWidth="2"
                    strokeDasharray={e.kind === 'dashed' ? '4 4' : undefined}
                    opacity={e.kind === 'dashed' ? '0.68' : '0.9'}
                  />
                )
              })}
            </svg>

            {layout.items.map((item) => {
              const styleVars = {
                left: item.x,
                top: item.y,
                width: item.w,
                height: item.h,
                '--fft-stroke': item.color.stroke,
                '--fft-tint': item.color.tint,
                '--fft-border': item.color.border,
                '--fft-text': item.color.text,
              }

              if (item.kind === 'branch') {
                const isSel = selected?.kind === 'branch' && selected.id === item.node.id
                return (
                  <div key={item.id} className="dswb-fft-node" style={styleVars}>
                    <button
                      type="button"
                      className={`dswb-fft-branch-card${item.node.isCurrent ? ' is-current' : ''}${isSel ? ' is-selected' : ''}`}
                      title={`${item.node.title}（共 ${item.node.totalTurnCount} 轮）· 双击打开`}
                      onClick={() => setSelected({ kind: 'branch', id: item.node.id, node: item.node })}
                      onDoubleClick={() => {
                        if (!item.node.isCurrent) openSession(item.node.id)
                      }}
                    >
                      <span className="dswb-fft-branch-title">{item.node.title}</span>
                      {item.node.isCurrent && <span className="dswb-fft-cur-tag">当前</span>}
                    </button>
                  </div>
                )
              }

              if (item.kind === 'fork') {
                const isSel = selected?.kind === 'turn' && selected.id === item.id
                return (
                  <div key={item.id} className="dswb-fft-node" style={styleVars}>
                    {item.fanout > 0 && (
                      <span className="dswb-fft-fanout-badge">
                        {item.fanout} 分支
                      </span>
                    )}
                    <button
                      type="button"
                      className={`dswb-fft-fork-hub${isSel ? ' is-selected' : ''}`}
                      title={`T${item.seg.turn.turn}（分叉点）：${item.seg.turn.preview}`}
                      onClick={() => setSelected({ kind: 'turn', id: item.id, turn: item.seg.turn, node: item.node, fanout: item.fanout })}
                    >
                      T{item.seg.turn.turn}
                    </button>
                  </div>
                )
              }

              if (item.kind === 'turn') {
                const isSel = selected?.kind === 'turn' && selected.id === item.id
                return (
                  <div key={item.id} className="dswb-fft-node" style={styleVars}>
                    <button
                      type="button"
                      className={`dswb-fft-turn-card${isSel ? ' is-selected' : ''}`}
                      title={`T${item.seg.turn.turn}：${item.seg.turn.preview}`}
                      onClick={() => setSelected({ kind: 'turn', id: item.id, turn: item.seg.turn, node: item.node })}
                    >
                      <span className="dswb-fft-turn-head"><span>T{item.seg.turn.turn}</span></span>
                      <span className="dswb-fft-turn-prev">{item.seg.turn.preview}</span>
                    </button>
                  </div>
                )
              }

              if (item.kind === 'fold') {
                const firstPreview = item.seg.turns[0]?.preview || ''
                return (
                  <div key={item.id} className="dswb-fft-node" style={styleVars}>
                    <button
                      type="button"
                      className="dswb-fft-stack"
                      aria-expanded="false"
                      title={`点击展开 ${item.seg.turns.length} 轮无分支对话（T${item.seg.firstTurn}–T${item.seg.lastTurn}）`}
                      onClick={() => toggleFold(item.id)}
                    >
                      <span className="dswb-fft-stack-layer back2" aria-hidden="true" />
                      <span className="dswb-fft-stack-layer back1" aria-hidden="true" />
                      <span className="dswb-fft-stack-top">
                        <span className="dswb-fft-stack-top-row">
                          <span className="dswb-fft-stack-range">T{item.seg.firstTurn}–T{item.seg.lastTurn}</span>
                          <span className="dswb-fft-stack-count">{item.seg.turns.length} 轮 ⤢</span>
                        </span>
                        <span className="dswb-fft-stack-prev">{firstPreview}</span>
                      </span>
                    </button>
                  </div>
                )
              }

              if (item.kind === 'expanded') {
                return (
                  <div key={item.id} className="dswb-fft-node" style={styleVars}>
                    <div className="dswb-fft-expanded">
                      <div className="dswb-fft-expanded-hdr">
                        <span>T{item.seg.firstTurn}–T{item.seg.lastTurn}（已展开 {item.seg.turns.length} 轮）</span>
                        <button
                          type="button"
                          className="dswb-fft-collapse-btn"
                          onClick={() => toggleFold(item.id)}
                        >
                          收起 ⤡
                        </button>
                      </div>
                      {item.seg.turns.map((t, idx) => {
                        const cardId = `${item.id}:t${t.turn}`
                        const isSel = selected?.kind === 'turn' && selected.id === cardId
                        return (
                          <div
                            key={cardId}
                            className="dswb-fft-unfold-item"
                            style={{ animationDelay: `${Math.min(idx * 26, 220)}ms` }}
                          >
                            <button
                              type="button"
                              className={`dswb-fft-turn-card${isSel ? ' is-selected' : ''}`}
                              title={`T${t.turn}：${t.preview}`}
                              onClick={() => setSelected({ kind: 'turn', id: cardId, turn: t, node: item.node })}
                            >
                              <span className="dswb-fft-turn-head"><span>T{t.turn}</span></span>
                              <span className="dswb-fft-turn-prev">{t.preview}</span>
                            </button>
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
                {selected.node.title} · T{selected.turn.turn}
                {selected.fanout ? `（${selected.fanout} 分支分叉点）` : ''}：
              </strong>
              {selected.turn.preview}
            </>
          ) : (
            <span>点击叠卡展开无分支轮次 · 点击任意节点查看完整提问 · 双击分支卡片切换会话</span>
          )}
        </div>
        {selected?.node && !selected.node.isCurrent && (
          <button
            type="button"
            className="dswb-fft-btn primary"
            onClick={() => openSession(selected.node.id)}
          >
            打开此会话 →
          </button>
        )}
      </div>
    </>
  )
}

/**
 * Ultra-lightweight visibility-gated shell:
 * - Renders nothing heavy until the view container actually has visible size.
 * - Keeps the inner canvas mounted for a brief 8s grace window after the user
 *   switches away, then unmounts it completely to free memory, DOM & styles.
 */
function createForkFamilyTreeShell(ctx, deps = {}) {
  const openSessionById = typeof deps.openSessionById === 'function' ? deps.openSessionById : null
  return function ForkFamilyTreeShell(props) {
    const sid = props && props.sessionId != null ? String(props.sessionId) : ''
    const hostRef = useRef(null)
    const [mounted, setMounted] = useState(false)
    const hideTimerRef = useRef(null)

    const openSession = useCallback(async (targetId) => {
      if (!targetId) return
      try {
        if (openSessionById) {
          const res = await openSessionById(targetId, sid)
          if (res && res.ok) return
        }
        const ui = ctx.get?.('uiSession')
        if (ui && typeof ui.openSession === 'function') {
          ui.openSession(targetId)
        }
      } catch { /* best-effort */ }
    }, [sid])

    useEffect(() => {
      const el = hostRef.current
      if (!el) return undefined

      const checkVisible = () => {
        const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : { width: 1, height: 1 }
        const isVis = rect.width > 0 && rect.height > 0 && (typeof document === 'undefined' || document.visibilityState !== 'hidden')
        if (isVis) {
          if (hideTimerRef.current) {
            clearTimeout(hideTimerRef.current)
            hideTimerRef.current = null
          }
          setMounted(true)
        } else {
          if (!hideTimerRef.current) {
            hideTimerRef.current = setTimeout(() => {
              hideTimerRef.current = null
              setMounted(false)
            }, UNLOAD_DELAY_MS)
          }
        }
      }

      checkVisible()
      const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(checkVisible) : null
      if (ro) ro.observe(el)
      const io = typeof IntersectionObserver === 'function'
        ? new IntersectionObserver(checkVisible, { threshold: 0 })
        : null
      if (io) io.observe(el)

      return () => {
        if (hideTimerRef.current) {
          clearTimeout(hideTimerRef.current)
          hideTimerRef.current = null
        }
        if (ro) ro.disconnect()
        if (io) io.disconnect()
      }
    }, [])

    return (
      <div ref={hostRef} className="dswb-fft-host">
        {mounted && sid ? <ForkFamilyTreeCanvas sessionId={sid} openSession={openSession} /> : null}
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
    const dispose = ctx.slots.inject(VIEW_SLOT_NAME, () =>
      ctx.slots.register(
        {
          name: VIEW_SLOT_NAME,
          id: VIEW_SLOT_ID,
          order: 60,
          pinned: false,
          label: () => '分支树',
        },
        Shell,
      ),
    )
    return () => {
      try { dispose?.() } catch { /* ignore */ }
      cancelWarmTeardown()
      warmCache = null
      activeStyleUsers = 0
      releaseStyleTag()
    }
  }, 'dswb: fork-family-tree view')
}
