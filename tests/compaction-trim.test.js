import assert from 'node:assert/strict'
import test from 'node:test'
import { contextTurns, trimmedTransfer } from '../src/compaction/trim.js'
import { planBranchRecord, rebuildEditTree } from '../src/message-edit/tree.js'

function fixture() {
  const events = []
  let time = 100
  const add = (type, data, surfaceOp) => {
    const event = { seq: events.length, time: time++, type, data }
    if (surfaceOp !== undefined) event.surfaceOp = surfaceOp
    events.push(event)
    return event.seq
  }
  add('session/title', { title: 'Source title' })
  add('turn/start', { turn: 1 })
  add('step/start', { turn: 1, step: 1 })
  add('user/message', {
    id: 'u1', role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: 'Question one' }, { type: 'image', attachment: { attachmentId: 'image-1' } }],
  }, 'append')
  add('user/message', {
    id: 'ctx1', role: 'user', source: { kind: 'runtime-context' },
    content: [{ type: 'text', text: 'injected context' }],
  }, 'append')
  const a1 = add('assistant/message', {
    turn: 1, step: 1,
    message: { id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'provider-a', model: 'model-a' }, content: [
      { type: 'reasoning', text: 'private thought' }, { type: 'text', text: 'Answer one' }, { type: 'tool-call', name: 'secret', arguments: '{}' },
    ] }, stream: [],
  }, 'append')
  add('step/end', { turn: 1, step: 1 })
  add('turn/end', { turn: 1, reason: { kind: 'completed' } })
  add('turn/start', { turn: 2 })
  add('step/start', { turn: 2, step: 1 })
  add('user/message', {
    id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Question two' }],
  }, 'append')
  const a2 = add('assistant/message', {
    turn: 2, step: 1,
    message: { id: 'a2', role: 'assistant', source: { kind: 'model', provider: 'provider-b', model: 'model-b' }, content: [{ type: 'text', text: 'Answer two' }] }, stream: [],
  }, 'append')
  add('step/end', { turn: 2, step: 1 })
  add('turn/end', { turn: 2, reason: { kind: 'completed' } })
  add('turn/start', { turn: 3 })
  add('step/start', { turn: 3, step: 1 })
  add('user/message', { id: 'u3', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Aborted question' }] }, 'append')
  add('assistant/message', {
    turn: 3, step: 1,
    message: { id: 'a3', role: 'assistant', source: { kind: 'model', provider: 'provider-a', model: 'model-a' }, content: [{ type: 'text', text: 'Aborted answer' }] }, stream: [],
  }, 'append')
  add('step/end', { turn: 3, step: 1 })
  add('turn/end', { turn: 3, reason: { kind: 'aborted', reason: { kind: 'user' } } })
  return { events, a1, a2 }
}

const header = {
  version: 4, id: 'source-session', createdAt: 90, isSeeded: true,
  parentSession: 'parent-session', cwd: 'C:/source', delegationDepth: 2,
}

test('contextTurns returns only ended turns and visible user/assistant text', () => {
  const { events } = fixture()
  events.push({ seq: events.length, time: 200, type: 'turn/start', data: { turn: 4 } })
  const turns = contextTurns(events)
  assert.deepEqual(turns.map(({ turn, seq, canTrim, reason }) => ({ turn, seq, canTrim, reason })), [
    { turn: 1, seq: 1, canTrim: true, reason: 'completed' },
    { turn: 2, seq: 8, canTrim: true, reason: 'completed' },
    { turn: 3, seq: 14, canTrim: false, reason: 'aborted' },
  ])
  assert.deepEqual(turns[0].messages.map(({ role, text }) => ({ role, text })), [
    { role: 'user', text: 'Question one' },
    { role: 'assistant', text: 'Answer one' },
  ])
})

test('contextTurns retains original dialogue across compaction and excludes the checkpoint', () => {
  const { events } = fixture()
  const start = events.find((event) => event.type === 'user/message' && event.data.id === 'u1').seq
  const end = events.find((event) => event.type === 'assistant/message' && event.data.message.id === 'a1').seq
  const compactionId = 'compact-1'
  const add = (type, data, surfaceOp, sourceEventSeqs) => {
    const event = { seq: events.length, time: 300 + events.length, type, data }
    if (surfaceOp !== undefined) event.surfaceOp = surfaceOp
    if (sourceEventSeqs !== undefined) event.sourceEventSeqs = sourceEventSeqs
    events.push(event)
    return event.seq
  }
  const summary = add('compaction/summary', {
    compactionId, summary: [{ type: 'text', text: 'checkpoint' }],
    shadowedRange: { start, end }, shadowedSeqs: [start, end], shadowedTokenCount: 4,
    provider: 'provider-a', model: 'model-a',
  })
  add('user/message', {
    id: 'checkpoint', role: 'user', source: { kind: 'compact-checkpoint', compactionId },
    content: [{ type: 'text', text: 'checkpoint' }],
  }, { op: 'replace', startSeq: start, endSeq: end }, [summary, start, end])
  const turns = contextTurns(events)
  assert.deepEqual(turns[0].messages.map(({ role, text }) => ({ role, text })), [
    { role: 'user', text: 'Question one' },
    { role: 'assistant', text: 'Answer one' },
  ])
  assert.equal(turns[0].canTrim, true)
})

test('contextTurns omits the inactive message-edit version', () => {
  const { events } = fixture()
  const oldUser = events.find((event) => event.type === 'user/message' && event.data.id === 'u2').seq
  const edit = planBranchRecord(events, rebuildEditTree(events), oldUser, 'Edited question', events.length)
  events.push({ seq: events.length, time: 400, type: 'hook/invoked', data: edit })
  events.push({ seq: events.length, time: 401, type: 'turn/start', data: { turn: 4 } })
  events.push({ seq: events.length, time: 402, type: 'user/message', data: {
    id: 'edited-user', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Edited question' }],
  }, surfaceOp: 'append' })
  events.push({ seq: events.length, time: 403, type: 'assistant/message', data: {
    turn: 4, step: 1,
    message: { id: 'edited-assistant', role: 'assistant', source: { kind: 'model', provider: 'provider-a', model: 'model-a' }, content: [{ type: 'text', text: 'Edited answer' }] },
    stream: [],
  }, surfaceOp: 'append' })
  events.push({ seq: events.length, time: 404, type: 'turn/end', data: { turn: 4, reason: { kind: 'completed' } } })
  const edited = contextTurns(events).find((turn) => turn.turn === 4)
  assert.deepEqual(edited.messages.map((message) => message.text), ['Edited question', 'Edited answer'])
  assert.equal(contextTurns(events).find((turn) => turn.turn === 2).messages.length, 0)
})

test('contextTurns accepts older append messages without a surfaceOp field', () => {
  const { events } = fixture()
  for (const event of events) {
    if (event.type === 'user/message' || event.type === 'assistant/message') delete event.surfaceOp
  }
  assert.equal(contextTurns(events).find((turn) => turn.turn === 1).canTrim, true)
})

test('contextTurns ignores unrelated event payload shapes', () => {
  const { events } = fixture()
  events[0].data = null
  events[2].data = null
  assert.equal(contextTurns(events).find((turn) => turn.turn === 1).canTrim, true)
})

test('trimmedTransfer copies selected turns as an independent text-only v4 archive', () => {
  const { events } = fixture()
  const archive = trimmedTransfer(header, events, [8, 1])
  assert.equal(archive.format, 'dsh-session-transfer')
  assert.equal(archive.version, 1)
  assert.equal(archive.header.version, 4)
  assert.notEqual(archive.header.id, header.id)
  assert.equal(archive.header.isSeeded, false)
  assert.equal(archive.header.delegationDepth, 0)
  assert.equal(archive.header.parentSession, undefined)
  assert.equal(archive.header.cwd, undefined)
  assert.equal(archive.inheritedEventCount, 0)
  const surface = archive.events.filter(event => event.surfaceOp === 'append')
  assert.equal(surface[0].type, 'system/message')
  assert.equal(surface[0].data.turn, 1)
  assert.equal(surface[0].data.step, 1)
  assert.equal(surface[0].data.message.source.kind, 'system-prompt')
  assert.deepEqual(surface[0].data.message.content, [])
  assert.equal(surface.filter(event => event.type === 'system/message').length, 1)
  assert.equal(archive.events.at(-1).type, 'turn/end')
  assert.deepEqual(archive.events.map((event) => event.seq), archive.events.map((_, i) => i))
  assert.ok(archive.events.every((event) => Number.isSafeInteger(event.time) && event.time >= 0))
  assert.deepEqual(archive.events.filter((event) => event.type === 'session/title').map((event) => event.data), [
    { title: '裁剪 · Source title', messageSeqs: [], source: { kind: 'user' } },
  ])
  const messages = archive.events.filter((event) => ['user/message', 'assistant/message'].includes(event.type))
  assert.deepEqual(messages.map((event) => [event.type, event.type === 'user/message' ? event.data.content[0].text : event.data.message.content[0].text]), [
    ['user/message', 'Question one'], ['assistant/message', 'Answer one'],
    ['user/message', 'Question two'], ['assistant/message', 'Answer two'],
  ])
  assert.ok(messages.every((event) => event.data.content?.every((block) => block.type === 'text') ?? event.data.message.content.every((block) => block.type === 'text')))
  assert.deepEqual(messages.filter((event) => event.type === 'assistant/message').map((event) => event.data.message.source), [
    { kind: 'model', provider: 'provider-a', model: 'model-a' },
    { kind: 'model', provider: 'provider-b', model: 'model-b' },
  ])
  assert.equal(archive.events.some((event) => /permission|tool\//u.test(event.type)), false)
  assert.equal(archive.events.some((event) => event.type === 'user/message' && event.data.source.kind !== 'user'), false)
})

test('trim rejects duplicate, unknown, incomplete, and unsuccessful selections as 400', () => {
  const { events } = fixture()
  for (const selected of [[1, 1], [999], [15], [], null]) {
    assert.throws(() => trimmedTransfer(header, events, selected), (error) => error.status === 400)
  }
})

test('trim rejects malformed event sequences and headers as 400', () => {
  const { events } = fixture()
  const badEvents = events.map((event) => ({ ...event }))
  badEvents[2].seq = 100
  assert.throws(() => trimmedTransfer(header, badEvents, [1]), (error) => error.status === 400)
  assert.throws(() => trimmedTransfer({ ...header, version: 3 }, events, [1]), (error) => error.status === 400)
})

test('trim rejects selected assistant replies without a model route', () => {
  const { events, a1 } = fixture()
  events[a1].data.message.source = { kind: 'tool' }
  assert.throws(() => trimmedTransfer(header, events, [1]), (error) => error.status === 400)
})
