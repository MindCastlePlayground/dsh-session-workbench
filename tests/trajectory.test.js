import assert from 'node:assert/strict'
import test from 'node:test'
import { trajectoryRequest } from '../src/compaction/trajectory.js'

function fixture() {
  const events = []
  const surface = { nodes: [], contentGeneration: 0 }
  const add = (type, data) => {
    const seq = events.length
    events.push({ type, data, seq })
    return seq
  }
  const message = (role, content, turn, extra = {}) => {
    const id = 'm' + events.length
    const msg = { role, id, content, ...extra }
    const seq = add(role === 'tool' ? 'tool/result' : role + '/message', { message: msg, turn })
    surface.nodes.push(seq)
    return seq
  }
  const text = value => [{ type: 'text', text: value }]
  const assistant = (value, turn = 1) => message('assistant', text(value), turn)
  const calls = (ids, turn = 1) => message('assistant', ids.map(id => ({ type: 'tool-call', id, name: 'read', arguments: '{}' })), turn)
  const result = (id, value, turn = 1) => message('tool', text(value), turn, { toolCallId: id })
  const session = {
    id: 'test', surface, currentBatchPublication: null,
    get seq() { return events.length },
    snapshotEvents: () => events.slice(),
    deriveEventMessage: event => event.data.message ?? (event.type === 'user/message' ? event.data : undefined),
    append(batch) {
      for (const [type, data, options] of batch) {
        const seq = add(type, data)
        if (options?.surfaceOp?.op === 'replace') {
          const { startSeq, endSeq } = options.surfaceOp
          const first = surface.nodes.indexOf(startSeq)
          const last = surface.nodes.indexOf(endSeq)
          assert.ok(first >= 0 && last >= first)
          surface.nodes.splice(first, last - first + 1, seq)
          surface.contentGeneration++
        }
      }
    },
  }
  const state = { hiddenRanges: [], toolEdits: new Map() }
  const projection = { sync: () => state }
  const agent = { session, status: 'idle', runMaintenance: fn => fn(new AbortController().signal) }
  const size = msg => JSON.stringify(msg.content).length
  const ctx = {
    agents: new Map([[session.id, agent]]), sessions: { flush: async () => {} },
    tokenMeter: {
      estimateMessage: size,
      measure: () => {
        const nodes = surface.nodes.map(seq => ({ seq, tokens: size(session.deriveEventMessage(events[seq])), heuristicTokens: size(session.deriveEventMessage(events[seq])) }))
        return { nodes, totalTokens: nodes.reduce((n, item) => n + item.tokens, 0) }
      },
    },
  }
  const request = (action, body = {}, summarize) => trajectoryRequest(ctx, session, projection, { action, ...body }, summarize)
  return { events, surface, state, session, agent, add, assistant, calls, result, message, text, request }
}

test('emergency reduces earlier large steps while retaining the last short exchange', async () => {
  const f = fixture()
  const a = f.calls(['a'])
  const b = f.result('a', 'large '.repeat(5000))
  const c = f.calls(['b'])
  const d = f.result('b', 'ok')
  const list = await f.request('trajectory')
  assert.deepEqual([list.emergency.start, list.emergency.end], [a, b])
  const before = structuredClone(f.events)
  const output = await f.request('emergency', { revision: list.revision })
  assert.ok(output.result.after < output.result.before)
  assert.deepEqual(f.surface.nodes, [output.result.seq, c, d])
  assert.deepEqual(f.events.slice(0, before.length), before)
  assert.deepEqual(f.events[before.length + 1].data.shadowedSeqs, [a, b])
})

test('a single oversized final result can be compressed', async () => {
  const f = fixture()
  const a = f.calls(['a'])
  const b = f.result('a', 'x'.repeat(30000))
  const list = await f.request('trajectory')
  assert.deepEqual([list.emergency.start, list.emergency.end], [a, b])
  const output = await f.request('emergency', { revision: list.revision })
  assert.ok(output.result.after < output.result.before)
  assert.deepEqual(f.surface.nodes, [output.result.seq])
})

test('parallel calls stay together and model receives only the selected range', async () => {
  const f = fixture()
  const first = f.assistant('outside first')
  const a = f.calls(['a', 'b'])
  const b = f.result('b', 'B'.repeat(12000))
  const c = f.result('a', 'A'.repeat(12000))
  const last = f.assistant('outside last')
  const list = await f.request('trajectory')
  assert.deepEqual(list.runs[0].steps.map(s => [s.start, s.end]), [[first, first], [a, c], [last, last]])
  for (const end of [a, b]) {
    await assert.rejects(f.request('partial', { revision: list.revision, start: a, end, method: 'local' }), { status: 400 })
  }
  const output = await f.request('partial', { revision: list.revision, start: a, end: c, method: 'model' }, async (_, transcript) => {
    assert.ok(transcript.includes('B'.repeat(100)))
    assert.ok(!transcript.includes('outside first') && !transcript.includes('outside last'))
    return { summary: f.text('short summary'), provider: 'test', model: 'test' }
  })
  assert.deepEqual(f.surface.nodes, [first, output.result.seq, last])
})

test('an error at the end of a turn remains eligible, but crossing turns is rejected', async () => {
  const f = fixture()
  const a = f.assistant('previous '.repeat(2000), 1)
  f.add('turn/start', { turn: 2 })
  const b = f.calls(['a'], 2)
  const c = f.result('a', 'Error: failed '.repeat(2000), 2)
  const active = await f.request('trajectory')
  assert.equal(active.busy, true)
  await assert.rejects(f.request('emergency', { revision: active.revision }), { status: 409 })
  f.add('turn/end', { turn: 2, reason: { kind: 'error' } })
  const list = await f.request('trajectory')
  assert.equal(list.busy, false)
  await assert.rejects(f.request('partial', { revision: list.revision, start: a, end: c, method: 'local' }), { status: 400 })
  const output = await f.request('partial', { revision: list.revision, start: b, end: c, method: 'local' })
  assert.deepEqual(f.surface.nodes, [a, output.result.seq])
})

test('unanswered calls and user messages break the selection, short steps cannot grow the context', async () => {
  const f = fixture()
  const first = f.assistant('ready')
  f.message('user', f.text('keep this'), 1)
  const last = f.assistant('done')
  f.calls(['a', 'b'])
  f.result('b', 'large '.repeat(500))
  const list = await f.request('trajectory')
  assert.deepEqual(list.runs.map(r => r.steps.map(s => s.start)), [[first], [last]])
  assert.equal(list.emergency, null)
  const body = { revision: list.revision, start: first, method: 'local' }
  await assert.rejects(f.request('partial', { ...body, end: last }), { status: 400 })
  await assert.rejects(f.request('partial', { ...body, end: first }), /摘要没有缩小/)
  assert.equal(f.surface.nodes.length, 5)
})

test('stale selections, larger summaries and model failures preserve the surface', async () => {
  const f = fixture()
  const a = f.assistant('large '.repeat(3000))
  const list = await f.request('trajectory')
  const body = { revision: list.revision, start: a, end: a, method: 'model' }
  await assert.rejects(f.request('partial', { ...body, revision: 'stale' }), { status: 409 })
  await assert.rejects(f.request('partial', body, async () => ({ summary: f.text('x'.repeat(30000)) })), { status: 400 })
  await assert.rejects(f.request('partial', body, async () => { throw new Error('offline') }), { status: 502 })
  await assert.rejects(f.request('partial', body, async () => {
    f.assistant('new message', 2)
    return { summary: f.text('short') }
  }), { status: 409 })
  assert.equal(f.events.filter(e => e.type === 'compaction/start').length, 0)
  assert.equal(f.surface.nodes[0], a)
})

test('trajectory uses tool overrides and excludes hidden branches', async () => {
  const f = fixture()
  const a = f.calls(['a', 'b'])
  const b = f.result('a', 'original A')
  const c = f.result('b', 'original B')
  const hidden = f.assistant('hidden branch', 2)
  f.state.hiddenRanges = [{ start: hidden, end: hidden }]
  f.state.toolEdits.set(b, { call_id: 'a', result_id: f.events[b].data.message.id, mode: 'edit', args: '{"edited":true}', text: 'edited result' })
  f.state.toolEdits.set(c, { call_id: 'b', result_id: f.events[c].data.message.id, mode: 'omit' })
  const list = await f.request('trajectory')
  assert.deepEqual(list.runs.flatMap(r => r.steps.map(s => [s.start, s.end])), [[a, c]])
  const preview = list.runs[0].steps[0].preview
  assert.match(preview, /edited result/)
  assert.ok(!preview.includes('original A') && !preview.includes('original B'))
})
