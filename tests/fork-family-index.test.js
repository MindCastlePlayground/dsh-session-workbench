import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { Readable } from 'node:stream'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  createForkFamilyStore,
  extractForkIdentity,
  forkEntryUsable,
  normalizeEntry,
} from '../src/manager/fork-family-index.js'
import { buildForkFamilyTree, extractSessionTurns } from '../src/manager/fork-family-tree.js'

let root

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsm-fork-family-'))
})

after(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
})

test('extractForkIdentity extracts immutable firstMsgId and canonical cuts', () => {
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'user/message', data: { id: 'u-1', content: 'hi' } },
    { seq: 2, type: 'assistant/message', data: { turn: 1, message: { id: 'a-1' } } },
    { seq: 3, type: 'turn/end', data: { turn: 1 } },
    { seq: 4, type: 'session/title', data: { title: 'Hello' } },
    { seq: 5, type: 'session/end-seed', data: { inherited: true } },
  ]
  const id = extractForkIdentity(events, { isSeeded: true, inheritedEventCount: 5 })
  assert.equal(id.firstMsgId, 'u-1')
  assert.equal(id.firstMsgSeq, 1)
  assert.equal(id.isSeeded, true)
  assert.equal(id.rawCut, 5)
  assert.equal(id.canonicalCut, 4)
  assert.deepEqual(id.allCuts, [4])
})

test('native forks at the same cut remain siblings under their earlier source', () => {
  const sourceEvents = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'assistant/message', data: { turn: 1, message: { id: 'shared' } } },
    { seq: 2, type: 'turn/end', data: { turn: 1 } },
  ]
  const forkEvents = (turn, messageId) => [
    ...sourceEvents,
    { seq: 3, type: 'session/end-seed', data: { inherited: true } },
    { seq: 4, type: 'turn/start', data: { turn } },
    { seq: 5, type: 'assistant/message', data: { turn, message: { id: messageId } } },
    { seq: 6, type: 'turn/end', data: { turn } },
  ]
  const tree = buildForkFamilyTree([
    { id: 'source', createdAt: 1, events: sourceEvents },
    { id: 'fork-a', createdAt: 2, isSeeded: true, inheritedEventCount: 3, events: forkEvents(2, 'a') },
    { id: 'fork-b', createdAt: 3, isSeeded: true, inheritedEventCount: 3, events: forkEvents(2, 'b') },
  ], 'fork-b')
  assert.equal(tree.root.id, 'source')
  assert.deepEqual(tree.root.children.map((child) => child.id), ['fork-a', 'fork-b'])
  assert.equal(tree.root.children.every((child) => child.children.length === 0), true)
})

test('deleted explicit parent is represented by a virtual root and keeps all siblings', () => {
  const shared = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'assistant/message', data: { turn: 1, message: { id: 'shared' } } },
    { seq: 2, type: 'turn/end', data: { turn: 1 } },
  ]
  const child = (id, messageId) => [
    ...shared,
    { seq: 3, type: 'user/message', data: { id: `prompt-${messageId}`, content: `prompt ${messageId}` } },
    { seq: 4, type: 'turn/start', data: { turn: 2 } },
    { seq: 5, type: 'assistant/message', data: { turn: 2, message: { id: messageId } } },
    { seq: 6, type: 'turn/end', data: { turn: 2 } },
  ]
  const tree = buildForkFamilyTree([
    { id: 'child-a', parentSession: 'deleted-parent', inheritedEventCount: 3, events: child('child-a', 'a') },
    { id: 'child-b', parentSession: 'deleted-parent', inheritedEventCount: 3, events: child('child-b', 'b') },
  ], 'child-a')
  assert.equal(tree.root.virtual, true)
  assert.equal(tree.root.missingSessionId, 'deleted-parent')
  assert.deepEqual(tree.root.children.map((node) => node.id), ['child-a', 'child-b'])
  assert.equal(tree.root.children[0].forkTurn, 1)
  assert.deepEqual(tree.root.children[0].ownTurns.map((turn) => turn.turn), [2])
  assert.equal(tree.root.children[0].ownTurns[0].messageId, 'prompt-a')
  assert.equal(tree.root.children[0].ownTurns[0].preview, 'prompt a')
  assert.equal(tree.root.children[0].ownTurns[0].startSeq, 3)
  assert.equal(tree.root.children[0].ownTurns[0].endSeq, 6)
  assert.equal(tree.stats.sessionCount, 2)
})

test('turn summaries retain real user message IDs from user/message and inbox splices', () => {
  const direct = extractSessionTurns([
    { seq: 0, type: 'user/message', timestamp: 1, data: { id: 'user-id', content: 'hello' } },
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'turn/end', data: { turn: 1 } },
  ])
  assert.equal(direct[0].messageId, 'user-id')
  assert.equal(direct[0].startSeq, 0)
  assert.equal(direct[0].endSeq, 2)
  assert.equal(direct[0].preview, 'hello')

  const spliced = extractSessionTurns([
    { seq: 7, type: 'agent/inbox/spliced', timestamp: 2, data: { inserted: [{ id: 'splice-id', content: 'spliced prompt' }] } },
    { seq: 8, type: 'turn/start', data: { turn: 2 } },
    { seq: 9, type: 'user/message', data: { id: 'splice-id', source: { kind: 'user' }, content: 'spliced prompt' } },
    { seq: 10, type: 'user/message', data: { id: 'ctx', source: { kind: 'runtime-context' }, content: 'environment' } },
    { seq: 11, type: 'turn/end', data: { turn: 2 } },
    { seq: 12, type: 'user/message', data: { id: 'cut', source: { kind: 'compact-checkpoint' }, content: 'summary' } },
  ])
  assert.equal(spliced.length, 1)
  assert.equal(spliced[0].messageId, 'splice-id')
  assert.equal(spliced[0].startSeq, 7)
  assert.equal(spliced[0].endSeq, 11)
  assert.equal(spliced[0].preview, 'spliced prompt')
})

test('queued follow-ups cannot overwrite the preview or jump target of the next turn', () => {
  const prompt = id => ({ id, content: id, source: { kind: 'user' } })
  const events = [
    ['turn/start', { turn: 1 }],
    ['agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [prompt('second')] }],
    ['agent/inbox/spliced', { target: 'next-turn', start: 1, inserted: [prompt('third')] }],
    ['user/message', prompt('first')],
    ['turn/end', { turn: 1 }],
    ['turn/start', { turn: 2 }],
    ['user/message', prompt('second')],
    ['turn/end', { turn: 2 }],
    ['turn/start', { turn: 3 }],
    ['user/message', prompt('third')],
  ].map(([type, data], seq) => ({ type, data, seq }))
  const turns = extractSessionTurns(events)
  assert.deepEqual(turns.map(t => [t.preview, t.messageId, t.startSeq]), [
    ['first', 'first', 0], ['second', 'second', 5], ['third', 'third', 8],
  ])
})

test('forkEntryUsable reuses resolved entries across appends and invalidates grown empty entries', () => {
  const resolved = normalizeEntry({
    firstMsgId: 'u-1',
    firstMsgSeq: 1,
    isSeeded: false,
    inheritedEventCount: 0,
    rawCut: null,
    canonicalCut: null,
    allCuts: [],
    fingerprint: 'sz:1000',
    updatedAt: 1,
  })
  assert.equal(forkEntryUsable(resolved, { isSeeded: false, fingerprint: 'sz:99999' }), true)
  assert.equal(forkEntryUsable(resolved, { isSeeded: true, fingerprint: 'sz:1000' }), false)

  const empty = normalizeEntry({
    firstMsgId: null,
    firstMsgSeq: null,
    isSeeded: false,
    inheritedEventCount: 0,
    rawCut: null,
    canonicalCut: null,
    allCuts: [],
    fingerprint: 'sz:300',
    updatedAt: 1,
  })
  assert.equal(forkEntryUsable(empty, { isSeeded: false, fingerprint: 'sz:300' }), true)
  assert.equal(forkEntryUsable(empty, { isSeeded: false, fingerprint: 'sz:800' }), false)
})

test('fork-family store persists across restarts and rejects rev: fingerprints', async () => {
  const dir = join(root, 'store-roundtrip')
  const storeA = createForkFamilyStore({ dir })
  await storeA.merge({
    's-1': { firstMsgId: 'm-1', firstMsgSeq: 0, isSeeded: false, fingerprint: 'sz:500', updatedAt: 10 },
    's-empty-rev': { firstMsgId: null, firstMsgSeq: null, isSeeded: false, fingerprint: 'rev:abc', updatedAt: 10 },
  })
  const storeB = createForkFamilyStore({ dir })
  const entries = await storeB.entries()
  assert.equal(entries['s-1']?.firstMsgId, 'm-1')
  assert.equal(entries['s-empty-rev'], undefined)

  await storeB.remove(['s-1'])
  const storeC = createForkFamilyStore({ dir })
  assert.deepEqual(await storeC.entries(), {})
})

test('a family snapshot observes pending writes, including a newly created side chat', async () => {
  const store = createForkFamilyStore({ dir: join(root, 'ordered-snapshot') })
  await store.entries()
  const write = store.merge({
    side: { firstMsgId: 'shared', firstMsgSeq: 1, isSeeded: true, inheritedEventCount: 3, updatedAt: 1 },
  })
  const snapshot = await store.entries()
  await write
  assert.equal(snapshot.side?.firstMsgId, 'shared')
  assert.deepEqual(store.idsByFirstMsgId('shared'), ['side'])
})

test('branch-points persists fork-family index and skips unrelated sessions on subsequent calls', async () => {
  const stateDir = join(root, 'integration')
  process.env.DSH_SESSIONS_MANAGER_TRASH_DIR = join(stateDir, 'trash')
  process.env.DSH_SESSIONS_MANAGER_STAR_DIR = join(stateDir, 'state')
  process.env.DSH_SESSIONS_MANAGER_PENDING_DIR = join(stateDir, 'pending')
  await mkdir(process.env.DSH_SESSIONS_MANAGER_TRASH_DIR, { recursive: true })
  await writeFile(join(process.env.DSH_SESSIONS_MANAGER_TRASH_DIR, 'index.json'), '[]')

  const { apply } = await import(`../src/manager/index.js?ffi=${Date.now()}`)
  const routes = new Map()
  const listeners = new Map()

  const baseEvents = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'assistant/message', data: { turn: 1, message: { id: 'fam-msg-1' } } },
    { seq: 2, type: 'turn/end', data: { turn: 1 } },
  ]
  const forkEvents = [...baseEvents, { seq: 3, type: 'session/end-seed', data: { inherited: true } }]

  const logs = {
    'src-1': { inheritedEventCount: 0, events: baseEvents },
    'fork-1': { inheritedEventCount: 3, events: forkEvents },
  }
  const snapshots = [
    { header: { id: 'src-1', cwd: stateDir, createdAt: 1, isSeeded: false, delegationDepth: 0 }, sizeBytes: 500 },
    { header: { id: 'fork-1', cwd: stateDir, createdAt: 2, isSeeded: true, delegationDepth: 0 }, sizeBytes: 600 },
  ]
  for (let i = 0; i < 20; i++) {
    const id = `unrelated-${i}`
    logs[id] = {
      inheritedEventCount: 0,
      events: [
        { seq: 0, type: 'turn/start', data: { turn: 1 } },
        { seq: 1, type: 'assistant/message', data: { turn: 1, message: { id: `other-${i}` } } },
        { seq: 2, type: 'turn/end', data: { turn: 1 } },
      ],
    }
    snapshots.push({ header: { id, cwd: stateDir, createdAt: 1, isSeeded: false, delegationDepth: 0 }, sizeBytes: 500 })
  }

  let openReads = 0
  let queryReads = 0
  const ctx = {
    workspaceRegistry: { list: () => [{ id: 'ws-1', path: stateDir }], state: { archivedSessionIds: [] }, archiveSession: async () => {} },
    sessionPersistence: {
      list: async () => snapshots,
      open: async (id) => {
        openReads += 1
        const rec = logs[String(id)] || { inheritedEventCount: 0, events: [] }
        return {
          inheritedEventCount: rec.inheritedEventCount,
          read: async (offset = 0, len = 400) => rec.events.slice(offset, offset + len),
          close: async () => {},
        }
      },
      stat: async () => undefined,
    },
    sessionQuery: {
      readTitleSnapshots: async () => [],
      readTitleSnapshot: async () => null,
      readSession: async (id) => {
        queryReads += 1
        return logs[String(id)] || { inheritedEventCount: 0, events: [] }
      },
    },
    storageDomain: { get: () => ({ global: { get: () => ({ archivedSessionIds: [] }), set: async () => {} } }) },
    webServer: { register: (route) => { routes.set(route.path, route.handler); return () => {} } },
    get: (name) => {
      if (name === 'sessions') return { get: () => undefined, list: () => [] }
      if (name === 'sessionQuery') return ctx.sessionQuery
      return null
    },
    on: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, new Set())
      listeners.get(ev).add(fn)
      return () => listeners.get(ev)?.delete(fn)
    },
    effect: (fn) => fn(),
  }
  apply(ctx)

  const call = async (path, body) => {
    const req = Readable.from([Buffer.from(JSON.stringify(body))])
    let status = 200
    let text = ''
    const res = { writeHead: (v) => { status = v }, end: (v) => { text += v || '' } }
    await routes.get(path)(req, res)
    return { status, body: JSON.parse(text) }
  }

  // A cold tree request seeds the identity index and still finds the native fork.
  const coldTree = await call('/archived-sessions/fork-family-tree', { sessionId: 'fork-1' })
  assert.equal(coldTree.status, 200)
  assert.equal(coldTree.body.root.id, 'src-1')
  assert.deepEqual(coldTree.body.root.children.map((child) => child.id), ['fork-1'])
  queryReads = 0

  // First branch-points call reuses the identity index seeded by the cold tree request.
  const first = await call('/archived-sessions/branch-points', { sessionId: 'fork-1' })
  assert.equal(first.status, 200)
  assert.equal(first.body.points.length, 1)
  assert.deepEqual(first.body.points[0].children.map((c) => c.id), ['src-1'])
  assert.equal(queryReads, 0, 'bounded persistence reads avoid full Session.create replay')

  // Second call: all 20 unrelated sessions are skipped completely (only the 2 family members are read for prefix check!).
  const readsBeforeSecond = openReads
  const second = await call('/archived-sessions/branch-points', { sessionId: 'src-1' })
  assert.equal(second.status, 200)
  assert.deepEqual(second.body.points[0].children.map((c) => c.id), ['fork-1'])
  assert.equal(openReads - readsBeforeSecond, 2, 'second call only reads the 2 sessions in the matched family')

  // Incremental live session/created hook indexes a brand-new fork with 0 disk reads.
  const fork2Events = [...baseEvents, { seq: 3, type: 'session/end-seed', data: { inherited: true } }]
  logs['fork-2'] = { inheritedEventCount: 3, events: fork2Events }
  snapshots.push({ header: { id: 'fork-2', cwd: stateDir, createdAt: 3, isSeeded: true, delegationDepth: 0 }, sizeBytes: 600 })
  for (const fn of listeners.get('session/created') || []) {
    fn({
      id: 'fork-2',
      header: { id: 'fork-2', cwd: stateDir, createdAt: 3, isSeeded: true, delegationDepth: 0 },
      inheritedEventCount: 3,
      snapshotEvents: () => fork2Events,
    })
  }
  const readsBeforeThird = openReads
  const third = await call('/archived-sessions/branch-points', { sessionId: 'src-1' })
  assert.equal(third.status, 200)
  assert.deepEqual(third.body.points[0].children.map((c) => c.id).sort(), ['fork-1', 'fork-2'])
  assert.equal(openReads - readsBeforeThird, 3, 'newly created fork was already indexed via session/created hook')

  logs.blank = { inheritedEventCount: 0, events: [{ seq: 0, type: 'session/title', data: { title: 'Blank' } }] }
  snapshots.push({ header: { id: 'blank', cwd: stateDir, createdAt: 4, isSeeded: false, delegationDepth: 0 }, sizeBytes: 100 })
  const readsBeforeBlankTree = queryReads
  const blankTree = await call('/archived-sessions/fork-family-tree', { sessionId: 'blank' })
  assert.equal(blankTree.status, 200)
  assert.equal(blankTree.body.root.id, 'blank')
  assert.equal(queryReads - readsBeforeBlankTree, 1, 'cold target log is full-read once even when it has no content identity')
})
