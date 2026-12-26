import { randomUUID } from 'node:crypto'
import { failure } from '../tools.js'
import { resolveProject } from './workspaces.js'
import { mainDirectory, sessionWorkspace } from '../manager/compat/workspaces.js'

export function projectScope(registry, project) {
  return typeof registry.resolveBySession === 'function'
    ? { registry, project }
    : mainDirectory(registry, project)
}

export async function scopeDirectory(ctx, caller, projectId, signal) {
  const registry = ctx.workspaceRegistry
  const project = projectId === undefined
    ? registry.resolveBySession?.(caller.id)
    : await resolveProject(ctx, projectId, signal)
  if (project) return projectScope(registry, project)
  const directory = caller.cwd
  if (!directory) throw failure('SESSION_SCOPE', 'Use a session with a working directory or explicitly select a project.')
  return typeof registry.resolveBySession === 'function' ? { registry, cwd: directory } : directory
}

export function matchesDirectory(header, directory) {
  if (!header || header.origin === 'subagent') return false
  if (typeof directory === 'string') return header.cwd === directory
  const owner = directory.registry.resolveBySession(header.id)
  return directory.project ? owner?.id === directory.project.id : !owner && header.cwd === directory.cwd
}

export function assertSession(id, header, directory) {
  if (header?.id !== id || !matchesDirectory(header, directory)) {
    throw failure('SESSION_NOT_AVAILABLE', 'Session is unavailable in the selected project.')
  }
}

export async function findSession(ctx, id, directory, signal) {
  const live = ctx.sessions.get(id)
  if (live) {
    assertSession(id, live.header, directory)
    return live.header
  }
  const records = await ctx.sessionQuery.filterSessions([
    { kind: 'id', values: [id] },
    ...(typeof directory === 'string' ? [{ kind: 'cwd', values: [directory] }] : []),
  ], signal)
  signal.throwIfAborted()
  const header = records.find(record => record.header.id === id)?.header
  assertSession(id, header, directory)
  return header
}

export function relay(sender, text, projectId) {
  const project = projectId ? ` (project_id: ${projectId})` : ''
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    source: Object.freeze({ kind: 'agent-message', form: 'relay', senderSessionId: sender }),
    content: Object.freeze([
      Object.freeze({ type: 'text', text: `Session ${sender}${project} sent a message: ` }),
      Object.freeze({ type: 'text', text }),
    ]),
  })
}

export function senderProject(ctx, caller, targetDirectory) {
  if (typeof targetDirectory !== 'string') {
    const owner = ctx.workspaceRegistry.resolveBySession(caller.id)
    return owner?.id !== targetDirectory.project?.id ? owner?.id : undefined
  }
  return caller.cwd !== targetDirectory
    ? sessionWorkspace(ctx.workspaceRegistry, caller.id, caller.cwd)?.id
    : undefined
}
