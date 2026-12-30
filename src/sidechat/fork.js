import { randomUUID } from 'node:crypto'

const ORIGIN_EVENT = 'plugin:dsh-session-workbench/side-origin'

async function appendOriginRecord(session, type, data) {
  const { appendPluginRecord } = await import('@deepseek-ai/dsh-session-store')
  appendPluginRecord(session, type, data)
}

function safeCut(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${label} must be a non-negative safe integer`)
  return value
}

function observedEvents(source) {
  return source.data.readEvents(0, source.persistedEventCount ?? source.cursor + 1)
}

function latestStartedCut(events) {
  let started = false
  for (const event of events) if (event.type === 'turn/start') started = true
  if (!started || events.length === 0) return { kind: 'latest-started' }
  return { kind: 'exact', seq: events.at(-1).seq }
}

function titleFor(ctx, parentSession) {
  const archived = new Set(ctx.workspaceRegistry?.archivedSessionIds ?? [])
  const live = ctx.sessions?.list?.() ?? []
  const count = live.filter(item => item.header.origin === 'side' && item.header.parentSession === parentSession &&
    item.header.id && !archived.has(item.header.id)).length
  return count > 1 ? '侧聊分支 ' + count : '侧聊分支'
}

function originalCut(source, events) {
  const previous = events.findLast(event => event.type === ORIGIN_EVENT)?.data
  const cut = previous?.sideOriginCut ?? source.inheritedEventCount ?? source.data.inheritedEventCount
  safeCut(cut, 'sideOriginCut')
  if (cut === 0) throw new RangeError('sideOriginCut must be positive')
  return cut
}

function clearInheritedState(ctx, agent, initialTitle) {
  const events = agent.session.snapshotEvents?.() ?? []
  const inherited = agent.session.inheritedEventCount
  if (!Number.isSafeInteger(inherited) || inherited < 0) return
  const hasPendingTodos = events.slice(0, inherited).findLast(event => event.type === 'todo/write')
    ?.data?.todos?.some(todo => todo.status !== 'completed') === true
  const projection = ctx.get ? ctx.get('sessionProjections') : ctx.sessionProjections
  const projections = projection?.getProjections?.(agent.session, ['todos', 'plan', 'goal'])?.values ?? {}
  const titles = ctx.get?.('sessionTitle')
  try {
    if (typeof titles?.rename === 'function') titles.rename(agent.session, initialTitle)
    else agent.session.append('session/title', { title: initialTitle, messageSeqs: [], source: { kind: 'user' } })
  } catch (error) { ctx.logger?.warn?.('侧聊分支标题设置失败', error) }
  if ((projections.todos?.length ?? 0) > 0 || hasPendingTodos) agent.session.append('todo/write', { todos: [] })
  if (projections.plan?.active === true || projections.plan?.pending === true) agent.session.append('plan/mode', { active: false })
  if (projections.goal?.goal) {
    const goal = projections.goal
    agent.session.append('goal/change', {
      kind: 'goal/change', version: 1, operation: 'clear',
      cleared: { id: goal.goal.id, revision: goal.goal.revision + 1 },
      clearedAt: Math.max(Date.now(), goal.updatedAt ?? 0),
    })
  }
}

/**
 * Fork an existing side conversation while preserving its original main-session parent.
 * `atSeq`, when supplied, is an inclusive event sequence in the side conversation.
 */
export async function forkSidechat(ctx, sessionId, atSeq, writeRecord = appendOriginRecord) {
  let parentSession
  let sideOriginCut
  const plan = async (source, snapshot) => {
    if (source.header?.origin !== 'side' || typeof source.header.parentSession !== 'string') {
      throw new Error('请选择已有侧聊')
    }
    parentSession = source.header.parentSession
    const events = snapshot ?? await observedEvents(source)
    sideOriginCut = originalCut(source, events)
    let cut
    if (atSeq === undefined) cut = latestStartedCut(events)
    else {
      const seq = safeCut(atSeq, 'atSeq')
      if (seq < sideOriginCut) throw new RangeError('请从侧聊自身的轮次创建分支')
      if (events[seq]?.seq !== seq) throw new RangeError('atSeq 超出已保存的侧聊事件范围')
      cut = { kind: 'exact', seq }
    }
    return {
      cut,
      meta: { origin: 'side', parentSession },
      beforePresetMount: (_agentCtx, agent) => { agent.inbox?.clear?.() },
      afterPresetMount: (agentCtx, agent) => {
        clearInheritedState(agentCtx, agent, titleFor(ctx, parentSession))
        return writeRecord(agent.session, ORIGIN_EVENT, {
          version: 1,
          sideOriginCut,
          sourceSideSession: sessionId,
          parentSession,
        })
      },
    }
  }
  const result = ctx.sessionController?.forkSession
    ? await ctx.sessionController.forkSession(sessionId, plan)
    : await createFromSeed(ctx, sessionId, plan)
  return { id: result.sessionId, parentSession }
}

// 0.3 exposes the seed builder and agent setup hooks separately.
async function createFromSeed(ctx, sessionId, plan) {
  if (!ctx.agents?.create || !ctx.sessionQuery?.observeSession || !ctx.agentDefaultModel) {
    throw new Error('此版本的宿主缺少创建侧聊分支的接口')
  }
  const [{ buildForkSeed }, { installModelSelection }] = await Promise.all([
    import('@deepseek-ai/dsh-session'), import('@deepseek-ai/dsh-agent'),
  ])
  const source = await ctx.sessionQuery.observeSession(sessionId)
  try {
    const events = await observedEvents(source)
    const selected = await plan(source, events)
    const cut = selected.cut.seq
    if (!Number.isSafeInteger(cut) || !events.some(e => e.seq <= cut && e.type === 'turn/start')) {
      throw new Error('没有可分叉的轮次')
    }
    const seed = buildForkSeed(events, cut)
    const preset = await ctx.agentPresets?.resolve(source.projections?.values.agentPreset ?? undefined)
    const child = 'session-' + randomUUID()
    const workspaces = ctx.workspaceRegistry.list()
    const workspace = workspaces.find(w => w.sessionIds.includes(sessionId)) ??
      workspaces.find(w => w.sessionIds.includes(selected.meta.parentSession))
    const defaults = ctx.agentDefaultModel
    await ctx.agents.create({
      sessionId: child, seed, inheritedEventCount: cut + 1,
      parentSource: { sessionId, endSeq: cut + 1 },
      meta: { ...selected.meta, isSeeded: true, ...(source.header.cwd && { cwd: source.header.cwd }),
        ...(preset && { agentPreset: preset.id }) },
      agentOptions: {
        get provider() { return defaults.currentSelection().provider },
        get model() { return defaults.currentSelection().model },
        get reasoningEffort() { return defaults.currentSelection().reasoningEffort },
      },
      setup: async (scope, agent) => {
        selected.beforePresetMount(scope, agent)
        installModelSelection(scope)
        if (preset) await ctx.agentPresets.mount(scope, preset.id)
        await selected.afterPresetMount(scope, agent)
      },
    })
    await workspace?.attachSession(child)
    return { sessionId: child }
  } finally {
    source[Symbol.dispose]?.()
  }
}

/** Return the original main-session cut stored by a sidechat fork, or its direct fork boundary. */
export function sideOriginCut(events, inheritedEventCount) {
  const value = Array.isArray(events)
    ? events.findLast(event => event?.type === ORIGIN_EVENT && event.ignorable === true)?.data?.sideOriginCut
    : undefined
  return Number.isSafeInteger(value) && value > 0 ? value : inheritedEventCount
}

export const SIDE_ORIGIN_EVENT = ORIGIN_EVENT
