import { useEffect, useRef, useState } from 'react'

export const readingModes = [
  ['full', '全部展开'], ['fold', '全部折叠'], ['questions', '只看提问'], ['answers', '只看最终回复'],
]

const foldingKey = 'dswb-message-folding-v1'

export function useMessageFolding() {
  const [enabled, setEnabled] = useState(() => {
    try { return localStorage.getItem(foldingKey) === 'true' } catch { return false }
  })
  const [unsaved, setUnsaved] = useState(false)
  useEffect(() => {
    function sync(event) {
      if (event.key !== foldingKey && event.key !== null) return
      setEnabled(event.newValue === 'true')
      setUnsaved(false)
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [])
  function toggle() {
    setEnabled(!enabled)
    try {
      localStorage.setItem(foldingKey, String(!enabled))
      setUnsaved(false)
    } catch {
      setUnsaved(true)
    }
  }
  return { enabled, toggle, unsaved }
}

// Only completed turns participate. In particular, leave pending approvals and running tools alone.
export function useReadingTools(root, sessionId, show, folding, showCheckpoints = true) {
  const [mode, setMode] = useState('full')
  const controller = useRef(null)
  const open = useRef(show)
  open.current = show
  useEffect(() => {
    setMode('full')
    if (!folding && !showCheckpoints) return
    const scope = root.current?.closest('[data-conversation-session]') ??
      Array.from(document.querySelectorAll('[data-conversation-session]')).find(e => e.dataset.conversationSession === sessionId)
    if (!scope || scope.dataset.conversationSession !== sessionId) return
    // Checkpoint inspection is independent of message folding.
    const selector = folding ? '[data-chat-flow-key]' :
      '[data-chat-flow-kind="compaction"],[data-chat-flow-kind="manual-compaction"]'
    const overrides = new Map()
    let current = 'full'
    let scheduled = 0
    const buttons = new Set()
    function button(row, kind, click) {
      let el = row.querySelector(':scope > .dswb-read-' + kind)
      if (!el) {
        el = document.createElement('button')
        el.type = 'button'
        el.className = 'dswb-read-' + kind
        el.addEventListener('click', click)
        buttons.add(el)
        row.appendChild(el)
      }
      return el
    }
    function refresh() {
      scheduled = 0
      for (const el of buttons) if (!el.isConnected) buttons.delete(el)
      const groups = new Map()
      for (const row of scope.querySelectorAll(selector)) {
        const { chatFlowKind: kind, chatTurn: turn, chatNodeKey: key } = row.dataset
        if (kind === 'compaction' || kind === 'manual-compaction') {
          if (showCheckpoints) {
            const el = button(row, 'checkpoint', () => open.current('history', { key }))
            if (!el.textContent) el.textContent = '查看压缩节点 ›'
          }
          continue
        }
        if (row.dataset.dswbEditHidden === '1') {
          row.removeAttribute('data-dswb-reading')
          row.querySelector(':scope > .dswb-read-turn')?.remove()
          continue
        }
        if (!turn || row.parentElement.closest('[data-chat-flow-key]')) continue
        if (!groups.has(turn)) groups.set(turn, [])
        groups.get(turn).push(row)
      }
      // Build logical turn groups: merge Goal-mode triggered turns (non-user trigger)
      // into the preceding human turn and number visible turns continuously (1, 2, 3...).
      const logicalGroups = []
      for (const [rawTurn, rows] of groups) {
        const question = rows.find(r => r.dataset.chatFlowKind === 'user')
        if (!question && logicalGroups.length > 0) {
          const prev = logicalGroups[logicalGroups.length - 1]
          prev.rows.push(...rows)
          prev.endRawTurn = rawTurn
          prev.goalTurns += 1
          continue
        }
        logicalGroups.push({
          rawTurn,
          endRawTurn: rawTurn,
          goalTurns: 0,
          question,
          rows: [...rows],
        })
      }
      let logicalTurn = 0
      for (const grp of logicalGroups) {
        const { rawTurn, endRawTurn, goalTurns, question, rows } = grp
        const answer = rows.findLast(r => r.dataset.chatFlowKind === 'assistant-step' && r.dataset.chatGroupPart !== 'reasoning')
        const complete = question && answer && rows.some(r => r.dataset.chatFlowKind === 'turn-tail')
        if (!complete) {
          for (const r of rows) {
            r.removeAttribute('data-dswb-reading')
            r.querySelector(':scope > .dswb-read-turn')?.remove()
          }
          continue
        }
        logicalTurn += 1
        const key = question.dataset.chatNodeKey
        const view = overrides.get(key) ?? current
        const el = button(question, 'turn', () => {
          const y = question.getBoundingClientRect().top
          const old = overrides.get(key) ?? current
          overrides.set(key, old === 'full' ? (current === 'full' ? 'fold' : current) : 'full')
          refresh()
          const scroller = question.closest('[data-conversation-scroll]')
          if (scroller) scroller.scrollTop += question.getBoundingClientRect().top - y
        })
        const preview = view === 'fold' ? question.querySelector('[data-message-bubble]')?.textContent.trim().slice(0, 120) : ''
        const goalSuffix = goalTurns > 0 ? ` · 🎯 共 ${goalTurns + 1} 轮 (T${rawTurn}–T${endRawTurn})` : ''
        const label = `第 ${logicalTurn} 轮${goalSuffix}${preview ? '　' + preview : ''}`
        if (el.textContent !== label) el.textContent = label
        el.setAttribute('aria-expanded', String(view === 'full'))
        el.setAttribute('aria-label', (view === 'full' ? '折叠' : '展开') + '第 ' + logicalTurn + ' 轮' + (goalTurns > 0 ? `（含 ${goalTurns} 轮目标模式）` : ''))
        for (const row of rows) {
          let state = ''
          if (row === question) state = view
          else if (view !== 'full' && !(view === 'answers' && row === answer) &&
            !(view === 'questions' && ['steering', 'user'].includes(row.dataset.chatFlowKind))) state = 'hidden'
          if (state) row.dataset.dswbReading = state
          else row.removeAttribute('data-dswb-reading')
        }
      }
    }
    const observer = new MutationObserver(records => {
      if (scheduled) return
      const relevant = records.some(r =>
        (r.type === 'attributes' && r.attributeName === 'data-dswb-edit-hidden') ||
        Array.from([...r.addedNodes, ...r.removedNodes]).some(node =>
          node.nodeType === 1 && (node.matches(selector) || node.querySelector(selector))))
      if (!relevant) return
      scheduled = requestAnimationFrame(refresh)
    })
    observer.observe(scope, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-dswb-edit-hidden'] })
    refresh()
    controller.current = value => {
      current = value
      overrides.clear()
      setMode(value)
      refresh()
    }
    return () => {
      observer.disconnect()
      cancelAnimationFrame(scheduled)
      for (const el of buttons) el.remove()
      for (const row of scope.querySelectorAll('[data-dswb-reading]')) row.removeAttribute('data-dswb-reading')
      controller.current = null
    }
  }, [root, sessionId, folding, showCheckpoints])
  return [mode, value => controller.current?.(value)]
}

export const readingStyles = `
[data-dswb-reading=hidden],[data-dswb-reading=fold]>:not(.dswb-read-turn),[data-dswb-reading=answers]>:not(.dswb-read-turn){display:none!important}
[data-dswb-reading]:not([data-dswb-reading=hidden]){position:relative}
.dswb-read-turn,.dswb-read-checkpoint{appearance:none;box-sizing:border-box;display:flex;align-items:center;gap:6px;border:0;background:transparent;color:var(--dsw-alias-label-secondary,#778194);font:inherit;font-size:12px;line-height:18px;cursor:pointer;border-radius:var(--dsw-radius-sm,8px);min-height:26px;padding:4px 8px;transition:background-color .14s ease,color .14s ease,box-shadow .14s ease}
.dswb-read-turn{position:absolute;left:0;bottom:1px;max-width:40%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;z-index:1}
.dswb-read-turn:before{content:"";flex:none;width:6px;height:6px;border:solid currentColor;border-width:0 1.5px 1.5px 0;transform:rotate(-45deg);margin-right:2px}
.dswb-read-turn[aria-expanded=true]:before{transform:rotate(45deg) translateY(-2px)}
@media (hover:hover){.dswb-read-turn:hover,.dswb-read-checkpoint:hover{color:var(--dsw-alias-state-business-primary,#506bda);background:var(--dsw-alias-interactive-bg-hover,#8882)}}
.dswb-read-turn:active,.dswb-read-checkpoint:active{background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover,#8882))}
.dswb-read-turn:focus-visible,.dswb-read-checkpoint:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#506bda));outline-offset:1px}
.dswb-read-checkpoint{margin:2px auto;color:var(--dsw-alias-state-business-primary,#506bda);font-weight:500}
[data-dswb-reading=fold]>.dswb-read-turn,[data-dswb-reading=answers]>.dswb-read-turn{position:relative;bottom:auto;margin:10px 0 5px}
[data-dswb-reading=fold]>.dswb-read-turn{display:block;text-align:left;width:100%;max-width:100%;padding:11px 14px;border:0;border-radius:12px;color:var(--dsw-alias-label-primary,CanvasText);background:var(--dsw-alias-bg-layer-1,Canvas);box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3,#8883),0 4px 0 -1px var(--dsw-alias-bg-layer-2,Canvas),0 5px 0 -1px color-mix(in srgb,var(--dsw-alias-border-l2,#8996ad) 65%,transparent),0 8px 0 -2px var(--dsw-alias-bg-layer-2,Canvas),0 9px 0 -2px color-mix(in srgb,var(--dsw-alias-border-l2,#8996ad) 40%,transparent);font-size:13px;line-height:20px}
[data-dswb-reading=fold]>.dswb-read-turn:before{display:inline-block;margin:0 12px 1px 0;color:var(--dsw-alias-state-business-primary,#506bda)}
@media (hover:hover){[data-dswb-reading=fold]>.dswb-read-turn:hover{background:var(--dsw-alias-bg-layer-1,Canvas);color:var(--dsw-alias-label-primary,CanvasText);box-shadow:inset 0 0 0 1px var(--dsw-alias-state-business-primary,#506bda),0 4px 0 -1px var(--dsw-alias-bg-layer-2,Canvas),0 5px 0 -1px color-mix(in srgb,var(--dsw-alias-border-l2,#8996ad) 65%,transparent),0 8px 0 -2px var(--dsw-alias-bg-layer-2,Canvas),0 9px 0 -2px color-mix(in srgb,var(--dsw-alias-border-l2,#8996ad) 40%,transparent)}}
@media (prefers-reduced-motion:reduce){.dswb-read-turn,.dswb-read-checkpoint{transition:none}}
`
