import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSessionTransfer, importSessionTransfer, validateSessionTransfer } from '../src/manager/session-transfer.js'

test('transfer round-trip preserves events before, at, and after a compaction checkpoint', async (t) => {
  const workspacePath = await mkdtemp(join(tmpdir(), 'dsm-session-transfer-'))
  t.after(() => rm(workspacePath, { recursive: true, force: true }))

  const header = {
    version: 4, id: 'source-session', cwd: 'C:/old-workspace',
    createdAt: 1700000000000, parentSession: 'old-parent', isSeeded: false, delegationDepth: 1,
  }
  const events = [
    { seq: 0, time: 1700000000000, type: 'user/message', data: { id: 'm0', role: 'user', content: [{ type: 'text', text: 'before compaction' }], source: { kind: 'user' } }, surfaceOp: 'append' },
    { seq: 1, time: 1700000000001, type: 'user/message', data: { id: 'm1', role: 'user', content: [{ type: 'text', text: 'more pre-compaction history' }], source: { kind: 'user' } }, surfaceOp: 'append' },
    { seq: 2, time: 1700000000002, type: 'compaction/start', data: { compactionId: 'compact-1', turn: null } },
    { seq: 3, time: 1700000000003, type: 'compaction/summary', data: {
      compactionId: 'compact-1', summary: [{ type: 'text', text: 'checkpoint summary' }],
      shadowedRange: { start: 0, end: 1 }, shadowedSeqs: [0, 1], shadowedTokenCount: 8, provider: 'fixture', model: 'fixture',
    } },
    { seq: 4, time: 1700000000004, type: 'user/message', data: {
      id: 'm2', role: 'user', content: [{ type: 'text', text: 'checkpoint summary' }],
      source: { kind: 'compact-checkpoint', compactionId: 'compact-1' },
    }, surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 }, sourceEventSeqs: [0, 1] },
    { seq: 5, time: 1700000000005, type: 'compaction/end', data: { compactionId: 'compact-1', turn: null } },
    { seq: 6, time: 1700000000006, type: 'user/message', data: { id: 'm3', role: 'user', content: [{ type: 'text', text: 'after compaction' }], source: { kind: 'user' } }, surfaceOp: 'append' },
  ]
  const archive = createSessionTransfer(header, events)
  const stored = new Map()
  const workspace = { id: 'workspace-1', path: workspacePath, sessionIds: [], async attachSession(id) { this.sessionIds.push(id) } }
  const workspaceRegistry = { list: () => [workspace], headers: new Map(), sessionPaths: new Map() }
  let flushed = false
  let closed = false
  const sessionPersistence = {
    async create(newHeader, options) {
      assert.equal(stored.has(newHeader.id), false)
      assert.deepEqual(options, { inheritedEventCount: 0 })
      const session = { header: newHeader, events: [] }
      stored.set(newHeader.id, session)
      return {
        async append(batch) { session.events.push(...batch) },
        async flush() { flushed = true },
        async close() { closed = true },
      }
    },
    async open() {},
    async stat(id) { return stored.has(id) ? { header: stored.get(id).header } : undefined },
  }

  const result = await importSessionTransfer({ archive, workspacePath, workspaceRegistry, sessionPersistence })
  assert.notEqual(result.sessionId, header.id)
  assert.equal(result.workspacePath, workspacePath)
  assert.equal(result.eventCount, events.length)
  const imported = stored.get(result.sessionId)
  assert.equal(imported.header.cwd, workspacePath)
  assert.equal(imported.header.parentSession, undefined)
  assert.equal(imported.header.isSeeded, false)
  assert.equal(imported.header.seedLength, undefined)
  assert.equal(imported.header.delegationDepth, 0)
  assert.deepEqual(imported.events, events)
  assert.equal(flushed, true)
  assert.equal(closed, true)
  assert.deepEqual(createSessionTransfer(imported.header, imported.events).events, events)
  assert.deepEqual(workspace.sessionIds, [result.sessionId])
})

test('import requires a registered existing workspace and never creates on failure', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsm-session-transfer-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const archive = createSessionTransfer({ version: 4, id: 's1', createdAt: 1, isSeeded: false, delegationDepth: 0 }, [])
  let creates = 0
  const sessionPersistence = { async create() { creates++ }, async open() {}, async stat() {} }

  await assert.rejects(importSessionTransfer({
    archive, workspacePath: root,
    workspaceRegistry: { list: () => [] }, sessionPersistence,
  }), { code: 'DSM_TRANSFER_WORKSPACE_UNKNOWN' })
  assert.equal(creates, 0)
})

test('seeded fork keeps the inherited cut and end-seed marker', async (t) => {
  const workspacePath = await mkdtemp(join(tmpdir(), 'dsm-session-transfer-'))
  t.after(() => rm(workspacePath, { recursive: true, force: true }))
  const events = [
    { seq: 0, time: 1, type: 'session/end-seed', data: { inherited: true } },
    { seq: 1, time: 2, type: 'user/message', data: { text: 'fork continuation' }, surfaceOp: 'append' },
  ]
  const archive = createSessionTransfer({ version: 4, id: 'fork-source', cwd: workspacePath, createdAt: 1, isSeeded: true, delegationDepth: 1 }, events, 0)
  const stored = new Map()
  let receivedOptions
  const workspace = { path: workspacePath, sessionIds: [], async attachSession(id) { this.sessionIds.push(id) } }
  const workspaceRegistry = { list: () => [workspace], headers: new Map(), sessionPaths: new Map() }
  const sessionPersistence = {
    async create(header, options) {
      receivedOptions = options
      const item = { header, events: [] }
      stored.set(header.id, item)
      return {
        async append(batch) { item.events.push(...batch) }, async flush() {}, async close() {},
      }
    },
    async open() {},
    async stat(id) { return stored.has(id) ? { header: stored.get(id).header } : undefined },
  }
  const result = await importSessionTransfer({ archive, workspacePath, workspaceRegistry, sessionPersistence })
  assert.deepEqual(receivedOptions, { inheritedEventCount: 0 })
  assert.equal(stored.get(result.sessionId).header.isSeeded, true)
  assert.deepEqual(stored.get(result.sessionId).events, events)
  assert.equal(validateSessionTransfer(archive).inheritedEventCount, 0)
})

test('permission overrides from the source are followed by this host defaults', async (t) => {
  const workspacePath = await mkdtemp(join(tmpdir(), 'dsm-session-transfer-'))
  t.after(() => rm(workspacePath, { recursive: true, force: true }))
  const archive = createSessionTransfer({ version: 4, id: 'permission-source', createdAt: 1, isSeeded: false, delegationDepth: 0 }, [
    { seq: 0, time: 1, type: 'permission/preset', data: { preset: 'danger-full-access' } },
    { seq: 1, time: 2, type: 'sandbox/mode', data: { mode: 'danger-full-access' } },
    { seq: 2, time: 3, type: 'approval/policy', data: { policy: 'never' } },
  ])
  const stored = new Map()
  const workspace = { path: workspacePath, sessionIds: [], async attachSession(id) { this.sessionIds.push(id) } }
  const workspaceRegistry = { list: () => [workspace], headers: new Map(), sessionPaths: new Map() }
  const sessionPersistence = {
    async create(header) {
      const item = { header, events: [] }
      stored.set(header.id, item)
      return { async append(batch) { item.events.push(...batch) }, async flush() {}, async close() {} }
    },
    async open() {}, async stat(id) { return stored.has(id) ? { header: stored.get(id).header } : undefined },
  }
  const result = await importSessionTransfer({
    archive, workspacePath, workspaceRegistry, sessionPersistence,
    permissionDefaults: { preset: 'workspace-write', sandbox: 'workspace-write', approval: 'ask' },
  })
  const events = stored.get(result.sessionId).events
  assert.deepEqual(events.slice(0, 3), archive.events)
  assert.deepEqual(events.slice(3).map((event) => [event.type, event.data]), [
    ['permission/preset', { preset: 'workspace-write' }],
    ['sandbox/mode', { mode: 'workspace-write' }],
    ['approval/policy', { policy: 'ask' }],
  ])
})

test('a minimal native DSH header may omit delegationDepth', () => {
  const header = { version: 4, id: 'minimal', createdAt: 1, isSeeded: false }
  assert.deepEqual(validateSessionTransfer(createSessionTransfer(header, [])).header, header)
  for (const invalid of [{ version: 99 }, { delegationDepth: -1 }]) {
    assert.throws(() => validateSessionTransfer(createSessionTransfer({ ...header, ...invalid }, [])), {
      code: 'DSM_TRANSFER_HEADER_INVALID',
    })
  }
})

test('unsupported and malformed transfer archives fail closed', () => {
  assert.throws(() => validateSessionTransfer({ format: 'other', version: 1, header: { id: 'x' }, events: [] }), {
    code: 'DSM_TRANSFER_FORMAT_UNSUPPORTED',
  })
  assert.throws(() => createSessionTransfer({ id: 'x' }, [null]), { code: 'DSM_TRANSFER_EVENTS_INVALID' })
})

test('0.4 import selects workspace ID and appends one environment change without shifting inherited events', async t => {
  const path = await realpath(await mkdtemp(join(tmpdir(), 'dsm-transfer-env-')))
  t.after(() => rm(path, { recursive: true, force: true }))
  const events = [
    { seq: 0, time: 1, type: 'environment/change', data: { id: 'source-env' } },
    { seq: 1, time: 2, type: 'session/end-seed', data: { inherited: true } },
    { seq: 2, time: 3, type: 'user/message', data: { text: 'continue' }, sourceEventSeqs: [0] },
  ]
  const archive = createSessionTransfer({ version: 4, id: 'source', createdAt: 1, isSeeded: true }, events, 1)
  const workspaces = ['a', 'b'].map(id => ({
    id, defaultEnvironmentId: 'env-' + id, sessionIds: [],
    async attachSession(sid) { this.sessionIds.push(sid) },
  }))
  const registry = {
    list: () => workspaces, get: id => workspaces.find(w => w.id === id),
    environments: { mainDirectory: () => path },
  }
  const stored = new Map()
  let createOptions
  const persistence = {
    async create(header, options) {
      createOptions = options
      const record = { header, events: [] }
      stored.set(header.id, record)
      return { async append(batch) { record.events.push(...batch) }, async flush() {}, async close() {} }
    },
    async open() { return { async read() { return [] }, async close() {} } },
    async stat(id) { return stored.get(id) },
  }
  await assert.rejects(importSessionTransfer({ archive, workspacePath: path, workspaceRegistry: registry, sessionPersistence: persistence }), {
    code: 'DSM_WORKSPACE_AMBIGUOUS',
  })
  assert.equal(stored.size, 0)
  const result = await importSessionTransfer({ archive, workspacePath: path, workspaceId: 'b', workspaceRegistry: registry, sessionPersistence: persistence })
  const imported = stored.get(result.sessionId).events
  assert.deepEqual(createOptions, { inheritedEventCount: 1 })
  assert.deepEqual(imported.slice(0, 3), events)
  assert.equal(imported.length, 4)
  assert.deepEqual(imported[3], { seq: 3, time: imported[3].time, type: 'environment/change', data: { id: 'env-b' } })
  assert.deepEqual(workspaces.map(w => w.sessionIds), [[], [result.sessionId]])
  assert.equal(validateSessionTransfer({ ...archive, events: imported }).inheritedEventCount, 1)
  assert.equal(archive.events.length, 3)
})

test('0.3 import preserves environment history as ignorable records and keeps the seed boundary', async t => {
  const path = await realpath(await mkdtemp(join(tmpdir(), 'dsm-transfer-legacy-')))
  t.after(() => rm(path, { recursive: true, force: true }))
  const events = [
    { seq: 0, time: 1, type: 'environment/change', data: { id: 'foreign' } },
    { seq: 1, time: 2, type: 'session/end-seed', data: { inherited: true } },
    { seq: 2, time: 3, type: 'user/message', data: {}, sourceEventSeqs: [0] },
  ]
  const archive = createSessionTransfer({ version: 4, id: 'source', createdAt: 1, isSeeded: true }, events, 1)
  const workspace = { id: 'legacy', path, sessionIds: [], async attachSession(id) { this.sessionIds.push(id) } }
  let imported
  let options
  const persistence = {
    async create(_header, opts) {
      options = opts
      return { async append(batch) { imported = batch }, async flush() {}, async close() {} }
    },
    async open() { return { async read() { return [] }, async close() {} } },
    async stat() {},
  }
  await importSessionTransfer({ archive, workspacePath: path, workspaceRegistry: { list: () => [workspace] }, sessionPersistence: persistence })
  assert.deepEqual(options, { inheritedEventCount: 1 })
  assert.deepEqual(imported, [
    { ...events[0], type: 'dsh-session-workbench/imported-environment', ignorable: true },
    events[1], events[2],
  ])
  assert.equal(events[0].type, 'environment/change')
  assert.equal(validateSessionTransfer({ ...archive, events: imported }).inheritedEventCount, 1)
})

test('failed cold-open or membership publication deletes the newly created session', async t => {
  const path = await realpath(await mkdtemp(join(tmpdir(), 'dsm-transfer-rollback-')))
  t.after(() => rm(path, { recursive: true, force: true }))
  const archive = createSessionTransfer({ version: 4, id: 'source', createdAt: 1, isSeeded: false }, [
    { seq: 0, time: 1, type: 'user/message', data: {} },
  ])
  for (const failure of ['read', 'attach']) {
    const stored = new Map()
    const calls = []
    const workspace = {
      id: 'w', defaultEnvironmentId: 'env', sessionIds: [],
      async attachSession(id) { this.sessionIds.push(id); if (failure === 'attach') throw new Error('attach failed') },
      async detachSession(id) { this.sessionIds = this.sessionIds.filter(x => x !== id) },
    }
    const registry = {
      list: () => [workspace], get: () => workspace,
      environments: { mainDirectory: () => path }, headers: new Map(), sessionPaths: new Map(),
    }
    const persistence = {
      capabilities: () => ({ delete: true }),
      async create(header) {
        stored.set(header.id, { header })
        return { async append() {}, async flush() {}, async close() {} }
      },
      async open() { return { async read() { if (failure === 'read') throw new Error('read failed'); return [] }, async close() { calls.push('close-reader') } } },
      async stat(id) { return stored.get(id) },
      async reserveDeletion(id) {
        calls.push('reserve')
        return { async delete() { calls.push('delete'); stored.delete(id) }, async release() { calls.push('release') } }
      },
    }
    await assert.rejects(importSessionTransfer({ archive, workspacePath: path, workspaceRegistry: registry, sessionPersistence: persistence }), new RegExp(failure + ' failed'))
    assert.deepEqual(calls, ['close-reader', 'reserve', 'delete', 'release'])
    assert.equal(stored.size, 0)
    assert.deepEqual(workspace.sessionIds, [])
    assert.equal(registry.headers.size, 0)
    assert.equal(registry.sessionPaths.size, 0)
  }
})
