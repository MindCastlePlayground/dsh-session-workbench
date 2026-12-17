import assert from 'node:assert/strict'
import test from 'node:test'
import { trajectoryRequest } from '../src/compaction/trajectory.js'
import { compactionIssue, manualTarget } from '../src/compaction/diagnostics.js'
import { summaryRoute } from '../src/compaction/summary.js'

test('trajectory follows the current selection and its summary policy before the next turn', () => {
  const agent = {
    model: { current: () => ({ provider: 'picked', model: 'new' }) },
    session: { requestHeader: () => ({ config: { provider: 'previous', model: 'old' } }) },
  }
  const policy = { modelPolicies: [], maxTokens: 960 }
  assert.deepEqual(summaryRoute(policy, agent, true), { provider: 'picked', model: 'new', maxTokens: 960 })
  assert.equal(summaryRoute(policy, agent, false).model, 'old')
  policy.modelPolicies.push({ provider: 'picked', model: 'new', summarizationProvider: 'summary', summarizationModel: 'small', maxTokens: 512 })
  assert.deepEqual(summaryRoute(policy, agent, true), { provider: 'summary', model: 'small', maxTokens: 512 })
})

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

test('a local range preview is read-only and matches the stored checkpoint', async () => {
  const f = fixture()
  const start = f.calls(['a', 'b'])
  f.result('b', 'first result')
  const end = f.result('a', 'log '.repeat(5000))
  const tail = f.assistant('outside selection')
  const { revision } = await f.request('trajectory')
  const range = { revision, start, end }
  const before = structuredClone(f.events)
  const preview = await f.request('trajectory-preview', range)
  assert.equal(preview.count, 1)
  assert.ok(preview.before > preview.after)
  assert.doesNotMatch(preview.preview, /outside selection/)
  await assert.rejects(f.request('trajectory-preview', { ...range, end: end - 1 }), { status: 400 })
  assert.deepEqual(f.events, before)
  const { result } = await f.request('partial', { ...range, method: 'local' })
  assert.deepEqual([result.before, result.after], [preview.before, preview.after])
  assert.equal(f.events[result.seq - 1].data.summary[0].text, preview.preview)
  assert.deepEqual(f.surface.nodes, [result.seq, tail])
  await assert.rejects(f.request('trajectory-preview', range), { status: 409 })
})

test('a short step can be previewed even if the checkpoint would be larger', async () => {
  const f = fixture()
  const start = f.assistant('ok')
  const { revision } = await f.request('trajectory')
  const range = { revision, start, end: start }
  const plan = await f.request('trajectory-preview', range)
  assert.ok(plan.after >= plan.before)
  await assert.rejects(f.request('partial', { ...range, method: 'local' }), /没有缩小/)
  assert.deepEqual(f.surface.nodes, [start])
})

test('local excerpts reserve space for parallel results and diagnostics inside long lines', async () => {
  const f = fixture()
  const start = f.message('assistant', [
    { type: 'tool-call', id: 'a', name: 'build', arguments: JSON.stringify({ script: 'large input '.repeat(2000) }) },
    { type: 'tool-call', id: 'b', name: 'scan', arguments: '{}' },
  ], 1)
  f.result('b', 'scanning\n'.repeat(300) + '2 files found')
  const log = 'start ' + 'log '.repeat(900) + '错误: 配置解析失败 at src/cfg.ts:42 ' + 'log '.repeat(900) + 'end'
  const end = f.message('tool', f.text(log), 1, { toolCallId: 'a', isError: true })
  const { revision, emergency } = await f.request('trajectory')
  const { preview } = await f.request('trajectory-preview', { revision, start, end })
  assert.equal(preview, emergency.preview)
  assert.match(preview, /build 失败.*start[\s\S]*配置解析失败 at src\/cfg.ts:42[\s\S]*end/)
  assert.match(preview, /scan → scanning \[×300\]\n2 files found/)
  assert.ok(preview.length <= 490)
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

test('model overflow splits complete steps, then a single oversized result, without losing text', async () => {
  for (const action of ['emergency', 'partial']) {
    const f = fixture()
    const start = f.calls(['huge'])
    const raw = '开始' + '🍎'.repeat(5000) + '最后一行'
    f.result('huge', raw)
    const end = f.assistant('下一步'.repeat(700))
    const tail = f.assistant('outside')
    const { revision } = await f.request('trajectory')
    const accepted = []
    const { result } = await f.request(action, { method: 'model', revision, start, end, scope: 'range' }, async (_, transcript, signal, last) => {
      const rows = JSON.parse(transcript.slice(transcript.indexOf('\n') + 1))
      if (rows.length > 1 || rows[0].text.length > 6000) {
        throw Object.assign(new Error('input rejected'), { code: 'CONTEXT_WINDOW_EXCEEDED' })
      }
      accepted.push({ ...rows[0], last })
      return { summary: f.text('摘要' + accepted.length), provider: 'p', model: 'm', llmStreamCall: true,
        rawOutput: f.text('raw'), usage: { inputTokens: 100, outputTokens: 10 } }
    })
    assert.equal(result.parts, 3)
    assert.deepEqual(accepted.map(p => p.seq), [start, start, end])
    assert.deepEqual(accepted.map(p => p.last), [false, false, true])
    assert.ok(accepted.every(p => p.text.isWellFormed()))
    assert.equal(accepted[1].offset, accepted[0].text.length)
    assert.ok((accepted[0].text + accepted[1].text).endsWith(raw))
    assert.match(result.preview, /摘要1[\s\S]*摘要2[\s\S]*摘要3/)
    const checkpoint = f.events[result.seq - 1].data
    assert.equal(checkpoint.llmStreamCall, undefined)
    assert.equal(checkpoint.rawOutput, undefined)
    assert.deepEqual(checkpoint.usage, { inputTokens: 300, outputTokens: 30 })
    assert.deepEqual(f.surface.nodes, [result.seq, tail])
  }
})

test('a failed later part or persistent overflow never writes a partial model checkpoint', async () => {
  for (const persistent of [false, true]) {
    const f = fixture()
    const start = f.assistant('logs '.repeat(3000))
    const { revision } = await f.request('trajectory')
    let calls = 0
    await assert.rejects(f.request('emergency', { revision, method: 'model' }, async () => {
      calls++
      if (persistent || calls === 1) throw new Error('maximum context length exceeded')
      if (calls === 2) return { summary: f.text('first part'), provider: 'p', model: 'm' }
      throw new Error('network failure')
    }), /原文已保留/)
    assert.equal(calls, persistent ? 4 : 3)
    assert.deepEqual(f.surface.nodes, [start])
    assert.equal(f.events.length, 1)
  }
})

test('emergency can leave more material for native compression by reducing only the largest earlier step', async () => {
  const f = fixture()
  const first = f.assistant('keep '.repeat(600))
  const start = f.calls(['a', 'b'])
  f.result('b', 'small')
  const end = f.result('a', 'large '.repeat(4000))
  const last = f.calls(['c'])
  const tail = f.result('c', 'ok')
  const list = await f.request('trajectory')
  assert.equal(list.emergency.count, 2)
  assert.deepEqual([list.largest.start, list.largest.end], [start, end])
  const result = await f.request('emergency', { revision: list.revision, scope: 'largest' })
  assert.equal(result.result.count, 1)
  assert.deepEqual(f.surface.nodes, [first, result.result.seq, last, tail])
  assert.ok(result.nativeTarget.hasSteps)
  assert.equal(result.timeline.flatMap(row => row.calls).length, 3)
})

test('pruned results retain the original duration and expose original text only in detail', async () => {
  const f = fixture()
  const seq = f.calls(['a'])
  const started = f.add('tool/call', { callId: 'a', turn: 1, name: 'read' })
  const original = f.result('a', 'before pruning')
  const replacement = f.result('a', 'truncated')
  f.events[started].time = 100
  f.events[original].time = 152
  f.events[replacement].time = 40000
  f.events[replacement].surfaceOp = { op: 'replace', startSeq: original, endSeq: original }
  f.surface.nodes.splice(1, 1)
  const list = await f.request('trajectory')
  const calls = list.timeline.flatMap(row => row.calls)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].ms, 52)
  assert.equal(calls[0].resultSeq, replacement)
  assert.equal(calls[0].pruned, true)
  assert.ok(!JSON.stringify(list).includes('before pruning'))
  const detail = await f.request('trajectory-detail', { revision: list.revision, seq, index: 0 })
  assert.equal(detail.text, 'truncated')
  assert.equal(detail.original, 'before pruning')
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

test('timeline pairs parallel results by id and scopes reused ids to their assistant response', async () => {
  const f = fixture()
  const first = f.calls(['a', 'b'])
  const b = f.result('b', 'B result')
  const a = f.result('a', 'A result')
  const second = f.calls(['a'], 2)
  const reused = f.result('a', 'second A result', 2)
  const list = await f.request('trajectory')
  const row = list.timeline.find(item => item.seq === first)
  assert.equal(row.kind, 'assistant')
  assert.equal(row.selectable, true)
  assert.deepEqual(row.calls.map(call => [call.name, call.resultSeq, call.status]), [
    ['read', a, 'ok'], ['read', b, 'ok'],
  ])
  assert.deepEqual(await f.request('trajectory-detail', { revision: list.revision, seq: first, index: 0 }), {
    args: '{}', text: 'A result',
  })
  const secondRow = list.timeline.find(item => item.seq === second)
  assert.equal(secondRow.calls[0].resultSeq, reused)
  assert.deepEqual(await f.request('trajectory-detail', { revision: list.revision, seq: second, index: 0 }), {
    args: '{}', text: 'second A result',
  })
  f.assistant('new message', 3)
  await assert.rejects(f.request('trajectory-detail', { revision: list.revision, seq: first, index: 0 }), { status: 409 })
})

test('compressed and unfinished calls remain visible for inspection and cannot be selected', async () => {
  const f = fixture()
  const call = f.calls(['a'])
  f.result('a', 'large '.repeat(5000))
  const tail = f.assistant('tail')
  const initial = await f.request('trajectory')
  await f.request('partial', { revision: initial.revision, start: call, end: call + 1, method: 'local' })
  const unfinished = f.calls(['pending'], 2)
  const list = await f.request('trajectory')
  const old = list.timeline.find(item => item.seq === call)
  assert.ok(old)
  assert.equal(old.selectable, false)
  const detail = await f.request('trajectory-detail', { revision: list.revision, seq: call, index: 0 })
  assert.equal(detail.text, 'large '.repeat(5000))
  const pending = list.timeline.find(item => item.seq === unfinished)
  assert.equal(pending.selectable, false)
  assert.equal(pending.calls[0].status, 'pending')
  assert.equal(pending.calls[0].resultSeq, null)
  assert.ok(list.timeline.some(item => item.seq === tail))
})

test('timeline excludes hidden and omitted content and extracts nested results using source call id', async () => {
  const f = fixture()
  const seq = f.message('assistant', [
    { type: 'reasoning', text: 'private reasoning' },
    { type: 'tool-call', id: 'keep', name: 'read', arguments: '{"path":"file"}' },
    { type: 'tool-call', id: 'omit', name: 'write', arguments: '{"secret":"omitted args"}' },
  ], 1)
  const result = f.message('tool', [
    { type: 'tool-result', content: f.text('nested result') },
  ], 1, { source: { callId: 'keep' } })
  const omitted = f.result('omit', 'omitted output')
  const hidden = f.assistant('hidden secret', 2)
  f.state.hiddenRanges = [{ start: hidden, end: hidden }]
  f.state.toolEdits.set(omitted, { call_id: 'omit', result_id: f.events[omitted].data.message.id, mode: 'omit' })
  const list = await f.request('trajectory')
  const row = list.timeline.find(item => item.seq === seq)
  assert.equal(row.calls.length, 1)
  assert.equal(row.calls[0].resultSeq, result)
  assert.match(row.calls[0].preview, /nested result/)
  assert.deepEqual(await f.request('trajectory-detail', { revision: list.revision, seq, index: 0 }), {
    args: '{"path":"file"}', text: 'nested result',
  })
  const serialized = JSON.stringify(list)
  for (const secret of ['private reasoning', 'omitted args', 'omitted output', 'hidden secret']) {
    assert.ok(!serialized.includes(secret))
  }
  assert.ok(!list.timeline.some(item => item.seq === hidden))
})

test('user messages and checkpoints appear as read-only timeline boundaries', async () => {
  const f = fixture()
  const user = f.message('user', f.text('question'), 1, { source: { kind: 'user' } })
  const answer = f.assistant('answer '.repeat(5000))
  const initial = await f.request('trajectory')
  const compressed = await f.request('partial', {
    revision: initial.revision, start: answer, end: answer, method: 'local',
  })
  const list = await f.request('trajectory')
  const userRow = list.timeline.find(item => item.seq === user)
  const checkpoint = list.timeline.find(item => item.seq === compressed.result.seq)
  assert.equal(userRow.kind, 'user')
  assert.equal(userRow.selectable, false)
  assert.equal(checkpoint.kind, 'checkpoint')
  assert.equal(checkpoint.selectable, false)
})

test('native compaction diagnostics match the command and suppress unknown errors', () => {
  const end = (sourceCommandId, error) => ({ type: 'compaction/end', data: { sourceCommandId, error } })
  const events = [
    end('first', 'summary is not smaller than the shadowed content (120 estimated framed tokens >= 90)'),
    end('second', 'secret provider error'),
    end('third', 'maximum context length exceeded'),
    end('reload', 'Error: statement has been finalized (private detail)'),
  ]
  assert.match(compactionIssue(events, 'first'), /120.*90/)
  assert.equal(compactionIssue(events, 'second'), null)
  assert.equal(compactionIssue(events, 'missing'), null)
  assert.match(compactionIssue(events, 'third'), /窗口/)
  assert.match(compactionIssue(events, 'reload'), /已关闭的数据库语句/)
  assert.doesNotMatch(compactionIssue(events, 'reload'), /private detail/)
})

test('manual native target protects the system head and an incomplete parallel tail', () => {
  const f = fixture()
  const head = f.add('system/message', { message: { role: 'system', content: f.text('system') } })
  f.surface.nodes.push(head)
  const earlier = f.assistant('earlier')
  const call = f.calls(['a', 'b'])
  const result = f.result('b', 'B')
  f.result('a', 'A')
  const nodes = [head, earlier, call, result, result + 1].map(seq => ({ seq, tokens: 10 }))
  assert.deepEqual(manualTarget(f.events, { nodes }), { tokens: 10, hasSteps: true })
  f.assistant('tail')
  nodes.push({ seq: f.events.length - 1, tokens: 10 })
  assert.deepEqual(manualTarget(f.events, { nodes }), { tokens: 40, hasSteps: true })
})

test('emergency model summarizes the recommended scope with complete parallel results', async () => {
  for (const scope of ['range', 'largest']) {
    const f = fixture()
    f.assistant('outside first')
    f.message('user', f.text('boundary'), 1)
    f.assistant('earlier '.repeat(600))
    const start = f.calls(['a', 'b'])
    f.result('b', 'B-result '.repeat(4000))
    const end = f.result('a', 'A-result '.repeat(4000))
    const tail = f.calls(['c'])
    f.result('c', 'unselected tail')
    const list = await f.request('trajectory')
    const chosen = list.modelTargets[scope]
    const before = structuredClone(f.events)
    let input
    const output = await f.request('emergency', { revision: list.revision, scope, method: 'model' }, async (agent, transcript) => {
      assert.equal(agent, f.agent)
      input = transcript
      return { summary: f.text('真实摘要'), provider: 'provider-test', model: 'model-test', usage: { input: 42 }, maxTokens: 1000, rawOutput: '真实摘要', llmStreamCall: true }
    })
    assert.ok(input.includes('B-result '.repeat(4000).trimEnd()))
    assert.ok(input.includes('A-result '.repeat(4000).trimEnd()))
    assert.ok(!input.includes('unselected tail') && !input.includes('outside first'))
    assert.deepEqual([output.result.start, output.result.end], [chosen.start, chosen.end])
    assert.equal(output.result.mode, 'emergency')
    assert.equal(output.result.method, 'model')
    assert.equal(output.result.provider, 'provider-test')
    assert.equal(output.result.model, 'model-test')
    assert.equal(output.result.parts, 1)
    assert.ok(output.result.after < output.result.before)
    const checkpoint = f.events[before.length + 1].data
    assert.equal(checkpoint.provider, 'provider-test')
    assert.equal(checkpoint.model, 'model-test')
    assert.deepEqual(checkpoint.usage, { input: 42 })
    assert.equal(checkpoint.maxTokens, 1000)
    assert.equal(checkpoint.rawOutput, '真实摘要')
    assert.equal(checkpoint.llmStreamCall, true)
    assert.deepEqual(checkpoint.summary, f.text('真实摘要'))
    assert.match(f.events[before.length + 2].data.content[0].text, /紧急压缩/)
    assert.deepEqual(f.events.slice(0, before.length), before)
    assert.ok(f.surface.nodes.includes(tail))
    assert.ok(chosen.start <= start && chosen.end === end)
  }
})

test('emergency model errors and concurrent changes leave original surface intact', async () => {
  for (const summarize of [
    async () => { throw new Error('network failed') },
    async () => ({ summary: [], provider: 'p', model: 'm' }),
    async () => ({ summary: null, provider: 'p', model: 'm' }),
    async () => ({ summary: [{ type: 'text', text: '   ' }], provider: 'p', model: 'm' }),
    async () => ({ summary: [{ type: 'image', text: 'invalid' }], provider: 'p', model: 'm' }),
    async () => ({ summary: [{ type: 'text', text: 'x'.repeat(100000) }], provider: 'p', model: 'm' }),
  ]) {
    const f = fixture()
    f.calls(['a'])
    f.result('a', 'large '.repeat(3000))
    const list = await f.request('trajectory')
    const before = structuredClone(f.events)
    const nodes = f.surface.nodes.slice()
    await assert.rejects(f.request('emergency', { revision: list.revision, method: 'model' }, summarize))
    assert.deepEqual(f.events, before)
    assert.deepEqual(f.surface.nodes, nodes)
  }
  const f = fixture()
  f.calls(['a'])
  f.result('a', 'large '.repeat(3000))
  const list = await f.request('trajectory')
  await assert.rejects(f.request('emergency', { revision: list.revision, method: 'unknown' }), { status: 400 })
  await assert.rejects(f.request('emergency', { revision: list.revision, method: 'model' }, async () => {
    f.assistant('new activity')
    return { summary: f.text('summary'), provider: 'p', model: 'm' }
  }), { status: 409 })
  assert.ok(!f.events.some(event => event.type === 'compaction/summary'))
})
