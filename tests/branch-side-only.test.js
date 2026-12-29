import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { Readable } from 'node:stream'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { groupSidePoints } from '../src/manager/lineage.js'
import { readSideAnchors } from '../src/sidechat/reader.js'

const root = await mkdtemp(join(tmpdir(), 'dsm-side-only-'))
process.env.DSH_SESSIONS_MANAGER_TRASH_DIR = join(root, 'trash')
process.env.DSH_SESSIONS_MANAGER_STAR_DIR = join(root, 'state')
process.env.DSH_SESSIONS_MANAGER_PENDING_DIR = join(root, 'pending')
await mkdir(process.env.DSH_SESSIONS_MANAGER_TRASH_DIR, { recursive: true })
await writeFile(join(process.env.DSH_SESSIONS_MANAGER_TRASH_DIR, 'index.json'), '[]')
const { apply } = await import('../src/manager/index.js')
after(() => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }))

function fixture({ used, streaming = false }) {
  const events = []
  for (let turn = 1; turn <= 3000; turn++) {
    const seq = events.length
    events.push({ seq, type: 'turn/start', data: { turn } },
      { seq: seq + 1, type: 'user/message', data: { id: `u${turn}` } },
      { seq: seq + 2, type: 'assistant/message', data: { turn, message: { id: `a${turn}` } } },
      { seq: seq + 3, type: 'turn/end', data: { turn } })
  }
  const cut = streaming ? 11997 : 4
  const side = [...events.slice(0, cut), { seq: cut, type: 'session/end-seed', data: { inherited: true } },
    { seq: cut + 1, type: 'session/title', data: { title: 'Side' } }]
  if (used) side.push({ seq: cut + 2, type: 'turn/start', data: { turn: 2 } })
  const logs = { main: events, side, unrelated: events }
  const headers = [
    { id: 'main', cwd: root }, { id: 'side', cwd: root, origin: 'side', parentSession: 'main', isSeeded: true },
    { id: 'unrelated', cwd: root },
  ]
  const reads = []
  const routes = new Map()
  const persistence = {
    list: async () => headers.map(header => ({ header, revision: `rev-${header.id}`, sizeBytes: 100 })),
    open: async id => ({
      inheritedEventCount: id === 'side' ? cut : 0,
      read: async (offset, length) => {
        const batch = logs[id].slice(offset, offset + length)
        reads.push({ id, offset, count: batch.length })
        return batch
      },
      close: async () => {},
    }),
  }
  const query = { readSession: async id => {
    reads.push({ id, offset: 0, count: logs[id].length, full: true })
    return { events: logs[id], inheritedEventCount: id === 'side' ? cut : 0 }
  } }
  const sessions = { get: () => undefined, list: () => [], store: new Map(), flush: async () => true }
  const ctx = {
    workspaceRegistry: { list: () => [{ id: 'ws', path: root }] }, sessionPersistence: persistence,
    sessionQuery: query,
    storageDomain: { get: () => ({ global: { get: () => ({ archivedSessionIds: [] }), set: async () => {} } }) },
    webServer: { register: route => { routes.set(route.path, route.handler); return () => {} } },
    get: name => ({ sessions, sessionQuery: query })[name] ?? null,
    effect: fn => fn(),
  }
  apply(ctx)
  return { reads, events, cut, run: async () => {
    const req = Readable.from([Buffer.from(JSON.stringify({ sessionId: 'main' }))])
    req.method = 'POST'
    let output = ''
    const res = { writeHead() {}, end: value => { output += value || '' } }
    await routes.get('/archived-sessions/branch-points')(req, res)
    return JSON.parse(output)
  } }
}

test('unused side skips source and unrelated logs', async () => {
  const f = fixture({ used: false })
  assert.deepEqual(await f.run(), { points: [], unanchored: [], sidePoints: [], sideUnanchored: [] })
  assert.deepEqual([...new Set(f.reads.map(r => r.id))], ['side'])
})

for (const streaming of [false, true]) {
  test(`used side preserves ${streaming ? 'streaming' : 'completed'} anchors with bounded source reads`, async () => {
    const fast = fixture({ used: true, streaming })
    const result = await fast.run()
    const child = result.sidePoints[0].children[0]
    assert.equal(child.id, 'side')
    assert.deepEqual(result.sidePoints, groupSidePoints(fast.events, [{ cut: fast.cut, child }]).points)
    const sourceReads = fast.reads.filter(r => r.id === 'main')
    assert.equal(sourceReads.length, 1)
    assert.ok(sourceReads[0].count <= 64)
    assert.ok(!fast.reads.some(r => r.id === 'unrelated' || r.full))
    assert.equal(result.sidePoints[0].turn, streaming ? 3000 : 1)
  })
}

test('a cross-page turn groups streaming and trailing cuts without reading the entire prefix', async () => {
  const events = Array.from({ length: 512 }, (_, seq) => ({ seq, type: 'session/title' }))
  events[189] = { seq: 189, type: 'turn/start', data: { turn: 7 } }
  events[259] = { seq: 259, type: 'assistant/message', data: { message: { id: 'reply' } } }
  events[260] = { seq: 260, type: 'turn/end', data: { turn: 7 } }
  events[276] = { seq: 276, type: 'turn/start', data: { turn: 8 } }
  const sides = [190, 202, 261, 269, 600].map(cut => ({ cut, child: { id: String(cut) } }))
  const reads = []
  const result = await readSideAnchors(sides, (offset, length) => {
    reads.push(offset)
    return events.slice(offset, offset + length)
  })
  assert.deepEqual(result, groupSidePoints(events, sides))
  assert.deepEqual(reads, [128, 192, 256, 576])
})

test('disjoint pages keep original indices and metadata after an end needs no lookahead', async () => {
  const { events } = fixture({ used: true })
  for (let seq = 60; seq < 64; seq++) events[seq] = { seq, type: 'session/title' }
  const sides = [11800, 61, 62, 4].map(cut => ({ cut, child: { id: String(cut) } }))
  const reads = []
  const result = await readSideAnchors(sides, (offset, length) => {
    reads.push(offset)
    return events.slice(offset, offset + length)
  })
  assert.deepEqual(result, groupSidePoints(events, sides))
  assert.deepEqual(reads, [11776, 0])
})
