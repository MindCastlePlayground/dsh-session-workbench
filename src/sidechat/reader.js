import { normalizeReadResult } from '../manager/compat/persistence.js'
import { groupSidePoints } from '../manager/lineage.js'
import { hasSideUsage, isSideUsageEvent } from './usage.js'
import { sideOriginCut, SIDE_ORIGIN_EVENT } from './fork.js'

// A cut can fall inside a streaming answer or after the turn's metadata.
// Read the surrounding turn, even when it straddles two storage pages.
export async function readSideAnchors(sides, read) {
  const size = 64
  const pages = new Map()
  const pageStart = cut => Math.floor((cut - 1) / size) * size
  async function page(offset) {
    if (!pages.has(offset)) pages.set(offset, await read(offset, size))
    return pages.get(offset)
  }
  for (const { cut } of sides) {
    if (!Number.isSafeInteger(cut) || cut <= 0) continue
    let offset = pageStart(cut)
    let batch = await page(offset)
    if (batch[cut - 1 - offset]?.seq !== cut - 1) continue
    let start = batch.findLast(e => e.seq < cut && e.type === 'turn/start')
    while (!start && offset) {
      offset -= size
      batch = await page(offset)
      start = batch.findLast(e => e.type === 'turn/start')
    }
    if (!start) continue
    const endsTurn = e => e.seq > start.seq && (e.type === 'turn/end' || e.type === 'turn/start')
    while (batch.length === size && !batch.some(endsTurn)) {
      offset += size
      batch = await page(offset)
    }
  }

  // Group once even when many sides share a turn. The existing grouping
  // code indexes by sequence, so map the selected pages to dense indices.
  const events = []
  const offsets = new Map()
  for (const offset of [...pages.keys()].sort((a, b) => a - b)) {
    offsets.set(offset, events.length)
    for (const event of pages.get(offset)) {
      events.push({ seq: events.length, type: event.type, data: event.data, original: event.seq })
    }
  }
  const local = [...sides].sort((a, b) => a.cut - b.cut).map(({ cut, child }) => {
    const offset = pageStart(cut)
    const valid = pages.get(offset)?.[cut - 1 - offset]?.seq === cut - 1
    return { cut: valid ? offsets.get(offset) + cut - offset : null, child }
  })
  const result = groupSidePoints(events, local)
  for (const point of result.points) {
    point.atSeq = point.recordIndex = events[point.atSeq].original
  }
  return result
}

function inspectOwn(events, cut, offset = cut) {
  const originCut = sideOriginCut(events, cut)
  const originEvent = events.findLast(event => event?.type === SIDE_ORIGIN_EVENT && event.ignorable === true)?.data
  const first = events[offset]
  if (first?.type !== 'session/end-seed' || first.data?.inherited !== true) return null
  // A normal session saved from a side may contain the same seed marker as
  // a direct fork. Only a copied message ID proves it came through the side.
  const info = originEvent
    ? { cut: originCut, sideOriginCut: originCut, inheritedCut: cut,
      ...(typeof originEvent.sourceSideSession === 'string' ? { sourceSideSession: originEvent.sourceSideSession } : {}) }
    : { cut }
  if (!hasSideUsage(events, offset)) return { ...info, used: false }
  const end = Math.min(offset + 64, events.length)
  for (let i = offset + 1; i < end; i++) {
    const event = events[i]
    const id = event?.type === 'user/message' ? event.data?.id
      : event?.type === 'assistant/message' ? event.data?.message?.id : null
    if (id) return { ...info, used: true, messageId: id }
  }
  return { ...info, used: true }
}

function fromLog(events, cut) {
  if (!Array.isArray(events) || !Number.isSafeInteger(cut) || cut <= 0 || cut >= events.length) return null
  return inspectOwn(events, cut)
}

async function readOwn(cut, read) {
  if (!Number.isSafeInteger(cut) || cut <= 0) return null
  let info = { cut }
  for (let offset = cut; ; offset += 64) {
    const events = await read(offset, 64)
    if (offset === cut) {
      const result = inspectOwn(events, cut, 0)
      if (!result || result.used) return result
      info = result
    } else if (events.some(isSideUsageEvent)) return { ...info, used: true }
    if (events.length < 64) return { ...info, used: false }
  }
}

// JSONL decodes the log for either a missing title or the first-use query.
// Reuse those reads through the Host's revision-checked cache, without
// displacing an expensive fork whenever a new short side is created.
const LARGE_SIDE_BYTES = 1024 * 1024
const SHARED_LOG_BYTES = 96 * 1024 * 1024
function canShare(entry) {
  return entry?.revision && entry.snapshot?.formatStatus === 'current' &&
    entry.snapshot.location?.kind === 'jsonl'
}

export function createSideMetadata(ctx) {
  let selected = new Map()
  let source, preparation
  function select(entries, hidden) {
    if (typeof ctx.sessionQuery?.observeSession !== 'function') return
    // Only consider the two most recent large forks. This leaves room for
    // other consumers in the default five-entry cache. Selection does no I/O.
    const live = ctx.get('sessions')
    let newest, previous
    for (const entry of entries.values()) {
      if (entry.header?.origin !== 'side' || !canShare(entry) || (entry.sizeBytes ?? Infinity) < LARGE_SIDE_BYTES ||
          !entries.has(entry.header.parentSession) || hidden?.has(entry.id) ||
          hidden?.has(entry.header.parentSession) || live?.get?.(entry.id)) continue
      if (!newest || entry.header.createdAt > newest.header.createdAt) {
        previous = newest
        newest = entry
      } else if (!previous || entry.header.createdAt > previous.header.createdAt) previous = entry
    }
    const next = new Map()
    let bytes = 0
    for (const side of [newest, previous]) {
      if (!side) break
      for (const entry of [side, entries.get(side.header.parentSession)]) {
        if (!canShare(entry) || next.has(entry.id)) continue
        const size = entry.sizeBytes ?? Infinity
        // A large primary pair can stand alone. Avoid doubling its working
        // set for another large history, and favor the requested side first.
        if (side === previous && bytes + size > SHARED_LOG_BYTES) break
        bytes += size
        const old = selected.get(entry.id)
        next.set(entry.id, old?.revision === entry.revision ? old : { revision: entry.revision })
      }
    }
    selected = next
    const parent = entries.get(newest?.header.parentSession)
    source = Number.isFinite(newest?.sizeBytes) && canShare(parent) && parent.sizeBytes >= LARGE_SIDE_BYTES &&
      newest.sizeBytes + parent.sizeBytes <= SHARED_LOG_BYTES
      ? { child: newest.id, id: parent.id, revision: parent.revision } : null
  }

  async function inspect(id, revision, signal) {
    const options = { projectionMode: 'all' }
    if (signal) options.signal = signal
    const observation = await ctx.sessionQuery.observeSession(id, options)
    try {
      if (observation.source !== 'prepared' || observation.revision !== revision) return null
      const { data, header, inheritedEventCount, persistedEventCount } = observation
      const side = header.origin === 'side' && typeof data.readEvents === 'function'
        ? await readOwn(inheritedEventCount, (offset, length) =>
          data.readEvents(offset, Math.min(offset + length, persistedEventCount ?? observation.cursor + 1)))
        : null
      const snap = observation.projections
      const title = snap?.meta?.title?.error ? undefined : snap?.values?.title
      return { side, title }
    } finally {
      observation[Symbol.dispose]()
    }
  }

  function get(id, revision, signal) {
    const entry = selected.get(id)
    if (!entry || entry.revision !== revision || ctx.get('sessions')?.get?.(id)) return null
    // Only the small metadata result survives the observation lease.
    return entry.read ??= inspect(id, revision, signal).catch(() => {
      delete entry.read
      return null
    })
  }

  // A persisted title skips the parent's normal read. After returning the
  // sidebar, prepare at most one such source, never a live Session or Agent.
  // Use the same promise if the title queue gets there first.
  function prepareSource(lineage) {
    if (preparation || !source || lineage[source.child]?.empty !== false) return
    const { id, revision } = source
    if (selected.get(id)?.read || ctx.get('sessions')?.get?.(id)) return
    preparation = new AbortController()
    setImmediate(() => {
      if (!preparation.signal.aborted && source?.id === id && source.revision === revision) {
        get(id, revision, preparation.signal)
      }
    })
  }
  return { select, get, prepareSource, dispose: () => preparation?.abort() }
}

// SideChat always forks after a started turn. Unknown boundaries are not proof
// of an empty session. Never scan the copied transcript to decide whether it was used.
export function createSideReader(ctx, metadata) {
  const cache = new Map()
  async function cold(id) {
    const service = ctx.sessionPersistence
    if (!service?.open) {
      const log = await ctx.sessionQuery.readSession(id)
      return fromLog(log.events, log.inheritedEventCount)
    }
    const handle = await service.open(id, 'read')
    try {
      return await readOwn(handle.inheritedEventCount, async (offset, length) =>
        normalizeReadResult(await handle.read(offset, length)))
    } finally {
      await handle.close()
    }
  }
  return async (id, entry) => {
    try {
      const live = ctx.get('sessions')?.get?.(id)
      if (live?.readEvents) return await readOwn(live.inheritedEventCount,
        (offset, length) => live.readEvents(offset, offset + length))
      if (live?.snapshotEvents) return fromLog(live.snapshotEvents(), live.inheritedEventCount)
      const revision = entry?.revision
      if (revision && cache.get(id)?.revision === revision) return cache.get(id).result
      const result = (await metadata?.get(id, revision))?.side ?? await cold(id)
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
