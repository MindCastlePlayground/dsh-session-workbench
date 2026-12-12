import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

import { register } from '../src/tools.js'
import { registerTimestampsProjection } from '../src/workspace-status/timestamps-projection.js'
import {
  getBridgeSearchState,
  pollBridgeIndexActivity,
  setBridgeIndexActive,
  setBridgePoller,
  setBridgeSearchMounts,
  subscribeBridgeSearchState,
} from '../src/workspace-status/search-bridge.js'
import { resolveWorkspaceChainForSession } from '../src/manager/client/logic.js'
import { createAutoArchiveStore } from '../src/manager/auto-archive.js'
import { createSavedFilters } from '../src/manager/saved-filters.js'
import { applyCoordination } from '../src/coordination/index.js'
import { createDiskIndex } from '../src/search/disk-index.js'
import { apply as applySearch } from '../src/search/host.js'

test('src/tools.js register() returns disposer and attaches cleanup via ctx.effect', () => {
  let disposed = false
  let effectCleanup = null
  const registered = new Map()
  const ctx = {
    tools: {
      register(def) {
        registered.set(def.name, def)
        return () => {
          disposed = true
          registered.delete(def.name)
        }
      },
    },
    effect(fn) {
      effectCleanup = fn()
    },
  }
  const dispose = register(ctx, 'demo_tool', 'demo', { flag: { type: 'boolean' }, n: { anyOf: [{ type: 'null' }, { type: 'integer', minimum: 1 }] } }, [], () => ({ ok: true }))
  assert.equal(typeof dispose, 'function')
  assert.equal(typeof effectCleanup, 'function')
  assert.equal(registered.has('workbench_demo_tool'), true)

  effectCleanup()
  assert.equal(disposed, true)
  assert.equal(registered.has('workbench_demo_tool'), false)
})

test('registerTimestampsProjection returns a sync disposer and cleans up async/sync handles', async () => {
  // 1. Async handle disposed after resolution
  let disposedAsync = false
  let injectCleanup = null
  const ctxAsync = {
    inject(_deps, cb) {
      injectCleanup = cb({
        sessionProjections: {
          register: () => Promise.resolve({ dispose: () => { disposedAsync = true } }),
        },
      })
    },
  }
  registerTimestampsProjection(ctxAsync)
  assert.equal(typeof injectCleanup, 'function')
  await Promise.resolve()
  injectCleanup()
  assert.equal(disposedAsync, true)

  // 2. Async handle disposed BEFORE resolution still cleans up once resolved
  let disposedEarly = false
  let resolveHandle
  let earlyCleanup = null
  const ctxEarly = {
    inject(_deps, cb) {
      earlyCleanup = cb({
        sessionProjections: {
          register: () => new Promise((resolve) => { resolveHandle = resolve }),
        },
      })
    },
  }
  registerTimestampsProjection(ctxEarly)
  earlyCleanup()
  resolveHandle(() => { disposedEarly = true })
  await Promise.resolve()
  assert.equal(disposedEarly, true)
})

test('search-bridge tracks active flag, search mounts, subscribers, and poller lifecycle', async () => {
  const snapshots = []
  const unsub = subscribeBridgeSearchState((snap) => snapshots.push(snap))
  try {
    setBridgeIndexActive(true)
    setBridgeSearchMounts(2)
    assert.equal(snapshots.at(-1).active, true)
    assert.equal(snapshots.at(-1).searchMounts, 2)

    const poller = (sig) => Promise.resolve({ active: true, aborted: sig?.aborted ?? false })
    setBridgePoller(poller)
    const res = await pollBridgeIndexActivity(new AbortController().signal)
    assert.deepEqual(res, { active: true, aborted: false })

    setBridgePoller(null)
    assert.equal(pollBridgeIndexActivity(), undefined)
    assert.deepEqual(getBridgeSearchState(), { active: true, searchMounts: 2 })
  } finally {
    unsub()
    setBridgeIndexActive(false)
    setBridgeSearchMounts(0)
  }
})

test('resolveWorkspaceChainForSession matches Windows drive-root workspace as ancestor', () => {
  const workspaces = [
    { workspaceId: 'ws-root', path: 'C:\\', sessionIds: [] },
    { workspaceId: 'ws-proj', path: 'C:\\proj\\app', sessionIds: ['s1'] },
  ]
  const chain = resolveWorkspaceChainForSession(workspaces, 's1')
  assert.equal(chain.found, true)
  assert.equal(chain.groupKey, 'ws-proj')
  assert.deepEqual(chain.ancestorKeys, ['ws-root', 'ws-proj'])
})

test('auto-archive and saved-filters support options.indexPath in nested dirs without options.dir', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-indexpath-'))
  try {
    const aaPath = join(root, 'nested-a', 'deep', 'auto-archive.json')
    const aaStore = createAutoArchiveStore({ indexPath: aaPath })
    await aaStore.update({ inactiveDays: 30, skipStarred: false })
    const aaRead = await aaStore.read()
    assert.equal(aaRead.settings.inactiveDays, 30)
    assert.equal(aaRead.settings.skipStarred, false)

    const sfPath = join(root, 'nested-b', 'deep', 'saved-filters.json')
    const sfStore = createSavedFilters({ indexPath: sfPath })
    const saved = await sfStore.save('My Filter', { starred: true })
    assert.ok(saved.id.startsWith('f_'))
    const list = await sfStore.list()
    assert.equal(list.length, 1)
    assert.equal(list[0].name, 'My Filter')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('coordination session_wait guards against TOCTOU when target settles during observe()', async () => {
  const tools = new Map()
  let agentStatus = 'running'
  let events = [
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', data: { id: 'msg-1', source: { kind: 'agent-message', senderSessionId: 'caller-1' }, content: 'hi' } },
  ]
  let readCalls = 0
  const targetAgent = {
    get status() { return agentStatus },
    inbox: { nextTurn: [], steering: [] },
    session: {
      header: { id: 'peer-1', cwd: '/proj', origin: 'user' },
      snapshotEvents: () => events,
    },
  }
  const ctx = {
    tools: { register(def) { tools.set(def.name, def); return () => tools.delete(def.name) } },
    sessions: {
      get: (id) => (id === 'peer-1' ? null : undefined), // force cold readSession path so observe() awaits
      list: () => [],
    },
    agents: { get: (id) => (id === 'peer-1' ? targetAgent : undefined) },
    sessionQuery: {
      listSessions: async () => [{ id: 'peer-1', header: { id: 'peer-1', cwd: '/proj', origin: 'user' } }],
      filterSessions: async () => [{ header: { id: 'peer-1', cwd: '/proj', origin: 'user' } }],
      readSession: async () => {
        readCalls += 1
        if (readCalls === 1) {
          // Simulate target finishing its turn while first observe() is awaiting!
          const snapshotBeforeFinish = events.slice()
          agentStatus = 'idle'
          events = [
            ...events,
            { seq: 3, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'done' }] } } },
            { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
          ]
          return { session: { id: 'peer-1', cwd: '/proj', origin: 'user' }, events: snapshotBeforeFinish }
        }
        return { session: { id: 'peer-1', cwd: '/proj', origin: 'user' }, events }
      },
    },
    workspaceRegistry: { list: () => [{ id: 'p1', path: '/proj', sessionIds: ['caller-1', 'peer-1'] }], archivedSessionIds: [] },
    sessionEvents: { subscribe: () => () => {} },
  }
  applyCoordination(ctx)
  const waitTool = tools.get('workbench_session_wait')
  const res = await waitTool.execute(
    { session_id: 'peer-1', message_id: 'msg-1', timeout_ms: 1000 },
    { agent: { session: { header: { id: 'caller-1', cwd: '/proj', origin: 'user' } } }, signal: new AbortController().signal },
  )
  assert.equal(res.outcome, 'settled')
  assert.equal(res.turn_end_seq, 4)
})

test('disk-index setIncludeTools(true) during an active build still completes the tools stage', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-idx-tools-race-'))
  try {
    let releaseCore
    const coreGate = new Promise((r) => { releaseCore = r })
    const stagesSeen = []
    const index = createDiskIndex({
      filename: join(dir, 'search.sqlite'),
      catalog: async () => [{ header: { id: 's1', cwd: '/p', createdAt: 1000 }, sizeBytes: 10, eventCount: 2 }],
      readLive: () => null,
      read: async () => ({ id: 's1', cwd: '/p', createdAt: 1000, title: 'T', displayTitle: 'T', chars: 1, questions: [] }),
      readStage: async (_rec, _ev, stage, base) => {
        stagesSeen.push(stage)
        if (stage === 'core') {
          await coreGate
          return {
            entry: { id: 's1', cwd: '/p', createdAt: 1000, title: 'T', displayTitle: 'T', chars: 1, questions: [] },
            extras: { inputAttachments: [], errorRows: [] },
          }
        }
        if (stage === 'extras') return { entry: base }
        if (stage === 'tools') return { entry: base }
        return { entry: base }
      },
    })

    const warmPromise = index.warm()
    // Enable tools while stage 1 is in flight
    await index.setIncludeTools(true)
    releaseCore()
    await warmPromise

    const st = await index.status()
    assert.equal(st.toolsEnabled, true)
    assert.equal(st.stages.tools.status, 'done')
    assert.ok(stagesSeen.includes('tools'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('search parseSessionTools skips null/injected user messages in legacy logs without turn/start', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-search-legacy-tools-'))
  try {
    const ctx = {
      get: (name) => {
        if (name === 'profileContext') return { dir }
        if (name === 'sessionQuery') {
          return {
            listSessions: async () => [{
              header: { id: 'legacy-1', cwd: '/proj', createdAt: Date.now() - 1000 },
              sizeBytes: 200,
              eventCount: 4,
            }],
            readSession: async () => ({
              events: [
                // Injected/empty user message (readQuestion returns null)
                { seq: 1, time: Date.now() - 900, type: 'user/message', data: { source: { kind: 'system' }, content: '' } },
                // Real first user message -> ordinal 1
                { seq: 2, time: Date.now() - 800, type: 'user/message', data: { content: [{ type: 'text', text: 'Please update target' }] } },
                // Tool call -> should be attributed to turn 1, NOT turn 2!
                { seq: 3, time: Date.now() - 700, type: 'tool/call', data: { callId: 'c1', name: 'edit_file', arguments: JSON.stringify({ path: 'src/demo-app.js' }) } },
              ],
            }),
          }
        }
        return undefined
      },
      webServer: { register: () => () => {} },
      effect() {},
    }
    const search = applySearch(ctx)
    await search.warm()
    await search.setIncludeTools(true)
    await search.warm()
    const res = await search.search({
      query: 'file:demo-app.js',
      scope: 'all',
      fields: ['session', 'question', 'paragraph', 'file', 'error'],
    })
    assert.equal(res.sessions.length, 1)
    assert.equal(res.sessions[0].questions.length, 1, 'tool call must attach to turn 1, not create a phantom turn 2')
    assert.equal(res.sessions[0].questions[0].number, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('manager perf routes serve summary (default limit), sample, report, log, and clear', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mgr-perf-routes-'))
  const prevTrash = process.env.DSH_SESSIONS_MANAGER_TRASH_DIR
  const prevState = process.env.DSH_SESSIONS_MANAGER_STAR_DIR
  process.env.DSH_SESSIONS_MANAGER_TRASH_DIR = dir
  process.env.DSH_SESSIONS_MANAGER_STAR_DIR = join(dir, 'state')
  try {
    const { apply: applyManager } = await import(`../src/manager/index.js?perf=${Date.now()}`)
    const routes = new Map()
    const disposers = []
    const ctx = {
      workspaceRegistry: { list: () => [], get: () => null },
      sessionPersistence: { list: async () => [], stat: async () => null },
      sessionQuery: {},
      sessions: { list: () => [], get: () => null },
      webServer: { register(r) { routes.set(r.path, r.handler); return () => {} } },
      effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d) },
      get: (k) => (k === 'sessions' ? { list: () => [], get: () => null } : undefined),
    }
    applyManager(ctx)

    const callRoute = async (path, { method = 'GET', url = path, body } = {}) => {
      const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
      req.method = method
      req.url = url
      let status = 200
      let headers = {}
      let text = ''
      const res = {
        writeHead: (code, h = {}) => { status = code; headers = h },
        setHeader: (k, v) => { headers[k.toLowerCase()] = v },
        end: (v = '') => { text += v },
      }
      await routes.get(path)(req, res)
      return { status, headers, text }
    }

    try {
      await callRoute('/archived-sessions/perf/sample', { method: 'POST', body: {} })
      await callRoute('/archived-sessions/perf/sample', { method: 'POST', body: {} })
      const rep = await callRoute('/archived-sessions/perf/report', {
        method: 'POST',
        body: { clientId: 'c-1', intervalMs: 60000, totalCalls: 2, totalMainThreadMs: 5, slowCalls: 0, metrics: [] },
      })
      assert.equal(rep.status, 200)

      // Omitting ?limit= must return all 3 entries (default 60), NOT 1!
      const sum = await callRoute('/archived-sessions/perf/summary')
      const sumBody = JSON.parse(sum.text)
      assert.equal(sum.status, 200)
      assert.equal(sumBody.entries.length, 3)

      const logRes = await callRoute('/archived-sessions/perf/log', { url: '/archived-sessions/perf/log?download=1' })
      assert.equal(logRes.status, 200)
      assert.match(logRes.headers['content-disposition'], /attachment/)
      assert.equal(logRes.text.trim().split('\n').length, 3)

      const clr = await callRoute('/archived-sessions/perf/clear', { method: 'POST', body: {} })
      assert.equal(JSON.parse(clr.text).ok, true)
    } finally {
      for (const d of disposers) d()
    }
  } finally {
    if (prevTrash === undefined) delete process.env.DSH_SESSIONS_MANAGER_TRASH_DIR
    else process.env.DSH_SESSIONS_MANAGER_TRASH_DIR = prevTrash
    if (prevState === undefined) delete process.env.DSH_SESSIONS_MANAGER_STAR_DIR
    else process.env.DSH_SESSIONS_MANAGER_STAR_DIR = prevState
    await rm(dir, { recursive: true, force: true })
  }
})
