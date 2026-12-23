import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import { preferences, installEngine, applyCompaction } from '../src/compaction/host.js'
import { registerRecall } from '../src/compaction/recall.js'
import { merge, sentences, collect, extract } from '../src/compaction/anchors.js'

const text = (value) => ({ type: 'text', text: value })
const user = (id, value) => ({ id, role: 'user', source: { kind: 'user' }, content: [text(value)] })
const active = { algorithm: 'anchored', recall: true }
const native = { algorithm: 'native', recall: false }

test('choice belongs to the selected session and the next generation, including after restart', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dswb-compact-'))
  const path = join(root, 'settings.sqlite')
  let db = preferences(path)
  t.after(() => {
    db.close()
    rmSync(root, { recursive: true, force: true })
  })
  const a = { id: 'a', createdAt: 1 },
    b = { id: 'b', createdAt: 2 }
  assert.deepEqual(db.get(a), native)
  db.set(a, active, 10)
  assert.deepEqual(db.get(a), active)
  assert.deepEqual(db.get(b), native)
  assert.deepEqual(db.get({ id: 'c', createdAt: 12 }), active)
  db.set(b, native, 20)
  db.close()
  db = preferences(path)
  assert.deepEqual(db.get(a), active)
  assert.deepEqual(db.get({ id: 'c', createdAt: 12 }), active)
  assert.deepEqual(db.get({ id: 'd', createdAt: 25 }), native)
  assert.deepEqual(db.get({ ...a, origin: 'subagent' }), native)
  assert.throws(() => db.set(a, { algorithm: 'unknown', recall: false }))
})

test('native and optimized compaction share a preset without sharing policy changes', async () => {
  const cfg = { thresholdRatio: 0.8, headroomTokens: 65536, maxTokens: 65536, modelPolicies: [] }
  const engine = {
    config: cfg,
    summarize() {
      return 'native'
    },
    async compactPressure() {
      await Promise.resolve()
      return this.config
    },
  }
  const original = engine.summarize
  const restore = installEngine(engine, (header) => header)
  const a = { session: { header: native } },
    b = { session: { header: { algorithm: 'extract', recall: false } } }
  const [basic, tuned] = await Promise.all([engine.compactPressure(a), engine.compactPressure(b)])
  assert.equal(basic, cfg)
  assert.equal(tuned.headroomTokens, 2048)
  assert.equal(tuned.maxTokens, 1024)
  assert.equal(engine.summarize({}, a), 'native')
  const result = await engine.summarize({ messages: [user(1, '只改 A。')] }, b)
  assert.equal(result.provider, 'local')
  assert.match(result.summary[0].text, /只改 A/)
  assert.doesNotMatch(JSON.stringify(result.summary), /workbench_recall/)
  restore()
  assert.equal(engine.summarize, original)
})

// Cordis wraps each service lookup and each method read independently.
function serviceProxy(engine) {
  return new Proxy(engine, {
    get(target, key, receiver) {
      if (key === Symbol.for('cordis.original')) return target
      const value = Reflect.get(target, key, receiver)
      return typeof value === 'function' ? new Proxy(value, {}) : value
    },
  })
}

test('preset lookups and late callbacks cannot keep a closed SQLite store on the engine', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dswb-preset-'))
  const previous = process.env.DSH_SESSIONS_MANAGER_STAR_DIR
  process.env.DSH_SESSIONS_MANAGER_STAR_DIR = dir
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_SESSIONS_MANAGER_STAR_DIR
    else process.env.DSH_SESSIONS_MANAGER_STAR_DIR = previous
    rmSync(dir, { recursive: true, force: true })
  })
  const agent = { session: { header: { id: 'reload' } } }
  class Engine {
    config = { modelPolicies: [], maxTokens: 4096 }
    summarize(input) { return input }
    compactPressure() { return this.config.maxTokens }
  }
  const engine = new Engine()
  const events = new Map()
  const routes = new Map()
  const cleanup = []
  const ctx = {
    agents: { list: () => [agent], get: () => agent },
    get: name => name === 'agentPresets' ? { serviceFor: () => serviceProxy(engine) } : undefined,
    effect: setup => cleanup.push(setup()),
    on: (name, fn) => events.set(name, fn),
    webServer: { register: route => { routes.set(route.path, route.handler); return () => {} } },
    tools: { include() {} },
    inject() {},
  }
  const projection = {}
  applyCompaction(ctx, projection)
  // Beta is off by default: engine must remain untouched and projection.tools unset.
  assert.equal(engine.summarize, Engine.prototype.summarize)
  assert.equal(engine.compactPressure, Engine.prototype.compactPressure)
  assert.equal(projection.tools, undefined)
  // Enable Beta via HTTP endpoint and verify engine patching + teardown safety.
  const enableReq = Readable.from([JSON.stringify({ enabled: true })])
  enableReq.method = 'POST'
  enableReq.headers = { 'content-type': 'application/json' }
  const enableRes = { writeHead(status) { this.status = status }, end(body) { this.body = JSON.parse(body) } }
  await routes.get('/dswb-compaction/beta')(enableReq, enableRes)
  assert.equal(enableRes.status, 200)
  assert.equal(enableRes.body.enabled, true)
  const cachedSummary = engine.summarize
  const cachedPressure = engine.compactPressure
  assert.notEqual(cachedSummary, Engine.prototype.summarize)
  for (let i = 0; i < 10; i++) {
    events.get('agent/created')({ agent })
    events.get('agent-preset/selected')('reload')
  }
  assert.equal(engine.summarize, cachedSummary)
  assert.equal(engine.compactPressure, cachedPressure)
  for (const dispose of cleanup.reverse()) dispose()
  events.get('agent/created')({ agent })
  assert.equal(projection.tools, undefined)
  assert.equal(engine.summarize, Engine.prototype.summarize)
  assert.equal(engine.compactPressure, Engine.prototype.compactPressure)
  assert.equal(cachedSummary.call(engine, 'native', agent), 'native')
  assert.equal(cachedPressure.call(engine, agent), 4096)
})

test('extended compaction beta defaults to off even after upgrading an existing sqlite store and gates all extended features', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dswb-beta-upgrade-'))
  const cleanup = []
  const previous = process.env.DSH_SESSIONS_MANAGER_STAR_DIR
  process.env.DSH_SESSIONS_MANAGER_STAR_DIR = dir
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_SESSIONS_MANAGER_STAR_DIR
    else process.env.DSH_SESSIONS_MANAGER_STAR_DIR = previous
    // Windows keeps compaction.sqlite locked until the host disposes the store.
    for (const dispose of cleanup.reverse()) dispose()
    rmSync(dir, { recursive: true, force: true })
  })
  // Simulate pre-upgrade data: non-native algorithm, recall enabled, and a pinned message.
  const legacy = preferences(join(dir, 'compaction.sqlite'))
  legacy.set({ id: 's1', createdAt: 1 }, active, 10)
  legacy.pins.add('s1', 1, { seq: 1, role: 'user', text: '旧版固定内容' })
  assert.equal(legacy.getBeta(), false)
  legacy.close()

  const session = {
    id: 's1',
    header: { id: 's1', createdAt: 1, origin: 'main' },
    snapshotEvents: () => [],
  }
  const agent = { session }
  class Engine {
    config = { modelPolicies: [], maxTokens: 4096 }
    summarize(input) { return input }
    compactPressure() { return this.config.maxTokens }
  }
  const engine = new Engine()
  const routes = new Map()
  const prompts = []
  let recallSource
  let syncCalls = 0
  const ctx = {
    agents: { list: () => [agent], get: sid => (sid === 's1' ? agent : undefined) },
    sessions: { get: sid => (sid === 's1' ? session : undefined) },
    get: name => (name === 'agentPresets' ? { serviceFor: () => serviceProxy(engine) } : undefined),
    effect: setup => cleanup.push(setup()),
    on() {},
    webServer: { register: route => { routes.set(route.path, route.handler); return () => {} } },
    tools: { include(registry) { recallSource = registry } },
    inject(deps, fn) {
      if (deps.includes('systemPrompt')) {
        fn({ effect: ctx.effect, systemPrompt: { context: provider => prompts.push(provider) } })
      }
    },
    logger: { warn() {} },
  }
  const projection = { sync: () => { syncCalls++ } }
  applyCompaction(ctx, projection)

  async function callRoute(path, method = 'GET', body = undefined) {
    const req = Readable.from(body === undefined ? [] : [JSON.stringify(body)])
    req.method = method
    req.url = path
    req.headers = body === undefined ? {} : { 'content-type': 'application/json' }
    const res = { writeHead(status) { this.status = status }, end(raw) { this.body = JSON.parse(raw) } }
    const key = path.split('?')[0]
    await routes.get(key)(req, res)
    return res
  }

  // 1. After upgrade, beta is still off by default.
  assert.equal((await callRoute('/dswb-compaction/beta')).body.enabled, false)
  assert.equal(engine.summarize, Engine.prototype.summarize)
  assert.equal(projection.tools, undefined)
  assert.deepEqual(recallSource.getAll(agent), [])
  assert.equal(prompts[0].text({ session }), '')
  // GET /dswb-compaction reports native + beta:false; POST is rejected with 409.
  const getOff = await callRoute('/dswb-compaction?sessionId=s1')
  assert.equal(getOff.status, 200)
  assert.deepEqual(getOff.body, { algorithm: 'native', recall: false, beta: false })
  assert.equal((await callRoute('/dswb-compaction?sessionId=s1', 'POST', active)).status, 409)
  // /dswb-context blocks extended actions, but keeps native compaction-issue diagnostics working.
  assert.equal((await callRoute('/dswb-context', 'POST', { sessionId: 's1', action: 'pins' })).status, 409)
  assert.equal((await callRoute('/dswb-context', 'POST', { sessionId: 's1', action: 'compaction-issue', commandId: 'cmd-1' })).status, 200)

  // 2. Enabling beta restores engine hooks, recall, pins, tools, and extended endpoints.
  const onRes = await callRoute('/dswb-compaction/beta', 'POST', { enabled: true })
  assert.equal(onRes.status, 200)
  assert.equal(onRes.body.enabled, true)
  assert.notEqual(engine.summarize, Engine.prototype.summarize)
  assert.ok(projection.tools)
  assert.equal(recallSource.getAll(agent).length, 1)
  assert.match(prompts[0].text({ session }), /旧版固定内容/)
  assert.deepEqual((await callRoute('/dswb-compaction?sessionId=s1')).body, { ...active, beta: true })
  assert.equal((await callRoute('/dswb-context', 'POST', { sessionId: 's1', action: 'pins' })).status, 200)
  assert.ok(syncCalls >= 1)

  // 3. Disabling beta immediately unpatches the engine and disables all extended features.
  const offRes = await callRoute('/dswb-compaction/beta', 'POST', { enabled: false })
  assert.equal(offRes.status, 200)
  assert.equal(offRes.body.enabled, false)
  assert.equal(engine.summarize, Engine.prototype.summarize)
  assert.equal(engine.compactPressure, Engine.prototype.compactPressure)
  assert.equal(projection.tools, undefined)
  assert.deepEqual(recallSource.getAll(agent), [])
  assert.equal(prompts[0].text({ session }), '')
})

test('overlapping module reloads use only the current policy and leave later third-party hooks intact', async () => {
  const agent = { session: { header: { id: 'overlap' } } }
  const engine = {
    config: { modelPolicies: [], maxTokens: 4096 },
    summarize(input) { return input },
    compactPressure() { return this.config.maxTokens },
  }
  const original = Object.getOwnPropertyDescriptor(engine, 'compactPressure')
  const first = preferences(':memory:')
  first.set(agent.session.header, active)
  const off = installEngine(serviceProxy(engine), first.get)
  assert.equal(engine.compactPressure(agent), 1024)
  const reloaded = await import('../src/compaction/host.js?reload')
  const next = reloaded.installEngine(serviceProxy(engine), () => native)
  assert.equal(engine.compactPressure(agent), 4096)
  off()
  first.close()
  off()
  assert.equal(engine.summarize('native', agent), 'native')
  const captured = engine.summarize
  const external = function (...args) { return captured.apply(this, args) }
  engine.summarize = external
  next()
  assert.equal(engine.summarize, external)
  assert.equal(engine.summarize('external', agent), 'external')
  assert.deepEqual(Object.getOwnPropertyDescriptor(engine, 'compactPressure'), original)
})

test('corrections affect only referenced sentences, even after checkpoint replay', () => {
  const a = user(1, '只改 A。不要发布。'),
    b = user(2, '改成 B。')
  const users = new Map(sentences(1, a.content[0].text).map((s) => [s.id, s]))
  const raw = merge('{"add":["1.0","1.1"],"drop":[]}\n进度', { users, pins: new Map() }, 1000)
  const prior = {
    id: 3,
    role: 'user',
    source: { kind: 'compact-checkpoint' },
    content: [text('summary'), ...raw.map(text)],
  }
  const session = {
    surface: { nodes: [3, 2] },
    eventAt: (seq) => ({ type: 'user/message', data: [null, a, b, prior][seq] }),
    deriveEventMessage: (e) => e.data,
  }
  const sources = collect(session, [prior, b])
  const next = merge('{"add":["2.0"],"drop":[["1.0","2.0"]]}\n继续', sources, 1000).join('')
  assert.match(next, /不要发布。/)
  assert.match(next, /改成 B。/)
  assert.doesNotMatch(next, /只改 A/)
  assert.throws(() => merge('{"add":["9.0"],"drop":[]}\n继续', sources, 1000), /Unknown/)
  assert.throws(() => merge('{"add":[],"drop":[["1.1","9.0"]]}\n继续', sources, 1000), /later/)
  assert.throws(() => extract([a, b], 5), /超出预算/)
})

test('DSH 0.3 includes recall only in enabled agent scopes and reflects changes immediately', async () => {
  let source
  const enabled = new Set(['a'])
  registerRecall({ tools: { include(registry) { source = registry } } }, header => ({ recall: enabled.has(header.id) }))
  const a = { session: { header: { id: 'a' } } }
  const b = { session: { header: { id: 'b' } } }
  const tool = source.get('workbench_recall')
  assert.equal(tool.name, 'workbench_recall')
  assert.deepEqual(source.getAll(), [tool])
  assert.deepEqual(source.getAll(a), [tool])
  assert.equal(source.get(tool.name, a), tool)
  assert.equal(source.get('other', a), undefined)
  assert.deepEqual(source.getAll({}), [])
  assert.equal(source.get(tool.name, b), undefined)
  enabled.delete('a')
  enabled.add('b')
  assert.deepEqual(source.getAll(a), [])
  assert.deepEqual(source.getAll(b), [tool])
  await assert.rejects(tool.execute({ seq: 0 }, { agent: a, signal: new AbortController().signal }), /未启用/)
})

test('recall activation, scope, hidden blocks, nested compaction, paged tool evidence and revocation', async () => {
  let tool,
    options,
    enabled = true
  registerRecall(
    {
      tools: {
        register(t, o) {
          tool = t
          options = o
        },
      },
    },
    () => ({ recall: enabled }),
  )
  const events = [
    { seq: 0, type: 'user/message', data: user(0, 'unrelated') },
    {
      seq: 1,
      type: 'assistant/message',
      data: { message: { content: [{ type: 'reasoning', text: 'secret' }, text('answer')] } },
    },
    {
      seq: 2,
      type: 'tool/result',
      surfaceOp: 'append',
      data: { message: { content: [text('data: sample code')] } },
    },
    { seq: 3, type: 'tool/result', sourceEventSeqs: [2], data: { message: { content: [text('pruned')] } } },
    {
      seq: 4,
      type: 'user/message',
      sourceEventSeqs: [3, 1],
      data: { source: { kind: 'compact-checkpoint' }, content: [text('summary')] },
    },
  ]
  const session = {
    header: { id: 's' },
    surface: { nodes: [4] },
    snapshotEvents: () => events,
    eventAt: (i) => events[i],
  }
  const runtime = { agent: { session }, signal: new AbortController().signal }
  const run = (args) => tool.execute(args, runtime)
  assert.equal(options.when(runtime), true)
  assert.equal((await run({ query: 'SAMPLE' })).hits[0].seq, 2)
  assert.equal((await run({ seq: 2, offset: 6, limit: 6 })).text, 'sample')
  for (const query of ['unrelated', 'secret', 'pruned', 'summary'])
    assert.deepEqual((await run({ query })).hits, [])
  await assert.rejects(run({ seq: 1, query: 'answer' }))
  enabled = false
  assert.equal(options.when(runtime), false)
  await assert.rejects(run({ seq: 2 }), /未启用/)
})
