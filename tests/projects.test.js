import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { applyProjects } from '../src/projects/index.js'
import { findSession, scopeDirectory } from '../src/projects/sessions.js'
import { projectView } from '../src/projects/workspaces.js'

async function setup() {
  const root = await mkdtemp(join(process.cwd(), '.test-projects-'))
  const projectAPath = join(root, 'project-a')
  const projectBPath = join(root, 'project-b')
  await Promise.all([mkdir(projectAPath), mkdir(projectBPath)])
  const projects = [
    { id: 'project-a', title: 'Project A', path: projectAPath, sessionIds: ['s-a'] },
    { id: 'project-b', title: 'Project B', path: projectBPath, sessionIds: [] },
    { id: 'default-project', title: 'Default chat', path: root, sessionIds: ['s-default'] },
  ]
  const tools = new Map()
  const headers = new Map([
    ['s-a', { id: 's-a', cwd: projectAPath }],
    ['s-b', { id: 's-b', cwd: projectBPath }],
    ['s-default', { id: 's-default', cwd: root }],
  ])
  const created = []
  const renamed = []
  const moves = new Map()
  const moveCalls = []
  const approvalRequests = []
  let approvalDecision = 'allowed-once'
  let defaultWorkspace
  let nextId = 0
  const continuation = []
  const ctx = {
    tools: { register: tool => tools.set(tool.name, tool) },
    workspaceRegistry: {
      list: () => projects,
      get: id => projects.find(project => project.id === id),
      create: async (path, title) => {
        const workspace = { id: `project-new-${++nextId}`, path, title, sessionIds: [] }
        projects.push(workspace)
        created.push(workspace)
        return workspace
      },
    },
    workspaceController: {
      initializeDefault: async () => defaultWorkspace ? { workspace: { workspaceId: defaultWorkspace.id } } : undefined,
      rename: async ({ workspaceId, title }) => {
        const workspace = projects.find(project => project.id === workspaceId)
        if (!workspace) return undefined
        workspace.title = title
        renamed.push({ workspaceId, title })
        return { workspace: { workspaceId, title, path: workspace.path } }
      },
    },
    sessions: { get: id => headers.has(id) ? { header: headers.get(id) } : undefined },
    sessionQuery: {
      filterSessions: async filters => [...headers.values()]
        .filter(header => filters.every(({ kind, values }) => values.includes(header[kind])))
        .map(header => ({ header })),
    },
    sessionController: {
      create: async ({ workspaceId, sessionId }) => {
        const header = { id: sessionId, cwd: projects.find(project => project.id === workspaceId).path }
        headers.set(sessionId, header)
        return { sessionId }
      },
      rename: async () => {},
      resolveAgent: async id => ({ agent: {
        session: { header: headers.get(id), snapshotEvents: () => [] },
        inbox: { nextTurn: [] },
        followup() {},
        queueSessionRelocation: async message => { continuation.push(message) },
        wakeSessionInbox() {},
        whenIdle: async () => {},
      } }),
    },
    agents: {
      withSessionRelocation: async (_id, _options, relocate) => relocate(),
      supportsHotSessionRelocation: () => true,
      async scheduleSessionRelocation(agent, relocate) {
        await agent.whenIdle()
        return relocate(new AbortController().signal)
      },
    },
    get: key => key === 'approval'
      ? { request: async request => { approvalRequests.push(request); return approvalDecision } }
      : key === 'sandboxPolicy' ? { resolve: () => ({ mode: 'workspace-write' }) }
      : key === 'sessionPersistence' ? { root: join(root, 'sessions') } : undefined,
  }
  const moveApi = {
    moveSession: async (id, target, { expectedCwd, transaction } = {}) => {
      moveCalls.push({ id, target: target.id, expectedCwd })
      const result = moves.get(id) || { moved: true }
      if (result.moved) {
        const oldPath = headers.get(id)?.cwd
        const old = projects.find(project => project.path === oldPath)
        if (old) old.sessionIds = old.sessionIds.filter(item => item !== id)
        target.sessionIds.push(id)
        headers.set(id, { ...headers.get(id), cwd: target.path })
        await transaction?.commit()
      }
      return result
    },
    pendingMove: async id => moves.get(id)?.queued ? { targetPath: projects.find(project => project.path !== headers.get(id)?.cwd)?.path } : null,
  }
  applyProjects(ctx, moveApi)
  const exec = (name, args = {}, sessionId = 's-a', runtime = {}) => {
    const agent = runtime.agent || { session: { header: headers.get(sessionId) } }
    return tools.get('workbench_project').execute({ action: name, ...args }, {
      agent, signal: new AbortController().signal, callId: runtime.callId || 'call-project-test',
      concludeTurn: runtime.concludeTurn || (() => {}),
    })
  }
  return { root, projects, projectAPath, projectBPath, headers, tools, created, renamed, moves, moveCalls, continuation, approvalRequests, exec, setApproval: value => { approvalDecision = value }, setDefault: value => { defaultWorkspace = value } }
}

test('lists projects and the default chat', async t => {
  const state = await setup()
  t.after(() => rm(state.root, { recursive: true, force: true }))
  assert.deepEqual([...state.tools.keys()], ['workbench_project'])
  assert.deepEqual(state.tools.get('workbench_project').parameters.properties.action.enum, ['list', 'create', 'rename', 'session_create', 'session_move', 'session_move_status'])
  const listed = await state.exec('list')
  assert.equal(listed.current_project_id, 'project-a')
  assert.deepEqual(listed.projects, [
    { project_id: 'project-a', name: 'Project A', path: state.projectAPath },
    { project_id: 'project-b', name: 'Project B', path: state.projectBPath },
    { project_id: 'default-project', name: 'Default chat', path: state.root },
  ])
  assert.equal(listed.default_chat, null)
  state.setDefault(state.projects[2])
  assert.deepEqual((await state.exec('list')).default_chat, { project_id: 'default-project', name: 'Default chat', path: state.root })
})

test('creates and renames projects', async t => {
  const state = await setup()
  t.after(() => rm(state.root, { recursive: true, force: true }))
  const made = await state.exec('create', { name: 'New project', path: join(state.root, 'new-project') })
  assert.equal(made.created, true)
  assert.deepEqual(made.project, { project_id: 'project-new-1', name: 'New project', path: join(state.root, 'new-project') })
  const renamed = await state.exec('rename', { project_id: 'project-a', name: 'Renamed A' })
  assert.deepEqual(renamed, { project: { project_id: 'project-a', name: 'Renamed A', path: state.projectAPath } })
  assert.deepEqual(state.renamed, [{ workspaceId: 'project-a', title: 'Renamed A' }])
})

test('creates sessions in the selected project and routes defaults by workspace', async t => {
  const state = await setup()
  t.after(() => rm(state.root, { recursive: true, force: true }))
  const inProject = await state.exec('session_create', { project_id: 'project-b', message: 'hello', title: 'First chat' })
  assert.equal(inProject.project_id, 'project-b')
  assert.ok(inProject.session_id)
  assert.equal(inProject.state, 'queued')
  assert.ok(inProject.message_id)
  const inA = await state.exec('session_create', { project_id: 'project-a', message: 'from A' }, 's-a')
  assert.equal(inA.project_id, 'project-a')
  const inB = await state.exec('session_create', { project_id: 'project-b', message: 'from B' }, 's-b')
  assert.equal(inB.project_id, 'project-b')
})

test('moves another session immediately and reports already-completed moves', async t => {
  const state = await setup()
  t.after(() => rm(state.root, { recursive: true, force: true }))
  const moved = await state.exec('session_move', { session_id: 's-a', target_project_id: 'project-b', source_project_id: 'project-a', stop_running: true }, 's-b')
  assert.deepEqual(moved, { session_id: 's-a', project_id: 'project-b', state: 'moved' })
  assert.equal((await state.exec('session_move_status', { session_id: 's-a', project_id: 'project-b' })).state, 'moved')

  await assert.rejects(
    state.exec('session_move', { session_id: 's-a', target_project_id: 'project-b', source_project_id: 'project-b', stop_running: 'true' }, 's-b'),
    { code: 'INVALID_ARGS' },
  )

  state.moves.set('s-default', { already: true, moved: false })
  const already = await state.exec('session_move', { session_id: 's-default', target_project_id: 'project-a', source_project_id: 'default-project' })
  assert.deepEqual(already, { session_id: 's-default', project_id: 'project-a', state: 'already' })
  assert.equal((await state.exec('session_move_status', { session_id: 's-default', project_id: 'project-a' })).state, 'not_moved')
})

test('denies current-session relocation before ending the turn', async t => {
  const state = await setup()
  t.after(() => rm(state.root, { recursive: true, force: true }))
  state.setApproval('denied')
  let concluded = false
  await assert.rejects(
    state.exec('session_move', { session_id: 's-a', target_project_id: 'project-b' }, 's-a', {
      callId: 'self-denied', concludeTurn: () => { concluded = true },
      agent: { session: { header: state.headers.get('s-a') }, whenIdle: async () => {} },
    }),
    { code: 'APPROVAL_DENIED' },
  )
  assert.equal(concluded, false)
  assert.equal(state.moveCalls.length, 0)
  assert.equal(state.approvalRequests[0].callId, 'self-denied')
  assert.equal(state.approvalRequests[0].toolName, 'workbench_project')
})

test('moves the current session after the host boundary and schedules continuation in the destination', async t => {
  const state = await setup()
  t.after(() => rm(state.root, { recursive: true, force: true }))
  let concluded = false
  let releaseIdle
  const idle = new Promise(resolve => { releaseIdle = resolve })
  let idleEntered = false
  const result = await state.exec('session_move', { session_id: 's-a', target_project_id: 'project-b' }, 's-a', {
    callId: 'self-approved',
    concludeTurn() {
      assert.equal(this.callId, 'self-approved')
      concluded = true
    },
    agent: {
      id: 's-a',
      session: { header: state.headers.get('s-a'), snapshotEvents: () => [] },
      whenIdle: async () => { idleEntered = true; await idle },
    },
  })
  assert.deepEqual(result, { session_id: 's-a', project_id: 'project-b', state: 'switching_after_step' })
  assert.equal(concluded, true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(idleEntered, true)
  assert.equal(state.moveCalls.length, 0)
  assert.equal((await state.exec('session_move_status', { session_id: 's-a', project_id: 'project-b' })).state, 'switching_after_step')
  releaseIdle()
  const status = () => state.exec('session_move_status', { session_id: 's-a', project_id: 'project-b' })
  for (let count = 0; count < 100 && (await status()).state !== 'moved'; count++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(state.continuation.length, 1)
  assert.match(state.continuation[0].content[0].text, /"state":"moved"/)
  assert.deepEqual(state.moveCalls, [{ id: 's-a', target: 'project-b', expectedCwd: state.projectAPath }])
  assert.equal((await status()).state, 'moved')
})

test('0.4 project scopes use membership even when directories coincide or change', async () => {
  const projects = [
    { id: 'a', title: 'A', defaultEnvironmentId: 'ea', sessionIds: ['sa'] },
    { id: 'b', title: 'B', defaultEnvironmentId: 'eb', sessionIds: ['sb'] },
  ]
  const dirs = new Map([['ea', '/shared'], ['eb', '/shared']])
  const registry = {
    list: () => projects, get: id => projects.find(p => p.id === id),
    resolveBySession: id => projects.find(p => p.sessionIds.includes(id)),
    environments: { mainDirectory: id => dirs.get(id) },
  }
  const headers = [
    { id: 'sa', cwd: '/shared' }, { id: 'sb', cwd: '/shared' }, { id: 'unbound', cwd: '/shared' },
  ]
  const ctx = {
    workspaceRegistry: registry, sessions: new Map(),
    sessionQuery: { async filterSessions() { return headers.map(header => ({ header })) } },
  }
  const signal = new AbortController().signal
  const scope = await scopeDirectory(ctx, headers[0], undefined, signal)
  assert.equal((await findSession(ctx, 'sa', scope, signal)).id, 'sa')
  await assert.rejects(findSession(ctx, 'sb', scope, signal), { code: 'SESSION_NOT_AVAILABLE' })
  await assert.rejects(findSession(ctx, 'unbound', scope, signal), { code: 'SESSION_NOT_AVAILABLE' })
  dirs.set('ea', '/new')
  assert.deepEqual(projectView(projects[0], registry), { project_id: 'a', name: 'A', path: '/new' })
  assert.equal((await findSession(ctx, 'sa', scope, signal)).cwd, '/shared')
  const bScope = await scopeDirectory(ctx, headers[0], 'b', signal)
  assert.equal((await findSession(ctx, 'sb', bScope, signal)).id, 'sb')
  await assert.rejects(findSession(ctx, 'sa', bScope, signal), { code: 'SESSION_NOT_AVAILABLE' })
})
