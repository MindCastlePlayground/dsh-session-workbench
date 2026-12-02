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

  // First call: incrementally indexes all 22 sessions using bounded persistence.open (0 query.readSession calls!).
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
  await new Promise((r) => setTimeout(r, 30))
  const readsBeforeThird = openReads
  const third = await call('/archived-sessions/branch-points', { sessionId: 'src-1' })
  assert.equal(third.status, 200)
  assert.deepEqual(third.body.points[0].children.map((c) => c.id).sort(), ['fork-1', 'fork-2'])
  assert.equal(openReads - readsBeforeThird, 3, 'newly created fork was already indexed via session/created hook')
})
