import assert from 'node:assert/strict'
import { test } from 'node:test'
import { byDirectory, destinationEvents, mainDirectory, sessionWorkspace, workspaceLookup } from '../src/manager/compat/workspaces.js'
import { matchesDirectory, projectScope, senderProject } from '../src/projects/sessions.js'

function modernRegistry() {
  const directories = new Map([['env-a', '/shared'], ['env-b', '/shared']])
  const workspaces = [
    { id: 'a', defaultEnvironmentId: 'env-a', sessionIds: ['sa'] },
    { id: 'b', defaultEnvironmentId: 'env-b', sessionIds: ['sb'] },
  ]
  return {
    directories, workspaces, list: () => workspaces,
    get: id => workspaces.find(w => w.id === id),
    resolveBySession: id => workspaces.find(w => w.sessionIds.includes(id)),
    environments: { mainDirectory: id => directories.get(id) },
  }
}

test('0.4 workspace membership isolates shared directories and never guesses unbound owners', () => {
  const registry = modernRegistry()
  const [a, b] = registry.workspaces
  const lookup = workspaceLookup(registry)
  assert.equal(sessionWorkspace(registry, 'sa', '/shared'), a)
  assert.equal(sessionWorkspace(registry, 'sb', '/shared'), b)
  assert.equal(sessionWorkspace(registry, 'unknown', '/shared'), undefined)
  assert.equal(lookup('sb', '/shared'), b)
  assert.equal(lookup('unknown', '/shared'), undefined)
  assert.equal(matchesDirectory({ id: 'sb', cwd: '/shared' }, projectScope(registry, a)), false)
  assert.equal(matchesDirectory({ id: 'sb', cwd: '/shared' }, projectScope(registry, b)), true)
  assert.equal(matchesDirectory({ id: 'unknown', cwd: '/shared' }, projectScope(registry, a)), false)
  assert.equal(senderProject({ workspaceRegistry: registry }, { id: 'sa', cwd: '/shared' }, projectScope(registry, b)), 'a')
})

test('main directory changes do not change ownership; path selection rejects ambiguity and stale IDs', () => {
  const registry = modernRegistry()
  const [a, b] = registry.workspaces
  assert.throws(() => byDirectory(registry, '/shared'), { code: 'DSM_WORKSPACE_AMBIGUOUS' })
  assert.equal(byDirectory(registry, '/shared', 'b'), b)
  registry.directories.set('env-a', '/new')
  assert.equal(mainDirectory(registry, a), '/new')
  assert.equal(sessionWorkspace(registry, 'sa', '/shared'), a)
  assert.equal(workspaceLookup(registry)('sa', '/shared'), a)
  assert.throws(() => byDirectory(registry, '/shared', 'a'), { code: 'DSM_WORKSPACE_CHANGED' })
  assert.equal(byDirectory(registry, '/shared'), b)
  assert.equal(byDirectory(registry, '/new', 'a'), a)
})

test('0.3 legacy registries still resolve by exact cwd', () => {
  const a = { id: 'a', path: '/a', sessionIds: [] }
  const registry = { list: () => [a], get: id => id === 'a' ? a : undefined }
  assert.equal(mainDirectory(registry, a), '/a')
  assert.equal(sessionWorkspace(registry, 'old', '/a'), a)
  assert.equal(workspaceLookup(registry)('old', '/a'), a)
  assert.equal(byDirectory(registry, '/a'), a)
  assert.equal(matchesDirectory({ id: 'old', cwd: '/a' }, projectScope(registry, a)), true)
})

test('destination changes append once using the last binding and preserve event sequence', () => {
  const events = [
    { seq: 0, type: 'environment/change', data: { id: 'old' } },
    { seq: 1, type: 'user/message', data: {} },
  ]
  const changed = destinationEvents(events, 'new')
  assert.equal(events.length, 2)
  assert.equal(changed.length, 3)
  assert.deepEqual(changed[2], { seq: 2, time: changed[2].time, type: 'environment/change', data: { id: 'new' } })
  assert.equal(destinationEvents(changed, 'new'), changed)
  assert.equal(destinationEvents(events, undefined), events)
  const unbound = [events[1]]
  assert.equal(destinationEvents(unbound, 'new'), unbound)
})
