import { normalizeReadResult } from '../manager/compat/persistence.js'
import { hasSideUsage, isSideUsageEvent } from './usage.js'

function inspectOwn(events, cut, offset = cut) {
  const first = events[offset]
  if (first?.type !== 'session/end-seed' || first.data?.inherited !== true) return null
  // A normal session saved from a side may contain the same seed marker as
  // a direct fork. Only a copied message ID proves it came through the side.
  if (!hasSideUsage(events, offset)) return { cut, used: false }
  const end = Math.min(offset + 64, events.length)
  for (let i = offset + 1; i < end; i++) {
    const event = events[i]
    const id = event?.type === 'user/message' ? event.data?.id
      : event?.type === 'assistant/message' ? event.data?.message?.id : null
    if (id) return { cut, used: true, messageId: id }
  }
  return { cut, used: true }
}

function fromLog(events, cut) {
  if (!Array.isArray(events) || !Number.isSafeInteger(cut) || cut <= 0 || cut >= events.length) return null
  return inspectOwn(events, cut)
}

// SideChat always forks after a started turn. Unknown boundaries are not proof
// of an empty session. Never scan the copied transcript to decide whether it was used.
export function createSideReader(ctx) {
  const cache = new Map()
  async function cold(id) {
    const service = ctx.sessionPersistence
    if (!service?.open) {
      const log = await ctx.sessionQuery.readSession(id)
      return fromLog(log.events, log.inheritedEventCount)
    }
    const handle = await service.open(id, 'read')
    try {
      const cut = handle.inheritedEventCount
      if (!Number.isSafeInteger(cut) || cut <= 0) return null
      for (let offset = cut; ; offset += 64) {
        const events = normalizeReadResult(await handle.read(offset, 64))
        if (offset === cut) {
          const result = inspectOwn(events, cut, 0)
          if (!result || result.used) return result
        } else if (events.some(isSideUsageEvent)) return { cut, used: true }
        if (events.length < 64) return { cut, used: false }
      }
    } finally {
      await handle.close()
    }
  }
  return async (id, entry) => {
    try {
      const live = ctx.get('sessions')?.get?.(id)
      if (live?.snapshotEvents) return fromLog(live.snapshotEvents(), live.inheritedEventCount)
      const revision = entry?.revision
      if (revision && cache.get(id)?.revision === revision) return cache.get(id).result
      const result = await cold(id)
      if (result && revision) {
        if (cache.size >= 2048) cache.delete(cache.keys().next().value)
        cache.set(id, { revision, result })
      }
      return result
    } catch {
      return null // Missing, purged during a scan, or unreadable.
    }
  }
}
