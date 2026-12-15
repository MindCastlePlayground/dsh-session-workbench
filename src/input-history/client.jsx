/**
 * Event-driven Persistent 2-day (48h) Composer Input History,
 * Live Draft Tracker, and Queue-to-Composer Recall (`↓`).
 *
 * Performance architecture (zero polling):
 * - NO setInterval / localStorage scans during idle or typing.
 * - While typing: O(1) in-memory state update; sidebar/MessagesView only re-emit
 *   when `hasDraft` actually transitions (`false <-> true`).
 * - Disk persistence (`localStorage.setItem`) and `lastInputAt` broadcast happen
 *   strictly on discrete lifecycle events: composer `focusout` (blur), session
 *   switch, message submit, `visibilitychange` (hidden), `pagehide`, or `storage`.
 * - QueueDock `↓` recall button: recalls a queued message back into the composer,
 *   prepending it at the top (reverse-stacking when multiple items or existing
 *   composer text are present) and removing it from the queue.
 */

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  buildActiveDraftMap,
  DRAFT_SORT_MODES,
  isWorkspaceManualSort,
  jumpInputSnapshot,
  loadHistoryState,
  parseDshConversationDraft,
  prependQueueTextToDraft,
  readDraftSortMode,
  reconcileHistoryWithNativeDrafts,
  recordInputSnapshot,
  redoInputSnapshot,
  saveHistoryState,
  scanNativeDshDrafts,
  undoInputSnapshot,
  writeDraftSortMode,
} from './store.js'

export { DRAFT_SORT_MODES }

const STYLE_ATTR = 'data-dswb-input-history-style'
const INPUT_SLOT = 'conversation.input.left'
const INPUT_SLOT_ID = 'dswb-input-history-btn'
const COMPOSER_SELECTOR = '[data-composer-input], [data-composer-card] [data-lexical-editor="true"]'
const SNAPSHOT_DEBOUNCE_MS = 1200
const QUEUE_RECALL_ATTR = 'data-dswb-queue-recall'

const INPUT_HISTORY_CSS = `
.dswb-ih-btn,.dswb-ih-mini,.dswb-ih-item,.dswb-q-recall{appearance:none;box-sizing:border-box;font:inherit;border:0;background:transparent;cursor:pointer;transition:background-color .14s ease,color .14s ease,box-shadow .14s ease}
.dswb-ih-btn,.dswb-ih-mini,.dswb-q-recall{display:inline-flex;align-items:center;justify-content:center;gap:4px;flex:none}
.dswb-ih-btn:focus-visible,.dswb-ih-mini:focus-visible,.dswb-ih-item:focus-visible,.dswb-q-recall:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4f6ef7));outline-offset:1px}
.dswb-ih-btn:disabled,.dswb-ih-mini:disabled,.dswb-q-recall:disabled{opacity:.4;cursor:not-allowed}
.dswb-ih-btn{height:28px;padding:0 8px;border-radius:var(--dsw-radius-sm,8px);color:var(--dsw-alias-label-secondary,#8b95a7);font-size:12px;font-weight:500;line-height:18px}
@media (hover:hover){.dswb-ih-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}
.dswb-ih-btn:active:not(:disabled),.dswb-ih-btn--active{background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-label-primary)}
.dswb-ih-pop{position:fixed;z-index:2147483600;width:min(360px,calc(100vw - 24px));max-height:340px;display:flex;flex-direction:column;border-radius:var(--dsw-radius-lg,12px);border:0;background:var(--dsw-menu-surface-fill,var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1)));backdrop-filter:var(--dsw-menu-backdrop-filter,blur(20px) saturate(140%));color:var(--dsw-alias-label-primary);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent,var(--dsw-elevation-panel,0 8px 24px #0002));overflow:hidden;box-sizing:border-box}
.dswb-ih-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 12px;border-bottom:.5px solid var(--dsw-alias-border-l2);font-size:12px;font-weight:600}
.dswb-ih-head-acts{display:inline-flex;align-items:center;gap:4px}
.dswb-ih-mini{height:26px;padding:0 9px;border-radius:var(--dsw-radius-sm,8px);box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3);color:var(--dsw-alias-label-primary);font-size:12px;font-weight:500;line-height:18px}
@media (hover:hover){.dswb-ih-mini:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}
.dswb-ih-mini:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover))}
.dswb-ih-list{flex:1;overflow-y:auto;padding:6px;display:flex;flex-direction:column;gap:3px;scrollbar-width:thin}
.dswb-ih-item{display:flex;flex-direction:column;gap:3px;width:100%;padding:7px 10px;border-radius:var(--dsw-radius-sm,8px);color:var(--dsw-alias-label-primary);text-align:left}
@media (hover:hover){.dswb-ih-item:hover{background:var(--dsw-alias-interactive-bg-hover)}}
.dswb-ih-item:active{background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover))}
.dswb-ih-item:focus-visible{outline-offset:-1px}
.dswb-ih-item--cur{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4f6ef7) 12%,transparent);box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) color-mix(in srgb,var(--dsw-alias-state-business-primary,#4f6ef7) 38%,transparent)}
.dswb-ih-item-text{font-size:12px;line-height:1.4;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word;white-space:pre-wrap}
.dswb-ih-item-meta{display:flex;align-items:center;justify-content:space-between;font-size:10.5px;color:var(--dsw-alias-label-tertiary)}
.dswb-ih-empty{padding:20px 12px;text-align:center;font-size:12px;color:var(--dsw-alias-label-tertiary)}
.dswb-q-recall{width:24px;height:24px;padding:0;border-radius:var(--dsw-radius-xs,6px);color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary,#8b95a7))}
@media (hover:hover){.dswb-q-recall:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}
.dswb-q-recall:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover))}
@media (prefers-reduced-motion:reduce){.dswb-ih-btn,.dswb-ih-mini,.dswb-ih-item,.dswb-q-recall{transition:none}}
`

// ---- Shared singleton state (in-memory first, event-driven flush) ----
let cachedNativeDrafts = scanNativeDshDrafts()
let historyState = loadHistoryState()
{
  const reconciled = reconcileHistoryWithNativeDrafts(historyState, cachedNativeDrafts)
  if (reconciled.changed) {
    historyState = saveHistoryState(reconciled.state)
  }
}
let historyDirty = false
let draftSortMode = readDraftSortMode()
let activeDraftMap = buildActiveDraftMap(historyState, cachedNativeDrafts)
let applyingProgrammatic = false
const draftListeners = new Set()
const historyListeners = new Set()
const modeListeners = new Set()
const composerBindings = new WeakMap()

function emitDrafts() {
  activeDraftMap = buildActiveDraftMap(historyState, cachedNativeDrafts)
  for (const fn of draftListeners) {
    try { fn(activeDraftMap) } catch { /* ignore */ }
  }
}

function emitHistory() {
  for (const fn of historyListeners) {
    try { fn(historyState) } catch { /* ignore */ }
  }
}

function flushHistoryToDisk() {
  if (!historyDirty) return
  historyDirty = false
  historyState = saveHistoryState(historyState)
}

export function getActiveDraftMap() {
  return activeDraftMap
}

export function subscribeDraftState(fn) {
  if (typeof fn !== 'function') return () => {}
  draftListeners.add(fn)
  return () => draftListeners.delete(fn)
}

export function getDraftSortMode() {
  return draftSortMode
}

export function setDraftSortMode(mode) {
  const next = writeDraftSortMode(mode)
  if (next === draftSortMode) return next
  draftSortMode = next
  for (const fn of modeListeners) {
    try { fn(draftSortMode) } catch { /* ignore */ }
  }
  emitDrafts()
  return draftSortMode
}

export function subscribeDraftSortMode(fn) {
  if (typeof fn !== 'function') return () => {}
  modeListeners.add(fn)
  return () => modeListeners.delete(fn)
}

export function isManualWorkspaceSortMode() {
  return isWorkspaceManualSort()
}

export function getSessionInputHistory(sessionId) {
  const sid = String(sessionId || '')
  return (sid && historyState.sessions[sid]) || { entries: [], cursor: -1, lastInputAt: 0, currentText: '', hasDraft: false }
}

function commitHistoryState(nextState, { persist = true, notifyDrafts = true } = {}) {
  historyState = nextState
  historyDirty = true
  if (persist) flushHistoryToDisk()
  emitHistory()
  if (notifyDrafts) emitDrafts()
}

/**
 * Record a text snapshot for `sessionId`.
 * When `persist` is false (during active typing), stays purely in-memory and
 * only notifies sidebar listeners if `hasDraft` actually changed.
 */
export function recordSessionDraftText(sessionId, text, options = {}) {
  const sid = String(sessionId || '')
  if (!sid) return
  const prevHasDraft = Boolean(activeDraftMap.get(sid)?.hasDraft)
  const trimmed = String(text ?? '').replace(/\u200B/g, '').trim()
  const nextHasDraft = trimmed.length > 0
  // Immediately persist when transitioning from active draft -> completely cleared
  // so no residual draft flag or timestamp survives reload.
  const persist = options.persist !== false || (prevHasDraft && !nextHasDraft)
  if (nextHasDraft) cachedNativeDrafts.set(sid, String(text))
  else cachedNativeDrafts.delete(sid)

  const res = recordInputSnapshot(historyState, sid, text, Date.now())
  const shouldNotifyDrafts = Boolean(options.forceNotifyDrafts || persist || prevHasDraft !== nextHasDraft)
  if (!res.changed) {
    if (persist) flushHistoryToDisk()
    if (prevHasDraft !== nextHasDraft) emitDrafts()
    return
  }
  commitHistoryState(res.state, { persist, notifyDrafts: shouldNotifyDrafts })
}

function findActiveComposerElement() {
  if (typeof document === 'undefined') return null
  const active = document.activeElement
  if (active?.matches?.(COMPOSER_SELECTOR)) return active
  const candidates = document.querySelectorAll(COMPOSER_SELECTOR)
  for (const el of candidates) {
    const rect = el.getBoundingClientRect?.()
    if (rect && rect.width > 0 && rect.height > 0) return el
  }
  return candidates[0] || null
}

function readComposerText(el) {
  if (!el) return ''
  const raw = typeof el.innerText === 'string' ? el.innerText : (el.textContent || '')
  return raw.replace(/\u200B/g, '').replace(/\n$/, '')
}

function writeComposerText(el, nextText) {
  if (!el || typeof document === 'undefined') return false
  const binding = composerBindings.get(el.closest('[data-composer-card]'))
  if (binding?.inputActions?.setDraft) {
    // Updating only the DOM leaves Lexical free to restore its previous draft.
    binding.inputActions.setDraft(nextText)
    el.focus()
    return true
  }
  applyingProgrammatic = true
  try {
    el.focus()
    const sel = window.getSelection?.()
    if (sel) {
      const range = document.createRange()
      range.selectNodeContents(el)
      sel.removeAllRanges()
      sel.addRange(range)
    }
    let ok = false
    try {
      ok = document.execCommand('insertText', false, nextText)
    } catch { ok = false }
    if (!ok) {
      el.textContent = nextText
      el.dispatchEvent(new Event('input', { bubbles: true }))
    }
    return true
  } finally {
    setTimeout(() => { applyingProgrammatic = false }, 80)
  }
}

function formatRelTime(ts) {
  const diff = Math.max(0, Date.now() - ts)
  const sec = Math.floor(diff / 1000)
  if (sec < 60) return '刚刚'
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min} 分钟前`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr} 小时前`
  const d = new Date(ts)
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function HistoryClockIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M2.5 8a5.5 5.5 0 1 0 1.4-3.7L2.5 5.7" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M2.5 2.8v2.9h2.9" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M8 5.2V8l2 1.2" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

// Match the host's localized actions and live queue. Preview text can be
// shortened or omit attachments, and the last native button sends immediately.
function queueRecallTarget(li) {
  const scope = li.closest('[data-conversation-session]')
  const editor = scope?.querySelector(COMPOSER_SELECTOR)
  const binding = editor && composerBindings.get(editor.closest('[data-composer-card]'))
  if (!binding || binding.sid !== scope.getAttribute('data-conversation-session') ||
      !binding.inputActions?.insertText || !binding.inputActions.captureInsertion || !binding.t ||
      editor.getAttribute('contenteditable') === 'false' || li.hasAttribute('data-submission-echo')) return null
  const buttons = [...li.querySelectorAll('button')]
  const action = key => buttons.find(b => b.getAttribute('aria-label') === binding.t(key))
  const edit = action('queue.edit')
  const remove = action('queue.remove')
  if (!edit || !remove || edit.disabled || remove.disabled) return null
  // QueueDock may temporarily filter rows while submissions are being admitted.
  const rows = [...li.parentElement.children].filter(row => !row.hasAttribute('data-submission-echo'))
  if (rows.length !== binding.queue?.length) return null
  const content = binding.queue[rows.indexOf(li)]?.content
  if (!content?.every(block => block.type === 'text')) return null
  const text = content.map(block => block.text).join('')
  return text.trim() ? { editor, binding, remove, text } : null
}

const RECALL_ARROW_SVG = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 2.8v9.4M4.2 8.7L8 12.5l3.8-3.8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>'

function InputHistoryButton({ sessionId, inputActions, useInput, t }) {
  const sid = sessionId ? String(sessionId) : ''
  const queue = useInput?.(input => input.queue)
  const [open, setOpen] = useState(false)
  const [, setTick] = useState(0)
  const btnRef = useRef(null)
  const popRef = useRef(null)
  const [pos, setPos] = useState({ left: 16, bottom: 80 })

  useLayoutEffect(() => {
    const card = btnRef.current?.closest('[data-composer-card]')
    if (!card || !sid) return
    composerBindings.set(card, { sid, inputActions, queue, t })
    return () => composerBindings.delete(card)
  }, [sid, inputActions, queue, t])

  useEffect(() => {
    const fn = () => setTick((n) => n + 1)
    historyListeners.add(fn)
    return () => historyListeners.delete(fn)
  }, [])

  useEffect(() => {
    if (!open) return undefined
    const updatePos = () => {
      const btn = btnRef.current
      if (!btn) return
      const rect = btn.getBoundingClientRect()
      const left = Math.max(12, Math.min(window.innerWidth - 372, rect.left))
      const bottom = Math.max(12, window.innerHeight - rect.top + 8)
      setPos({ left, bottom })
    }
    updatePos()
    const onPointerDown = (e) => {
      if (btnRef.current?.contains(e.target) || popRef.current?.contains(e.target)) return
      setOpen(false)
    }
    const onKey = (e) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKey, true)
    window.addEventListener('resize', updatePos)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKey, true)
      window.removeEventListener('resize', updatePos)
    }
  }, [open])

  const rec = getSessionInputHistory(sid)
  const entries = rec.entries || []
  const canUndo = rec.cursor > 0
  const canRedo = rec.cursor < entries.length - 1

  const restore = useCallback((res) => {
    if (!res.changed) return
    const editor = btnRef.current?.closest('[data-composer-card]')?.querySelector(COMPOSER_SELECTOR)
      ?? findActiveComposerElement()
    if (!writeComposerText(editor, res.text)) return
    if (res.text.trim()) cachedNativeDrafts.set(sid, res.text)
    else cachedNativeDrafts.delete(sid)
    commitHistoryState(res.state, { persist: true, notifyDrafts: true })
    return true
  }, [sid])

  const applyUndo = () => restore(undoInputSnapshot(historyState, sid))
  const applyRedo = () => restore(redoInputSnapshot(historyState, sid))
  const applyJump = (idx) => {
    if (restore(jumpInputSnapshot(historyState, sid, idx))) setOpen(false)
  }

  if (!sid) return null

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        data-dswb-input-history-btn="1"
        className={'dswb-ih-btn' + (open ? ' dswb-ih-btn--active' : '')}
        title="输入历史（保留 2 天，支持撤回/恢复）"
        aria-label="输入历史"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <HistoryClockIcon />
        {entries.length > 0 && <span>{entries.length}</span>}
      </button>

      {open && typeof document !== 'undefined' && document.body && createPortal(
        <div
          ref={popRef}
          className="dswb-ih-pop"
          style={{ left: `${pos.left}px`, bottom: `${pos.bottom}px` }}
          role="dialog"
          aria-label="输入历史"
        >
          <div className="dswb-ih-head">
            <span>输入历史（保留 48 小时）</span>
            <span className="dswb-ih-head-acts">
              <button type="button" className="dswb-ih-mini" disabled={!canUndo} onClick={applyUndo}>撤回</button>
              <button type="button" className="dswb-ih-mini" disabled={!canRedo} onClick={applyRedo}>重做</button>
            </span>
          </div>
          <div className="dswb-ih-list">
            {entries.length === 0 ? (
              <div className="dswb-ih-empty">当前会话近 2 天内暂无输入历史记录</div>
            ) : (
              [...entries].map((item, idx) => ({ item, idx })).reverse().map(({ item, idx }) => (
                <button
                  key={`${item.ts}-${idx}`}
                  type="button"
                  className={'dswb-ih-item' + (idx === rec.cursor ? ' dswb-ih-item--cur' : '')}
                  onClick={() => applyJump(idx)}
                >
                  <span className="dswb-ih-item-text">{item.text.trim() ? item.text : '（已清空）'}</span>
                  <span className="dswb-ih-item-meta">
                    <span>{formatRelTime(item.ts)}</span>
                    <span>{idx === rec.cursor ? '当前' : `${item.text.length} 字`}</span>
                  </span>
                </button>
              ))
            )}
          </div>
        </div>,
        document.body,
      )}
    </>
  )
}

export const inject = ['slots']

export function apply(ctx) {
  if (typeof document === 'undefined') return

  // Workspace owns the main selection. Older hosts exposed it on uiSession
  // or as sessions.list.current. Read and subscribe to the same source.
  const getSelection = () => ctx.get?.('uiWorkspace')?.selection ?? ctx.get?.('uiSession')?.selection
  const resolveCurrentSessionId = (editor) => {
    try {
      const selection = getSelection()
      const sid = selection?.getSnapshot
        ? selection.getSnapshot()?.sessionId
        : ctx.get?.('sessions')?.list?.getSnapshot?.()?.current
      // A closing editor can emit focusout after selection has already moved.
      const binding = editor && composerBindings.get(editor.closest('[data-composer-card]'))
      if (binding && binding.sid !== sid) return ''
      return sid ? String(sid) : ''
    } catch { /* ignore */ }
    return ''
  }

  ctx.effect(() => {
    const tag = document.createElement('style')
    tag.setAttribute(STYLE_ATTR, '1')
    tag.textContent = INPUT_HISTORY_CSS
    document.head.appendChild(tag)
    return () => { tag.remove() }
  }, 'dswb: input-history styles')

  if (ctx.slots && typeof ctx.slots.inject === 'function' && typeof ctx.slots.register === 'function') {
    ctx.effect(() => {
      const dispose = ctx.slots.inject(INPUT_SLOT, () =>
        ctx.slots.register(
          {
            name: INPUT_SLOT,
            id: INPUT_SLOT_ID,
            order: 85,
            locale: 'conversation',
            inject: (sessionId) => ({ sessionId }),
          },
          InputHistoryButton,
        ),
      )
      return () => { try { dispose?.() } catch { /* ignore */ } }
    }, 'dswb: input-history composer button')
  }

  // Event-driven composer capture + persistent Ctrl+Z fallback + QueueDock ↓ recall button
  ctx.effect(() => {
    let snapshotTimer = null
    let postEditCheckTimer = null
    let postBlurCheckTimer = null
    let lastActiveSid = resolveCurrentSessionId()
    let lastObservedText = (lastActiveSid && cachedNativeDrafts.get(lastActiveSid)) || ''
    let composerTouchedInSession = false

    const syncComposerSoon = (editor, sid, delayMs = 30) => {
      if (!editor || !sid) return
      if (postEditCheckTimer) clearTimeout(postEditCheckTimer)
      postEditCheckTimer = setTimeout(() => {
        postEditCheckTimer = null
        if (applyingProgrammatic || !editor.isConnected) return
        if (resolveCurrentSessionId(editor) !== sid) return
        const after = readComposerText(editor)
        if (after === lastObservedText) return
        lastObservedText = after
        composerTouchedInSession = true
        const cleared = after.trim().length === 0
        recordSessionDraftText(sid, after, { persist: cleared, forceNotifyDrafts: true })
      }, delayMs)
    }

    const flushCurrentComposer = (sidOverride, { persist = true, forceNotifyDrafts = true } = {}) => {
      if (applyingProgrammatic) return
      const el = findActiveComposerElement()
      const sid = resolveCurrentSessionId(el)
      if (!sid || (sidOverride && sidOverride !== sid)) return
      const text = el ? readComposerText(el) : lastObservedText
      recordSessionDraftText(sid, text, { persist, forceNotifyDrafts })
    }

    // 1. Typing: purely in-memory, O(1), zero localStorage writes!
    const onInput = (e) => {
      if (applyingProgrammatic) return
      const target = e.target
      if (!target || !target.closest) return
      const editor = target.closest(COMPOSER_SELECTOR)
      if (!editor) return
      const sid = resolveCurrentSessionId(editor)
      if (!sid) return
      const text = readComposerText(editor)
      lastObservedText = text
      composerTouchedInSession = true
      // Immediately flip draft badge if empty <-> non-empty; persist on clear so no stale marker lingers
      const prevHasDraft = Boolean(activeDraftMap.get(sid)?.hasDraft)
      const nextHasDraft = text.trim().length > 0
      if (prevHasDraft !== nextHasDraft) {
        recordSessionDraftText(sid, text, { persist: !nextHasDraft, forceNotifyDrafts: true })
      }
      if (snapshotTimer) clearTimeout(snapshotTimer)
      snapshotTimer = setTimeout(() => {
        snapshotTimer = null
        recordSessionDraftText(sid, lastObservedText, {
          persist: lastObservedText.trim().length === 0,
          forceNotifyDrafts: false,
        })
      }, SNAPSHOT_DEBOUNCE_MS)
    }

    // 2. Blur (focusout) from composer: commit lastInputAt & persist to localStorage
    const onFocusOut = (e) => {
      if (applyingProgrammatic) return
      const target = e.target
      if (!target || !target.closest) return
      const editor = target.closest(COMPOSER_SELECTOR)
      if (!editor) return
      const sid = resolveCurrentSessionId(editor)
      if (!sid) return
      if (snapshotTimer) { clearTimeout(snapshotTimer); snapshotTimer = null }
      const text = readComposerText(editor)
      lastObservedText = text
      composerTouchedInSession = true
      recordSessionDraftText(sid, text, { persist: true, forceNotifyDrafts: true })
      // If blur was triggered by clicking Send, the composer clears right after focusout
      if (text.trim().length > 0) {
        if (postBlurCheckTimer) clearTimeout(postBlurCheckTimer)
        postBlurCheckTimer = setTimeout(() => {
          postBlurCheckTimer = null
          if (applyingProgrammatic || !editor.isConnected) return
          if (resolveCurrentSessionId(editor) !== sid) return
          const after = readComposerText(editor)
          if (after.trim().length === 0) {
            lastObservedText = ''
            recordSessionDraftText(sid, '', { persist: true, forceNotifyDrafts: true })
          }
        }, 150)
      }
    }

    // DSH can clear the editor before the debounce expires. Its send button
    // keeps focus in the editor, so clicking it need not produce focusout.
    const captureSubmission = (editor) => {
      if (!editor || applyingProgrammatic) return
      const sid = resolveCurrentSessionId(editor)
      if (!sid) return
      const text = readComposerText(editor)
      if (!text.trim()) return
      if (snapshotTimer) { clearTimeout(snapshotTimer); snapshotTimer = null }
      lastObservedText = text
      composerTouchedInSession = true
      recordSessionDraftText(sid, text)
      syncComposerSoon(editor, sid, 120)
    }

    const onClick = (e) => {
      // The model picker also advertises aria-busy but opens a menu.
      const primary = e.target?.closest?.('[data-composer-card] button[aria-busy]:not([aria-haspopup])')
      if (primary) captureSubmission(primary.closest('[data-composer-card]')?.querySelector(COMPOSER_SELECTOR))
    }

    // 3. Persistent Ctrl+Z / Ctrl+Shift+Z fallback + Enter submit & delete/cut detection
    const onKeyDown = (e) => {
      const target = e.target
      if (!target || !target.closest) return
      const editor = target.closest(COMPOSER_SELECTOR)
      if (!editor) return

      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        captureSubmission(editor)
        return
      }

      const mod = e.ctrlKey || e.metaKey
      const key = String(e.key || '').toLowerCase()

      // Lexical may preventDefault() on beforeinput for Backspace/Delete/Cut (especially Ctrl+A + Backspace)
      // and clear the DOM programmatically without firing a native `input` event.
      if (e.key === 'Backspace' || e.key === 'Delete' || (mod && !e.altKey && key === 'x')) {
        const sid = resolveCurrentSessionId(editor)
        if (sid) syncComposerSoon(editor, sid, 30)
        return
      }

      if (!mod || e.altKey) return
      const isUndo = key === 'z' && !e.shiftKey
      const isRedo = (key === 'z' && e.shiftKey) || (key === 'y' && !e.shiftKey)
      if (!isUndo && !isRedo) return

      const sid = resolveCurrentSessionId(editor)
      if (!sid) return
      const beforeText = readComposerText(editor)
      setTimeout(() => {
        if (applyingProgrammatic || !editor.isConnected || resolveCurrentSessionId(editor) !== sid) return
        const afterText = readComposerText(editor)
        if (afterText !== beforeText) {
          lastObservedText = afterText
          composerTouchedInSession = true
          recordSessionDraftText(sid, afterText, { persist: afterText.trim().length === 0, forceNotifyDrafts: true })
          return
        }
        const res = isUndo
          ? undoInputSnapshot(historyState, sid)
          : redoInputSnapshot(historyState, sid)
        if (res.changed && typeof res.text === 'string' && res.text !== afterText) {
          lastObservedText = res.text
          composerTouchedInSession = true
          if (res.text.trim()) cachedNativeDrafts.set(sid, res.text)
          else cachedNativeDrafts.delete(sid)
          commitHistoryState(res.state, { persist: true, notifyDrafts: true })
          writeComposerText(editor, res.text)
        }
      }, 24)
    }

    const onCut = (e) => {
      if (applyingProgrammatic) return
      const target = e.target
      if (!target || !target.closest) return
      const editor = target.closest(COMPOSER_SELECTOR)
      if (!editor) return
      const sid = resolveCurrentSessionId(editor)
      if (sid) syncComposerSoon(editor, sid, 30)
    }

    // 4. Session switch event: flush outgoing session's draft & lastInputAt cleanly
    const handleSessionSwitch = () => {
      const nextSid = resolveCurrentSessionId()
      if (nextSid === lastActiveSid) return
      const prevSid = lastActiveSid
      const pendingInput = snapshotTimer !== null
      lastActiveSid = nextSid
      if (snapshotTimer) { clearTimeout(snapshotTimer); snapshotTimer = null }
      if (postEditCheckTimer) { clearTimeout(postEditCheckTimer); postEditCheckTimer = null }
      if (postBlurCheckTimer) { clearTimeout(postBlurCheckTimer); postBlurCheckTimer = null }
      if (prevSid) {
        // Native draft persistence can lag behind the final keystroke or deletion.
        if (pendingInput || (composerTouchedInSession && !lastObservedText.trim())) {
          recordSessionDraftText(prevSid, lastObservedText)
        } else {
          const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(`dsh.conversation.${prevSid}`) : null
          recordSessionDraftText(prevSid, raw !== null ? parseDshConversationDraft(raw) : lastObservedText)
        }
      }
      composerTouchedInSession = false
      const nextRaw = nextSid && typeof localStorage !== 'undefined' ? localStorage.getItem(`dsh.conversation.${nextSid}`) : null
      lastObservedText = nextRaw !== null ? parseDshConversationDraft(nextRaw) : ''
    }

    // 5. Cross-tab storage sync + pagehide/visibilitychange flush
    const onStorage = (e) => {
      if (!e || !e.key) return
      if (e.key.startsWith('dsh.conversation.')) {
        const sid = e.key.slice('dsh.conversation.'.length)
        const text = parseDshConversationDraft(e.newValue)
        if (text.trim()) {
          cachedNativeDrafts.set(sid, text)
        } else {
          cachedNativeDrafts.delete(sid)
          const rec = historyState.sessions[sid]
          if (rec && (rec.hasDraft || rec.lastInputAt > 0 || rec.currentText !== '')) {
            const res = recordInputSnapshot(historyState, sid, '', Date.now())
            if (res.changed) {
              commitHistoryState(res.state, { persist: true, notifyDrafts: false })
            }
          }
        }
        emitDrafts()
      }
    }
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        flushCurrentComposer(lastActiveSid, { persist: true, forceNotifyDrafts: false })
        flushHistoryToDisk()
      }
    }
    const onPageHide = () => {
      flushCurrentComposer(lastActiveSid, { persist: true, forceNotifyDrafts: false })
      flushHistoryToDisk()
    }

    // 6. QueueDock `↓` recall button augmentation (MutationObserver only on [data-queue-dock])
    const augmentQueueDocks = () => {
      const docks = document.querySelectorAll('[data-queue-dock]')
      for (const dock of docks) {
        for (const li of dock.querySelectorAll('li')) {
          const existing = li.querySelector(`[${QUEUE_RECALL_ATTR}]`)
          const target = queueRecallTarget(li)
          if (!target) {
            existing?.remove()
            continue
          }
          if (existing) continue
          const btn = document.createElement('button')
          btn.type = 'button'
          btn.setAttribute(QUEUE_RECALL_ATTR, '1')
          btn.className = 'dswb-q-recall'
          btn.title = '回退到输入框（插入到最前）'
          btn.setAttribute('aria-label', '回退到输入框')
          btn.innerHTML = RECALL_ARROW_SVG
          btn.addEventListener('click', (ev) => {
            ev.stopPropagation()
            ev.preventDefault()
            const current = queueRecallTarget(li)
            if (!current) return
            const { editor, binding: { sid, inputActions }, remove, text } = current
            if (resolveCurrentSessionId(editor) !== sid) return
            const draft = readComposerText(editor)
            const incoming = prependQueueTextToDraft('', text)
            const prefix = draft.trim() ? incoming + '\n' : incoming
            const span = { ...inputActions.captureInsertion(), start: 0, end: 0 }
            if (!inputActions.insertText(prefix, span)) return
            lastObservedText = prefix + draft
            recordSessionDraftText(sid, lastObservedText, { persist: true, forceNotifyDrafts: true })
            remove.click()
            editor.focus()
          })
          const actions = target.remove.parentElement
          actions.insertBefore(btn, actions.firstChild)
        }
      }
    }

    let queueObserver = null
    let queueRaf = null
    if (typeof MutationObserver === 'function') {
      queueObserver = new MutationObserver(() => {
        if (!document.querySelector('[data-queue-dock]')) return
        if (queueRaf !== null) return
        queueRaf = requestAnimationFrame(() => {
          queueRaf = null
          augmentQueueDocks()
        })
      })
      queueObserver.observe(document.body, { childList: true, subtree: true, attributeFilter: ['disabled'] })
      augmentQueueDocks()
    }

    // Subscribe to DSH's native session selection / list changes for zero-polling session switch sync
    let unsubscribe
    try {
      const selection = getSelection()
      const source = selection?.subscribe ? selection : ctx.get?.('sessions')?.list
      unsubscribe = source?.subscribe?.(handleSessionSwitch)
    } catch { /* ignore */ }

    document.addEventListener('input', onInput, true)
    document.addEventListener('focusout', onFocusOut, true)
    document.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('click', onClick, true)
    document.addEventListener('cut', onCut, true)
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pagehide', onPageHide)
    window.addEventListener('storage', onStorage)

    return () => {
      if (snapshotTimer) clearTimeout(snapshotTimer)
      if (postEditCheckTimer) clearTimeout(postEditCheckTimer)
      if (postBlurCheckTimer) clearTimeout(postBlurCheckTimer)
      if (queueRaf !== null) cancelAnimationFrame(queueRaf)
      if (queueObserver) queueObserver.disconnect()
      unsubscribe?.()
      document.removeEventListener('input', onInput, true)
      document.removeEventListener('focusout', onFocusOut, true)
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('click', onClick, true)
      document.removeEventListener('cut', onCut, true)
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pagehide', onPageHide)
      window.removeEventListener('storage', onStorage)
      flushHistoryToDisk()
    }
  }, 'dswb: event-driven input history, draft tracker & queue recall')
}
