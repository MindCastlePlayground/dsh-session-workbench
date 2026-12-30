import test from 'node:test'
import assert from 'node:assert/strict'
import { activityViewRows, messageFamilies, projectActivity, syncLiveTimestamps } from '../src/workspace-status/activity.js'
import { buildActiveDraftMap } from '../src/input-history/store.js'
import { panelActivityTime, filterShapeFromSaved, filterSnapshotOf } from '../src/manager/client/logic.js'

import { getActivityRows, publishActivity } from '../src/workspace-status/snapshot.js'

test('an unused side draft is sortable in management without creating a message or exposing its text', () => {
  const draftMap = new Map([['side', { hasDraft: true, lastInputAt: 700, text: 'unsent' }]])
  const sessions = { root: { id: 'root' }, side: { id: 'side', origin: 'side', parentId: 'root' } }
  const { rows } = projectActivity(ws, sessions, new Map(), [], null, { draftMap, sideUsage: new Map([['side', false]]) })
  assert.deepEqual(rows.map(row => row.id), ['root'])
  publishActivity(rows, draftMap)
  const draft = getActivityRows().get('side')
  assert.equal(panelActivityTime({ createdAt: 30 }, draft, 'recent'), 700)
  assert.equal(panelActivityTime({}, draft, 'edited'), 700)
  assert.equal('text' in draft, false)
  publishActivity(rows, new Map())
  assert.equal(getActivityRows().has('side'), false)
})

test('only active sides join the parent and a matching child keeps its parent in a filtered view', () => {
  const byId = {
    root: { id: 'root' },
    side: { id: 'side', origin: 'side', parentId: 'root', running: true },
    older: { id: 'older', origin: 'side', parentId: 'root', running: true },
  }
  const { rows } = projectActivity(ws, byId, new Map(), [], null, { hiddenSides: new Set(['older']) })
  for (const view of ['grouped', 'running']) {
    const groups = messageFamilies(rows, view)
    assert.equal(groups.length, 1)
    assert.equal(groups[0].parent.id, 'root')
    assert.deepEqual(groups[0].children.map(row => row.id), ['side'])
  }
})

const ws = [{ workspaceId: 'w', sessionIds: ['root', 'other'] }]
const session = (id, ts, props) => ({ id, projectionValues: { dswbTimestamps: ts }, ...props })

test('editing, self, nested agent, job and failure stay independent and count once', () => {
  const sessions = {
    root: session('root', { lastStartedAt: 100, activeBgJobs: 1, lastJobAt: 111 }, { running: true }),
    a: session('a', { lastStartedAt: 120 }, { origin: 'subagent', parentId: 'root', running: true }),
    b: session('b', { activeBgJobs: 1, lastJobAt: 135, lastTurnFailed: true, lastFinishedAt: 128 }, { origin: 'subagent', parentId: 'a' }),
    archived: session('archived', { activeBgJobs: 4 }, { origin: 'subagent', parentId: 'root', running: true }),
  }
  const draftMap = new Map([['root', { hasDraft: true, editing: true, lastInputAt: 150 }]])
  const result = projectActivity(ws, sessions, new Map(), ['archived'], null, { draftMap, draftSortMode: 'pinned' })
  const [row] = result.rows
  assert.equal(row.group, 'running')
  assert.equal(row.editing, true)
  assert.equal(row.recentAt, 150)
  assert.equal(row.bgJobCount, 2)
  assert.equal(row.subagentRunningCount, 1)
  assert.equal(row.subagentFailedCount, 1)
  assert.equal(result.counts.get('w').running, 1)
  for (const view of ['running', 'draft', 'agents', 'jobs', 'failed']) {
    assert.deepEqual(activityViewRows(result.rows, view).map(r => r.id), ['root'])
  }
  assert.equal(activityViewRows(result.rows, 'failed')[0].sortAt, 128)
  assert.equal(activityViewRows(result.rows, 'jobs')[0].sortAt, 135)
  assert.equal(activityViewRows(result.rows, 'agents')[0].sortAt, 120)
  assert.equal(activityViewRows(result.rows, 'draft')[0].sortAt, 150)
  assert.equal(activityViewRows(result.rows, 'running')[0].sortAt, 100)
})

test('pending child and pending parent use the newest request, independent of draft pinning', () => {
  const byId = {
    root: session('root', { pendingRequestAt: 220 }, { running: true }),
    a: session('a', { pendingRequestAt: 210 }, { origin: 'subagent', parentId: 'root', running: true }),
  }
  const statuses = new Map([['root', { pendingInteraction: { kind: 'approval' } }], ['a', { pendingInteraction: { kind: 'question' } }]])
  const draftMap = new Map([['root', { hasDraft: true, lastInputAt: 500 }]])
  const row = projectActivity(ws, byId, statuses, [], null, { draftMap, draftSortMode: 'pinned' }).rows[0]
  assert.equal(row.group, 'waiting')
  assert.equal(row.waitingSubagent, false)
  assert.equal(row.subagentPendingInteraction.kind, 'question')
  assert.equal(row.sortAt, 220)
  assert.equal(row.recentAt, 500)
  assert.equal(row.subagentRunningCount, 0)
})

test('draft origin, live transitions, metadata edits and manager sorts keep distinct clocks', () => {
  const native = new Map([['other', 'unsent']])
  assert.equal(buildActiveDraftMap({}, native, 9999).get('other').lastInputAt, 0)
  const draftOnly = { other: { id: 'other', updatedAt: 5000 }, root: { id: 'root', blank: true } }
  const drafts = buildActiveDraftMap({}, native)
  drafts.set('root', { hasDraft: true, lastInputAt: 650 })
  const ordered = activityViewRows(projectActivity(ws, draftOnly, new Map(), [], null, { draftMap: drafts }).rows, 'draft')
  assert.deepEqual(ordered.map(row => [row.id, row.sortAt]), [['root', 650], ['other', 0]])
  const byId = { root: session('root', { lastFinishedAt: 50 }, { updatedAt: 350 }), other: { id: 'other', updatedAt: 200 } }
  const statuses = new Map([['other', { pendingInteraction: { key: 'old' } }]])
  const live = syncLiveTimestamps(new Map(), byId, statuses, [], 400)
  assert.equal(live.get('other').pendingObservedAt, 0)
  statuses.set('root', { running: true })
  syncLiveTimestamps(live, byId, statuses, [], 500)
  assert.equal(projectActivity(ws, byId, statuses, [], live).rows[0].sortAt, 500)
  statuses.set('root', { running: false })
  syncLiveTimestamps(live, byId, statuses, [], 600)
  const draftMap = new Map([['root', { hasDraft: true, lastInputAt: 650 }]])
  const rows = projectActivity(ws, byId, statuses, [], live, { draftMap }).rows
  const row = rows.find(r => r.id === 'root')
  assert.equal(row.finishedAt, 600)
  assert.equal(panelActivityTime({ createdAt: 10 }, row, 'edited'), 650)
  assert.equal(panelActivityTime({ createdAt: 10 }, row, 'newest'), 10)
  assert.equal(panelActivityTime({ updatedAt: 800 }, row, 'recent'), 650)
  assert.equal(activityViewRows(rows, 'recent')[0].id, 'root')
  for (const sortBy of ['recent', 'edited']) {
    assert.equal(filterShapeFromSaved({ filters: filterSnapshotOf({ sortBy }) }).sort, sortBy)
  }
})

test('an explicit zero live job count supersedes a stale job snapshot, and a task failure remains visible', () => {
  const byId = { root: session('root', { activeBgJobs: 1, lastJobAt: 450, lastJobFailed: true, lastJobError: 'job error' }) }
  const [row] = projectActivity(ws, byId, new Map(), [], null, { bgJobsMap: new Map([['root', 0]]) }).rows
  assert.equal(row.running, false)
  assert.equal(row.errorText, 'job error')
  assert.equal(row.failed, true)
  assert.equal(row.sortAt, 450)
})
