import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createFakeDomEnv, createMockDshClientCtx, createReactHarness } from './helpers/dsh-ui-harness.mjs'
import { encodeSegmentFor, projectKeyFor } from '../src/manager/handle-era-paths.js'

const react = createReactHarness()
react.installGlobals()

const { rebindRelocatedSessionInClient } = await import('../src/manager/client/index.jsx')
const permissionControl = await import('../src/permission-control/client.jsx')

test('Issue #13 (host): moving a live session without withSessionRelocation resumes it via resolveAgent and publishes full live summary', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dswb-issue13-host-'))
  process.env.DSH_SESSIONS_MANAGER_TRASH_DIR = join(root, 'trash')
  process.env.DSH_SESSIONS_MANAGER_STAR_DIR = join(root, 'state')
  process.env.DSH_SESSIONS_MANAGER_PENDING_DIR = join(root, 'pending')
  await mkdir(join(root, 'proj-a'), { recursive: true })
  await mkdir(join(root, 'proj-b'), { recursive: true })
  await mkdir(join(root, 'sessions'), { recursive: true })
  const dirA = await realpath(join(root, 'proj-a'))
  const dirB = await realpath(join(root, 'proj-b'))
  const sessionsRoot = await realpath(join(root, 'sessions'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const sid = 'sess-issue13-live'
  const origHeader = { id: sid, version: 4, createdAt: 1000, cwd: dirA, isSeeded: false, delegationDepth: 0 }
  const events = [{ seq: 0, type: 'user/message', data: { content: 'hello' } }]
  const sessionTitle = '修复登录态问题'

  const store = new Map([[sid, { header: { ...origHeader }, events: [...events] }]])
  const sessDirA = join(sessionsRoot, projectKeyFor(dirA), encodeSegmentFor(sid))
  await mkdir(sessDirA, { recursive: true })
  await writeFile(join(sessDirA, 'session.v4.jsonl.zstd'), Buffer.from('zstd-frame-placeholder'))

  // Minimal handle-era persistence mock
  const sp = {
    root: sessionsRoot,
    list: async () => [...store.values()].map((s) => ({ header: s.header, revision: 'r1', eventCount: s.events.length })),
    listArtifacts: async () => [...store.values()].map((s) => ({ header: s.header, eventCount: s.events.length })),
    stat: async (id) => {
      const entry = store.get(id)
      return entry ? { header: entry.header, revision: 'r1', eventCount: entry.events.length } : undefined
    },
    open: async (id) => {
      const entry = store.get(id)
      if (!entry) throw Object.assign(new Error('not found'), { code: 'ENOENT' })
      return {
        header: entry.header,
        read: async (from = 0) => ({ events: entry.events.slice(from), nextOffset: entry.events.length }),
        append: async (batch) => { entry.events.push(...batch) },
        flush: async () => {},
        close: async () => {},
      }
    },
    create: async (header) => {
      const entry = { header: { ...header }, events: [] }
      store.set(header.id, entry)
      const destDir = join(sessionsRoot, projectKeyFor(header.cwd), encodeSegmentFor(header.id))
      await mkdir(destDir, { recursive: true })
      await writeFile(join(destDir, 'session.v4.jsonl.zstd'), Buffer.from('zstd-frame-placeholder'))
      return {
        header: entry.header,
        append: async (batch) => { entry.events.push(...batch) },
        flush: async () => {},
        close: async () => {},
      }
    },
  }

  const headers = new Map([[sid, origHeader]])
  const sessionPaths = new Map([[sid, dirA]])
  const makeWorkspace = (id, title, dir, initial) => {
    const recordIds = [...initial]
    return {
      id,
      title,
      path: dir,
      get sessionIds() { return recordIds.filter((x) => sessionPaths.get(x) === dir) },
      async attachSession(x) { if (!recordIds.includes(x)) recordIds.push(x) },
      async detachSession(x) {
        if (!this.sessionIds.includes(x)) return
        const idx = recordIds.indexOf(x)
        if (idx >= 0) recordIds.splice(idx, 1)
      },
    }
  }
  const wsA = makeWorkspace('ws-a', '原项目', dirA, [sid])
  const wsB = makeWorkspace('ws-b', '目标项目', dirB, [])

  const liveAgents = new Map()
  const liveSessions = new Map()
  const emitted = []
  let resolveAgentCalls = 0

  const agents = {
    get: (id) => liveAgents.get(id),
    async resume(id) {
      const entry = store.get(id)
      const session = { id, header: entry.header, title: sessionTitle }
      const agent = { id, status: 'idle', session }
      liveAgents.set(id, agent)
      liveSessions.set(id, session)
      return {
        agent,
        async dispose() {
          liveAgents.delete(id)
          liveSessions.delete(id)
          emitted.push({ event: 'api-session/removed', payload: id })
        },
      }
    },
  }

  const routes = new Map()
  const domainState = { archivedSessionIds: [] }
  const { apply } = await import(`../src/manager/index.js?issue13=${Date.now()}`)
  apply({
    workspaceRegistry: {
      list: () => [wsA, wsB],
      get: (id) => (id === 'ws-a' ? wsA : id === 'ws-b' ? wsB : null),
      state: domainState,
      archiveSession: async () => {},
      create: async (p) => (p === dirA ? wsA : wsB),
      headers,
      sessionPaths,
      replaceHeaderIndex: async () => {},
      rebuildEntities() {},
    },
    sessions: { get: (id) => liveSessions.get(id) },
    sessionController: {
      listState: {
        summaryFor: (session) => ({ sessionId: session.id, cwd: session.header.cwd, title: session.title, live: true }),
        summarizeCold: ({ header }) => ({ sessionId: header.id, cwd: header.cwd, live: false }),
      },
      async resolveAgent(id) {
        resolveAgentCalls += 1
        const { agent } = await agents.resume(id)
        return { agent }
      },
    },
    sessionPersistence: sp,
    sessionQuery: {
      readTitleSnapshots: async () => [],
      observeSession: async (id) => ({ header: store.get(id).header, [Symbol.dispose]() {} }),
    },
    storageDomain: { get: () => ({ global: { get: () => domainState, set: async (n) => Object.assign(domainState, n) } }) },
    webServer: { register: (route) => { routes.set(route.path, route.handler); return () => {} } },
    agents,
    inject(_deps, cb) { cb(this) },
    get(key) { return this[key] ?? null },
    emit(event, payload) { emitted.push({ event, payload }) },
    effect: (fn) => fn(),
  })

  // Start with a live agent holding sid in dirA
  await agents.resume(sid)

  const req = Readable.from([Buffer.from(JSON.stringify({ sessionId: sid, targetPath: dirB }))])
  let status = 200
  let raw = ''
  await routes.get('/archived-sessions/move')(req, { writeHead: (s) => { status = s }, end: (c) => { raw += c || '' } })
  const body = JSON.parse(raw)

  assert.equal(status, 200, raw)
  assert.equal(body.moved, true)
  assert.equal(body.releasedLiveAgent, true)
  assert.equal(body.reboundLiveSession, true)
  assert.equal(resolveAgentCalls, 1, 'host must resume the disposed live session at the new cwd')
  assert.equal(liveSessions.get(sid)?.header?.cwd, dirB)

  // Must emit full live summary (with real session title), not bare summarizeCold without title.
  const added = emitted.filter((e) => e.event === 'api-session/added')
  assert.equal(added.length, 1)
  assert.deepEqual(added[0].payload, {
    sessionId: sid,
    cwd: dirB,
    title: sessionTitle,
    live: true,
  })
})

test('Issue #13 (client): rebindRelocatedSessionInClient refreshes catalogs and bounces selection when sid is already active', async () => {
  const sid = 'sess-active-1'
  const log = []
  let selectedSessionId = sid
  let bindingAlive = false

  const ctx = {
    get(name) {
      if (name === 'sessions') {
        return {
          async refresh() { log.push('sessions.refresh') },
          binding(id) { return bindingAlive && id === sid ? { session: { command: async () => ({ ok: true }) } } : null },
        }
      }
      if (name === 'workspaces') {
        return {
          async refresh() { log.push('workspaces.refresh') },
        }
      }
      if (name === 'uiWorkspace') {
        return {
          selection: { getSnapshot: () => ({ sessionId: selectedSessionId }) },
          async openWorkspace(wsId) {
            log.push(`openWorkspace:${wsId}`)
            selectedSessionId = null
          },
          async openSession(id) {
            // Reproduces DSH behavior: calling openSession(sid) when already selected is a no-op!
            if (selectedSessionId === id) {
              log.push(`openSession:noop:${id}`)
              return
            }
            log.push(`openSession:${id}`)
            selectedSessionId = id
            bindingAlive = true
          },
        }
      }
      return null
    },
  }

  const rebound = await rebindRelocatedSessionInClient(ctx, sid, {
    workspaceId: 'ws-target',
    wasActive: true,
    releasedLiveAgent: true,
  })

  assert.equal(rebound, true)
  assert.equal(bindingAlive, true, 'session binding must be re-established after bounce')
  assert.deepEqual(log, [
    'sessions.refresh',
    'workspaces.refresh',
    'openWorkspace:ws-target',
    `openSession:${sid}`,
  ])

  // Patched host (releasedLiveAgent=false and binding already alive): refresh only, no view bounce.
  log.length = 0
  const bouncedOnPatched = await rebindRelocatedSessionInClient(ctx, sid, {
    workspaceId: 'ws-target',
    wasActive: true,
    releasedLiveAgent: false,
  })
  assert.equal(bouncedOnPatched, false)
  assert.deepEqual(log, ['sessions.refresh', 'workspaces.refresh'])
})

test('Issue #13 (permission-control): falls back to sessions.using and remote.commands when binding is absent', async (t) => {
  const dom = createFakeDomEnv()
  const restore = dom.install()
  const baseCtx = createMockDshClientCtx()
  t.after(() => {
    baseCtx.dispose()
    restore()
  })

  const usingCalls = []
  const remoteCmdCalls = []

  // Case 1: binding() returns null, sessions.using() succeeds
  const ctxUsing = {
    ...baseCtx,
    remote: {
      $on: () => () => {},
      permissionPresets: { catalog: async () => ({ ok: true, value: { options: [] } }) },
    },
    sessions: {
      binding: () => null,
      async using(sid, opts, fn) {
        usingCalls.push({ sid, opts })
        return fn({
          binding: {
            session: {
              async command(cmd) {
                usingCalls.push({ cmd })
                return { ok: true }
              },
            },
          },
        })
      },
    },
  }
  permissionControl.apply(ctxUsing)
  const entry1 = baseCtx.slots.getAll(permissionControl.PERMISSION_SLOT).at(-1)
  const { select: selectViaUsing } = entry1.inject('sess-1')
  assert.equal(await selectViaUsing('sess-1', 'auto'), true)
  assert.equal(usingCalls[0].sid, 'sess-1')
  assert.equal(usingCalls[1].cmd, '/permission auto')

  // Case 2: neither binding() nor using() available, falls back to remote.commands.execute
  const ctxRemote = {
    ...baseCtx,
    remote: {
      $on: () => () => {},
      permissionPresets: { catalog: async () => ({ ok: true, value: { options: [] } }) },
    },
    sessions: {
      binding: () => null,
    },
    get(key) {
      if (key === 'remote.commands') {
        return {
          async execute(sid, cmd, args) {
            remoteCmdCalls.push({ sid, cmd, args })
            return { ok: true }
          },
        }
      }
      return null
    },
  }
  permissionControl.apply(ctxRemote)
  const entry2 = baseCtx.slots.getAll(permissionControl.PERMISSION_SLOT).at(-1)
  const { select: selectViaRemote } = entry2.inject('sess-2')
  assert.equal(await selectViaRemote('sess-2', 'read-only'), true)
  assert.deepEqual(remoteCmdCalls, [{ sid: 'sess-2', cmd: '/permission', args: ['read-only'] }])
})
