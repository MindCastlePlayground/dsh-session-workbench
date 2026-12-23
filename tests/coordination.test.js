import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyCoordination } from '../src/coordination/index.js'

function session(id, cwd = 'C:/work', origin) {
  const events = []
  const header = { id, cwd, origin, createdAt: 1 }
  return { header, events, snapshotEvents: () => events, inheritedEventCount: 0 }
}

function agent(session, status = 'idle') {
  const inbox = { nextTurn: [], nextStep: [] }
  return { id: session.header.id, session, status, inbox, followup: message => inbox.nextTurn.push(message) }
}

function setup({ withEvents = false } = {}) {
  const caller = agent(session('caller'))
  const target = agent(session('target'))
  const cold = session('cold')
  const other = session('other', 'D:/work')
  const child = session('child', 'C:/work', 'subagent')
  const records = [caller.session, target.session, cold, other, child]
  const agents = new Map([caller, target].map(value => [value.id, value]))
  const tools = new Map()
  const archived = []
  const listeners = new Map()
  const ctx = {
    tools: { register: tool => tools.set(tool.name, tool) },
    agents: { get: id => agents.get(id) },
    sessions: { get: id => agents.get(id)?.session },
    sessionQuery: {
      filterSessions: async filters => records.filter(({ header }) =>
        filters.every(({ kind, values }) => values.includes(header[kind])))
        .map(({ header }) => ({ header })),
      readSession: async id => {
        const found = records.find(({ header }) => header.id === id)
        return { session: found.header, events: found.events, inheritedEventCount: found.inheritedEventCount }
      },
    },
    workspaceRegistry: { archivedSessionIds: archived },
    sessionController: { resolveAgent: async id => {
      if (id === cold.header.id && !agents.has(id)) agents.set(id, agent(cold))
      return { agent: agents.get(id) }
    } },
  }
  if (withEvents) {
    ctx.on = (name, fn) => {
      const list = listeners.get(name) ?? new Set()
      listeners.set(name, list)
      list.add(fn)
      return () => list.delete(fn)
    }
  }
  applyCoordination(ctx)
  const emit = (name, ...args) => {
    for (const fn of listeners.get(name) ?? []) fn(...args)
  }
  const run = (name, args, from = caller, signal = new AbortController().signal) =>
    tools.get(name === 'wait' ? 'workbench_session_wait' : 'workbench_peer').execute(name === 'wait' ? args : { action: name, ...args }, { agent: from, signal })
  return { run, emit, caller, target, cold, archived, tools, ctx, records, agents }
}

function text(text) {
  return { type: 'text', text }
}

test('lists independent workspace peers and rejects self, children and unrelated directories', async () => {
  const { run, tools } = setup()
  assert.deepEqual([...tools.keys()].sort(), ['workbench_peer', 'workbench_session_wait'])
  assert.deepEqual(tools.get('workbench_peer').parameters.properties.action.enum, ['list', 'send', 'side_create', 'history', 'status'])
  const wait = tools.get('workbench_session_wait')
  assert.equal(Object.hasOwn(wait.parameters.properties, 'action'), false)
  assert.equal(wait.timeoutMs, 125_000)
  assert.equal(wait.isConcurrencySafe(), true)
  assert.equal(tools.get('workbench_peer').isConcurrencySafe, undefined)
  await assert.rejects(run('history', { session_id: 'target', limit: 21 }), { code: 'INVALID_ARGS' })
  await assert.rejects(run('list', { message: 'unexpected' }), { code: 'INVALID_ARGS' })
  const result = await run('list', { limit: 1 })
  assert.equal(result.self_session_id, 'caller')
  assert.deepEqual(result.sessions.map(item => item.session_id), ['target'])
  assert.deepEqual((await run('list', { offset: result.next_offset })).sessions.map(item => item.session_id), ['cold'])
  for (const session_id of ['caller', 'other', 'child']) {
    await assert.rejects(run('status', { session_id }), { code: 'SESSION_NOT_AVAILABLE' })
  }
  await assert.rejects(run('list', {}, agent(session('unknown', ''))), { code: 'SESSION_SCOPE' })
})

test('resumes a cold recipient, queues an attributed message, and rejects archived delivery', async () => {
  const { run, target, archived } = setup()
  const receipt = await run('send', { session_id: 'target', message: 'hello' })
  const [message] = target.inbox.nextTurn
  assert.deepEqual(receipt, { session_id: 'target', message_id: message.id, state: 'queued' })
  assert.equal(message.source.senderSessionId, 'caller')
  assert.equal(message.content.at(-1).text, 'hello')
  assert.equal((await run('status', { session_id: 'cold' })).state, 'inactive')
  await run('send', { session_id: 'cold', message: 'wake up' })
  assert.equal((await run('status', { session_id: 'cold' })).pending_messages, 1)
  archived.push('target')
  await assert.rejects(run('send', { session_id: 'target', message: 'blocked' }), { code: 'SESSION_ARCHIVED' })
  assert.equal((await run('status', { session_id: 'target' })).state, 'archived')
  assert.equal(target.inbox.nextTurn.length, 1)
})

test('creates an official side conversation, selects only its model and relays its first message', async () => {
  const { run, ctx, records, agents, caller } = setup()
  const selections = []
  const forks = []
  const side = session('side', 'C:/work', 'side')
  side.header.parentSession = caller.id
  const sideAgent = agent(side)
  sideAgent.model = { select: selection => selections.push(selection) }
  const services = {
    sidechat: { fork: async request => {
      forks.push(request)
      records.push(side)
      agents.set('side', sideAgent)
      return { sessionId: 'side' }
    } },
    llm: {
      isModelInCatalog: async (provider, model) => provider === 'p' && model === 'm',
      resolveCallConfig: async selection => selection,
    },
  }
  ctx.get = name => services[name]
  const result = await run('side_create', { title_prefix: 'Review', provider: 'p', model: 'm', message: 'inspect' })
  assert.deepEqual(forks, [{ sessionId: caller.id, titlePrefix: 'Review' }])
  assert.deepEqual(selections, [{ provider: 'p', model: 'm' }])
  assert.equal(result.origin, 'side')
  assert.equal(result.parent_session_id, caller.id)
  assert.equal(result.message_id, sideAgent.inbox.nextTurn[0].id)
  assert.equal(sideAgent.inbox.nextTurn[0].source.senderSessionId, caller.id)
  assert.equal((await run('status', { session_id: 'side' })).parent_session_id, caller.id)
  assert.deepEqual((await run('list', { parent_session_id: caller.id })).sessions.map(s => s.session_id), ['side'])
  const sideList = await run('list', {}, sideAgent)
  assert.equal(sideList.self_origin, 'side')
  assert.equal(sideList.self_parent_session_id, caller.id)
  assert.equal((await run('send', { session_id: caller.id, message: 'reply' }, sideAgent)).state, 'queued')
  assert.equal((await run('wait', { session_id: caller.id, timeout_ms: 1 }, sideAgent)).outcome, 'idle')
  await assert.rejects(run('side_create', {}, sideAgent), { code: 'SESSION_SCOPE' })
})

test('empty side conversations remain discoverable; invalid requests do not fork', async () => {
  const { run, ctx, records, caller } = setup()
  await assert.rejects(run('side_create', {}), { code: 'SIDECHAT_UNAVAILABLE' })
  let count = 0
  const side = session('empty-side', 'C:/work', 'side')
  side.header.parentSession = caller.id
  const services = {
    sidechat: { fork: async () => { count++; records.push(side); return { sessionId: side.header.id } } },
    llm: { isModelInCatalog: async () => false, resolveCallConfig: async () => {} },
  }
  ctx.get = name => services[name]
  await assert.rejects(run('side_create', { provider: 'p' }), { code: 'INVALID_ARGS' })
  await assert.rejects(run('side_create', { provider: 'p', model: 'missing' }), { code: 'MODEL_UNAVAILABLE' })
  await assert.rejects(run('side_create', {}, agent(session('child', 'C:/work', 'subagent'))), { code: 'SESSION_SCOPE' })
  assert.equal(count, 0)
  assert.deepEqual(await run('side_create', {}), { session_id: 'empty-side', origin: 'side', parent_session_id: caller.id })
  const listed = await run('list', { parent_session_id: caller.id })
  assert.equal(listed.sessions[0].origin, 'side')
  await assert.rejects(run('list', { parent_session_id: 'empty-side' }), { code: 'SESSION_SCOPE' })
})

test('pages public text while skipping inherited, runtime context, reasoning and tool records', async () => {
  const { run, cold } = setup()
  cold.inheritedEventCount = 1
  cold.events.push(
    { type: 'user/message', seq: 0, data: { source: { kind: 'user' }, content: [text('parent')] } },
    { type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [text('question')] } },
    { type: 'user/message', seq: 2, data: { source: { kind: 'runtime-context' }, content: [text('private')] } },
    { type: 'assistant/message', seq: 3, data: { message: { content: [{ type: 'thinking', text: 'private' }, text('answer')] } } },
    { type: 'tool/result', seq: 4, data: { content: [text('private')] } },
  )
  const first = await run('history', { session_id: 'cold', limit: 1 })
  assert.deepEqual(first.messages, [{ seq: 3, role: 'assistant', text: 'answer' }])
  assert.equal(first.next_before_seq, 3)
  const second = await run('history', { session_id: 'cold', before_seq: first.next_before_seq })
  assert.deepEqual(second.messages, [{ seq: 1, role: 'user', text: 'question' }])
  assert.equal(second.next_before_seq, null)
})

test('a receipt waits for the turn that admitted its message and preserves its outcome', async () => {
  const { run, caller, target } = setup()
  const session_id = 'target'
  const { message_id } = await run('send', { session_id, message: 'please review' })
  const args = { session_id, message_id, timeout_ms: 1 }
  const { events } = target.session
  const add = (type, data) => events.push({ type, data, seq: events.length })
  add('turn/start', { turn: 1 })
  add('turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.equal((await run('wait', args)).outcome, 'timeout')
  target.status = 'running'
  add('turn/start', { turn: 2 })
  add('user/message', target.inbox.nextTurn.shift())
  assert.equal((await run('wait', args)).outcome, 'timeout')
  add('turn/end', { turn: 2, reason: { kind: 'aborted' } })
  assert.deepEqual(await run('wait', args), {
    session_id, message_id, outcome: 'settled', message_seq: 3,
    turn: 2, turn_end_seq: 4, turn_outcome: 'aborted',
  })
  caller.status = 'idle'
  assert.equal((await run('wait', { ...args, session_id: 'caller' }, target)).outcome, 'unconfirmed')
})

test('cancels a wait and releases the dependency when the caller aborts', async () => {
  const { run, caller, target } = setup()
  caller.status = target.status = 'running'
  const control = new AbortController()
  const waiting = run('wait', { session_id: 'target' }, caller, control.signal)
  await new Promise(resolve => setImmediate(resolve))
  await assert.rejects(run('wait', { session_id: 'caller' }, target), { code: 'SESSION_WAIT_CYCLE' })
  control.abort()
  await assert.rejects(waiting, { name: 'AbortError' })
  caller.status = 'idle'
  assert.equal((await run('wait', { session_id: 'caller' }, target)).outcome, 'idle')
})

test('wakes immediately on turn/end while ignoring high-frequency delta events', async () => {
  const { run, emit, target } = setup({ withEvents: true })
  const { message_id } = await run('send', { session_id: 'target', message: 'ping' })
  target.status = 'running'
  let snapshots = 0
  const baseSnapshot = target.session.snapshotEvents
  target.session.snapshotEvents = () => {
    snapshots++
    return baseSnapshot()
  }

  const started = performance.now()
  const waiting = run('wait', { session_id: 'target', message_id, timeout_ms: 5000 })
  await new Promise(resolve => setTimeout(resolve, 10))

  // Streaming deltas must not trigger repeated wakeups/snapshots.
  for (let i = 0; i < 25; i++) emit('session/event', target.session, { type: 'assistant/delta', data: { delta: 'x' } })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(snapshots, 1)

  const events = target.session.events
  events.push({ type: 'turn/start', seq: 0, data: { turn: 1 } })
  events.push({ type: 'user/message', seq: 1, data: target.inbox.nextTurn.shift() })
  events.push({ type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'completed' } } })
  target.status = 'idle'
  emit('session/event', target.session, events.at(-1))

  const result = await waiting
  const elapsed = performance.now() - started
  assert.equal(result.outcome, 'settled')
  assert.equal(result.turn_outcome, 'completed')
  assert.equal(snapshots, 2)
  assert.ok(elapsed < 150, `expected fast event wakeup, got ${elapsed}ms`)
})

test('wakes on agent.whenIdle without spinning if whenIdle resolves early', async () => {
  const { run, target } = setup()
  target.status = 'running'
  let resolveIdle
  let whenIdleCalls = 0
  target.whenIdle = () => {
    whenIdleCalls++
    return new Promise(resolve => { resolveIdle = resolve })
  }

  const started = performance.now()
  const waiting = run('wait', { session_id: 'target', timeout_ms: 5000 })
  await new Promise(resolve => setTimeout(resolve, 15))
  target.status = 'idle'
  resolveIdle()

  const result = await waiting
  const elapsed = performance.now() - started
  assert.equal(result.outcome, 'idle')
  assert.equal(whenIdleCalls, 1)
  assert.ok(elapsed < 150, `expected fast whenIdle wakeup, got ${elapsed}ms`)

  // Guard against tight spin if a mock returns an already-resolved whenIdle() while still running.
  target.status = 'running'
  whenIdleCalls = 0
  target.whenIdle = () => {
    whenIdleCalls++
    return Promise.resolve()
  }
  const timedOut = await run('wait', { session_id: 'target', timeout_ms: 40 })
  assert.equal(timedOut.outcome, 'timeout')
  assert.equal(whenIdleCalls, 1)
})
