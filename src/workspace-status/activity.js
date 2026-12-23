import { TIMESTAMPS_PROJECTION_KEY } from './timestamps-projection.js'

/**
 * Pure activity projection for the sidebar workspace indicators and Messages inbox.
 */
export const MESSAGE_GROUP = Object.freeze({
  DRAFTING: 'drafting',
  RUNNING: 'running',
  WAITING: 'waiting',
  FINISHED: 'finished',
})

const TIER = Object.freeze({
  DRAFTING: -1,
  RUNNING: 0,
  WAITING: 1,
  FINISHED_UNREAD: 2,
  FINISHED_READ: 3,
})

function pickTime(...candidates) {
  for (const value of candidates) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  }
  return 0
}

function resolveStatusMap(statuses) {
  return statuses instanceof Map ? statuses : new Map()
}

function resolveRootParentId(session, byId) {
  let cur = session.parentId
  const seen = new Set([session.id])
  while (cur && !seen.has(cur)) {
    seen.add(cur)
    const parent = byId[cur]
    if (!parent || parent.origin !== 'subagent' || !parent.parentId) return cur
    cur = parent.parentId
  }
  return session.parentId
}

function collectSubagentStates(byId, statusMap, archived, isRunning, liveMap) {
  const activeParents = new Map() // rootId -> running subagent count
  const waitingParentAt = new Map() // rootId -> latest pending request timestamp
  const waitingParentInteraction = new Map() // rootId -> pendingInteraction object
  for (const session of Object.values(byId)) {
    if (!session || session.origin !== 'subagent' || !session.parentId || archived.has(session.id)) continue
    const rootId = resolveRootParentId(session, byId)
    if (!rootId) continue
    if (isRunning(session.id, session)) {
      activeParents.set(rootId, (activeParents.get(rootId) ?? 0) + 1)
    }
    const status = statusMap.get(session.id)
    if (status?.pendingInteraction != null) {
      const timestamps = session.projectionValues?.[TIMESTAMPS_PROJECTION_KEY]
      const liveEntry = liveMap?.get?.(session.id)
      const requestAt = pickTime(
        timestamps?.pendingRequestAt,
        liveEntry?.pendingObservedAt,
        session.updatedAt,
      )
      const prev = waitingParentAt.get(rootId) ?? 0
      if (requestAt >= prev) {
        waitingParentAt.set(rootId, requestAt)
        waitingParentInteraction.set(rootId, status.pendingInteraction)
      }
    }
  }
  return { activeParents, waitingParentAt, waitingParentInteraction }
}

function resolveGroup(running, waiting) {
  if (waiting) return MESSAGE_GROUP.WAITING
  if (running) return MESSAGE_GROUP.RUNNING
  return MESSAGE_GROUP.FINISHED
}

function resolveSortAt(group, session, timestamps, liveEntry, waitingParentAtValue) {
  const listMeta = session.projectionValues?.sessionListMetadata
  const updatedAt = pickTime(session.updatedAt)
  const rawUserAt = pickTime(timestamps?.lastUserAt, listMeta?.lastPromptAt)
  const rawFinishedAt = pickTime(
    timestamps?.lastFinishedAt,
    session.lastReplyAt,
    session.lastFinishedAt,
  )
  const rawPendingAt = pickTime(waitingParentAtValue, timestamps?.pendingRequestAt)

  if (group === MESSAGE_GROUP.WAITING) {
    return pickTime(rawPendingAt, liveEntry?.pendingObservedAt, rawUserAt, updatedAt)
  }

  if (group === MESSAGE_GROUP.RUNNING) {
    const liveUserAt = pickTime(liveEntry?.userObservedAt)
    const userAt = liveUserAt > rawUserAt && rawUserAt < rawFinishedAt
      ? liveUserAt
      : rawUserAt
    return pickTime(userAt, updatedAt)
  }

  const liveFinishedAt = pickTime(liveEntry?.finishedObservedAt)
  const finishedAt = rawFinishedAt > 0
    ? (liveFinishedAt > rawFinishedAt && liveFinishedAt >= rawUserAt && rawFinishedAt < rawUserAt
      ? liveFinishedAt
      : rawFinishedAt)
    : liveFinishedAt
  return pickTime(finishedAt, updatedAt)
}

export function rowPriorityTier(row) {
  if (!row) return TIER.FINISHED_READ
  const group = row.group ?? resolveGroup(Boolean(row.running), Boolean(row.waiting))
  if (group === MESSAGE_GROUP.DRAFTING) return TIER.DRAFTING
  if (group === MESSAGE_GROUP.RUNNING) return TIER.RUNNING
  if (group === MESSAGE_GROUP.WAITING) return TIER.WAITING
  return (row.unread || row.failed) ? TIER.FINISHED_UNREAD : TIER.FINISHED_READ
}

export function projectActivity(items, byId, statuses, archivedIds, liveTimestamps, draftOptions = null) {
  const counts = new Map()
  const workspaceExtras = new Map()
  const rows = []
  if (!byId || typeof byId !== 'object') return { counts, workspaceExtras, rows }

  const archived = new Set(Array.isArray(archivedIds) ? archivedIds : [])
  const statusMap = resolveStatusMap(statuses)
  const liveMap = liveTimestamps instanceof Map ? liveTimestamps : undefined
  const draftMap = draftOptions && draftOptions.draftMap instanceof Map ? draftOptions.draftMap : null
  const draftSortMode = draftOptions && draftOptions.draftSortMode === 'pinned' ? 'pinned' : 'recency'
  const isRunning = (id, session) => statusMap.get(id)?.running ?? session.running === true
  const { activeParents, waitingParentAt, waitingParentInteraction } = collectSubagentStates(
    byId,
    statusMap,
    archived,
    isRunning,
    liveMap,
  )
  const bgJobsMap = draftOptions && draftOptions.bgJobsMap instanceof Map ? draftOptions.bgJobsMap : null

  const workspaceOf = new Map()
  const families = new Map()
  for (const ws of Array.isArray(items) ? items : []) {
    if (!ws || typeof ws !== 'object') continue
    for (const id of ws.sessionIds ?? []) workspaceOf.set(id, ws)
  }

  for (const [id, session] of Object.entries(byId)) {
    if (!session || session.origin === 'subagent' || archived.has(id)) continue
    const side = session.origin === 'side'
    const owner = side && byId[session.parentId] && !archived.has(session.parentId) ? session.parentId : id
    const workspace = workspaceOf.get(owner) ?? workspaceOf.get(id)
    const status = statusMap.get(id)
    const timestamps = session.projectionValues?.[TIMESTAMPS_PROJECTION_KEY]
    const selfRunning = isRunning(id, session)
    const subagentRunningCount = activeParents.get(id) ?? 0
    const bgJobCount = Math.max(
      Number.isSafeInteger(bgJobsMap?.get?.(id)) ? bgJobsMap.get(id) : 0,
      Number.isSafeInteger(timestamps?.activeBgJobs) ? timestamps.activeBgJobs : 0,
      Number.isSafeInteger(session.backgroundJobCount) ? session.backgroundJobCount : 0,
    )
    const running = selfRunning || subagentRunningCount > 0 || bgJobCount > 0
    const waitingSelf = status?.pendingInteraction != null
    const waitingSubagent = !waitingSelf && waitingParentAt.has(id)
    const waiting = waitingSelf || waitingSubagent
    const backgroundWaiting = !selfRunning && !waiting && (subagentRunningCount > 0 || bgJobCount > 0)
    // DSH uses the same reminder for unread completions and explicit unread marks.
    const unread = !side && status?.completionUnread === true
    // Detect failures from both DSH's live unread flag AND our durable projection
    // so reverse-proxy SSE errors and already-viewed failures stay visible.
    const failed = !running && (status?.completionFailed === true || timestamps?.lastTurnFailed === true)
    const errorText = failed && typeof timestamps?.lastErrorText === 'string' ? timestamps.lastErrorText : null

    if (running || waiting || unread || failed) {
      const family = families.get(owner) ?? { key: workspace?.workspaceId ?? '' }
      family.running ||= running
      family.waiting ||= waiting
      family.unread ||= unread
      family.selfRunning ||= selfRunning
      family.backgroundWaiting ||= backgroundWaiting
      family.failed ||= failed
      families.set(owner, family)
    }

    if (session.blank) continue
    const draft = draftMap ? draftMap.get(id) : null
    const hasDraft = Boolean(draft && draft.hasDraft)
    const lastInputAt = hasDraft ? pickTime(draft.lastInputAt) : 0
    const baseGroup = resolveGroup(running, waiting)
    const group = (hasDraft && draftSortMode === 'pinned') ? MESSAGE_GROUP.DRAFTING : baseGroup
    const liveEntry = liveMap?.get?.(id)
    let sortAt = resolveSortAt(baseGroup, session, timestamps, liveEntry, waitingParentAt.get(id))
    let updatedAt = pickTime(session.updatedAt)
    if (hasDraft && lastInputAt > 0) {
      if (draftSortMode === 'pinned') {
        sortAt = lastInputAt
      } else {
        sortAt = Math.max(sortAt, lastInputAt)
        updatedAt = Math.max(updatedAt, lastInputAt)
      }
    }

    rows.push({
      id,
      ...(side && { origin: 'side', parentSession: session.parentId }),
      title: session.displayTitle || session.title || id,
      workspaceTitle: workspace?.title ?? '',
      updatedAt,
      sortAt,
      group,
      running,
      selfRunning,
      backgroundWaiting,
      subagentRunningCount,
      bgJobCount,
      unread,
      waiting,
      waitingSubagent,
      subagentPendingInteraction: waitingSubagent ? waitingParentInteraction.get(id) ?? null : null,
      hasDraft,
      lastInputAt,
      failed,
      errorText,
    })
  }

  // Side chats stay individually actionable. Workspace badges count each family once.
  for (const { key, running, waiting, unread, selfRunning, backgroundWaiting, failed } of families.values()) {
    if (running || waiting || unread) {
      const count = counts.get(key) ?? { running: 0, unread: 0, waiting: 0 }
      count.running += Number(running && !waiting)
      count.unread += Number(unread)
      count.waiting += Number(waiting)
      counts.set(key, count)
    }
    if (selfRunning || backgroundWaiting || failed) {
      const extra = workspaceExtras.get(key) ?? { selfRunning: 0, bgWaiting: 0, failed: 0 }
      extra.selfRunning += Number(selfRunning && !waiting)
      extra.bgWaiting += Number(backgroundWaiting && !selfRunning && !waiting)
      extra.failed += Number(failed)
      workspaceExtras.set(key, extra)
    }
  }

  rows.sort((a, b) => (
    rowPriorityTier(a) - rowPriorityTier(b)
    || b.sortAt - a.sortAt
    || b.updatedAt - a.updatedAt
    || a.id.localeCompare(b.id)
  ))

  return { counts, workspaceExtras, rows }
}
