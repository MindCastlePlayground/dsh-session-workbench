import assert from 'node:assert/strict'
import test from 'node:test'
import { createSideMetadata, createSideReader } from '../src/sidechat/reader.js'

function entry(id, origin, createdAt, parentSession, kind = 'jsonl', revision = 'r1') {
  return { id, revision, header: { id, origin, createdAt, parentSession },
    snapshot: { formatStatus: 'current', location: { kind } } }
}

function fixture() {
  const calls = { observe: [], reads: [], dispose: [], open: [], close: [] }
  const live = new Map()
  const logs = new Map()
  const cut = 128
  const events = Array.from({ length: cut + 3 }, (_, seq) => ({ seq, type: 'turn/start' }))
  events[cut] = { seq: cut, type: 'session/end-seed', data: { inherited: true } }
  events[cut + 1] = { seq: cut + 1, type: 'user/message', data: { id: 'u1' } }
  events[cut + 2] = { seq: cut + 2, type: 'turn/end' }
  logs.set('side', events)
  const ctx = {
    get: key => key === 'sessions' ? live : null,
    sessionQuery: {
      async observeSession(id, options) {
        calls.observe.push([id, options])
        const log = logs.get(id) ?? []
        return {
          source: 'prepared', revision: 'r1', header: { origin: id === 'side' ? 'side' : 'user' },
          inheritedEventCount: cut, persistedEventCount: log.length,
          projections: { values: { title: id + ' title' } },
          data: { readEvents(start, end) { calls.reads.push([id, start, end]); return log.slice(start, end) } },
          [Symbol.dispose]() { calls.dispose.push(id) },
        }
      },
    },
    sessionPersistence: {
      async open(id, mode) {
        calls.open.push([id, mode])
        return {
          inheritedEventCount: cut,
          read(start, length) {
            calls.reads.push([id, start, length])
            return { events: (logs.get(id) ?? []).slice(start, start + length) }
          },
          close() { calls.close.push(id) },
        }
      },
    },
  }
  return { ctx, calls, live, logs, events, cut }
}

test('unknown sizes limit lazy observation to the newest visible side and parent', async () => {
  const { ctx, calls } = fixture()
  const metadata = createSideMetadata(ctx)
  const entries = new Map([
    ['main', entry('main', 'user', 1)],
    ['older', entry('older', 'side', 2, 'main')],
    ['side', entry('side', 'side', 3, 'main')],
    ['hidden', entry('hidden', 'side', 4, 'main')],
    ['orphan', entry('orphan', 'side', 5, 'missing')],
    ['other', entry('other', 'user', 6)],
    ['otherSide', entry('otherSide', 'side', 7, 'other')],
  ])
  metadata.select(entries, new Set(['hidden', 'other']))
  assert.deepEqual(calls.observe, [])
  assert.equal(metadata.get('older', 'r1'), null)
  assert.equal(metadata.get('hidden', 'r1'), null)
  assert.equal(metadata.get('otherSide', 'r1'), null)
  assert.equal(metadata.get('orphan', 'r1'), null)
  assert.equal((await metadata.get('main', 'r1')).title, 'main title')
  assert.equal((await metadata.get('side', 'r1')).side.used, true)
  assert.deepEqual(calls.observe.map(([id]) => id), ['main', 'side'])
  assert.deepEqual(calls.dispose, ['main', 'side'])
})

test('short, live and hidden forks do not displace two recent large forks sharing a parent', async () => {
  const { ctx, calls, live } = fixture()
  const metadata = createSideMetadata(ctx)
  const rows = [entry('main', 'user', 1), ...['old', 'side', 'recent', 'hidden', 'live', 'tiny']
    .map((id, i) => entry(id, 'side', i + 2, 'main'))]
  const entries = new Map(rows.map(row => [row.id, { ...row, sizeBytes: 30 * 1024 * 1024 }]))
  entries.get('tiny').sizeBytes = 8000
  live.set('live', {})
  metadata.select(entries, new Set(['hidden']))
  assert.deepEqual(calls.observe, [])
  for (const id of ['old', 'hidden', 'live', 'tiny']) assert.equal(metadata.get(id, 'r1'), null)
  for (const id of ['side', 'recent', 'main']) assert.ok(await metadata.get(id, 'r1'))
  metadata.select(new Map([...entries].reverse()), new Set(['hidden']))
  assert.ok(await metadata.get('main', 'r1'))
  assert.deepEqual(calls.dispose, ['side', 'recent', 'main'])
  entries.get('main').sizeBytes = 100 * 1024 * 1024
  metadata.select(entries, new Set(['hidden']))
  assert.equal(metadata.get('side', 'r1'), null)
  assert.ok(await metadata.get('recent', 'r1'))
  assert.equal(calls.observe.length, 3)
})

test('title and side reads share one observation per revision and release its lease', async () => {
  const { ctx, calls, cut } = fixture()
  const metadata = createSideMetadata(ctx)
  const entries = new Map([['main', entry('main', 'user', 1)], ['side', entry('side', 'side', 2, 'main')]])
  metadata.select(entries)
  const reader = createSideReader(ctx, metadata)
  const first = metadata.get('side', 'r1')
  assert.equal(first, metadata.get('side', 'r1'))
  const [title, side, again] = await Promise.all([first, reader('side', entries.get('side')), reader('side', entries.get('side'))])
  assert.deepEqual(side, { cut, used: true, messageId: 'u1' })
  assert.deepEqual(again, side)
  assert.equal(title.title, 'side title')
  assert.deepEqual(calls.observe, [['side', { projectionMode: 'all' }]])
  assert.deepEqual(calls.reads, [['side', cut, cut + 3]])
  assert.deepEqual(calls.dispose, ['side'])
  assert.deepEqual(calls.open, [])

  entries.set('side', entry('side', 'side', 2, 'main', 'jsonl', 'r2'))
  metadata.select(entries)
  assert.equal(metadata.get('side', 'r1'), null)
  const observe = ctx.sessionQuery.observeSession
  ctx.sessionQuery.observeSession = async (...args) => ({ ...await observe(...args), revision: 'r2' })
  await reader('side', entries.get('side'))
  assert.equal(calls.observe.length, 2)
  assert.deepEqual(calls.dispose, ['side', 'side'])
})

function longPair(metadata, mib = 36) {
  const main = entry('main', 'user', 1)
  const child = entry('side', 'side', 2, 'main')
  main.sizeBytes = 38 * 1024 * 1024
  child.sizeBytes = mib * 1024 * 1024
  const entries = new Map([['main', main], ['side', child]])
  metadata.select(entries)
  return entries
}

test('a used side with cached titles can prepare one cold source after the sidebar returns', async () => {
  const { ctx, calls } = fixture()
  const metadata = createSideMetadata(ctx)
  longPair(metadata)
  const lineage = { side: { empty: false } }
  metadata.prepareSource(lineage)
  metadata.prepareSource(lineage)
  assert.equal(calls.observe.length, 0)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls.dispose, ['main'])
  assert.equal((await metadata.get('main', 'r1')).title, 'main title')
  metadata.prepareSource(lineage)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.observe.length, 1)
  assert.equal(calls.observe[0][1].signal.aborted, false)
  metadata.dispose()
  assert.equal(calls.observe[0][1].signal.aborted, true)
})

test('source preparation skips empty, unknown, live, superseded or oversized pairs and stops on unload', async () => {
  for (const mode of ['empty', 'unknown', 'live', 'changed', 'hidden', 'large', 'disposed', 'title']) {
    const { ctx, calls, live } = fixture()
    const metadata = createSideMetadata(ctx)
    const entries = longPair(metadata, mode === 'large' ? 70 : 36)
    if (mode === 'title') await metadata.get('main', 'r1')
    metadata.prepareSource({ side: { empty: mode === 'unknown' ? null : mode === 'empty' } })
    if (mode === 'live') live.set('main', {})
    if (mode === 'hidden') metadata.select(entries, new Set(['side']))
    if (mode === 'changed') {
      entries.get('main').revision = 'r2'
      metadata.select(entries)
    }
    if (mode === 'disposed') metadata.dispose()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(calls.observe.length, mode === 'title' ? 1 : 0, mode)
    assert.deepEqual(calls.open, [])
  }
})

test('a changed or failed observation releases its lease and uses bounded storage reads', async () => {
  const { ctx, calls, cut } = fixture()
  const observe = ctx.sessionQuery.observeSession
  let attempt = 0
  ctx.sessionQuery.observeSession = async (...args) => {
    const result = await observe(...args)
    if (++attempt === 1) return { ...result, revision: 'changed' }
    result.data.readEvents = () => { throw new Error('read failed') }
    return result
  }
  const metadata = createSideMetadata(ctx)
  const entries = new Map([['main', entry('main', 'user', 1)], ['side', entry('side', 'side', 2, 'main')]])
  metadata.select(entries)
  const reader = createSideReader(ctx, metadata)
  assert.equal((await reader('side', entries.get('side'))).used, true)
  // A fresh metadata instance exercises a failed read independently of the stale observation.
  const retryMetadata = createSideMetadata(ctx)
  retryMetadata.select(entries)
  assert.equal((await createSideReader(ctx, retryMetadata)('side', entries.get('side'))).used, true)
  assert.deepEqual(calls.dispose, ['side', 'side'])
  assert.deepEqual(calls.open, [['side', 'read'], ['side', 'read']])
  assert.deepEqual(calls.close, ['side', 'side'])
  assert.deepEqual(calls.reads, [['side', cut, 64], ['side', cut, 64]])
})

test('non-JSONL, migration-required and newly live sessions keep bounded suffix reads', async () => {
  const { ctx, calls, cut } = fixture()
  const metadata = createSideMetadata(ctx)
  const entries = new Map([['main', entry('main', 'user', 1)], ['side', entry('side', 'side', 2, 'main', 'sqlite')]])
  metadata.select(entries)
  assert.equal(metadata.get('side', 'r1'), null)
  const reader = createSideReader(ctx, metadata)
  assert.equal((await reader('side', entries.get('side'))).used, true)
  assert.deepEqual(calls.observe, [])
  assert.deepEqual(calls.reads, [['side', cut, 64]])

  const migrating = entry('side', 'side', 2, 'main')
  migrating.snapshot.formatStatus = 'migration-required'
  entries.set('side', migrating)
  metadata.select(entries)
  assert.equal(metadata.get('side', 'r1'), null)

  entries.set('side', entry('side', 'side', 2, 'main', 'jsonl', 'r2'))
  metadata.select(entries)
  const observe = ctx.sessionQuery.observeSession
  ctx.sessionQuery.observeSession = async (...args) => ({ ...await observe(...args), source: 'live' })
  assert.equal((await reader('side', entries.get('side'))).used, true)
  assert.deepEqual(calls.dispose, ['side'])
  assert.deepEqual(calls.close, ['side', 'side'])
  assert.deepEqual(calls.reads, [['side', cut, 64], ['side', cut, 64]])
})

test('live side reads only its suffix, even with a cached cold revision', async () => {
  const { ctx, calls, live, events, cut } = fixture()
  const metadata = createSideMetadata(ctx)
  const entries = new Map([['main', entry('main', 'user', 1)], ['side', entry('side', 'side', 2, 'main')]])
  metadata.select(entries)
  const reader = createSideReader(ctx, metadata)
  assert.equal((await reader('side', entries.get('side'))).used, true)
  const liveReads = []
  const liveEvents = events.slice()
  liveEvents[cut + 1] = { seq: cut + 1, type: 'session/title' }
  live.set('side', { inheritedEventCount: cut, readEvents(start, end) {
    liveReads.push([start, end]); return liveEvents.slice(start, end)
  } })
  assert.equal(metadata.get('side', 'r1'), null)
  assert.deepEqual(await reader('side', entries.get('side')), { cut, used: false })
  liveEvents.push({ seq: cut + 3, type: 'command/run' })
  assert.equal((await reader('side', entries.get('side'))).used, true)
  assert.deepEqual(liveReads, [[cut, cut + 64], [cut, cut + 64]])
  assert.equal(calls.observe.length, 1)
})
