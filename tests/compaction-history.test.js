import test from 'node:test'
import assert from 'node:assert/strict'
import { compressionHistory } from '../src/compaction/history.js'
import { activeMessages } from '../src/compaction/tool-context.js'
import { planBranchRecord, planSwitchRecord, rebuildEditTree } from '../src/message-edit/tree.js'

const text = (value) => ({ type: 'text', text: value })
const event = (seq, type, data, extra = {}) => ({ seq, time: 1700000000000 + seq, type, data, ...extra })

function fixture() {
  return [
    event(0, 'user/message', { source: { kind: 'user' }, content: [text('Question one')] }, { surfaceOp: 'append' }),
    event(1, 'assistant/message', { message: { content: [{ type: 'reasoning', text: 'private thought' }, text('Answer one'), { type: 'tool-call', id: 'call-1', name: 'read_file', arguments: '{"path":"a.txt"}' }] } }, { surfaceOp: 'append' }),
    event(2, 'tool/call', { name: 'log_only_tool', arguments: '{"path":"not-the-surface-call"}' }),
    event(3, 'tool/result', { message: { content: [{ type: 'tool-result', content: [text('File contents')] }] } }, { surfaceOp: 'append' }),
    event(4, 'user/message', { source: { kind: 'instructions' }, content: [text('Injected secret')] }, { surfaceOp: 'append' }),
    event(5, 'compaction/start', { compactionId: 'c1', sourceCommandId: 'cmd-1' }),
    event(6, 'compaction/summary', {
      compactionId: 'c1', sourceCommandId: 'cmd-1', summary: [text('Summary one.')],
      shadowedSeqs: [0, 1, 3, 4], shadowedTokenCount: 42, provider: 'p', model: 'm',
    }),
    event(7, 'user/message', {
      source: { kind: 'compact-checkpoint', compactionId: 'c1', sourceCommandId: 'cmd-1' },
      content: [text('Summary one.')],
    }, { surfaceOp: { op: 'replace', startSeq: 0, endSeq: 4 }, sourceEventSeqs: [5, 6, 0, 1, 3, 4] }),
    event(8, 'user/message', { source: { kind: 'user' }, content: [text('Question two')] }, { surfaceOp: 'append' }),
    event(9, 'compaction/start', { compactionId: 'c2' }),
    event(10, 'compaction/summary', {
      compactionId: 'c2', summary: [text('Summary two.')], shadowedSeqs: [7, 8],
      shadowedTokenCount: 12, provider: 'p2', model: 'm2',
    }),
    event(11, 'user/message', {
      source: { kind: 'compact-checkpoint', compactionId: 'c2' }, content: [text('Summary two.')],
    }, { surfaceOp: { op: 'replace', startSeq: 7, endSeq: 8 }, sourceEventSeqs: [9, 10, 7, 8] }),
  ]
}

test('lists only correlated replacement checkpoints newest first', () => {
  const result = compressionHistory(fixture())
  assert.deepEqual(result.map(({ seq, id }) => [seq, id]), [[11, 'c2'], [7, 'c1']])
  assert.deepEqual(result[0], {
    seq: 11, time: 1700000000011, id: 'c2', commandId: null, manual: false, provider: 'p2', model: 'm2',
    tokens: 12, count: 2, preview: 'Summary two.',
  })
  assert.equal(result[1].commandId, 'cmd-1')
  assert.equal(result[1].manual, true)
  assert.equal(compressionHistory(fixture(), 999).length, 0)
})

test('details resolve exact originals, nested checkpoint links, and safe visible text', () => {
  const result = compressionHistory(fixture(), 11)[0]
  assert.equal(result.summary, 'Summary two.')
  assert.deepEqual(result.originals, [
    { seq: 7, role: 'checkpoint', text: 'Summary one.' },
    { seq: 8, role: 'user', text: 'Question two' },
  ])
  assert.equal(result.missing, 0)
  assert.equal(result.beforeChars, 'Summary one.'.length + 'Question two'.length)
  assert.equal(result.afterChars, 'Summary two.'.length)

  const first = compressionHistory(fixture(), 7)[0]
  assert.deepEqual(first.originals, [
    { seq: 0, role: 'user', text: 'Question one' },
    { seq: 1, role: 'assistant', text: 'Answer one' },
    { seq: 1, role: 'tool-call', text: 'read_file\n{"path":"a.txt"}' },
    { seq: 3, role: 'tool', text: 'File contents' },
  ])
  assert.equal(first.missing, 0)
  const serialized = JSON.stringify(first)
  assert.doesNotMatch(serialized, /private thought|Injected secret/)
  assert.doesNotMatch(serialized, /log_only_tool|not-the-surface-call/)
})

test('rejects uncorrelated, malformed, and non-replacement checkpoint events', () => {
  const events = fixture()
  events[7].sourceEventSeqs = [5, 0, 1, 2, 3, 4]
  assert.deepEqual(compressionHistory(events).map((item) => item.seq), [11, 7])
  events[11].surfaceOp = 'append'
  assert.deepEqual(compressionHistory(events, 11), [])

  const unavailable = fixture().filter((item) => item.seq !== 0)
  assert.equal(compressionHistory(unavailable, 7)[0].missing, 1)
})

test('details omit hidden edit versions without marking them as missing', () => {
  const events = [
    event(0, 'user/message', { source: { kind: 'user' }, content: [text('old hidden prompt')] }, { surfaceOp: 'append' }),
    event(1, 'assistant/message', { message: { content: [text('old answer')] } }, { surfaceOp: 'append' }),
    event(2, 'hook/invoked', {
      source: 'dswb.msg-edit', op: 'branch', branchPointId: 'bp:0', anchorCutSeq: 0,
      parentVersionId: 'root', existingVersionId: 'v0', newVersionId: 'v1',
      existingUserMsgSeq: 0, closedTailEnd: 1, newStartSeq: 3,
    }),
    event(3, 'user/message', { source: { kind: 'user' }, content: [text('active prompt')] }, { surfaceOp: 'append' }),
    event(4, 'compaction/summary', { compactionId: 'c', summary: [text('Active summary')], shadowedSeqs: [0, 3] }),
    event(5, 'user/message', {
      source: { kind: 'compact-checkpoint', compactionId: 'c' }, content: [text('Active summary')],
    }, { surfaceOp: { op: 'replace', startSeq: 0, endSeq: 3 }, sourceEventSeqs: [2, 4, 0, 3] }),
  ]
  const detail = compressionHistory(events, 5)[0]
  assert.deepEqual(detail.originals, [{ seq: 3, role: 'user', text: 'active prompt' }])
  assert.equal(detail.missing, 0)
})

test('history hides compaction summaries and checkpoints inside an inactive edit version', () => {
  const events = fixture()
  const branch = planBranchRecord(events, rebuildEditTree(events), 8, 'Edited question two', events.length)
  events.push(event(events.length, 'hook/invoked', branch))

  assert.deepEqual(compressionHistory(events).map(({ seq }) => seq), [7])
  assert.deepEqual(compressionHistory(events, 11), [])

  const switchBack = planSwitchRecord(rebuildEditTree(events), branch.branchPointId, branch.existingVersionId, events.length)
  events.push(event(events.length, 'hook/invoked', switchBack))
  assert.deepEqual(compressionHistory(events).map(({ seq }) => seq), [11, 7])
  assert.equal(compressionHistory(events, 11)[0].summary, 'Summary two.')
})

test('a partial checkpoint of an earlier shared step survives editing a later question', () => {
  const events = fixture().slice(0, 4)
  events.push(
    event(4, 'user/message', { source: { kind: 'user' }, content: [text('Later question')] }, { surfaceOp: 'append' }),
    event(5, 'compaction/summary', { compactionId: 'part', summary: [text('File opened')], shadowedSeqs: [1, 3] }),
    event(6, 'user/message', {
      source: { kind: 'compact-checkpoint', compactionId: 'part' }, content: [text('【部分压缩】File opened')],
    }, { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 3 }, sourceEventSeqs: [5, 1, 3] }),
  )
  const branch = planBranchRecord(events, rebuildEditTree(events), 4, 'Edited question', events.length)
  events.push(event(events.length, 'hook/invoked', branch))
  assert.equal(compressionHistory(events, 6)[0].operation, '部分压缩')
  const session = { surface: { nodes: [0, 6, 4] }, deriveEventMessage: ev => ev.data }
  const visible = hidden => activeMessages(session, events, hidden).map(m => m.seq)
  assert.deepEqual(visible([{ start: 4, end: 6 }]), [0, 6])
  assert.deepEqual(visible([{ start: 1, end: 3 }]), [0, 4])
})
