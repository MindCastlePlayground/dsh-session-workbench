// From DSH 0.4 the main directory is mutable and can be shared. Only the
// membership record owns a session. Older registries used the header cwd.
export function mainDirectory(registry, workspace) {
  if (!workspace) return undefined
  if (workspace.defaultEnvironmentId != null) {
    return registry.environments.mainDirectory(workspace.defaultEnvironmentId)
  }
  return workspace.path
}

export function byDirectory(registry, directory, id) {
  if (id != null) {
    const workspace = typeof registry.get === 'function' ? registry.get(id) : registry.list().find(w => w.id === id)
    if (!workspace || mainDirectory(registry, workspace) !== directory) {
      throw Object.assign(new Error('目标工作区已变更，请重新选择'), { status: 409, code: 'DSM_WORKSPACE_CHANGED' })
    }
    return workspace
  }
  const matches = registry.list().filter(w => mainDirectory(registry, w) === directory)
  if (matches.length > 1) {
    throw Object.assign(new Error('多个工作区共用此目录，请按工作区选择目标'), { status: 409, code: 'DSM_WORKSPACE_AMBIGUOUS' })
  }
  return matches[0]
}

export function sessionWorkspace(registry, id, cwd) {
  if (typeof registry.resolveBySession === 'function') return registry.resolveBySession(id)
  return cwd && registry.list().find(w => mainDirectory(registry, w) === cwd)
}

// Build once per list, including sessions whose original cwd differs from
// the current main directory. Never guess an unassigned session's owner.
export function workspaceLookup(registry) {
  const byId = typeof registry.resolveBySession === 'function'
  const lookup = new Map()
  for (const w of registry.list()) {
    if (byId) {
      for (const id of w.sessionIds) lookup.set(id, w)
    } else lookup.set(w.path, w)
  }
  return (id, cwd) => lookup.get(byId ? id : cwd)
}

// A session follows the last environment/change, even after reattachment.
// Without an existing record the host binds it at its next turn.
export function destinationEvents(events, environmentId) {
  if (!environmentId) return events
  const last = events.findLast(event => event.type === 'environment/change')
  if (!last || last.data?.id === environmentId) return events
  return [...events, {
    seq: events.length, time: Date.now(), type: 'environment/change', data: { id: environmentId },
  }]
}
