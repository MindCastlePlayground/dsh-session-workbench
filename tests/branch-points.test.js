import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { Readable } from 'node:stream'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let root
let call
let sendFirstSideMessage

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

  const main = [nativeSource[0], { ...nativeSource[1], data: { turn: 1, message: { id: 'side-main-msg' } } }, nativeSource[2]]
  const blank = [...main, nativeSeed[3], { seq: 4, type: 'session/title', data: { title: '侧边对话' } }]
  const side = [...blank, { seq: 5, type: 'turn/start', data: { turn: 2 } },
    { seq: 6, type: 'user/message', data: { id: 'side-private' } },
    { seq: 7, type: 'turn/end', data: { turn: 2 } }]
  const logs = {
    'side-main': { inheritedEventCount: 0, events: main },
    'side-used': { inheritedEventCount: 3, events: side },
    'side-empty': { inheritedEventCount: 3, events: blank },
    'side-saved': { inheritedEventCount: 8, events: [...side, { ...nativeSeed[3], seq: 8 }] },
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

  const locationTurn = (seq, turn, id) => [
    { seq, type: 'user/message', data: { id: `u-${id}`, source: { kind: 'user' }, content: [{ type: 'text', text: id }] } },
    { seq: seq + 1, type: 'turn/start', data: { turn } },
    { seq: seq + 2, type: 'assistant/message', data: { turn, message: { id: `a-${id}` } } },
    { seq: seq + 3, type: 'turn/end', data: { turn } },
  ]
  const locMain = [...locationTurn(0, 1, 'main first'), ...locationTurn(4, 2, 'main second')]
  const seed = seq => ({ seq, type: 'session/end-seed', data: { inherited: true } })
  logs['loc-main'] = { inheritedEventCount: 0, events: locMain }
  logs['loc-empty'] = { inheritedEventCount: 4, events: [...locMain.slice(0, 4), seed(4),
    { seq: 5, type: 'session/title', data: { title: 'renamed' } }, { seq: 6, type: 'model/change' }] }
  logs['loc-used'] = { inheritedEventCount: 8, events: [...locMain, seed(8),
    ...locationTurn(9, 3, 'side first'), ...locationTurn(13, 4, 'side second')] }
  logs['loc-archived'] = structuredClone(logs['loc-used'])
  logs['loc-fork'] = { inheritedEventCount: 4, events: [...locMain.slice(0, 4), seed(4)] }

  const mk = (id, extra = {}) => ({
    header: { id, cwd: root, createdAt: Date.now(), isSeeded: Boolean(extra.parentSession), delegationDepth: 0, ...extra },
    revision: `rev-${id}`,
    sizeBytes: 900,
  })

  const snapshots = [
    mk('loc-main', { createdAt: 1 }),
    mk('loc-empty', { createdAt: 2, parentSession: 'loc-main', origin: 'side' }),
    mk('loc-used', { createdAt: 3, parentSession: 'loc-main', origin: 'side' }),
    mk('loc-archived', { createdAt: 4, parentSession: 'loc-main', origin: 'side' }),
    mk('loc-fork', { createdAt: 5, parentSession: 'loc-main' }),
    mk('side-main', { createdAt: 1 }),
    mk('side-used', { createdAt: 2, parentSession: 'side-main', origin: 'side' }),
    mk('side-empty', { createdAt: 3, parentSession: 'side-main', origin: 'side' }),
    mk('side-saved', { createdAt: 4, isSeeded: true }),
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

  sendFirstSideMessage = () => {
    logs['loc-empty'].events.push(...locationTurn(7, 2, 'first sent'))
    snapshots.find(x => x.header.id === 'loc-empty').revision = 'rev-loc-empty-used'
  }

  const sessions = { get: () => undefined, list: () => [], flush: async () => true, store: new Map() }
  const ctx = {
    workspaceRegistry: { list: () => [{ id: 'ws-1', path: root }], archivedSessionIds: ['loc-archived'], state: { archivedSessionIds: [] }, archiveSession: async () => {} },
    sessionPersistence: {
      list: async () => snapshots,
      open: async id => ({
        inheritedEventCount: logs[id]?.inheritedEventCount,
        read: async (offset, length) => (logs[id]?.events ?? []).slice(offset, offset + length),
        close: async () => {},
      }),
      stat: async id => id === 'loc-used' ? { revision: 'headerless' } : undefined,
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
    req.method = 'POST'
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

test('empty sides and side-derived copies do not leak into the main branch button', async () => {
  const res = await call('/archived-sessions/branch-points', { sessionId: 'side-main' })
  assert.equal(res.status, 200)
  assert.deepEqual(res.body.points, [])
  assert.deepEqual(res.body.unanchored, [])
  assert.deepEqual(res.body.sidePoints.map(point => point.children.map(x => x.id)), [['side-used']])
  const state = await call('/archived-sessions/sidebar-state')
  assert.equal(state.body.lineage['side-empty'].empty, true)
  assert.equal(state.body.lineage['side-used'].empty, false)
})

test('family tree and location use source cuts and own side turns, refreshing after first send', async () => {
  const tree = async sessionId => (await call('/archived-sessions/fork-family-tree', { sessionId })).body
  const location = async sessionId => (await call('/archived-sessions/sidechat', { action: 'location', sessionId })).body
  const initial = await tree('loc-main')
  assert.deepEqual(initial.sideChats.map(s => s.id), ['loc-used'])
  assert.deepEqual(initial.root.children.map(s => s.id), ['loc-fork'])
  assert.equal(initial.stats.branchPointCount, 1)
  const used = initial.sideChats[0]
  assert.equal(used.parentSession, 'loc-main')
  assert.equal(used.sourceTurn.turn, 2)
  assert.deepEqual(used.turns.map(t => [t.turn, t.rawTurn, t.preview]), [[1, 3, 'side first'], [2, 4, 'side second']])
  assert.deepEqual(await location('loc-used'), { parentSession: 'loc-main', sourceTurn: used.sourceTurn })
  assert.deepEqual(await location('loc-archived'), { parentSession: null, sourceTurn: null })
  assert.deepEqual(await location('loc-fork'), { parentSession: null, sourceTurn: null })
  assert.equal((await location('loc-empty')).sourceTurn.turn, 1)
  assert.equal((await tree('loc-empty')).currentSessionId, 'loc-main')
  assert.deepEqual((await tree('loc-empty')).sideChats.map(s => s.id), ['loc-used'])
  sendFirstSideMessage()
  const updated = await tree('loc-main')
  assert.deepEqual(updated.sideChats.map(s => s.id).sort(), ['loc-empty', 'loc-used'])
  const first = updated.sideChats.find(s => s.id === 'loc-empty')
  assert.equal(first.sourceTurn.turn, 1)
  assert.deepEqual(first.turns.map(t => [t.turn, t.rawTurn]), [[1, 2]])
  assert.deepEqual(updated.root.children.map(s => s.id), ['loc-fork'])
  assert.equal(updated.stats.branchPointCount, 1)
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
