import test from 'node:test'
import assert from 'node:assert/strict'
import { buildForkFamilyTree, editTurnNumbers, extractSessionTurns } from '../src/manager/fork-family-tree.js'

function switchedEditEvents() {
  return [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'user/message', data: { id: 'u-old', content: '旧版问题', source: { kind: 'user' } } },
    { seq: 2, type: 'turn/end', data: { turn: 1 } },
    { seq: 3, type: 'hook/invoked', data: { source: 'dswb.msg-edit', op: 'branch', branchPointId: 'bp:1', parentVersionId: 'root', existingVersionId: 'old', newVersionId: 'new', anchorCutSeq: 0, existingUserMsgSeq: 1, existingPreview: '旧版问题', newPreview: '新版问题', closedTailEnd: 2, newStartSeq: 4 } },
    { seq: 4, type: 'turn/start', data: { turn: 2 } },
    { seq: 5, type: 'user/message', data: { id: 'u-new', content: '新版问题', source: { kind: 'user' } } },
    { seq: 6, type: 'turn/end', data: { turn: 2, reason: { kind: 'interrupted' } } },
    { seq: 7, type: 'hook/invoked', data: { source: 'dswb.msg-edit', op: 'switch', branchPointId: 'bp:1', toVersionId: 'old', closedTailEnd: 6, newTailStart: 8 } },
    { seq: 8, type: 'turn/start', data: { turn: 3 } },
    { seq: 9, type: 'user/message', data: { id: 'u-old-followup', content: '旧版继续', source: { kind: 'user' } } },
    { seq: 10, type: 'turn/end', data: { turn: 3 } },
  ]
}

test('family tree follows the selected edit version and retains version switch metadata', () => {
  const events = switchedEditEvents()
  assert.deepEqual(editTurnNumbers(events), { 2: 1, 3: 2 })
  const turns = extractSessionTurns(events)
  assert.deepEqual(turns.map(turn => turn.preview), ['旧版问题', '旧版继续'])
  assert.deepEqual(turns[0].editHistory.versions.map(version => [version.index, version.isActive, version.isLatest]), [[1, true, false], [2, false, true]])
  const tree = buildForkFamilyTree([{ id: 'main', events }], 'main')
  assert.deepEqual(tree.root.ownTurns.map(turn => turn.preview), ['旧版问题', '旧版继续'])
  assert.equal(tree.root.ownTurns[0].editHistory.versions[1].isLatest, true)
})

test('interrupted turn state survives as explicit pure-data metadata', () => {
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'user/message', data: { id: 'u', content: '被打断的问题', source: { kind: 'user' } } },
    { seq: 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } },
  ]
  const turn = extractSessionTurns(events)[0]
  assert.equal(turn.interrupted, true)
  assert.deepEqual(turn.interruption, { seq: 2, reason: { kind: 'interrupted' } })
})

test('interruption metadata survives automatic-turn merging', () => {
  const turns = extractSessionTurns([
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'user/message', data: { id: 'u', content: '目标', source: { kind: 'user' } } },
    { seq: 2, type: 'turn/end', data: { turn: 1 } },
    { seq: 3, type: 'turn/start', data: { turn: 2 } },
    { seq: 4, type: 'user/message', data: { id: 'goal', content: '自动步骤', source: { kind: 'goal' } } },
    { seq: 5, type: 'turn/end', data: { turn: 2, reason: { kind: 'interrupted' } } },
  ])
  assert.equal(turns.length, 1)
  assert.equal(turns[0].autoGroup.autoTurns, 1)
  assert.equal(turns[0].interrupted, true)
  assert.equal(turns[0].interruption.seq, 5)
})

test('forks follow the selected source version and pre-parsed parents stay compatible', () => {
  const parentEvents = switchedEditEvents()
  const childEvents = [
    ...parentEvents.slice(0, 6),
    { seq: 6, type: 'turn/start', data: { turn: 3 } },
    { seq: 7, type: 'user/message', data: { id: 'fork-prompt', content: '从新版分叉', source: { kind: 'user' } } },
    { seq: 8, type: 'turn/end', data: { turn: 3 } },
  ]
  const child = { id: 'fork', parentSession: 'main', inheritedEventCount: 6, events: childEvents }
  const hidden = buildForkFamilyTree([{ id: 'main', events: parentEvents }, child], 'main')
  assert.deepEqual(hidden.root.children, [])
  assert.deepEqual(hidden.root.ownTurns[0].editHistory.versions.map(v => v.forkCount), [0, 1])

  const selectedNew = [...parentEvents, {
    seq: 11,
    type: 'hook/invoked',
    data: { source: 'dswb.msg-edit', op: 'switch', branchPointId: 'bp:1', toVersionId: 'new', closedTailEnd: 10, newTailStart: 12 },
  }]
  const visible = buildForkFamilyTree([{ id: 'main', events: selectedNew }, child], 'main')
  assert.equal(visible.root.children.length, 1)
  assert.equal(visible.root.children[0].forkTurn, 1)
  assert.equal(visible.root.children[0].forkEditVersionIndex, 2)
  assert.deepEqual(visible.root.ownTurns[0].editHistory.versions.map(v => v.forkCount), [0, 1])

  const preParsed = buildForkFamilyTree([
    { id: 'main', turns: [{ turn: 1, startSeq: 0, endSeq: 3 }], inactive: [{ start: 0, end: 3, edits: [{ branchPointId: 'bp', versionId: 'old', index: 1, active: false }] }] },
    { id: 'fork', parentSession: 'main', inheritedEventCount: 2, turns: [{ turn: 1, startSeq: 0, endSeq: 1 }, { turn: 2, startSeq: 2, endSeq: 4 }] },
  ], 'main')
  assert.equal(preParsed.root.children.length, 0)
  const keepCurrent = buildForkFamilyTree([
    { id: 'main', turns: [{ turn: 1, startSeq: 0, endSeq: 3 }], inactive: [{ start: 0, end: 3, edits: [{ branchPointId: 'bp', versionId: 'old', index: 1, active: false }] }] },
    { id: 'fork', parentSession: 'main', inheritedEventCount: 2, turns: [{ turn: 1, startSeq: 0, endSeq: 1 }, { turn: 2, startSeq: 2, endSeq: 4 }] },
  ], 'fork')
  assert.equal(keepCurrent.root.id, 'fork')
  assert.equal(keepCurrent.root.children.length, 0)
  assert.deepEqual(keepCurrent.root.ownTurns.map(turn => turn.turn), [1, 2])
})
