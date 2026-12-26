import { requestApproval } from './approval.js'
import { randomUUID } from 'node:crypto'
import { isAbsolute, relative, sep } from 'node:path'
import { actionGroup, failure, MESSAGE, PROJECT_ID, SESSION_ID } from '../tools.js'
import { assertSession, findSession, projectScope, relay, scopeDirectory, senderProject } from './sessions.js'
import { mainDirectory, sessionWorkspace } from '../manager/compat/workspaces.js'
import { createPreparedWorkspace, defaultWorkspace, prepareWorkspace, projectView, resolveProject } from './workspaces.js'
import { createHotRelocation } from './hot-relocation.js'

export const projectServices = ['tools', 'agents', 'sessions', 'sessionQuery', 'sessionController', 'workspaceRegistry', 'workspaceController']

const NAME = { type: 'string', minLength: 1, maxLength: 120 }
const PATH = { type: 'string', minLength: 1, maxLength: 4096, description: 'Absolute path on the DSH host. Omit for a managed directory.' }

export function applyProjects(ctx, moves) {
  const hot = createHotRelocation(ctx, moves)
  let projectMutations = Promise.resolve()
  function mutate(task, signal) {
    const operation = projectMutations.then(() => {
      signal.throwIfAborted()
      return task()
    })
    projectMutations = operation.catch(() => {})
    return operation
  }

  const group = actionGroup(ctx, 'project', 'Manage DSH projects, create sessions and move them between projects. Use "default" for default chat.')
  group.add('list',
    'Get project IDs, directories and the current project.',
    {}, [], async (_args, caller, signal) => {
      const defaultChat = await defaultWorkspace(ctx, signal)
      const projects = ctx.workspaceRegistry.list()
      return {
        current_project_id: sessionWorkspace(ctx.workspaceRegistry, caller.id, caller.cwd)?.id ?? null,
        default_chat: defaultChat ? projectView(defaultChat, ctx.workspaceRegistry) : null,
        projects: projects.map(project => projectView(project, ctx.workspaceRegistry)),
      }
    })

  group.add('create',
    'Create a project. Omit path for a managed directory.',
    { name: NAME, path: PATH }, ['name'],
    async ({ name, path }, _caller, signal, { agent, callId }) => {
      const plan = await prepareWorkspace(ctx, name.trim(), path?.trim())
      if (!plan.existing && path !== undefined) {
        const policy = ctx.get?.('sandboxPolicy')?.resolve({ session: agent.session })
        const inside = policy?.mode === 'workspace-write' && [policy.workspaceRoot, ...(policy.additionalWritableRoots ?? [])]
          .some(root => {
            if (!root) return false
            const child = relative(root, plan.canonicalPath)
            return child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child)
          })
        if (policy?.mode !== 'danger-full-access' && !inside) {
          const allowed = await requestApproval(ctx, agent, {
            toolName: 'workbench_project', callId, signal,
            reason: 'Create a DSH project in an external directory',
            displayReason: {
              en: `Create or open folder for project "${plan.name}" at ${plan.canonicalPath}`,
              'zh-CN': `在 ${plan.canonicalPath} 创建或复用目录并登记项目「${plan.name}」`,
            },
          })
          if (!allowed) throw failure('APPROVAL_DENIED', 'The project creation was not approved.')
        }
      }
      return mutate(() => createPreparedWorkspace(ctx, plan, signal), signal)
    })

  group.add('rename',
    'Keep the directory and sessions in place.',
    { project_id: PROJECT_ID, name: NAME }, ['project_id', 'name'],
    ({ project_id: id, name }, _caller, signal) => mutate(async () => {
      const project = await resolveProject(ctx, id, signal)
      const { workspace } = await ctx.workspaceController.rename({ workspaceId: project.id, title: name.trim() })
      return { project: { project_id: workspace.workspaceId, name: workspace.title, path: workspace.path } }
    }, signal))

  group.add('session_create',
    'Create an independent session. Include message to start work immediately.',
    { project_id: PROJECT_ID, title: NAME, message: MESSAGE }, ['project_id'],
    async ({ project_id: id, title, message }, caller, signal) => {
      const project = await mutate(() => resolveProject(ctx, id, signal, true), signal)
      signal.throwIfAborted()
      const created = await ctx.sessionController.create({ workspaceId: project.id, sessionId: `session-${randomUUID()}` })
      const sessionId = created.sessionId
      const result = { session_id: sessionId, project_id: project.id }
      try {
        signal.throwIfAborted()
        if (title !== undefined) await ctx.sessionController.rename({ sessionId, title: title.trim() })
        if (message === undefined) return { ...result, state: 'created' }
        const found = await ctx.sessionController.resolveAgent(sessionId)
        signal.throwIfAborted()
        if ('error' in found) throw found.error
        const scope = projectScope(ctx.workspaceRegistry, project)
        assertSession(sessionId, found.agent.session.header, scope)
        const input = relay(caller.id, message, senderProject(ctx, caller, scope))
        found.agent.followup(input)
        return { ...result, state: 'queued', message_id: input.id }
      } catch (error) {
        signal.throwIfAborted()
        throw new Error(`Session "${sessionId}" was created in project "${project.id}", but setup did not finish: ${error.message}`, { cause: error })
      }
    })

  group.add('session_move',
    'Move with history. Set source_project_id outside your workspace. The current session switches after this batch and continues automatically. Only set stop_running for another session.',
    { session_id: SESSION_ID, target_project_id: PROJECT_ID, source_project_id: PROJECT_ID, stop_running: { type: 'boolean' } },
    ['session_id', 'target_project_id'],
    async ({ session_id: sessionId, target_project_id: id, source_project_id: source, stop_running: stopRunning }, caller, signal, runtime) => {
      const scope = await scopeDirectory(ctx, caller, source, signal)
      const { cwd: directory } = await findSession(ctx, sessionId, scope, signal)
      const target = await mutate(() => resolveProject(ctx, id, signal, true), signal)
      const targetPath = mainDirectory(ctx.workspaceRegistry, target)
      const sourceProject = sessionWorkspace(ctx.workspaceRegistry, sessionId, directory)
      signal.throwIfAborted()
      if (sessionId === caller.id && (targetPath !== directory || (scope.registry && sourceProject?.id !== target.id))) {
        const { agent, callId } = runtime
        if (typeof runtime.concludeTurn !== 'function' || !hot.supports(agent)) {
          throw failure('HOT_MOVE_UNAVAILABLE', 'This Web runtime does not support current-session relocation.')
        }
        const current = hot.inProgress(sessionId, target.id)
        if (current) return current
        const mode = ctx.get?.('sandboxPolicy')?.resolve({ session: agent.session })?.mode
        if (mode !== 'danger-full-access') {
          const allowed = await requestApproval(ctx, agent, {
            toolName: 'workbench_project', callId, signal,
            reason: 'Change the current session working directory',
            displayReason: {
              en: `Move this session from ${sourceProject?.title ?? directory} to ${target.title} (${targetPath})`,
              'zh-CN': `将当前会话从「${sourceProject?.title ?? directory}」移到「${target.title}」（${targetPath}）`,
            },
          })
          if (!allowed) throw failure('APPROVAL_DENIED', 'The project change was not approved.')
        }
        signal.throwIfAborted()
        return hot.schedule({ agent, callId, directory, sourceProject, target, runtime, signal })
      }
      const result = await moves.moveSession(sessionId, target, { expectedCwd: directory, sourceProjectId: sourceProject?.id ?? null, stopRunning, callerId: caller.id })
      return {
        session_id: sessionId, project_id: target.id,
        state: result.already ? 'already' : 'moved',
        ...(result.notes?.length && { notes: result.notes }),
      }
    })

  group.add('session_move_status',
    'Check arrival in the target project or historical pending moves.',
    { session_id: SESSION_ID, project_id: PROJECT_ID }, ['session_id', 'project_id'],
    async ({ session_id: sessionId, project_id: id }, _caller, signal) => {
      const target = await resolveProject(ctx, id, signal)
      const current = await hot.status(sessionId)
      if (current?.project_id === target.id && (current.state !== 'moved' || target.sessionIds.includes(sessionId))) return current
      const pending = await moves.pendingMove(sessionId)
      const state = target.sessionIds.includes(sessionId) ? 'moved'
        : pending && pending.targetPath === mainDirectory(ctx.workspaceRegistry, target) ? 'historical_pending' : 'not_moved'
      return { session_id: sessionId, project_id: target.id, state }
    })
  group.install()
}
