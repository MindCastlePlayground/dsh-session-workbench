import assert from 'node:assert/strict'
import test from 'node:test'
import { applyMessageEdit } from '../src/message-edit/host.js'
import { preferences } from '../src/compaction/host.js'
import { toolRequest } from '../src/compaction/tool-context.js'
import { planBranchRecord, planSwitchRecord, rebuildEditTree } from '../src/message-edit/tree.js'

function fixture(t) {
  const store = preferences(':memory:')
  t.after(() => store.close())
  const calls = ['a', 'b'].map(id => ({ type: 'tool-call', id, name: id, arguments: '{"file":"large"}' }))
  const result = id => ({
    id: 'result-' + id, role: 'tool', toolCallId: id,
    content: [{ type: 'text', text: id.repeat(10000) }],
  })
  const messages = [
    { role: 'user', id: 'u', content: [{ type: 'text', text: 'prompt' }] },
    { role: 'assistant', id: 's', content: [{ type: 'reasoning', text: 'private' }, ...calls] },
    result('b'), result('a'),
  ]
  const events = messages.map((message, seq) => ({
    type: message.role === 'tool' ? 'tool/result' : message.role + '/message', seq,
    data: message.role === 'user' ? { ...message, source: { kind: 'user' } } : { message, turn: 1 },
  }))
  const session = {
    id: 'test', header: { id: 'test' }, surface: { nodes: [0, 1, 2, 3], contentGeneration: 0 },
    snapshotEvents: () => events.slice(),
    deriveEventMessage: e => messages[e.seq],
    deriveMessages() { return this.surface.nodes.map(n => messages[n]) },
  }
  const agent = { session, status: 'idle' }
  const projection = { tools: store.tools }
  const cleanups = []
  const ctx = {
    sessions: new Map([[session.id, session]]), agents: { list: () => [agent] },
    on: () => {}, effect: fn => cleanups.push(fn()),
  }
  function start() {
    projection.sync = applyMessageEdit(ctx, projection).syncSessionState
  }
  start()
  const request = (action, args) => toolRequest(session, { action, ...args }, projection, agent)
  return {
    messages, session, agent, request, projection, events,
    restart() { cleanups.pop()(); start() },
    update: (mode, seqs, text) => request('tool-update', { mode, seqs, text }),
  }
}

test('nested tool results expose their text and keep non-text editing protections', t => {
  const { messages, request, update } = fixture(t)
  delete messages[2].toolCallId
  messages[2].content = [{ type: 'tool-result', toolCallId: 'b', content: [{ type: 'text', text: 'nested' }] }]
  assert.equal(request('tools').items[0].preview, 'nested')
  assert.equal(request('tool-detail', { seq: 2 }).textEditable, false)
  assert.throws(() => update('edit', [2], 'replace'), { status: 400 })
})

test('parallel tools are paired by ID and can be summarized, excluded and restored across reloads', t => {
  const { messages, session, request, update, restart } = fixture(t)
  const original = structuredClone(messages)
  const list = request('tools')
  assert.deepEqual(list.items.map(i => i.name), ['b', 'a'])
  assert.ok(JSON.stringify(list).length < 1200)
  assert.equal(request('tool-detail', { seq: 2 }).text.length, 10000)
  const result = update('edit', [2], 'B summary')
  assert.equal(result.items[0].chars - result.items[0].effectiveChars, 9991)
  update('omit', [3])
  restart()
  const active = session.deriveMessages()
  assert.deepEqual(active.map(m => m.id), ['u', 's', 'result-b'])
  assert.equal(active[2].content[0].text, 'B summary')
  assert.deepEqual(active[1].content.filter(b => b.type === 'tool-call').map(b => b.id), ['b'])
  assert.deepEqual(messages, original)
  update('omit', [2, 3])
  assert.deepEqual(session.deriveMessages().map(m => m.id), ['u'])
  update('original', [2, 3])
  assert.deepEqual(session.deriveMessages(), original)
})

test('an inactive version hides its tools and switching back restores the same override', t => {
  const { events, messages, request, session, update } = fixture(t)
  update('edit', [2], 'B summary')
  const edit = planBranchRecord(events, rebuildEditTree(events), 0, 'C', events.length)
  events.push({ type: 'hook/invoked', seq: events.length, data: edit })
  messages[5] = { role: 'user', id: 'new', source: { kind: 'user' }, content: [{ type: 'text', text: 'C' }] }
  events.push({ type: 'user/message', seq: 5, data: messages[5] })
  session.surface.nodes.push(5)
  assert.deepEqual(request('tools').items, [])
  assert.deepEqual(session.deriveMessages().map(m => m.id), ['new'])
  assert.throws(() => update('omit', [2]), { status: 409 })
  const back = planSwitchRecord(rebuildEditTree(events), edit.branchPointId, edit.existingVersionId, events.length)
  events.push({ type: 'hook/invoked', seq: events.length, data: back })
  assert.equal(request('tool-detail', { seq: 2 }).text, 'B summary')
  assert.deepEqual(session.deriveMessages().map(m => m.id), ['u', 's', 'result-b', 'result-a'])
})

test('tool changes reject stale groups atomically and respect active surface and session boundaries', t => {
  const { agent, session, request, update, projection, messages } = fixture(t)
  assert.throws(() => update('omit', [2, 999]), { status: 409 })
  assert.throws(() => update('edit', [2, 3], 'same'), { status: 400 })
  assert.throws(() => update('edit', [2], ' '.repeat(100)), { status: 400 })
  assert.throws(() => update('edit', [2], 'a'.repeat(32001)), { status: 400 })
  agent.status = 'running'
  assert.throws(() => update('omit', [3]), { status: 409 })
  agent.status = 'idle'
  assert.equal(projection.tools.read(session.id).size, 0)
  update('omit', [2])
  assert.equal(projection.tools.read('other').size, 0)
  messages[2] = { ...messages[2], id: 'different-result' }
  session.surface.contentGeneration++
  assert.equal(session.deriveMessages()[2].id, 'different-result')
  session.surface.nodes = [0, 2, 3]
  assert.deepEqual(request('tools').items, [])
  assert.throws(() => request('tool-detail', { seq: 2 }), { status: 409 })
})

test('editing arguments preserves the paired result, validates JSON and never touches the tool log', t => {
  const { messages, request, session, update } = fixture(t)
  const args = '{"file":"summary.md"}'
  const change = args => request('tool-update', { seqs: [2], mode: 'edit', args })
  for (const value of ['{', 'null', '[]', '1', 'a'.repeat(32001)]) assert.throws(() => change(value), { status: 400 })
  const original = structuredClone(messages)
  change(args)
  const active = session.deriveMessages()
  assert.equal(active[1].content[2].arguments, args)
  assert.equal(active[1].content[1].arguments, original[1].content[1].arguments)
  assert.equal(active[2].content[0].text, original[2].content[0].text)
  update('edit', [2], 'file summary')
  assert.deepEqual(request('tool-detail', { seq: 2 }), { args, text: 'file summary', textEditable: true })
  assert.deepEqual(messages, original)
  update('original', [2])
  assert.deepEqual(session.deriveMessages(), original)
})
