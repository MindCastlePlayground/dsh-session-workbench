// A side child belongs in its source's right pane. A native historical view is
// still available when the optional resource provider or the source is absent.
export function openSidechat(ctx, id, hint, jump) {
  const sessions = ctx?.get?.('sessions')
  const rows = sessions?.list?.getSnapshot?.()?.byId
  const row = rows?.[id]
  if ((row?.origin ?? hint?.origin) !== 'side') return false
  const parent = row?.parentId || hint?.parentSession
  const archived = ctx.get('workspaces')?.list?.getSnapshot?.()?.archivedSessionIds ?? []
  const sidebar = ctx.get('sidebarRight')
  const ui = ctx.get('uiWorkspace')
  if (!parent || !rows?.[parent] || archived.includes(id) || archived.includes(parent)
    || !ctx.get('sidebarRightTabs')?.get?.('sidechat') || !sidebar?.openResourceIn || !sidebar.mounted?.subscribe || !ui?.openSession) return false

  const place = () => {
    sidebar.openResourceIn(parent, 'dsh-resource://sidechat/session/' + encodeURIComponent(id), { kind: 'sidechat' })
    if (jump && Number.isSafeInteger(jump.turn)) revealSideTurn(sessions, id, jump)
  }
  // A search/settings page can cover the conversation even if it is mounted.
  ui.openSession(parent)
  if (sidebar.mounted?.getSnapshot() === parent) place()
  else {
    let dispose
    const timeout = setTimeout(() => dispose?.(), 8000)
    dispose = sidebar.mounted.subscribe(() => {
      if (sidebar.mounted.getSnapshot() !== parent) return
      clearTimeout(timeout)
      dispose?.()
      place()
    })
  }
  return true
}

function revealSideTurn(sessions, id, jump) {
  const until = Date.now() + 6000
  let requested = false
  const locate = () => {
    const binding = sessions.binding(id)
    const seq = jump.seq ?? jump.atSeq
    if (!requested && binding && Number.isSafeInteger(seq)) {
      requested = true
      binding.session.loadThrough(seq)?.catch?.(error => console.warn('[sidechat] loadThrough', error))
    }
    const root = document.querySelector('[data-dswb-side="' + CSS.escape(id) + '"]')?.closest('[data-sidechat]')
    const turn = jump.turn
    const tail = root?.querySelector('[data-turn-tail="' + turn + '"]')
    const rows = Array.from(root?.querySelectorAll('[data-chat-node-key]') ?? [])
    const index = rows.findIndex(el => el.dataset.chatNodeKey === '12:turn-process' + turn)
    const target = jump.kind === 'paragraph'
      ? rows.find(el => el.dataset.chatNodeKey.startsWith('14:assistant-step' + turn + ':') && (!jump.anchor || el.textContent.includes(jump.anchor.slice(0, 24)))) ?? tail
      : (index > 0 ? rows[index - 1] : tail)
    if (!target) {
      if (Date.now() < until) setTimeout(locate, 100)
      return
    }
    target.scrollIntoView({ block: 'center' })
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
      target.animate([{ backgroundColor: 'rgba(70,145,235,.22)' }, { backgroundColor: 'transparent' }], 1600)
    }
  }
  requestAnimationFrame(locate)
}
