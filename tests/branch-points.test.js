import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { Readable } from 'node:stream'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let root
let call

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsm-branch-points-'))
  process.env.DSH_SESSIONS_MANAGER_TRASH_DIR = join(root, 'trash')
  process.env.DSH_SESSIONS_MANAGER_STAR_DIR = join(root, 'state')
  process.env.DSH_SESSIONS_MANAGER_PENDING_DIR = join(root, 'pending')
  await mkdir(process.env.DSH_SESSIONS_MANAGER_TRASH_DIR, { recursive: true })
  await writeFile(join(process.env.DSH_SESSIONS_MANAGER_TRASH_DIR, 'index.json'), '[]')

  const { apply } = await import(`../src/manager/index.js?bp=${Date.now()}`)
  const routes = new Map()

  const eventsA = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'assistant/message', data: { turn: 1, message: { id: 'msg-1' } } },
    { seq: 2, type: 'turn/end', data: { turn: 1 } },
    { seq: 3, type: 'turn/start', data: { turn: 2 } },
    { seq: 4, type: 'assistant/message', data: { turn: 2, message: { id: 'msg-2-A' } } },
    { seq: 5, type: 'turn/end', data: { turn: 2 } },
  ]
  const eventsB = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'assistant/message', data: { turn: 1, message: { id: 'msg-1' } } },
    { seq: 2, type: 'turn/end', data: { turn: 1 } },
    { seq: 3, type: 'turn/start', data: { turn: 2 } },
    { seq: 4, type: 'assistant/message', data: { turn: 2, message: { id: 'msg-2-B' } } },
    { seq: 5, type: 'turn/end', data: { turn: 2 } },
  ]

  const nativeSource = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'assistant/message', data: { turn: 1, message: { id: 'native-msg' } } },
    { seq: 2, type: 'turn/end', data: { turn: 1 } },
    { seq: 3, type: 'session/title', data: { title: 'Native Source' } },
    { seq: 4, type: 'workspace/changes', data: { turn: 1 } },
  ]
  const nativeSeed = [...nativeSource.slice(0, 3), { seq: 3, type: 'session/end-seed', data: { inherited: true } }]
  // Sidebar/header fork uses latestCompletedPrefixBoundary, copying trailing post-turn/end events.
  const nativeSidebarSeed = [...nativeSource, { seq: 5, type: 'session/end-seed', data: { inherited: true } }]
  // Chained native fork: native-left -> native-grandchild at turn 2.
  const nativeLeftWithTurn2 = [
    ...nativeSeed,
    { seq: 4, type: 'turn/start', data: { turn: 2 } },
    { seq: 5, type: 'assistant/message', data: { turn: 2, message: { id: 'native-msg-2' } } },
    { seq: 6, type: 'turn/end', data: { turn: 2 } },
  ]
  const nativeGrandchild = [
    ...nativeLeftWithTurn2,
    { seq: 7, type: 'session/end-seed', data: { inherited: true } },
  ]

  const logs = {
    'root-a': { inheritedEventCount: 0, events: [...eventsA, { seq: 6, type: 'session/title', data: { title: 'Root A' } }] },
    'fork-b': { inheritedEventCount: 3, events: [...eventsB, { seq: 6, type: 'session/title', data: { title: 'Fork B' } }] },
    'fork-c': { inheritedEventCount: 3, events: [...eventsB.slice(0, 3), { seq: 3, type: 'session/title', data: { title: 'Fork C' } }] },
    'fork-d': { inheritedEventCount: 6, events: [...eventsA, { seq: 6, type: 'session/title', data: { title: 'Fork D' } }] },
    'fork-e': { inheritedEventCount: 3, events: [...eventsA.slice(0, 3), { seq: 3, type: 'session/title', data: { title: 'Fork E' } }] },
    'fork-f': { inheritedEventCount: 6, events: [...eventsB, { seq: 6, type: 'session/title', data: { title: 'Fork F' } }] },
    'orphan-1': { inheritedEventCount: 3, events: [...eventsA.slice(0, 3), { seq: 3, type: 'session/title', data: { title: 'Orphan 1' } }] },
    'orphan-2': { inheritedEventCount: 3, events: [...eventsA.slice(0, 3), { seq: 3, type: 'session/title', data: { title: 'Orphan 2' } }] },
    'native-source': { inheritedEventCount: 0, events: nativeSource },
    'native-left': { inheritedEventCount: 3, events: structuredClone(nativeLeftWithTurn2) },
    'native-right': { inheritedEventCount: 3, events: structuredClone(nativeSeed) },
    'native-sidebar': { inheritedEventCount: 5, events: structuredClone(nativeSidebarSeed) },
    'native-grandchild': { inheritedEventCount: 7, events: structuredClone(nativeGrandchild) },
    'unrelated-native': { inheritedEventCount: 3, events: [
      nativeSeed[0], { ...nativeSeed[1], data: { turn: 1, message: { id: 'unrelated-msg' } } },
      ...nativeSeed.slice(2),
    ] },
  }

  const mk = (id, extra = {}) => ({
    header: { id, cwd: root, createdAt: Date.now(), isSeeded: Boolean(extra.parentSession), delegationDepth: 0, ...extra },
    revision: `rev-${id}`,
    sizeBytes: 900,
  })

  const snapshots = [
    mk('root-a', { createdAt: 1 }),
    mk('fork-b', { parentSession: 'root-a', createdAt: 2 }),
    mk('fork-c', { parentSession: 'fork-b', createdAt: 3 }),
    mk('fork-d', { parentSession: 'root-a', createdAt: 4 }),
    mk('fork-e', { parentSession: 'fork-d', createdAt: 5 }),
    mk('fork-f', { parentSession: 'fork-b', createdAt: 6 }),
    mk('orphan-1', { parentSession: 'deleted-root', createdAt: 10 }),
    mk('orphan-2', { parentSession: 'deleted-root', createdAt: 11 }),
    mk('sub-1', { origin: 'subagent', parentSession: 'root-a', delegationDepth: 1, createdAt: 7 }),
    mk('native-source', { createdAt: 20 }),
    mk('native-left', { createdAt: 21, isSeeded: true }),
    mk('native-right', { createdAt: 22, isSeeded: true }),
    mk('native-sidebar', { createdAt: 22.5, isSeeded: true }),
    mk('native-grandchild', { createdAt: 22.8, isSeeded: true }),
    mk('unrelated-native', { createdAt: 23, isSeeded: true }),
  ]

  const sessions = { get: () => undefined, list: () => [], flush: async () => true, store: new Map() }
  const ctx = {
    workspaceRegistry: { list: () => [{ id: 'ws-1', path: root }], state: { archivedSessionIds: [] }, archiveSession: async () => {} },
    sessionPersistence: {
      list: async () => snapshots,
      open: async () => ({ read: async () => [], close: async () => {} }),
      stat: async () => undefined,
    },
    sessionQuery: {
      readTitleSnapshots: async () => [],
      readTitleSnapshot: async () => null,
      readSession: async (id) => logs[String(id)] || { inheritedEventCount: 0, events: [] },
    },
    storageDomain: { get: () => ({ global: { get: () => ({ archivedSessionIds: [] }), set: async () => {} } }) },
    webServer: { register: (route) => { routes.set(route.path, route.handler); return () => {} } },
    get: (name) => {
      if (name === 'sessions') return sessions
      if (name === 'sessionQuery') return ctx.sessionQuery
      return null
    },
    effect: (fn) => fn(),
  }
  apply(ctx)

  call = async (path, body = {}) => {
    const req = Readable.from([Buffer.from(JSON.stringify(body))])
    let status = 200
    let text = ''
    const res = { writeHead: (value) => { status = value }, end: (value) => { text += value || '' } }
    await routes.get(path)(req, res)
    return { status, body: JSON.parse(text) }
  }
})

after(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
})

test('branch-points route links all sessions across the fork family at the same reply message', async () => {
  // Query from fork-c (forked from fork-b at turn 1):
  const resC = await call('/archived-sessions/branch-points', { sessionId: 'fork-c' })
  assert.equal(resC.status, 200)
  assert.equal(resC.body.points.length, 1)
  assert.equal(resC.body.points[0].atSeq, 2)
  assert.equal(resC.body.points[0].turn, 1)
  assert.equal(resC.body.points[0].messageId, 'msg-1')
  assert.equal(resC.body.points[0].children[0].id, 'fork-b')
  assert.equal(resC.body.points[0].children[0].relation, 'parent')
  assert.deepEqual(
    new Set(resC.body.points[0].children.map((c) => c.id)),
    new Set(['root-a', 'fork-b', 'fork-d', 'fork-e']),
  )

  // Query from fork-f (forked from fork-b at turn 2):
  // Turn 1 links root-a, fork-b, fork-c, fork-d, fork-e; Turn 2 links ONLY fork-b (never fork-d).
  const resF = await call('/archived-sessions/branch-points', { sessionId: 'fork-f' })
  assert.equal(resF.status, 200)
  assert.equal(resF.body.points.length, 2)
  assert.deepEqual(
    new Set(resF.body.points[0].children.map((c) => c.id)),
    new Set(['root-a', 'fork-b', 'fork-c', 'fork-d', 'fork-e']),
  )
  assert.deepEqual(resF.body.points[1].children.map((c) => c.id), ['fork-b'])
})

test('branch-points route links sibling forks even when their shared parent no longer exists', async () => {
  const res = await call('/archived-sessions/branch-points', { sessionId: 'orphan-1' })
  assert.equal(res.status, 200)
  assert.equal(res.body.points.length, 1)
  assert.equal(res.body.points[0].messageId, 'msg-1')
  assert.deepEqual(res.body.points[0].children.map((c) => c.id), ['orphan-2'])
})

test('branch-points links native forks without parent headers at their shared reply', async () => {
  const turn1Group = ['native-source', 'native-left', 'native-right', 'native-sidebar']
  for (const id of turn1Group) {
    const { status, body } = await call('/archived-sessions/branch-points', { sessionId: id })
    assert.equal(status, 200)
    const turn1Point = body.points.find((p) => p.atSeq === 2)
    assert.ok(turn1Point, `expected canonical turn 1 point for ${id}`)
    assert.equal(turn1Point.turn, 1)
    assert.equal(turn1Point.messageId, 'native-msg')
    assert.equal(body.points.some((p) => p.turn === null), false, `no unanchored trailing point for ${id}`)
    const expectedPeers = id === 'native-left'
      ? ['native-source', 'native-right', 'native-sidebar']
      : ['native-source', 'native-left', 'native-right', 'native-sidebar', 'native-grandchild'].filter((peer) => peer !== id)
    assert.deepEqual(turn1Point.children.map((child) => child.id).sort(), expectedPeers.sort())
  }
  const gc = await call('/archived-sessions/branch-points', { sessionId: 'native-grandchild' })
  assert.equal(gc.status, 200)
  const gcTurn2 = gc.body.points.find((p) => p.turn === 2)
  assert.ok(gcTurn2)
  assert.equal(gcTurn2.messageId, 'native-msg-2')
  assert.deepEqual(gcTurn2.children.map((c) => c.id), ['native-left'])
})
