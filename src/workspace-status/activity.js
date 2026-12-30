import { TIMESTAMPS_PROJECTION_KEY } from './timestamps-projection.js'

export const MESSAGE_GROUP = Object.freeze({
  DRAFTING: 'drafting',
  RUNNING: 'running',
  WAITING: 'waiting',
  FINISHED: 'finished',
})

// Acquiring and handing off a tab changes retainedBy several times. Only
// the main selection uses it; none of those changes reorder the activity feed.
export function createActivitySelection() {
  let previous, result
  let count = 0
  return state => {
    const next = state?.byId
    if (!next) return undefined
    if (previous === next) return result
    const keys = Object.keys(next)
    let changed = !previous || keys.length !== count
    let currentId
    for (const id of keys) {
      const row = next[id]
      if (currentId === undefined && row?.retainedBy?.mainView > 0) currentId = id
      if (changed || previous[id] === row) continue
      const old = previous[id]
      changed = !old || !row || Object.keys(row).some(key => key !== 'retainedBy' && row[key] !== old[key])
        || Object.keys(old).some(key => key !== 'retainedBy' && !(key in row))
    }
    if (changed) result = { sessions: next, currentId }
    else if (result.currentId !== currentId) result = { sessions: result.sessions, currentId }
    previous = next
    count = keys.length
    return result
  }
}

function time(...values) {
  return values.find(value => Number.isFinite(value) && value > 0) ?? 0
}

function count(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : 0
}

function rootFor(id, session, byId, archived) {
  const seen = new Set([id])
  while (session?.origin === 'subagent') {
    id = session.parentId
    if (!id || seen.has(id) || archived.has(id)) return null
    seen.add(id)
    session = byId[id]
  }
  return session ? id : null
}

function resolveGroup(running, waiting) {
  if (waiting) return MESSAGE_GROUP.WAITING
  if (running) return MESSAGE_GROUP.RUNNING
  return MESSAGE_GROUP.FINISHED
}

export function rowPriorityTier(row) {
  if (!row) return 3
  const group = row.group ?? resolveGroup(row.running, row.waiting)
  if (group === MESSAGE_GROUP.DRAFTING) return -1
  if (group === MESSAGE_GROUP.RUNNING) return 0
  if (group === MESSAGE_GROUP.WAITING) return 1
  return row.unread || row.failed ? 2 : 3
}

// Only observe transitions. Opening a window with pending requests or drafts
// must not manufacture a new start, finish or edit time.
export function syncLiveTimestamps(live, sessions, statuses, archivedIds, now = Date.now()) {
  const archived = new Set(archivedIds ?? [])
  for (const id of live.keys()) if (!sessions[id] || archived.has(id)) live.delete(id)
  for (const [id, session] of Object.entries(sessions)) {
    if (!session || archived.has(id)) continue
    const status = statuses?.get?.(id)
    const running = status?.running ?? session.running === true
    const pending = status?.pendingInteraction
    const pendingKey = pending == null ? null : pending.key ?? pending.callId ?? pending.kind ?? pending
    const prev = live.get(id)
    if (prev && prev.running === running && prev.pendingKey === pendingKey) continue
    live.set(id, {
      running, pendingKey,
      previousFinish: running && !prev?.running
        ? time(session.projectionValues?.[TIMESTAMPS_PROJECTION_KEY]?.lastFinishedAt, session.lastReplyAt, session.lastFinishedAt)
        : prev?.previousFinish ?? 0,
      userObservedAt: prev && running && !prev.running ? now : prev?.userObservedAt ?? 0,
      finishedObservedAt: running ? 0 : prev?.running && !pending ? now : prev?.finishedObservedAt ?? 0,
      pendingObservedAt: !pending ? 0 : prev && pendingKey !== prev.pendingKey ? now : prev?.pendingObservedAt ?? 0,
    })
  }
  return live
}

// Use lifecycle events before file/list timestamps. Title edits, read flags and
// other metadata writes must not move a finished answer to the top.
function sessionState(id, session, status, live, jobs) {
  const ts = session.projectionValues?.[TIMESTAMPS_PROJECTION_KEY] ?? {}
  const updatedAt = time(session.updatedAt, session.createdAt)
  const userAt = time(ts.lastUserAt, session.projectionValues?.sessionListMetadata?.lastPromptAt, session.lastPromptAt)
  const finished = time(ts.lastFinishedAt, session.lastReplyAt, session.lastFinishedAt)
  const started = time(ts.lastStartedAt > finished ? ts.lastStartedAt : 0, userAt, ts.lastStartedAt)
  const running = status?.running ?? session.running === true
  const pending = status?.pendingInteraction ?? null
  const pendingAt = pending ? time(ts.pendingRequestAt, live?.pendingObservedAt, started, updatedAt) : 0
  const startedAt = time(started <= finished ? live?.userObservedAt : 0, started, updatedAt)
  const finishedAt = time(finished <= live?.previousFinish ? live?.finishedObservedAt : 0, finished, live?.finishedObservedAt)
  const jobCount = count(jobs?.get?.(id) ?? ts.activeBgJobs ?? session.backgroundJobCount)
  const jobAt = time(ts.lastJobAt, jobCount ? updatedAt : 0)
  const turnFailed = !running && !pending && (status?.completionFailed === true || ts.lastTurnFailed === true)
  const jobFailed = ts.lastJobFailed === true
  const activityAt = Math.max(running ? startedAt : finishedAt, pendingAt, jobAt) || time(started, updatedAt)
  const failedAt = Math.max(turnFailed ? finishedAt || updatedAt : 0, jobFailed ? jobAt || updatedAt : 0)
  return {
    updatedAt, running, pending, pendingAt, startedAt, finishedAt, userAt, activityAt,
    jobCount, jobAt, turnFailed, jobFailed, failedAt,
    errorText: (turnFailed && ts.lastErrorText) || (jobFailed && ts.lastJobError) || null,
  }
}

function collectSubagents(byId, states, archived) {
  const children = new Map()
  for (const [id, state] of states) {
    if (byId[id].origin !== 'subagent') continue
    const owner = rootFor(id, byId[id], byId, archived)
    if (!owner) continue
    const child = children.get(owner) ?? { running: 0, jobs: 0, pendingAt: 0, activeAt: 0, finishedAt: 0, failedAt: 0, failed: 0 }
    if (state.running && !state.pending) {
      child.running++
      child.activeAt = Math.max(child.activeAt, state.startedAt)
      child.agentAt = Math.max(child.agentAt ?? 0, state.startedAt)
    }
    child.jobs += state.jobCount
    child.jobAt = Math.max(child.jobAt ?? 0, state.jobAt)
    if (state.jobCount) child.activeAt = Math.max(child.activeAt, state.jobAt)
    if (state.pending && (!child.pending || state.pendingAt >= child.pendingAt)) {
      child.pending = state.pending
      child.pendingAt = state.pendingAt
    }
    child.finishedAt = Math.max(child.finishedAt, state.finishedAt, state.jobCount ? 0 : state.jobAt)
    // Don't carry a previous delegation error across a new parent turn.
    const parentStart = time(byId[owner]?.projectionValues?.[TIMESTAMPS_PROJECTION_KEY]?.lastStartedAt, states.get(owner)?.userAt)
    if ((state.turnFailed || state.jobFailed) && state.failedAt >= parentStart) {
      child.failed++
      if (state.failedAt >= child.failedAt) {
        child.failedAt = state.failedAt
        child.errorText = state.errorText
      }
    }
    children.set(owner, child)
  }
  return children
}

// Filter dimensions overlap. A single session can be editing, executing a
// foreground turn and running jobs at the same time.
export const activityViews = [
  ['grouped', '按状态分组', 'Grouped'],
  ['recent', '最近活动', 'Recent'],
  ['draft', '最近编辑', 'Drafts', row => row.hasDraft, 'lastInputAt'],
  ['running', '前台运行中', 'Foreground', row => row.selfRunning && !row.waitingSelf, 'startedAt'],
  ['jobs', '后台任务', 'Background tasks', row => row.bgJobCount > 0, 'jobAt'],
  ['agents', '子代理', 'Subagents', row => row.subagentRunningCount > 0 || row.subagentPendingInteraction, 'subagentAt'],
  ['waiting', '待处理', 'Waiting', row => row.waiting, 'pendingAt'],
  ['failed', '出错', 'Failed', row => row.failed, 'failedAt'],
  ['unread', '未读', 'Unread', row => row.unread, 'finishedAt'],
]

export function activityViewRows(rows, view) {
  if (view === 'grouped') return rows
  const [, , , matches, field = 'recentAt'] = activityViews.find(([id]) => id === view) ?? []
  return rows.filter(row => !matches || matches(row))
    .map(row => ({ ...row, sortAt: view === 'draft' ? row.lastInputAt : row[field] || row.activityAt || row.updatedAt || 0 }))
    .sort((a, b) => b.sortAt - a.sortAt || a.id.localeCompare(b.id))
}

// Group before pagination. The most recent matching member places the family.
export function messageFamilies(all, view) {
  const parents = new Map(all.filter(r => r.origin !== 'side').map(r => [r.id, r]))
  const groups = new Map()
  for (const row of activityViewRows(all, view)) {
    const key = row.origin === 'side' ? row.parentSession || row.id : row.id
    let family = groups.get(key)
    if (!family) {
      family = { ...row, parent: parents.get(key), children: [] }
      groups.set(key, family)
    }
    if (row.origin === 'side') family.children.push(row)
    if (row.waiting) family.group = MESSAGE_GROUP.WAITING
    family.failed ||= row.failed
    family.unread ||= row.unread
  }
  return [...groups.values()]
}

export function projectActivity(items, byId, statuses, archivedIds, liveTimestamps, options = {}) {
  const counts = new Map()
  const workspaceExtras = new Map()
  const rows = []
  const dimensions = new Map()
  const result = { counts, workspaceExtras, dimensions, rows }
  if (!byId || typeof byId !== 'object') return result
  const archived = new Set(archivedIds ?? [])
  const workspaceOf = new Map()
  for (const ws of items ?? []) {
    for (const id of ws?.sessionIds ?? []) workspaceOf.set(id, ws)
  }
  const states = new Map()
  for (const [id, session] of Object.entries(byId)) {
    if (!session || archived.has(id)) continue
    states.set(id, sessionState(id, session, statuses?.get?.(id), liveTimestamps?.get?.(id), options?.bgJobsMap))
  }
  const children = collectSubagents(byId, states, archived)
  const families = new Map()

  for (const [id, state] of states) {
    const session = byId[id]
    if (session.origin === 'subagent') continue
    const side = session.origin === 'side'
    if (side && options?.hiddenSides?.has(id)) continue
    const owner = side && states.has(session.parentId) ? session.parentId : id
    const workspace = workspaceOf.get(owner) ?? workspaceOf.get(id)
    const child = children.get(id)
    const selfRunning = state.running
    const subagentRunningCount = child?.running ?? 0
    const bgJobCount = state.jobCount + (child?.jobs ?? 0)
    const running = selfRunning || subagentRunningCount > 0 || bgJobCount > 0
    const waitingSubagent = Boolean(child?.pending && (!state.pending || child.pendingAt > state.pendingAt))
    const waiting = Boolean(state.pending || child?.pending)
    if (side && !running && !waiting) {
      const usedSides = options?.projections?.[session.parentId]?.values?.sideConversations
      const known = options?.sideUsage?.get(id)
      if (Array.isArray(usedSides) ? !usedSides.includes(id) && known !== true : known === false) continue
    }
    const backgroundWaiting = !selfRunning && !waiting && running
    const unread = !side && statuses?.get?.(id)?.completionUnread === true
    const failed = state.turnFailed || state.jobFailed || Boolean(child?.failed)
    const failedAt = Math.max(state.failedAt, child?.failedAt ?? 0)
    const draft = options?.draftMap?.get(id)
    const hasDraft = Boolean(draft?.hasDraft)
    const lastInputAt = hasDraft ? time(draft.lastInputAt) : 0
    const pendingAt = Math.max(state.pendingAt, child?.pendingAt ?? 0)
    const activeAt = Math.max(selfRunning ? state.startedAt : 0, state.jobCount ? state.jobAt : 0, child?.activeAt ?? 0)
    const activityAt = Math.max(state.activityAt, child?.activeAt ?? 0, child?.finishedAt ?? 0, pendingAt, child?.failedAt ?? 0)
    const recentAt = Math.max(activityAt, lastInputAt)
    const group = hasDraft && options?.draftSortMode === 'pinned' && !running && !waiting
      ? MESSAGE_GROUP.DRAFTING : resolveGroup(running, waiting)
    const sortAt = group === MESSAGE_GROUP.DRAFTING ? lastInputAt || activityAt
      : waiting ? pendingAt || activityAt : running ? activeAt || activityAt : recentAt

    const family = families.get(owner) ?? { key: workspace?.workspaceId ?? '', latestDone: 0 }
    family.running ||= running
    family.waiting ||= waiting
    family.unread ||= unread
    family.selfRunning ||= selfRunning
    family.backgroundWaiting ||= backgroundWaiting
    family.failed ||= failed
    family.jobs ||= bgJobCount > 0
    family.agents ||= subagentRunningCount > 0
    family.draft ||= hasDraft
    if (unread && !failed && !waiting && !running) family.latestDone = Math.max(family.latestDone, state.finishedAt || state.updatedAt)
    families.set(owner, family)
    if (session.blank && !hasDraft && !running && !waiting && !failed) continue
    rows.push({
      id,
      ...(side && { origin: 'side', parentSession: session.parentId }),
      title: session.displayTitle || session.title || id,
      workspaceTitle: workspace?.title ?? '',
      // Existing sidebar consumers use updatedAt for mixed draft ordering.
      updatedAt: options?.draftSortMode === 'pinned' ? state.updatedAt : Math.max(state.updatedAt, lastInputAt),
      activityAt, recentAt, sortAt,
      userAt: state.userAt, finishedAt: state.finishedAt, pendingAt,
      startedAt: selfRunning ? state.startedAt : 0, jobAt: Math.max(state.jobAt, child?.jobAt ?? 0),
      subagentAt: Math.max(child?.agentAt ?? 0, child?.pendingAt ?? 0) || child?.finishedAt || 0,
      group, running, selfRunning, backgroundWaiting, subagentRunningCount, bgJobCount,
      unread, waiting, waitingSubagent, waitingSelf: Boolean(state.pending),
      pendingInteraction: state.pending, subagentPendingInteraction: child?.pending ?? null,
      hasDraft, lastInputAt, editing: Boolean(hasDraft && draft.editing),
      failed, failedAt, turnFailed: state.turnFailed, jobFailed: state.jobFailed,
      subagentFailedCount: child?.failed ?? 0,
      errorText: (child?.failedAt > state.failedAt && child.errorText) || state.errorText || child?.errorText || null,
    })
  }

  for (const family of families.values()) {
    const { key, running, waiting, unread, selfRunning, backgroundWaiting, failed } = family
    if (running || waiting || unread) {
      const group = counts.get(key) ?? { running: 0, unread: 0, waiting: 0 }
      group.running += Number(running && !waiting)
      group.unread += Number(unread)
      group.waiting += Number(waiting)
      counts.set(key, group)
    }
    if (selfRunning || backgroundWaiting || failed) {
      const extra = workspaceExtras.get(key) ?? { selfRunning: 0, bgWaiting: 0, failed: 0 }
      extra.selfRunning += Number(selfRunning && !waiting)
      extra.bgWaiting += Number(backgroundWaiting && !selfRunning && !waiting)
      extra.failed += Number(failed)
      workspaceExtras.set(key, extra)
    }
    const detail = dimensions.get(key) ?? { jobs: 0, agents: 0, drafts: 0, latestDone: 0 }
    detail.jobs += Number(family.jobs)
    detail.agents += Number(family.agents)
    detail.drafts += Number(family.draft)
    detail.latestDone = Math.max(detail.latestDone, family.latestDone)
    dimensions.set(key, detail)
  }
  rows.sort((a, b) => rowPriorityTier(a) - rowPriorityTier(b) || b.sortAt - a.sortAt || a.id.localeCompare(b.id))
  return result
}
