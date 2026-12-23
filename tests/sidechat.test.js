import assert from 'node:assert/strict'
import test from 'node:test'
import { classifyLineage, collectFamilyBranchPoints } from '../src/manager/lineage.js'
import { buildForkFamilyTree } from '../src/manager/fork-family-tree.js'
import { createActiveSessionTracker } from '../src/manager/active-session.js'
import { projectActivity } from '../src/workspace-status/activity.js'
import { openSidechat } from '../src/sidechat/navigation.js'
import { sideMessages } from '../src/sidechat/history.js'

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

test('side children retain their source in the branch point and the family tree without counting inherited turns', () => {
  const parent = { id: 'main', events: turn(1) }
  const child = { id: 's', origin: 'side', parentSession: 'main', inheritedEventCount: 4, events: [...turn(1), ...turn(2)] }
  assert.equal(classifyLineage(child).origin, 'side')
  const family = [parent, child]
  const point = collectFamilyBranchPoints('main', family, parent.events).points[0]
  assert.equal(point.children[0].origin, 'side')
  assert.equal(point.children[0].parentSession, 'main')
  const { root, stats } = buildForkFamilyTree(family, 'main')
  assert.equal(stats.totalTurns, 2)
  assert.equal(root.children[0].origin, 'side')
  assert.equal(root.children[0].parentSession, 'main')
  assert.equal(root.children[0].forkTurn, 1)
  assert.deepEqual(root.children[0].ownTurns.map(t => t.turn), [2])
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
