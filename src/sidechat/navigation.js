import { restoreMountedLayout } from './session-switch.js'

const SIDECHAT_PREFIX = 'dsh-resource://sidechat/session/'
const pending = new WeakMap()

export function cancelSidechatOpen(ctx) {
  pending.get(ctx)?.()
}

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

  if (options.signal?.aborted) return false
  cancelSidechatOpen(ctx)
  const address = SIDECHAT_PREFIX + encodeURIComponent(id)
  const opening = new AbortController()
  const previous = sidebar.mounted.getSnapshot()
  let dispose, retry, timeout, frame
  let arrived = false
  const cancel = () => {
    if (opening.signal.aborted) return
    pending.delete(ctx)
    clearTimeout(timeout)
    clearTimeout(retry)
    if (frame != null) cancelAnimationFrame(frame)
    dispose?.()
    options.signal?.removeEventListener('abort', cancel)
    opening.abort()
  }
  const place = (attempt = 0) => {
    if (opening.signal.aborted) return
    clearTimeout(retry)
    const mounted = sidebar.mounted.getSnapshot()
    if (mounted !== parent) {
      if (arrived || (mounted && mounted !== previous)) cancel()
      return
    }
    arrived = true
    if (activeSidechatId(sidebar) === id) return cancel()
    sidebar.openResourceIn(parent, address, { kind: 'sidechat' })
    if (!sidebar.active || !sidebar.isExpanded || activeSidechatId(sidebar) === id) return cancel()
    // mounted publishes before React creates the session's sidebar store.
    // Try again at that commit instead of leaving a 120 ms gap on cold opens.
    if (attempt === 0 && typeof requestAnimationFrame === 'function') {
      queueMicrotask(() => place(1))
    } else if (attempt === 1) {
      frame = requestAnimationFrame(() => place(2))
    } else {
      retry = setTimeout(() => place(2), 120)
    }
  }
  pending.set(ctx, cancel)
  options.signal?.addEventListener('abort', cancel, { once: true })
  try {
    // The official tab pins this same address synchronously on adoption.
    // Share its provider and start the requested history before the parent.
    if (row && previous !== parent) {
      ctx.get('resources')?.pin?.(address, opening.signal)
    }
    // Search and settings also use this helper to dismiss their panel.
    if (!options.reuseMounted || previous !== parent) ui.openSession(parent)
    else if (sidebar.isExpanded?.() === false) restoreMountedLayout(sidebar.mounted)
    options.onOpen?.(parent)
    if (opening.signal.aborted) return true
    timeout = setTimeout(() => { cancel(); options.onFailure?.() }, 8000)
    dispose = sidebar.mounted.subscribe(() => place())
    place()
  } catch (error) {
    cancel()
    throw error
  }
  return true
}
