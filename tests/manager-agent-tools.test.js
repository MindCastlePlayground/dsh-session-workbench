import test from 'node:test'
import assert from 'node:assert/strict'
import { managerAgentActionNames, registerManagerAgentTools } from '../src/manager/agent-tools.js'

function harness(routeHandlers, options) {
  const tools = new Map()
  const ctx = { tools: { register(definition) { tools.set(definition.name, definition); return () => tools.delete(definition.name) } } }
  registerManagerAgentTools(ctx, routeHandlers, options)
  return tools
}

function caller(origin) { return { session: { header: { id: 'agent-1', origin } } } }
function run(tools, group, action, args, agent = caller('user')) {
  return tools.get('workbench_' + group).execute({ action, ...args }, { agent, callId: 'test-call', signal: new AbortController().signal })
}

test('exposes only routes present in the supplied allowlist and returns parsed route response', async () => {
  let gotMethod
  let gotBody
  const tools = harness({
    '/archived-sessions/sessions': async (req, res) => {
      gotMethod = req[Symbol.asyncIterator] ? 'GET/stream' : 'GET'
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ items: [{ sessionId: 's1' }] }))
    },
    '/archived-sessions/archive': async (req, res) => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      gotBody = JSON.parse(Buffer.concat(chunks).toString())
      res.writeHead(200)
      res.end('{"ok":true}')
    },
  })
  assert.deepEqual([...tools.keys()], ['workbench_inspect', 'workbench_manage'])
  assert.deepEqual(tools.get('workbench_manage').parameters.properties.action.enum, ['archive'])
  assert.deepEqual((await run(tools, 'inspect', 'sessions', {})).data.items[0], { sessionId: 's1' })
  assert.equal(gotMethod, 'GET/stream')
  await assert.rejects(run(tools, 'manage', 'archive', { sessionId: 's1' }), { code: 'APPROVAL_UNAVAILABLE' })
  await assert.rejects(run(tools, 'manage', 'move_many', { sessionIds: ['s1'], targetPath: '/test' }), { code: 'INVALID_ARGS' })
  assert.equal(gotBody, undefined)
})

test('destructive calls use the approval callback with the exact route and audited request', async () => {
  let approval
  let routeCalled = false
  const tools = harness({
    '/archived-sessions/trash/purge': async (req, res) => {
      routeCalled = true
      res.writeHead(200)
      res.end('{"ok":true,"purged":true}')
    },
  }, { approve: async (...args) => { approval = args; return true } })
  const value = await run(tools, 'trash', 'purge', { sessionId: 's-2' })
  assert.equal(value.data.purged, true)
  assert.equal(routeCalled, true)
  assert.equal(approval[1].route, '/archived-sessions/trash/purge')
  assert.equal(approval[1].action, 'trash_purge')
  assert.equal(approval[1].toolName, 'workbench_trash')
  assert.equal(approval[1].callId, 'test-call')
  assert.deepEqual(approval[1].sessionIds, ['s-2'])
  assert.deepEqual(approval[1].request, { sessionId: 's-2' })
})

test('denied approval prevents route execution and subagents cannot invoke tools', async () => {
  let called = false
  const tools = harness({
    '/archived-sessions/delete': async (_req, res) => { called = true; res.writeHead(200); res.end('{}') },
  }, { approve: async () => false })
  await assert.rejects(run(tools, 'manage', 'delete', { sessionId: 's1' }), { code: 'APPROVAL_DENIED' })
  assert.equal(called, false)
  await assert.rejects(run(tools, 'manage', 'delete', { sessionId: 's1' }, caller('subagent')), { code: 'SESSION_SCOPE' })
})

test('rejects unknown input and surfaces HTTP route failures with response details', async () => {
  const tools = harness({
    '/archived-sessions/details': async (_req, res) => { res.writeHead(404); res.end('{"code":"NO_SESSION","error":"missing"}') },
  })
  await assert.rejects(run(tools, 'inspect', 'details', { sessionId: 's1', extra: true }), { code: 'INVALID_ARGS' })
  await assert.rejects(run(tools, 'inspect', 'details', { sessionId: 's1' }), (error) => {
    assert.equal(error.code, 'NO_SESSION')
    assert.equal(error.status, 404)
    assert.deepEqual(error.response, { code: 'NO_SESSION', error: 'missing' })
    return true
  })
})

test('details and export_markdown support res.on(close), GET query params, and text/markdown responses', async () => {
  let closeRegistered = false
  let exportUrl = null
  let exportMethod = null
  const tools = harness({
    '/archived-sessions/details': async (_req, res) => {
      res.on('close', () => { closeRegistered = true })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, id: 's1' }))
    },
    '/archived-sessions/export-md': async (req, res) => {
      exportMethod = req.method
      exportUrl = req.url
      res.on('close', () => {})
      res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' })
      res.end('# Session s1\n\nHello world\n')
    },
  })

  const det = await run(tools, 'inspect', 'details', { sessionId: 's1' })
  assert.equal(det.status, 200)
  assert.equal(det.data.id, 's1')
  assert.equal(closeRegistered, true)

  const exp = await run(tools, 'inspect', 'export_markdown', { sessionId: 's1' })
  assert.equal(exportMethod, 'GET')
  assert.equal(exportUrl, '/archived-sessions/export-md?sessionId=s1')
  assert.equal(exp.status, 200)
  assert.equal(exp.data.markdown, '# Session s1\n\nHello world\n')
  assert.match(exp.data.contentType, /text\/markdown/)
})

test('excludeCaller blocks moving the caller own session via manager tools', async () => {
  const tools = harness({
    '/archived-sessions/move-many': async (_req, res) => { res.writeHead(200); res.end('{"ok":true}') },
  }, { approve: async () => true })
  await assert.rejects(
    run(tools, 'manage', 'move_many', { sessionIds: ['agent-1'], targetPath: '/tmp/proj' }),
    { code: 'USE_SESSION_MOVE' },
  )
})

test('four grouped tools expose all manager actions once and dispose their registrations', () => {
  const tools = new Map()
  const ctx = { tools: { register(tool) {
    assert.ok(!tools.has(tool.name))
    tools.set(tool.name, tool)
    return () => tools.delete(tool.name)
  } } }
  const routes = new Proxy({}, { get: () => () => {} })
  const dispose = registerManagerAgentTools(ctx, routes)
  assert.deepEqual([...tools.keys()], ['workbench_inspect', 'workbench_manage', 'workbench_organize', 'workbench_trash'])
  const actions = []
  for (const [name, tool] of tools) {
    assert.deepEqual(tool.parameters.required, ['action'])
    assert.equal(tool.parameters.additionalProperties, false)
    for (const action of tool.parameters.properties.action.enum) {
      actions.push(name === 'workbench_trash' ? 'trash_' + action : action)
    }
  }
  assert.equal(new Set(actions).size, 38)
  assert.deepEqual(actions.sort(), [...managerAgentActionNames].sort())
  dispose()
  assert.equal(tools.size, 0)
})

test('only selected action fields reach approval and the route, including retention reads vs writes', async () => {
  const bodies = []
  const approvals = []
  const handler = async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    bodies.push(JSON.parse(Buffer.concat(chunks)))
    res.end('{}')
  }
  const tools = harness(new Map([
    ['/archived-sessions/trash/settings', handler],
    ['/archived-sessions/trash/purge-many', handler],
    ['/archived-sessions/auto-archive/settings', handler],
  ]), { approve: async (_agent, details) => { approvals.push(details); return true } })
  await run(tools, 'trash', 'settings', {})
  assert.deepEqual(approvals, [])
  for (const [action, args] of [
    ['settings', { retentionDays: 1 }], ['settings', { sessionIds: ['s1'] }],
    ['purge_many', {}], ['purge_many', { sessionIds: [] }], ['purge_many', { sessionIds: ['s1', ''] }],
    ['constructor', {}], ['__proto__', {}], ['purge_many', { sessionIds: ['s1'], retentionDays: 7 }],
  ]) await assert.rejects(run(tools, 'trash', action, args), { code: 'INVALID_ARGS' })
  await assert.rejects(run(tools, 'manage', 'auto_archive_settings', { inactiveDays: 1 }), { code: 'INVALID_ARGS' })
  assert.deepEqual(bodies, [{}])
  assert.deepEqual(approvals, [])
  await run(tools, 'trash', 'settings', { retentionDays: 0 })
  await run(tools, 'manage', 'auto_archive_settings', { inactiveDays: 0 })
  assert.deepEqual(approvals.map(entry => entry.request), [{ retentionDays: 0 }, { inactiveDays: 0 }])
  assert.deepEqual(bodies, [{}, { retentionDays: 0 }, { inactiveDays: 0 }])
})

test('recycle bin verification checks every log and rejects a misleading per-session filter', async () => {
  let calls = 0
  const tools = harness({
    '/archived-sessions/trash/verify': async (_req, res) => { calls++; res.end('{"healthy":2,"missing":0}') },
  })
  await assert.rejects(run(tools, 'trash', 'verify', { sessionId: 's1' }), { code: 'INVALID_ARGS' })
  assert.equal((await run(tools, 'trash', 'verify', {})).data.healthy, 2)
  assert.equal(calls, 1)
})

test('organized metadata preserves arrays, empty notes and saved filter objects', async () => {
  const echo = async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    res.end(Buffer.concat(chunks).toString())
  }
  const tools = harness({ '/archived-sessions/tags/set': echo, '/archived-sessions/note': echo, '/archived-sessions/filters/save': echo })
  const organize = (action, args) => run(tools, 'organize', action, args)
  const note = { sessionId: 's1', note: '' }
  const tags = { sessionId: 's1', tagIds: [] }
  const saved = { name: 'Review', filters: { view: 'starred' } }
  assert.deepEqual((await organize('note_set', note)).data, note)
  assert.deepEqual((await organize('tag_set', tags)).data, tags)
  assert.deepEqual((await organize('filter_save', saved)).data, saved)
  await assert.rejects(organize('note_get', note), { code: 'INVALID_ARGS' })
  await assert.rejects(organize('filter_save', { ...saved, filters: [] }), { code: 'INVALID_ARGS' })
})
