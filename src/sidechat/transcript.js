import { useEffect, useInsertionEffect, useRef } from 'react'

// Retain only measurements. Chat still owns the transcript and scroll anchors.
const sizes = new Map()

// History paging is a signal from Chat that this is only the tail of a
// larger conversation. Leave the newest controls and the hidden process
// groups to Chat. Chromium can skip layout of the older rows that are well
// outside the viewport, and remembers their real size once displayed.
const previous = ':is([data-chat-following-tail] [data-chat-flow]:not([data-dswb-open]),[data-dswb-open="tail"]) > ' +
  '[data-chat-history] + [data-slot="conversation.chat.flow"] > ' +
  ':is([data-chat-flow-kind="user"],[data-chat-flow-kind="turn-tail"],[data-chat-flow-kind="turn-process"],' +
  '[data-chat-group-part="response"])[data-chat-turn]:not([hidden]):nth-last-child(n + 6)'
export const transcriptStyles = `
${previous} {
  content-visibility: auto;
  contain-intrinsic-block-size: auto 2.5em;
  overflow-clip-margin: 24px;
}
${previous}[data-chat-group-part="response"] {
  contain-intrinsic-block-size: auto 10em;
}
${previous}[data-chat-group-part="response"]:has([data-code-block-content],table) {
  contain-intrinsic-block-size: auto 40em;
}
`

function measure(pane, flow, width) {
  const sessionId = pane.dataset.conversationSession
  const rows = flow.querySelectorAll('[data-chat-flow-kind="assistant-step"][data-chat-flow-key]')
  const blocks = []
  for (let i = rows.length - 1; i >= 0 && blocks.length < 32; i--) {
    const row = rows[i]
    const sources = row.querySelectorAll('[data-text-interaction-source]')
    if (sources.length !== 1 || sources[0].closest('[data-streaming="true"]')) continue
    // Measuring a descendant of a skipped row forces Chromium to lay it out.
    if (sources[0].checkVisibility?.({ contentVisibilityAuto: true }) === false) continue
    const height = sources[0].getBoundingClientRect().height
    if (height > innerHeight) blocks.push({ key: row.dataset.chatFlowKey, height })
  }
  sizes.delete(sessionId)
  if (!blocks.length) return
  const split = !!document.querySelector('[data-sidechat]:not([inert] *)')
  sizes.set(sessionId, { viewport: innerWidth, width, split, blocks })
  if (sizes.size > 16) sizes.delete(sizes.keys().next().value)
}

export function useTranscriptLayout(root, sessionId) {
  const active = useRef(null)
  useInsertionEffect(() => {
    const saved = sizes.get(sessionId)
    if (!saved || saved.viewport !== innerWidth) return
    const pane = '[data-conversation-session="' + CSS.escape(sessionId) + '"]'
    const style = document.createElement('style')
    style.dataset.dswbTranscript = ''
    // Both columns can measure saved rows before the split size is restored.
    // Use their own widths for the first layout, then release them to the host.
    const width = saved.split ? pane + ' [data-chat-flow]{width:' + saved.width + 'px}' : ''
    style.textContent = width + saved.blocks.map(({ key, height }) =>
      pane + ' [data-chat-flow-key="' + CSS.escape(key) + '"] [data-text-interaction-source]' +
      '{content-visibility:auto;contain-intrinsic-block-size:auto ' + height + 'px}').join('')
    document.head.appendChild(style)
    active.current = { style, width: saved.width }
    const frame = width && requestAnimationFrame(() => style.sheet?.deleteRule(0))
    return () => {
      if (frame) cancelAnimationFrame(frame)
      active.current = null
      style.remove()
    }
  }, [sessionId])

  useEffect(() => {
    const pane = root.current?.closest('[data-conversation-session]')
    if (!sessionId || pane?.dataset.conversationSession !== sessionId) return
    let timer
    let lastWidth
    const observer = new ResizeObserver(([{ target: flow, contentRect: { width, height } }]) => {
      if (!width) return
      lastWidth ??= width
      clearTimeout(timer)
      // Resizing the split rewraps text even when the window width is unchanged.
      if (active.current && active.current.width !== width) {
        active.current.style.remove()
        active.current = null
        sizes.delete(sessionId)
      }
      if (height < innerHeight * 2) return
      // Let streaming and drag updates settle before walking the reply rows.
      timer = setTimeout(() => {
        if (!flow.isConnected) return
        measure(pane, flow, width)
        // Chromium can anchor text during a split resize without reporting a
        // reader scroll. Let Chat resample its own anchor at the settled width.
        if (lastWidth && lastWidth !== width && sizes.has(sessionId) && !flow.closest('[data-chat-following-tail]')) {
          const scroll = flow.closest('[data-conversation-scroll]')
          scroll?.dispatchEvent(new Event('scroll'))
          scroll?.dispatchEvent(new Event('scrollend'))
        }
        lastWidth = width
      }, 80)
    })
    let column
    function attach() {
      const flow = pane.querySelector('[data-chat-flow]')
      if (!flow) return false
      // Chat sets its initial follow state from the saved reading anchor.
      // Keep estimates off during exact anchor restoration. On a tail open
      // keep them in effect when the first wheel event ends bottom follow.
      column = flow
      flow.dataset.dswbOpen = flow.closest('[data-chat-following-tail]') ? 'tail' : 'reading'
      observer.observe(flow)
      return true
    }
    // A new conversation can mount the input before its first message.
    const pending = new MutationObserver(() => { if (attach()) pending.disconnect() })
    if (!attach()) pending.observe(pane, { subtree: true, childList: true })
    return () => {
      column?.removeAttribute('data-dswb-open')
      pending.disconnect()
      observer.disconnect()
      clearTimeout(timer)
    }
  }, [root, sessionId])
}
