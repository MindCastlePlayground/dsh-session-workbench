import assert from 'node:assert/strict'
import test from 'node:test'
import { getSideUsage, updateSideUsage } from '../src/sidechat/visibility.js'
import { createSideReader } from '../src/sidechat/reader.js'
import { classifyLineage, collectFamilyBranchPoints, groupSidePoints } from '../src/manager/lineage.js'
import { buildForkFamilyTree } from '../src/manager/fork-family-tree.js'
import { createActiveSessionTracker } from '../src/manager/active-session.js'
import { projectActivity } from '../src/workspace-status/activity.js'
import { openSidechat } from '../src/sidechat/navigation.js'
import { sideMessages } from '../src/sidechat/history.js'
import { sideSourceVersion } from '../src/sidechat/locations.js'

function turn(number) {
  const start = (number - 1) * 4
  const content = [{ type: 'text', text: 'turn ' + number }]
  return [
    { seq: start, type: 'turn/start', data: { turn: number } },
    { seq: start + 1, type: 'user/message', data: { source: { kind: 'user' }, content } },
    { seq: start + 2, type: 'assistant/message', data: { turn: number, message: { id: 'm' + number, content } } },
    { seq: start + 3, type: 'turn/end', data: { turn: number } },
  ]
}

function versionedSourceEvents() {
  return [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'user/message', data: { id: 'old', content: 'old', source: { kind: 'user' } } },
    { seq: 2, type: 'turn/end', data: { turn: 1 } },
    { seq: 3, type: 'hook/invoked', data: { source: 'dswb.msg-edit', op: 'branch', branchPointId: 'bp:1', parentVersionId: 'root', existingVersionId: 'v0', newVersionId: 'v1', anchorCutSeq: 0, existingUserMsgSeq: 1, closedTailEnd: 2, newStartSeq: 4 } },
    { seq: 4, type: 'turn/start', data: { turn: 2 } },
    { seq: 5, type: 'user/message', data: { id: 'new', content: 'new', source: { kind: 'user' } } },
    { seq: 6, type: 'turn/end', data: { turn: 2 } },
    { seq: 7, type: 'hook/invoked', data: { source: 'dswb.msg-edit', op: 'switch', branchPointId: 'bp:1', toVersionId: 'v0', closedTailEnd: 6, newTailStart: 8 } },
    { seq: 8, type: 'turn/start', data: { turn: 3 } },
    { seq: 9, type: 'user/message', data: { id: 'old-next', content: 'old next', source: { kind: 'user' } } },
  ]
}

test('side source cuts identify inactive edit versions and ordered switch targets', () => {
  const events = versionedSourceEvents()
  assert.deepEqual(sideSourceVersion(events, 6), { hidden: true, edits: [{ branchPointId: 'bp:1', versionId: 'v1', index: 2 }] })
  assert.deepEqual(sideSourceVersion(events, 8), { hidden: false, edits: [{ branchPointId: 'bp:1', versionId: 'v0', index: 1 }] })
  assert.deepEqual(sideSourceVersion(events, 10), { hidden: false, edits: [{ branchPointId: 'bp:1', versionId: 'v0', index: 1 }] })
  assert.deepEqual(sideSourceVersion(events, 2), { hidden: false, edits: [{ branchPointId: 'bp:1', versionId: 'v0', index: 1 }] })
  assert.equal(sideSourceVersion(events, 11), null)
  assert.deepEqual(sideSourceVersion(turn(1), 4), { hidden: false, edits: [] })
  const switchedAwayAgain = [...events, { seq: 10, type: 'hook/invoked', data: { source: 'dswb.msg-edit', op: 'switch', branchPointId: 'bp:1', toVersionId: 'v1', closedTailEnd: 9, newTailStart: 11 } }]
  assert.deepEqual(sideSourceVersion(switchedAwayAgain, 8), { hidden: true, edits: [{ branchPointId: 'bp:1', versionId: 'v0', index: 1 }] })
})

test('side chats keep their source without entering fork counts or the family tree', () => {
  const parent = { id: 'main', events: turn(1) }
  const child = { id: 's', origin: 'side', parentSession: 'main', inheritedEventCount: 4, events: [...turn(1), ...turn(2)] }
  assert.equal(classifyLineage(child).origin, 'side')
  const family = [parent, child]
  assert.deepEqual(collectFamilyBranchPoints('main', family, parent.events), { points: [], unanchored: [] })
  const { root, stats } = buildForkFamilyTree(family, 'main')
  assert.equal(stats.totalTurns, 1)
  assert.equal(stats.sessionCount, 1)
  assert.equal(stats.branchPointCount, 0)
  assert.deepEqual(root.children, [])
  const branch = { ...child, id: 'b', origin: undefined }
  assert.deepEqual(buildForkFamilyTree([...family, branch], 'main').root.children.map(x => x.id), ['b'])
  assert.deepEqual(collectFamilyBranchPoints('main', [...family, branch], parent.events).points[0].children.map(x => x.id), ['b'])
})

test('side button groups one turn across a streaming cut and later metadata', () => {
  const events = [...turn(1), { seq: 4, type: 'session/title' }]
  const grouped = groupSidePoints(events, [2, 4, 5, 15].map(cut => ({ cut, child: { id: String(cut) } })))
  assert.equal(grouped.points.length, 1)
  assert.equal(grouped.points[0].turn, 1)
  assert.equal(grouped.points[0].messageId, 'm1')
  assert.deepEqual(grouped.points[0].children.map(x => x.id), ['2', '4', '5'])
  assert.deepEqual(grouped.unanchored, [{ id: '15' }])
})

test('empty side reads only its own suffix, refreshes on first use and preserves unknown state', async () => {
  let closes = 0
  let live = null
  const own = [{ type: 'session/end-seed', data: { inherited: true } }, { type: 'session/title' }, { type: 'model/change' }, { type: 'turn/end' }]
  const reader = createSideReader({
    get: () => ({ get: () => live }),
    sessionPersistence: { open: async () => ({
      inheritedEventCount: 4,
      read(offset) { assert.equal(offset, 4); return { events: own } },
      close() { closes++ },
    }) },
  })
  const entry = { revision: 'r1' }
  assert.deepEqual(await reader('s', entry), { used: false, cut: 4 })
  assert.equal((await reader('s', entry)).used, false)
  assert.equal(closes, 1)
  live = { snapshotEvents: () => [...turn(1), ...own], inheritedEventCount: 4 }
  assert.equal((await reader('s', entry)).used, false)
  own.push({ type: 'agent/inbox/spliced', data: { inserted: [{ source: { kind: 'user' } }] } })
  assert.equal((await reader('s', entry)).used, true)
  live.inheritedEventCount = 3
  assert.equal(await reader('s', entry), null)
  live.inheritedEventCount = undefined
  assert.equal(await reader('s', entry), null)
  live = null
  assert.equal((await reader('s', { revision: 'r2' })).used, true)
  assert.equal(closes, 2)
})

test('unused sides do not inherit a message row or failure from the main chat', () => {
  const rows = { p: { id: 'p' }, s: { id: 's', origin: 'side', parentId: 'p' } }
  const ids = []
  const opts = { projections: { p: { values: { sideConversations: ids } } } }
  const project = () => projectActivity([], rows, new Map([['s', { completionFailed: true }]]), [], null, opts)
  assert.equal(project().rows.length, 1)
  updateSideUsage(new Map([['s', { origin: 'side', empty: false }]]))
  opts.sideUsage = getSideUsage()
  assert.equal(project().rows.length, 2, 'an older side may have no first-use record on the parent')
  updateSideUsage(new Map([['s', { origin: 'side', empty: true }]]))
  opts.sideUsage = getSideUsage()
  const old = opts.projections
  delete opts.projections
  assert.equal(project().rows.length, 1, 'cold source without its official projection')
  opts.projections = old
  ids.push('s')
  assert.equal(project().rows.length, 2, 'first use takes effect without waiting for the next poll')
  updateSideUsage(new Map())
})

test('quote picker excludes inherited and non-message events and paginates without repeats', () => {
  const events = Array.from({ length: 22 }, (_, i) => turn(i + 1)).flat()
  events[5].data.source.kind = 'agent-message'
  events[6].data.message.content = [{ type: 'reasoning', text: 'private' }, { type: 'text', text: 'result' }]
  const recent = sideMessages(events, 4)
  assert.equal(recent.items.length, 40)
  const page = sideMessages(events, 4, recent.before)
  assert.equal(page.before, null)
  assert.deepEqual(page.items, [{ seq: 5, answer: false, text: 'turn 2' }, { seq: 6, answer: true, text: 'result' }])
  assert.throws(() => sideMessages(events, undefined), /继承范围/)
  assert.deepEqual(sideMessages(events, events.length).items, [])
})

test('side rows stay actionable while counts roll up to the parent, waiting outranks running', () => {
  const group = [{ workspaceId: 'w', sessionIds: ['p'] }]
  const rows = { p: { id: 'p', running: true }, s: { id: 's', parentId: 'p', origin: 'side', running: true } }
  const statuses = new Map([['s', { running: true, completionUnread: true }]])
  const result = projectActivity(group, rows, statuses, [])
  assert.deepEqual(result.counts.get('w'), { running: 1, waiting: 0, unread: 0 })
  assert.equal(result.rows.find(r => r.id === 's').parentSession, 'p')
  statuses.get('s').pendingInteraction = { kind: 'approval' }
  assert.deepEqual(projectActivity(group, rows, statuses, []).counts.get('w'), { running: 0, waiting: 1, unread: 0 })
  assert.equal(projectActivity(group, rows, statuses, ['s']).rows.length, 1)
})

test('closing the pane releases its active lock independently of the main session', () => {
  const tracker = createActiveSessionTracker()
  tracker.report('window', 'main', 10, ['first', 'second'])
  assert.deepEqual([...tracker.activeIds(11)], ['main', 'first', 'second'])
  tracker.report('window', 'main', 12, ['first'])
  assert.deepEqual([...tracker.activeIds(13)], ['main', 'first'])
  tracker.report('window', null, 14)
  assert.equal(tracker.activeIds(15).size, 0)
})

test('navigation waits for the source mount, restores the official resource, and ignores unavailable targets', () => {
  let mounted = 'other', listener
  const calls = []
  const byId = { main: {}, s: { origin: 'side', parentId: 'main' } }
  const archivedSessionIds = []
  const services = {
    sessions: { list: { getSnapshot: () => ({ byId }) } },
    workspaces: { list: { getSnapshot: () => ({ archivedSessionIds }) } },
    uiWorkspace: { openSession: id => calls.push(id) },
    sidebarRightTabs: { get: key => key === 'sidechat' },
    sidebarRight: {
      mounted: { getSnapshot: () => mounted, subscribe(cb) { listener = cb; return () => { listener = null } } },
      openResourceIn: (...args) => calls.push(args),
    },
  }
  const ctx = { get: key => services[key] }
  assert.equal(openSidechat(ctx, 's'), true)
  assert.deepEqual(calls, ['main'])
  mounted = 'main'
  listener()
  assert.equal(listener, null)
  assert.deepEqual(calls[1], ['main', 'dsh-resource://sidechat/session/s', { kind: 'sidechat' }])
  assert.equal(openSidechat(ctx, 'main'), false)
  archivedSessionIds.push('s')
  assert.equal(openSidechat(ctx, 's'), false)
  archivedSessionIds.pop()
  delete services.sidebarRightTabs
  assert.equal(openSidechat(ctx, 's'), false)
  delete byId.main
  assert.equal(openSidechat(ctx, 's'), false)
  assert.equal(calls.length, 2)
})
