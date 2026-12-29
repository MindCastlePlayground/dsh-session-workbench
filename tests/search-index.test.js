import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createDiskIndex } from '../src/search/disk-index.js'

function fixture(recordState, reads, beforeCatalog, beforeRead) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'search-index-test-'))
  const filename = path.join(directory, 'index.sqlite')
  const catalog = async () => {
    await beforeCatalog?.()
    return recordState.map(({ id, revision, deleted, text }) => ({
      header: { id, createdAt: 10, cwd: '/test' }, revision, deleted, text,
    }))
  }
  const config = {
    filename,
    catalog,
    readLive: () => undefined,
    async read(record) {
      await beforeRead?.()
      reads.set(record.header.id, (reads.get(record.header.id) || 0) + 1)
      return {
        id: record.header.id,
        createdAt: record.header.createdAt,
        title: '',
        questions: [{ parts: [{ text: record.text ?? 'searchable ' + record.header.id, files: [] }], paragraphs: [] }],
      }
    },
  }
  return { directory, filename, index: createDiskIndex(config), reopen: () => createDiskIndex(config) }
}

test('status is lazy and does not create the index file', async (t) => {
  const state = [{ id: 'one', revision: 1, deleted: false }]
  const fixtureState = fixture(state, new Map())
  t.after(() => fs.rmSync(fixtureState.directory, { recursive: true, force: true }))

  assert.equal(fs.existsSync(fixtureState.filename), false)
  assert.equal(fixtureState.index.activity().progress.active, false)
  assert.equal((await fixtureState.index.status()).sessions, 0)
  assert.equal(fs.existsSync(fixtureState.filename), false)

  await fixtureState.index.warm()
  assert.equal(fs.existsSync(fixtureState.filename), true)
})

test('background indexing is single-flight and a full index keeps committed and deleted rows searchable', async (t) => {
  const limit = 1024 * 1024
  const records = [{ id: 'one', revision: 1 }]
  const fixtureState = fixture(records, new Map())
  const { directory, filename, index, reopen } = fixtureState
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  await index.warm()
  await index.setCapacity(limit)
  records[0].deleted = true
  records.push({ id: 'large', revision: 1, text: 'large '.repeat(200000) })

  assert.equal(index.start().progress.active, true)
  const running = index.warm()
  assert.equal(index.warm(), running)
  await assert.rejects(index.setCapacity(null), { code: 'index-busy' })
  await assert.rejects(running, { code: 'index-full' })

  const status = await index.status()
  assert.equal(status.progress.active, false)
  assert.equal(status.error.code, 'index-full')
  assert.equal(status.maxBytes, limit)
  assert.equal(status.dbBytes, fs.statSync(filename).size)
  assert.ok(status.dbBytes <= limit)
  const snapshot = await index.snapshot()
  assert.equal((await collect(snapshot.scan(['searchable'], true)))[0].deleted, true)
  assert.deepEqual(await collect(snapshot.scan(['large'], true)), [])
  const reopened = await reopen().status()
  assert.equal(reopened.maxBytes, limit)
  assert.equal(reopened.error.code, 'index-full')
  await index.setCapacity(null)
  await index.warm()
  assert.equal((await index.status()).sessions, 2)
  await assert.rejects(index.setCapacity(limit), { code: 'index-capacity-below-size' })
  assert.equal((await reopen().status()).maxBytes, null)
})

test('incremental warm reuses unchanged persisted sessions', async (t) => {
  const state = [
    { id: 'one', revision: 1, deleted: false },
    { id: 'two', revision: 1, deleted: false },
  ]
  const reads = new Map()
  const fixtureState = fixture(state, reads)
  t.after(() => fs.rmSync(fixtureState.directory, { recursive: true, force: true }))

  await fixtureState.index.warm()
  assert.deepEqual(Object.fromEntries(reads), { one: 1, two: 1 })

  state[1].revision = 2
  await fixtureState.index.warm()
  assert.deepEqual(Object.fromEntries(reads), { one: 1, two: 2 })
})

test('a failed forced read keeps the last hit and its warning across reloads until retry succeeds', async t => {
  const rows = [{ id: 'one', revision: 1, text: 'previous words' }]
  let fail = false
  let attempts = 0
  const { index, directory, reopen } = fixture(rows, new Map(), undefined, () => {
    attempts++
    if (fail) throw new Error('fixture unavailable')
  })
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  await index.warm()
  fail = true
  await index.warm(true)
  const saved = await index.snapshot()
  assert.equal(saved.unreadable, 1)
  assert.equal(saved.retained, 1)
  assert.equal((await collect(saved.scan(['previous'], false))).length, 1)
  const next = reopen()
  assert.equal((await next.status()).unreadable, 1)
  await next.warm()
  assert.equal(attempts, 3)
  assert.equal((await next.snapshot()).revision, saved.revision)
  fail = false
  rows[0].text = 'repaired words'
  await next.warm()
  const fixed = await next.snapshot()
  assert.equal(attempts, 4)
  assert.equal(fixed.unreadable, 0)
  assert.equal(fixed.retained, 0)
  assert.equal((await collect(fixed.scan(['repaired'], false))).length, 1)
  assert.equal((await collect(fixed.scan(['previous'], false))).length, 0)
})

for (const failedStage of ['core', 'extras', 'tools']) {
  test('retry resumes at the failed stage: ' + failedStage, async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'search-index-retry-'))
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
    fs.writeFileSync(path.join(directory, 'index-options.json'), JSON.stringify({ includeOutputs: true }))
    const stages = ['core', 'extras', 'tools']
    const calls = []
    let fail = true
    const index = createDiskIndex({
      filename: path.join(directory, 'index.sqlite'),
      catalog: async () => [{ header: { id: 'one', createdAt: 10, cwd: '/test' }, revision: 1 }],
      readLive: () => undefined,
      async readStage(record, _events, stage, base) {
        calls.push(stage)
        if (fail && stage === failedStage) throw new Error('fixture read failed')
        return { entry: base ?? { id: record.header.id, createdAt: 10, title: 'test', questions: [] } }
      },
    })
    await index.warm()
    const position = stages.indexOf(failedStage)
    assert.deepEqual(calls, stages.slice(0, position + 1))
    const first = await index.snapshot()
    assert.equal(first.unreadable, 1)
    assert.equal(first.retained, position ? 1 : 0)
    calls.length = 0
    await index.warm()
    assert.deepEqual(calls, [failedStage])
    assert.equal((await index.snapshot()).revision, first.revision)
    calls.length = 0
    fail = false
    await index.warm()
    assert.deepEqual(calls, stages.slice(position))
    assert.equal((await index.status()).unreadable, 0)
  })
}

test('partial snapshot serves committed rows while an incremental warm is pending', async (t) => {
  const state = [{ id: 'one', revision: 1, deleted: false }]
  let catalogGate
  let catalogEntered
  const fixtureState = fixture(state, new Map(), async () => {
    if (catalogGate) {
      catalogEntered()
      await catalogGate
    }
  })
  t.after(() => fs.rmSync(fixtureState.directory, { recursive: true, force: true }))
  await fixtureState.index.warm()
  state.push({ id: 'two', revision: 1, deleted: false })
  let release
  catalogGate = new Promise(resolve => { release = resolve })
  const entered = new Promise(resolve => { catalogEntered = resolve })
  const pending = fixtureState.index.warm()
  await entered
  try {
    const snapshot = await fixtureState.index.snapshot({ partial: true })
    assert.equal(fixtureState.index.activity().progress.active, true)
    assert.equal(snapshot.indexed, 1)
    assert.deepEqual((await collect(snapshot.scan(['searchable'], false))).map(row => row.id), ['one'])
  } finally {
    release()
    await pending
  }
  assert.equal((await fixtureState.index.snapshot()).indexed, 2)
})

test('first-build search can read an empty partial snapshot before the first batch commits', async (t) => {
  const gate = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const state = [{ id: 'one', revision: 1, deleted: false }]
  const { directory, index } = fixture(state, new Map(), undefined, async () => {
    entered.resolve()
    await gate.promise
  })
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const query = index.snapshot({ partial: true })
  await entered.promise
  try {
    const snapshot = await query
    assert.equal(snapshot.indexed, 0)
    assert.equal(index.activity().progress.active, true)
  } finally {
    gate.resolve()
    await index.warm()
  }
  assert.equal((await index.snapshot()).indexed, 1)
})

test('deleted snapshots stay searchable by opt-in and return when restored', async (t) => {
  const state = [{ id: 'one', revision: 1, deleted: false }]
  const fixtureState = fixture(state, new Map())
  t.after(() => fs.rmSync(fixtureState.directory, { recursive: true, force: true }))

  await fixtureState.index.warm()
  state[0].deleted = true
  await fixtureState.index.warm()
  let snapshot = await fixtureState.index.snapshot()
  assert.deepEqual(await collect(snapshot.scan(['searchable'], false)), [])
  assert.equal((await collect(snapshot.scan(['searchable'], true))).length, 1)

  state[0].deleted = false
  await fixtureState.index.warm()
  snapshot = await fixtureState.index.snapshot()
  const restored = await collect(snapshot.scan(['searchable'], false))
  assert.equal(restored.length, 1)
  assert.equal(restored[0].deleted, false)
})

test('persistent signature prefers cross-process sizeBytes/eventCount over volatile revision', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'search-index-sig-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const filename = path.join(directory, 'index.sqlite')
  const state = [
    { header: { id: 's1', createdAt: 100, cwd: '/ws', volatileNonce: 'a' }, sizeBytes: 4096, eventCount: 42, revision: 'proc-1-rev-1' },
  ]
  const reads = new Map()
  const makeIndex = () => createDiskIndex({
    filename,
    catalog: async () => state,
    readLive: () => undefined,
    async read(record) {
      reads.set(record.header.id, (reads.get(record.header.id) || 0) + 1)
      return { id: record.header.id, createdAt: record.header.createdAt, title: 'hello', questions: [] }
    },
  })

  await makeIndex().warm()
  assert.equal(reads.get('s1'), 1)

  // Simulate process restart: revision and unrelated header fields change, but sizeBytes/eventCount stay identical.
  state[0].revision = 'proc-2-rev-999'
  state[0].header = { ...state[0].header, volatileNonce: 'b' }
  await makeIndex().warm()
  assert.equal(reads.get('s1'), 1)

  // Real content change updates sizeBytes -> re-reads once.
  state[0].sizeBytes = 5120
  await makeIndex().warm()
  assert.equal(reads.get('s1'), 2)
})

test('content version rebuilds active staged content and preserves deleted snapshots', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'search-index-content-version-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const filename = path.join(directory, 'index.sqlite')
  const records = [
    { header: { id: 'active', createdAt: 10, cwd: '/ws' }, sizeBytes: 100, eventCount: 2, deleted: false },
    { header: { id: 'deleted', createdAt: 9, cwd: '/ws' }, sizeBytes: 80, eventCount: 1, deleted: false },
  ]
  const stages = []
  const makeIndex = contentVersion => createDiskIndex({
    filename,
    catalog: async () => records,
    readLive: () => undefined,
    async readStage(record, _events, stage, baseEntry) {
      stages.push(`${stage}:${record.header.id}`)
      if (stage === 'core') {
        return { entry: { id: record.header.id, createdAt: record.header.createdAt, title: `core-v${contentVersion}`, questions: [] } }
      }
      const entry = structuredClone(baseEntry)
      entry.questions.push({ turn: 1, parts: [], paragraphs: [{ kind: 'error', text: `extras-v${contentVersion}`, files: [] }] })
      return { entry }
    },
    contentVersion,
  })

  await makeIndex(0).warm()
  records[1].deleted = true
  stages.length = 0
  const upgraded = makeIndex(1)
  const snapshot = await upgraded.snapshot()
  await upgraded.warm()
  assert.deepEqual(stages, ['core:active', 'extras:active'])
  assert.equal((await collect(snapshot.scan(['extras-v1'], false))).length, 1)
  const deleted = await collect(snapshot.scan(['core-v0'], true))
  assert.equal(deleted.length, 1)
  assert.equal(deleted[0].id, 'deleted')
  stages.length = 0
  await makeIndex(1).warm()
  assert.deepEqual(stages, [])
})

test('opt-in content compatibility updates historical signatures without reading unchanged logs or FTS', async (t) => {
  const { DatabaseSync } = await import('node:sqlite')
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'search-index-compatible-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const filename = path.join(directory, 'index.sqlite')
  const ids = ['legacy', 'current', 'partial', 'side', 'changed', 'deleted', 'unknown', 'bad-stage', 'header']
  const records = ids.map(id => ({
    header: { id, createdAt: 10, cwd: '/ws', ...(id === 'side' ? { origin: 'side', parentSession: 'legacy' } : {}) },
    sizeBytes: 100, eventCount: 2,
  }))
  const calls = []
  const makeIndex = version => createDiskIndex({
    filename, contentVersion: version,
    catalog: async () => records,
    readLive: () => undefined,
    canReuseContent: ({ fromVersion, toVersion, record, entry }) =>
      [1, 2].includes(fromVersion) && toVersion === 3 && record.header.origin !== 'side' && entry.origin !== 'side',
    async readStage(record, _events, stage, baseEntry) {
      calls.push(`${stage}:${record.header.id}`)
      if (stage === 'core') return { entry: { id: record.header.id, createdAt: 10, title: `title-v${version}`, questions: [],
        ...(record.header.origin === 'side' ? { origin: 'side', sideUsed: version === 3 } : {}) } }
      return { entry: baseEntry }
    },
  })
  await makeIndex(2).warm()
  const seed = new DatabaseSync(filename)
  const rows = seed.prepare('SELECT rowid,id,signature,payload,stage FROM sessions').all()
  const update = seed.prepare('UPDATE sessions SET signature=?,stage=? WHERE id=?')
  for (const row of rows) {
    const sig = JSON.parse(row.signature)
    if (row.id === 'legacy' || row.id === 'deleted') {
      sig[1] = sig[1].slice(0, 3)
      sig[3] = ['contentVersion', 1]
    }
    if (row.id === 'unknown') sig[3] = ['contentVersion', 8]
    update.run(JSON.stringify(sig), row.id === 'partial' ? 1 : row.id === 'bad-stage' ? 0 : row.stage, row.id)
  }
  seed.close()
  records.find(r => r.header.id === 'deleted').deleted = true
  records.find(r => r.header.id === 'changed').sizeBytes++
  records.find(r => r.header.id === 'header').header.cwd = '/changed'
  calls.length = 0
  const upgraded = makeIndex(3)
  await upgraded.warm()
  assert.deepEqual(calls.filter(c => c.startsWith('core:')).sort(),
    ['bad-stage', 'changed', 'header', 'side', 'unknown'].map(id => `core:${id}`).sort())
  assert.equal(calls.includes('extras:partial'), true)
  const verify = new DatabaseSync(filename, { readOnly: true })
  for (const id of ['legacy', 'current']) {
    const before = rows.find(r => r.id === id)
    const after = verify.prepare('SELECT rowid,signature,payload,stage FROM sessions WHERE id=?').get(id)
    assert.equal(after.rowid, before.rowid)
    assert.equal(after.payload, before.payload)
    assert.equal(after.stage, before.stage)
    assert.deepEqual(JSON.parse(after.signature)[3], ['contentVersion', 3])
    assert.equal(verify.prepare('SELECT text FROM body WHERE rowid=?').get(after.rowid).text, 'title-v2')
  }
  const deletedSig = verify.prepare('SELECT signature FROM sessions WHERE id=?').get('deleted').signature
  assert.deepEqual(JSON.parse(deletedSig)[3], ['contentVersion', 1])
  verify.close()
  calls.length = 0
  await upgraded.warm()
  assert.deepEqual(calls, [])
  records.find(r => r.header.id === 'deleted').deleted = false
  await upgraded.warm()
  assert.deepEqual(calls, [])
  await upgraded.warm(true)
  assert.equal(calls.filter(c => c.startsWith('core:')).length, records.length)
})

test('content compatibility does not bypass changed search options', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'search-index-compatible-options-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const filename = path.join(directory, 'index.sqlite')
  const calls = []
  const makeIndex = contentVersion => createDiskIndex({
    filename, contentVersion, canReuseContent: () => true,
    catalog: async () => [{ header: { id: 's', createdAt: 10, cwd: '/ws' }, sizeBytes: 100, eventCount: 2 }],
    readLive: () => undefined,
    async readStage(record, _events, stage, baseEntry) {
      calls.push(stage)
      return { entry: stage === 'core' ? { id: record.header.id, createdAt: 10, title: 'test', questions: [] } : baseEntry }
    },
  })
  await makeIndex(1).warm()
  fs.writeFileSync(path.join(directory, 'index-options.json'), JSON.stringify({ includeTools: true, includeOutputs: false }))
  calls.length = 0
  await makeIndex(3).warm()
  assert.deepEqual(calls, ['core', 'extras', 'tools'])
})

test('in-process session revision refreshes once when persisted size and event count stay fixed', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'search-index-live-revision-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const filename = path.join(directory, 'index.sqlite')
  const record = { header: { id: 'live', createdAt: 10, cwd: '/ws' }, sizeBytes: 100, eventCount: 2, revision: 'r1' }
  let reads = 0
  const makeIndex = () => createDiskIndex({
    filename,
    catalog: async () => [record],
    readLive: () => undefined,
    async readStage(_record, _events, stage, baseEntry) {
      if (stage === 'core') {
        reads++
        return { entry: { id: 'live', createdAt: 10, title: `revision-${record.revision}`, questions: [] } }
      }
      return { entry: baseEntry }
    },
  })

  const index = makeIndex()
  await index.warm()
  record.revision = 'r2'
  await index.warm()
  assert.equal(reads, 2)
  await index.warm()
  assert.equal(reads, 2)
  // A short-lived revision from a later process is seeded against the persisted signature.
  record.revision = 'restart-r1'
  await makeIndex().warm()
  assert.equal(reads, 2)
})

test('staged index opens search after stage 1, runs stage 2 asynchronously, and keeps stage 3 opt-in', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'search-index-stages-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const filename = path.join(directory, 'index.sqlite')
  const stageCalls = []
  const extrasGate = Promise.withResolvers()
  const extrasEntered = Promise.withResolvers()

  const index = createDiskIndex({
    filename,
    catalog: async () => [{ header: { id: 's1', createdAt: 10, cwd: '/ws' }, sizeBytes: 1024, eventCount: 5 }],
    readLive: () => undefined,
    async readStage(record, _events, stage, baseEntry) {
      stageCalls.push(stage)
      if (stage === 'core') {
        return {
          entry: {
            id: record.header.id,
            createdAt: record.header.createdAt,
            title: 'core-title',
            questions: [{ turn: 1, seq: 1, time: 10, parts: [{ seq: 1, time: 10, text: 'user-input', files: [] }], paragraphs: [{ seq: 2, kind: 'text', text: 'assistant-output', files: [] }] }],
          },
          extras: { errorText: 'boom-err' },
        }
      }
      if (stage === 'extras') {
        extrasEntered.resolve()
        await extrasGate.promise
        const next = structuredClone(baseEntry)
        next.questions[0].paragraphs.push({ seq: 3, kind: 'error', text: 'boom-err', files: [] })
        return { entry: next }
      }
      if (stage === 'tools') {
        const next = structuredClone(baseEntry)
        next.questions[0].paragraphs.push({ seq: 4, kind: 'file', text: '', files: ['edited.js'], filePaths: ['src/edited.js'], edited: true })
        return { entry: next }
      }
      return { entry: baseEntry }
    },
  })

  const warmPromise = index.warm()
  await extrasEntered.promise

  // Stage 1 is already done and searchable even while Stage 2 is blocked!
  const midStatus = await index.status()
  assert.equal(midStatus.coreReady, true)
  assert.equal(midStatus.stages.core.status, 'done')
  assert.equal(midStatus.stages.extras.active, true)
  assert.equal(midStatus.toolsEnabled, false)
  assert.equal(midStatus.outputsEnabled, false)

  const snap1 = await index.snapshot()
  const coreHits = await collect(snap1.scan(['assistant-output'], false))
  assert.equal(coreHits.length, 1)

  extrasGate.resolve()
  await warmPromise

  // Stage 2 finished, Stage 3 did NOT run because toolsEnabled defaults to false.
  assert.deepEqual(stageCalls, ['core', 'extras'])
  const snap2 = await index.snapshot()
  assert.equal((await collect(snap2.scan(['boom-err'], false))).length, 1)
  assert.equal((await collect(snap2.scan(['edited.js'], false))).length, 0)

  // Opt-in Stage 3 runs independently and indexes tool files.
  await index.setIncludeTools(true)
  await index.warm()
  assert.deepEqual(stageCalls, ['core', 'extras', 'core', 'extras', 'tools'])
  const snap3 = await index.snapshot()
  assert.equal((await collect(snap3.scan(['edited.js'], false))).length, 1)
})

test('failed opt-in does not enable output indexing or block subsequent saves', async (t) => {
  const { directory, index } = fixture([], new Map())
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const pending = path.join(directory, 'index-options.json.tmp')
  fs.mkdirSync(pending)
  await assert.rejects(index.setIncludeOutputs(true))
  assert.equal((await index.status()).outputsEnabled, false)
  fs.rmdirSync(pending)
  await index.setIncludeOutputs(true)
  await index.warm()
  assert.equal((await index.status()).outputsEnabled, true)
})

test('tool outputs have an independent opt-in and disabling either option removes stale rows', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'search-index-outputs-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const filename = path.join(directory, 'index.sqlite')
  const optionsSeen = []
  const index = createDiskIndex({
    filename,
    catalog: async () => [{ header: { id: 's1', createdAt: 10, cwd: '/ws' }, sizeBytes: 100, eventCount: 2 }],
    readLive: () => undefined,
    async readStage(record, _events, stage, baseEntry, _cachedExtras, options) {
      if (stage === 'core') {
        return { entry: { id: record.header.id, createdAt: 10, title: 'core', questions: [] } }
      }
      if (stage === 'extras') return { entry: baseEntry }
      optionsSeen.push(options)
      const entry = structuredClone(baseEntry)
      entry.questions.push({
        turn: 1,
        parts: [],
        paragraphs: [
          ...(options.includeTools ? [{ kind: 'file', text: '', files: ['changed.js'], filePaths: ['src/changed.js'] }] : []),
          ...(options.includeOutputs ? [{ kind: 'tool-output', text: 'full tool output payload', files: [] }] : []),
        ],
      })
      return { entry }
    },
  })

  await index.warm()
  assert.equal((await index.status()).outputsEnabled, false)
  await index.setIncludeOutputs(true)
  await index.warm()
  let snapshot = await index.snapshot()
  assert.equal((await collect(snapshot.scan(['full tool output'], false))).length, 1)
  assert.equal((await collect(snapshot.scan(['changed.js'], false))).length, 0)
  assert.deepEqual(optionsSeen.at(-1), { includeTools: false, includeOutputs: true })
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, 'index-options.json'), 'utf8')), { includeTools: false, includeOutputs: true })

  await index.setIncludeTools(true)
  await index.warm()
  snapshot = await index.snapshot()
  assert.equal((await collect(snapshot.scan(['changed.js'], false))).length, 1)
  assert.equal((await collect(snapshot.scan(['full tool output'], false))).length, 1)
  assert.deepEqual(optionsSeen.at(-1), { includeTools: true, includeOutputs: true })

  await index.setIncludeOutputs(false)
  await index.warm()
  snapshot = await index.snapshot()
  assert.deepEqual(await collect(snapshot.scan(['full tool output'], false)), [])
  assert.equal((await collect(snapshot.scan(['changed.js'], false))).length, 1)
  assert.deepEqual(optionsSeen.at(-1), { includeTools: true, includeOutputs: false })

  await index.setIncludeTools(false)
  await index.warm()
  snapshot = await index.snapshot()
  assert.deepEqual(await collect(snapshot.scan(['changed.js'], false)), [])
  assert.deepEqual(await collect(snapshot.scan(['full tool output'], false)), [])
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, 'index-options.json'), 'utf8')), { includeTools: false, includeOutputs: false })
})

test('an output option changed during indexing is reconciled after the active build', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'search-index-output-race-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const filename = path.join(directory, 'index.sqlite')
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const secondCore = Promise.withResolvers()
  let coreCalls = 0
  let optionsSeen
  const index = createDiskIndex({
    filename,
    catalog: async () => [{ header: { id: 's1', createdAt: 10, cwd: '/ws' }, sizeBytes: 100, eventCount: 2 }],
    readLive: () => undefined,
    async readStage(record, _events, stage, baseEntry, _cachedExtras, options) {
      if (stage === 'core') {
        coreCalls++
        if (coreCalls === 1) {
          entered.resolve()
          await release.promise
        } else if (coreCalls === 2) {
          secondCore.resolve()
        }
        return { entry: { id: record.header.id, createdAt: 10, title: 'core', questions: [] } }
      }
      if (stage === 'extras') return { entry: baseEntry }
      optionsSeen = options
      const entry = structuredClone(baseEntry)
      if (options.includeOutputs) {
        entry.questions.push({ turn: 1, parts: [], paragraphs: [{ kind: 'tool-output', text: 'late enabled output', files: [] }] })
      }
      return { entry }
    },
  })

  const initial = index.warm()
  await entered.promise
  await index.setIncludeOutputs(true)
  release.resolve()
  await initial
  await secondCore.promise
  await index.warm()
  assert.deepEqual(optionsSeen, { includeTools: false, includeOutputs: true })
  const snapshot = await index.snapshot()
  assert.equal((await collect(snapshot.scan(['late enabled output'], false))).length, 1)
})

test('upgrade pipeline runs migrate -> backfill -> normal update in strict order', async (t) => {
  const { DatabaseSync } = await import('node:sqlite')
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'search-index-upgrade-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const filename = path.join(directory, 'index.sqlite')

  // Seed a legacy SQLite DB (no stage column) with one v1 row and one v2 row.
  const seed = new DatabaseSync(filename)
  seed.exec([
    'CREATE TABLE sessions (id TEXT NOT NULL UNIQUE, created INTEGER NOT NULL, signature TEXT, payload TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0)',
    'CREATE VIRTUAL TABLE body USING fts5(text, tokenize="trigram case_sensitive 1")',
    'CREATE TABLE metadata (key TEXT PRIMARY KEY, value INTEGER NOT NULL)',
  ].join(';'))
  const v1Header = { id: 's-v1', createdAt: 100, cwd: '/old-ws' }
  const v2Header = { id: 's-v2', createdAt: 200, cwd: '/ws-two' }
  const v1Payload = {
    id: 's-v1', cwd: '/old-ws', createdAt: 100, title: 'legacy v1 title',
    questions: [{ turn: 1, seq: 1, time: 100, parts: [{ seq: 1, time: 100, text: 'v1 input', files: [] }], paragraphs: [{ seq: 2, kind: 'text', text: 'v1 output', files: [] }] }],
  }
  const v2Payload = {
    id: 's-v2', cwd: '/ws-two', createdAt: 200, title: 'legacy v2 title',
    questions: [{ turn: 1, seq: 1, time: 200, parts: [{ seq: 1, time: 200, text: 'v2 input', files: [] }], paragraphs: [{ seq: 2, kind: 'text', text: 'v2 output', files: [] }] }],
  }
  const ins = seed.prepare('INSERT INTO sessions (id,created,signature,payload) VALUES (?,?,?,?) RETURNING rowid')
  const insBody = seed.prepare('INSERT INTO body (rowid,text) VALUES (?,?)')
  const r1 = ins.get('s-v1', 100, JSON.stringify([1, v1Header, 'old-rev-1']), JSON.stringify(v1Payload))
  insBody.run(r1.rowid, 'legacy v1 title\nv1 input\nv1 output')
  const r2 = ins.get('s-v2', 200, JSON.stringify([2, v2Header, 'old-rev-2']), JSON.stringify(v2Payload))
  insBody.run(r2.rowid, 'legacy v2 title\nv2 input\nv2 output')
  seed.exec("INSERT INTO metadata VALUES ('revision', 500), ('unreadable', 0), ('limited_capacity', 0)")
  seed.close()

  const callOrder = []
  const index = createDiskIndex({
    filename,
    catalog: async () => [
      // v1 session moved cwd -> migrate should update cwd + backfill extras (no core re-read!)
      { header: { id: 's-v1', createdAt: 100, cwd: '/new-ws' }, sizeBytes: 1000, eventCount: 10, revision: 'new-proc-rev-1' },
      // v2 session -> migrate directly to stage 3 (zero reads, zero backfill!)
      { header: { id: 's-v2', createdAt: 200, cwd: '/ws-two' }, sizeBytes: 2000, eventCount: 20, revision: 'new-proc-rev-2' },
      // brand new session -> normal update (core then extras) AFTER migrate + backfill
      { header: { id: 's-new', createdAt: 300, cwd: '/ws-new' }, sizeBytes: 3000, eventCount: 30, revision: 'new-proc-rev-3' },
    ],
    readLive: () => undefined,
    async readStage(record, _events, stage, baseEntry) {
      callOrder.push(`${stage}:${record.header.id}`)
      if (stage === 'core') {
        return {
          entry: {
            id: record.header.id, cwd: record.header.cwd, createdAt: record.header.createdAt, title: 'brand new title',
            questions: [{ turn: 1, seq: 1, time: 300, parts: [{ seq: 1, time: 300, text: 'new input', files: [] }], paragraphs: [{ seq: 2, kind: 'text', text: 'new output', files: [] }] }],
          },
          extras: { hasNewErr: true },
        }
      }
      if (stage === 'extras') {
        const next = structuredClone(baseEntry)
        next.questions[0].paragraphs.push({ seq: 9, kind: 'error', text: `backfilled-err-${record.header.id}`, files: [] })
        return { entry: next }
      }
      return { entry: baseEntry }
    },
  })

  await index.warm()

  // Strict order:
  // 1) migrate ran in-place on s-v1 and s-v2 (0 reads for s-v2, 0 core read for s-v1)
  // 2) backfill ran extras on s-v1 BEFORE normal update
  // 3) normal update ran core -> extras ONLY on s-new
  assert.deepEqual(callOrder, ['extras:s-v1', 'core:s-new', 'extras:s-new'])

  const st = await index.status()
  assert.equal(st.stages.migrate.status, 'done')
  assert.equal(st.stages.migrate.total, 2)
  assert.equal(st.stages.backfill.status, 'done')
  assert.equal(st.stages.backfill.total, 1)

  const snap = await index.snapshot()
  const v1Hits = await collect(snap.scan(['backfilled-err-s-v1'], false))
  assert.equal(v1Hits.length, 1)
  assert.equal(v1Hits[0].cwd, '/new-ws')
  assert.equal((await collect(snap.scan(['v2 output'], false))).length, 1)
  assert.equal((await collect(snap.scan(['new output'], false))).length, 1)

  // Subsequent warm has zero legacy rows and zero changed rows -> 0 calls!
  callOrder.length = 0
  await index.warm()
  assert.deepEqual(callOrder, [])
})

test('incremental warm after restart hydrates coreReady, pre-filters coreTargets, and does not re-read unchanged live sessions', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'search-index-restart-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const filename = path.join(directory, 'index.sqlite')
  const reads = new Map()
  let liveEvents = [{ seq: 1, time: 100, type: 'user/message', data: { content: [{ type: 'text', text: 'live text' }] } }]
  const state = [
    { header: { id: 's1', createdAt: 100, cwd: '/ws' }, sizeBytes: 2048, eventCount: 10 },
    { header: { id: 's2', createdAt: 200, cwd: '/ws' }, sizeBytes: 4096, eventCount: 20 },
  ]
  const makeIndex = () => createDiskIndex({
    filename,
    catalog: async () => state,
    readLive: (id) => (id === 's1' ? liveEvents : undefined),
    async readStage(record, _events, stage, baseEntry) {
      if (stage === 'core') {
        reads.set(record.header.id, (reads.get(record.header.id) || 0) + 1)
        return {
          entry: { id: record.header.id, createdAt: record.header.createdAt, title: 't-' + record.header.id, questions: [] },
          extras: {},
        }
      }
      return { entry: baseEntry }
    },
  })

  await makeIndex().warm()
  assert.deepEqual(Object.fromEntries(reads), { s1: 1, s2: 1 })

  // Simulate process restart with live session s1 unchanged on disk.
  const reopened = makeIndex()
  await reopened.warm()
  assert.deepEqual(Object.fromEntries(reads), { s1: 1, s2: 1 })
  const st = await reopened.status()
  assert.equal(st.coreReady, true)
  assert.ok(st.builtAt > 0)

  // Live session s1 receives a new in-process event before disk flush -> only s1 is re-read!
  liveEvents = [...liveEvents, { seq: 2, time: 200, type: 'user/message', data: { content: [{ type: 'text', text: 'new live' }] } }]
  await reopened.warm()
  assert.deepEqual(Object.fromEntries(reads), { s1: 2, s2: 1 })
})

async function collect(iterable) {
  const items = []
  for await (const item of iterable) items.push(item)
  return items
}
