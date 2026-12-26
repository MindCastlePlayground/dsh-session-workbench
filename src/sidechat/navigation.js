const SIDECHAT_PREFIX = 'dsh-resource://sidechat/session/'

export function activeSidechatId(bar) {
  if (!bar?.isExpanded?.()) return null
  const tab = bar.active?.()
  if (tab?.kind !== 'sidechat') return null
  const uri = tab.contentId ?? tab.address
  if (!uri?.startsWith(SIDECHAT_PREFIX)) return null
  try { return decodeURIComponent(uri.slice(SIDECHAT_PREFIX.length)) || null }
  catch { return null }
}

export async function requestSidechat(sessionId, data, signal, url = '/archived-sessions/sidechat') {
  const res = await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal,
    body: JSON.stringify({ sessionId, ...data }),
  })
  const result = await res.json()
  if (!res.ok || result.error) throw new Error(result.error || '无法读取侧聊')
  return result
}

// A side child belongs in its source's right pane. A native historical view is
// still available when the optional resource provider or the source is absent.
export function openSidechat(ctx, id, hint, options = {}) {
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

  const address = SIDECHAT_PREFIX + encodeURIComponent(id)
  // The selected session can mount before its right-pane store is ready to
  // accept openResourceIn. Wait for the intended tab, even on a cold switch.
  let dispose, retry, timeout
  const cancel = () => {
    clearTimeout(timeout)
    clearTimeout(retry)
    dispose?.()
    options.signal?.removeEventListener('abort', cancel)
  }
  const place = () => {
    clearTimeout(retry)
    if (sidebar.mounted.getSnapshot() !== parent || options.signal?.aborted) return
    if (activeSidechatId(sidebar) === id) return cancel()
    sidebar.openResourceIn(parent, address, { kind: 'sidechat' })
    if (!sidebar.active || !sidebar.isExpanded) return cancel()
    retry = setTimeout(() => {
      if (sidebar.mounted.getSnapshot() !== parent) return cancel()
      if (activeSidechatId(sidebar) === id) return cancel()
      place()
    }, 120)
  }
  // A search/settings page can cover the conversation even if it is mounted.
  ui.openSession(parent)
  options.onOpen?.(parent)
  timeout = setTimeout(() => { cancel(); options.onFailure?.() }, 8000)
  options.signal?.addEventListener('abort', cancel, { once: true })
  dispose = sidebar.mounted.subscribe(place)
  place()
  return true
}
