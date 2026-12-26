import test from 'node:test'
import assert from 'node:assert/strict'
import { activeSidechatId } from '../src/sidechat/navigation.js'
import { createReactHarness } from './helpers/dsh-ui-harness.mjs'

const reactHarness = createReactHarness()
reactHarness.installGlobals()

const { computeHorizontalLayout, watchTreeTurns } = await import('../src/manager/client/fork-family-tree.jsx')

test('tree tracks queued turns and reconnects without refreshing on streaming text or loading history', () => {
  let listener, change
  let count = 0
  const unsubscribe = watchTreeTurns({
    getSnapshot: () => ({ change }),
    subscribe(fn) { listener = fn; return () => { listener = null } },
  }, () => count++)
  function publish(kind, ...types) {
    change = { kind, entries: types.map(type => ({ event: { type } })) }
    listener?.()
  }
  publish('prepend', 'turn/start')
  publish('append', 'assistant/live-chunk')
  publish('settle-assistant')
  assert.equal(count, 0)
  publish('append', 'turn/start', 'user/message')
  publish('append', 'user/message')
  publish('append', 'turn/end', 'turn/start')
  publish('replace')
  assert.equal(count, 4)
  unsubscribe()
  publish('append', 'turn/start')
  assert.equal(count, 4)
})

test('a side origin remains selectable inside a folded run without becoming a fork', () => {
  const root = { id: 'root', ownTurns: [1, 2, 3, 4, 5, 6, 7].map(turn => ({ turn })), children: [] }
  const sides = new Map([['root', new Map([[4, [{ id: 'side' }]]])]])
  const layout = computeHorizontalLayout(root, new Set(), new Set(), sides)
  assert.deepEqual(layout.items.map(item => item.kind), ['branch', 'fold', 'turn', 'fold'])
  assert.equal(layout.items[2].seg.turn.turn, 4)
  assert.equal(layout.groups.length, 0)
  assert.equal(computeHorizontalLayout(root, new Set()).items.length, 2)
})

test('locating a blank side exposes only its source and ignores hidden or unrelated tabs', () => {
  let expanded = true
  const tab = { kind: 'sidechat', contentId: 'dsh-resource://sidechat/session/abc%201' }
  const bar = { isExpanded: () => expanded, active: () => tab }
  assert.equal(activeSidechatId(bar), 'abc 1')
  expanded = false
  assert.equal(activeSidechatId(bar), null)
  expanded = true
  tab.kind = 'file'
  assert.equal(activeSidechatId(bar), null)

  const root = { id: 'main', ownTurns: [1, 2, 3, 4].map(turn => ({ turn })), children: [] }
  const blank = new Map([['main', new Map([[4, []]])]])
  const layout = computeHorizontalLayout(root, new Set(), new Set(), blank)
  assert.deepEqual(layout.items.map(i => i.kind), ['branch', 'fold', 'turn'])
  assert.equal(layout.items.at(-1).seg.turn.turn, 4)
  assert.equal(layout.items.at(-1).w, computeHorizontalLayout({ ...root, ownTurns: [{ turn: 4 }] }, new Set()).items.at(-1).w)
  assert.equal(layout.groups.length, 0)
})

test('expanded deck stays open and only the appended turn is last', () => {
  const root = { id: 'root', ownTurns: [1, 2, 3].map(turn => ({ turn })), children: [] }
  const expanded = new Set(computeHorizontalLayout(root, new Set()).foldIds)
  root.ownTurns.push({ turn: 4 })
  const tail = computeHorizontalLayout(root, expanded).items.at(-1)
  assert.equal(tail.kind, 'expanded')
  assert.equal(tail.isLastSegment, true)
  assert.equal(tail.seg.lastTurn, 4)
})

test('computeHorizontalLayout groups single-turn multi-branch forks with crossing-free metro rails and collapse support', () => {
  const root = {
    id: 'root',
    title: 'Root Session',
    isCurrent: true,
    totalTurnCount: 4,
    ownTurns: [
      { turn: 1, preview: 'Q1' },
      { turn: 2, preview: 'Q2 multi-branch fork' },
      { turn: 3, preview: 'Q3' },
      { turn: 4, preview: 'Q4 second fork' },
    ],
    children: [
      { id: 'b1', title: 'Branch 1', forkTurn: 2, isCurrent: false, totalTurnCount: 3, ownTurns: [{ turn: 3, preview: 'B1' }], children: [] },
      { id: 'b2', title: 'Branch 2', forkTurn: 2, isCurrent: false, totalTurnCount: 3, ownTurns: [{ turn: 3, preview: 'B2' }], children: [] },
      { id: 'b3', title: 'Branch 3', forkTurn: 2, isCurrent: false, totalTurnCount: 3, ownTurns: [{ turn: 3, preview: 'B3' }], children: [] },
      { id: 'b4', title: 'Branch 4', forkTurn: 4, isCurrent: false, totalTurnCount: 5, ownTurns: [{ turn: 5, preview: 'B4' }], children: [] },
    ],
  }

  const layout = computeHorizontalLayout(root, new Set())

  // Single-turn multi-branch (T2 -> 3 branches) gets a labeled group lane
  assert.equal(layout.groups.length, 1)
  assert.ok(layout.groups[0].label.includes('T2'))
  assert.ok(layout.groups[0].label.includes('3'))

  // Metro-rail routing: 2 vertical trunks (T4 + T2) and 4 rounded elbows
  const trunks = layout.edges.filter((e) => e.kind === 'trunk')
  const elbows = layout.edges.filter((e) => e.kind === 'elbow')
  assert.equal(trunks.length, 2)
  assert.equal(elbows.length, 4)

  // Rightmost fork (T4 -> b4) is laid out ABOVE leftmost fork (T2 -> b1..b3) so T2's trunk never crosses b4
  const b4 = layout.items.find((i) => i.id === 'branch:b4')
  const b1 = layout.items.find((i) => i.id === 'branch:b1')
  const b2 = layout.items.find((i) => i.id === 'branch:b2')
  const b3 = layout.items.find((i) => i.id === 'branch:b3')
  assert.ok(b4 && b1 && b2 && b3)
  assert.ok(b4.y < b1.y)
  assert.equal(b1.siblingCount, 3)
  assert.equal(b1.siblingIndex, 1)
  assert.equal(b2.siblingIndex, 2)
  assert.equal(b3.siblingIndex, 3)
  assert.equal(b4.siblingCount, 1)

  // Collapsing the T2 fork group hides b1..b3 and shrinks layout height
  const collapsed = computeHorizontalLayout(root, new Set(), new Set(['root:fork-2']))
  assert.equal(collapsed.groups.length, 0)
  assert.equal(collapsed.items.some((i) => i.id === 'branch:b1'), false)
  assert.equal(collapsed.items.some((i) => i.id === 'branch:b4'), true)
  assert.ok(collapsed.height < layout.height)
})

test('long unfolded ranges are bounded and collapsed descendants skip layout', () => {
  const root = { id: 'r', ownTurns: Array.from({ length: 5000 }, (_, i) => ({ turn: i + 1 })), children: [] }
  const layout = computeHorizontalLayout(root, new Set(computeHorizontalLayout(root, new Set()).foldIds))
  assert.equal(layout.items.at(-1).kind, 'expanded')
  assert.ok(layout.width < 1000)
  assert.equal(layout.items.at(-1).seg.turns.at(-1).turn, 5000)
  root.children.push({ id: 'hidden', forkTurn: 1, get ownTurns() { throw new Error('hidden branch traversed') } })
  const collapsed = computeHorizontalLayout(root, new Set(), new Set(['r:fork-1']))
  assert.equal(collapsed.items.find(item => item.kind === 'fork').fanout, 1)
})
