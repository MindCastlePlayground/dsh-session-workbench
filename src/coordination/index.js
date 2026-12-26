import { performance } from 'node:perf_hooks'
import { historyPage, messageTurn, recentTurn, sessionTitle } from './history.js'

import { actionGroup, failure, LIMIT, MESSAGE, PROJECT_ID, register, SESSION_ID } from '../tools.js'
import { assertSession, findSession, matchesDirectory, relay, scopeDirectory, senderProject } from '../projects/sessions.js'

export const coordinationServices = ['tools', 'agents', 'sessions', 'sessionQuery', 'sessionController', 'workspaceRegistry', 'workspaceController']

const MAX_WAIT = 120_000
const MAX_HISTORY = 20
const POLL_MS = 250
const FALLBACK_POLL_MS = 2000
const WAKE_EVENTS = new Set(['turn/end', 'user/message', 'turn/start'])
const OUTCOME = {
  IDLE: 'idle',
  INACTIVE: 'inactive',
  ARCHIVED: 'archived',
  SETTLED: 'settled',
  UNCONFIRMED: 'unconfirmed',
  TIMEOUT: 'timeout',
}

function sessionIdOf(target) {
  if (typeof target === 'string') return target
  return target?.id ?? target?.header?.id ?? null
}

function createWaitHub(ctx) {
  const listeners = new Map()
  const notify = (id) => {
    const set = listeners.get(id)
    if (!set) return
    for (const wake of [...set]) wake()
  }
  const hasEvents = typeof ctx.on === 'function'
  if (hasEvents) {
    ctx.on('session/event', (session, event) => {
      const id = sessionIdOf(session)
      if (!id) return
      if (!event?.type || WAKE_EVENTS.has(event.type)) notify(id)
    })
    ctx.on('session/disposed', (session) => {
      const id = sessionIdOf(session)
      if (id) notify(id)
    })
  }
  return {
    hasEvents,
    subscribe(id, wake) {
      let set = listeners.get(id)
      if (!set) {
        set = new Set()
        listeners.set(id, set)
      }
      set.add(wake)
      return () => {
        set.delete(wake)
        if (set.size === 0) listeners.delete(id)
      }
    },
  }
}

function waitForChange({ id, hub, agent, running, armedWhenIdle, waitMs, signal }) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    const startedAt = performance.now()
    let settled = false
    let timer
    let unsubscribe
    let whenIdleResolved = false
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer)
      unsubscribe?.()
      signal.removeEventListener('abort', onAbort)
    }
    const finish = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve({ whenIdleResolvedFast: whenIdleResolved && performance.now() - startedAt < 5 })
    }
    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(signal.reason)
    }

    signal.addEventListener('abort', onAbort, { once: true })
    if (hub.hasEvents) unsubscribe = hub.subscribe(id, finish)

    let usedWhenIdle = false
    if (running && !armedWhenIdle && typeof agent?.whenIdle === 'function') {
      try {
        const idle = agent.whenIdle()
        if (idle && typeof idle.then === 'function') {
          usedWhenIdle = true
          const onIdle = () => {
            whenIdleResolved = true
            finish()
          }
          idle.then(onIdle, onIdle)
        }
      } catch {
        // Ignore synchronous whenIdle failures; fallback timer remains armed.
      }
    }

    const fallbackCap = hub.hasEvents || usedWhenIdle ? FALLBACK_POLL_MS : POLL_MS
    timer = setTimeout(finish, Math.max(0, Math.min(fallbackCap, waitMs)))
  })
}

async function peerDirectory(ctx, caller, id, projectId, signal) {
  if (caller.id === id) throw failure('SESSION_NOT_AVAILABLE', 'Select another independent session.')
  return scopeDirectory(ctx, caller, projectId, signal)
}

function archived(ctx, id) {
  return ctx.workspaceRegistry.archivedSessionIds.includes(id)
}

async function observe(ctx, directory, id, signal) {
  const live = ctx.sessions.get(id)
  if (live) {
    assertSession(id, live.header, directory)
    return { events: live.snapshotEvents(), inherited: live.inheritedEventCount ?? 0 }
  }
  await findSession(ctx, id, directory, signal)
  const result = await ctx.sessionQuery.readSession(id)
  signal.throwIfAborted()
  assertSession(id, result.session, directory)
  return { events: result.events, inherited: result.inheritedEventCount ?? 0 }
}

function state(ctx, id) {
  const agent = ctx.agents.get(id)
  return archived(ctx, id) ? OUTCOME.ARCHIVED : agent?.status ?? OUTCOME.INACTIVE
}

function pending(agent) {
  return [...(agent?.inbox.nextTurn ?? []), ...(agent?.inbox.nextStep ?? [])]
}

function addWait(waits, caller, target) {
  const queue = [target]
  const visited = new Set()
  while (queue.length) {
    const current = queue.pop()
    if (current === caller) throw failure('SESSION_WAIT_CYCLE', 'The target already depends on this session finishing. Check its status or history instead.')
    if (visited.has(current)) continue
    visited.add(current)
    for (const entry of waits.get(current) ?? []) queue.push(entry.target)
  }
  const entry = { target }
  const edges = waits.get(caller) ?? new Set()
  waits.set(caller, edges)
  edges.add(entry)
  return () => {
    edges.delete(entry)
    if (edges.size === 0) waits.delete(caller)
  }
}

function identity(header) {
  return { origin: header.origin ?? null, parent_session_id: header.parentSession ?? null }
}

async function deliver(ctx, caller, id, message, directory, signal) {
  const admit = async () => {
    signal.throwIfAborted()
    await findSession(ctx, id, directory, signal)
    if (archived(ctx, id)) throw failure('SESSION_ARCHIVED', 'Unarchive the session before sending to it.')
    const found = await ctx.sessionController.resolveAgent(id)
    signal.throwIfAborted()
    if ('error' in found) throw found.error
    assertSession(id, found.agent.session.header, directory)
    if (archived(ctx, id)) throw failure('SESSION_ARCHIVED', 'Unarchive the session before sending to it.')
    const input = relay(caller.id, message, senderProject(ctx, caller, directory))
    found.agent.followup(input)
    return { session_id: id, message_id: input.id, state: 'queued' }
  }
  return ctx.agents.withSessionAdmission?.(id, admit) ?? admit()
}

export async function sideModel(ctx, provider, model) {
  if ((provider === undefined) !== (model === undefined)) {
    throw failure('INVALID_ARGS', 'provider and model must be supplied together.')
  }
  if (provider === undefined) return undefined
  const llm = ctx.get?.('llm') ?? ctx.llm
  if (!llm?.isModelInCatalog || !llm?.resolveCallConfig) {
    throw failure('MODEL_UNAVAILABLE', 'The DSH model catalog is unavailable.')
  }
  if (!await llm.isModelInCatalog(provider, model)) {
    throw failure('MODEL_UNAVAILABLE', 'Select a model advertised by the provider catalog.')
  }
  const selection = { provider, model }
  await llm.resolveCallConfig(selection)
  return selection
}

export function applyCoordination(ctx) {
  const waits = new Map()
  const hub = createWaitHub(ctx)

  const peer = actionGroup(ctx, 'peer', 'Collaborate with other independent sessions in this workspace or the specified project.')
  peer.add('list',
    'List peers and your own ID for replies. Filter side conversations by their main session with parent_session_id.',
    { project_id: PROJECT_ID, parent_session_id: SESSION_ID, limit: LIMIT, offset: { type: 'integer', minimum: 0 } }, [],
    async ({ limit = 20, offset = 0, project_id: project, parent_session_id: parent }, caller, signal) => {
      const directory = await scopeDirectory(ctx, caller, project, signal)
      if (parent !== undefined) {
        const header = await findSession(ctx, parent, directory, signal)
        if (header.origin === 'side') throw failure('SESSION_SCOPE', 'Select a main session as the side conversation parent.')
      }
      const filter = directory.project
        ? { kind: 'id', values: [...directory.project.sessionIds] }
        : { kind: 'cwd', values: [directory.cwd ?? directory] }
      const records = filter.values.length ? await ctx.sessionQuery.filterSessions([filter], signal) : []
      signal.throwIfAborted()
      const eligible = records.filter(({ header }) => header.id !== caller.id && matchesDirectory(header, directory) && !archived(ctx, header.id)
        && (parent === undefined || (header.origin === 'side' && header.parentSession === parent)))
      const page = eligible.slice(offset, offset + limit)
      const sessions = await Promise.all(page.map(async ({ header }) => {
        const live = ctx.sessions.get(header.id)
        const title = live ? sessionTitle(live.snapshotEvents())
          : (await ctx.sessionQuery.readTitle?.(header.id, signal))?.title ?? null
        return { session_id: header.id, ...identity(header), created_at: header.createdAt, state: state(ctx, header.id), title }
      }))
      return {
        self_session_id: caller.id,
        self_origin: caller.origin ?? null,
        self_parent_session_id: caller.parentSession ?? null,
        sessions,
        next_offset: offset + page.length < eligible.length ? offset + page.length : null,
      }
    })

  peer.add('send',
    'Queue text and resume an inactive peer. Reply using the sender session ID and project_id if supplied. Use workbench_session_wait with the returned message_id to wait for processing.',
    { session_id: SESSION_ID, message: MESSAGE, project_id: PROJECT_ID },
    ['session_id', 'message'],
    async ({ session_id: id, message, project_id: project }, caller, signal) => {
      const directory = await peerDirectory(ctx, caller, id, project, signal)
      return deliver(ctx, caller, id, message, directory, signal)
    })

  peer.add('side_create',
    'Fork a side conversation from your current main session using the official SideChat plugin. Optional provider and model must be supplied together. A message queues the first turn; empty side conversations remain discoverable with list and parent_session_id.',
    { title_prefix: { type: 'string', minLength: 1, maxLength: 100 }, provider: { type: 'string', minLength: 1, maxLength: 200 }, model: { type: 'string', minLength: 1, maxLength: 200 }, message: MESSAGE }, [],
    async ({ title_prefix: titlePrefix, provider, model, message }, caller, signal) => {
      if (caller.origin === 'side' || caller.origin === 'subagent') {
        throw failure('SESSION_SCOPE', 'Create side conversations from a main session, never from a side conversation or subagent.')
      }
      const sidechat = ctx.get?.('sidechat')
      if (typeof sidechat?.fork !== 'function') {
        throw failure('SIDECHAT_UNAVAILABLE', 'Enable the official DSH SideChat plugin to create side conversations.')
      }
      const selection = await sideModel(ctx, provider, model)
      signal.throwIfAborted()
      const { sessionId: id } = await sidechat.fork({ sessionId: caller.id, ...(titlePrefix !== undefined && { titlePrefix }) })
      const scope = await scopeDirectory(ctx, caller, undefined, signal)
      if (selection) {
        const found = await ctx.sessionController.resolveAgent(id)
        if ('error' in found) throw found.error
        assertSession(id, found.agent.session.header, scope)
        found.agent.model.select(selection)
      }
      const receipt = message === undefined ? {} : await deliver(ctx, caller, id, message, scope, signal)
      return { session_id: id, origin: 'side', parent_session_id: caller.id, ...receipt }
    })

  peer.add('history',
    'Read committed messages, newest page first. Pass next_before_seq as before_seq for older messages. Limit 20.',
    {
      session_id: SESSION_ID,
      project_id: PROJECT_ID,
      before_seq: { type: 'integer', minimum: 0 },
      limit: { ...LIMIT, maximum: MAX_HISTORY },
    }, ['session_id'],
    async ({ session_id: id, before_seq: before = Infinity, limit = 10, project_id: project }, caller, signal) => {
      const directory = await peerDirectory(ctx, caller, id, project, signal)
      const { events, inherited } = await observe(ctx, directory, id, signal)
      return { session_id: id, ...historyPage(events, inherited, before, limit) }
    })

  peer.add('status',
    'Read state, queue count and last outcome without starting the peer.',
    { session_id: SESSION_ID, project_id: PROJECT_ID }, ['session_id'],
    async ({ session_id: id, project_id: project }, caller, signal) => {
      const directory = await peerDirectory(ctx, caller, id, project, signal)
      const header = await findSession(ctx, id, directory, signal)
      const { events, inherited } = await observe(ctx, directory, id, signal)
      const agent = ctx.agents.get(id)
      return {
        session_id: id,
        ...identity(header),
        state: state(ctx, id),
        pending_messages: agent ? pending(agent).length : null,
        ...recentTurn(events, inherited),
      }
    })

  peer.install()
  register(ctx, 'session_wait',
    'Wait for a workspace peer to become idle, or pass the message_id returned by your send to wait for the specific turn that consumes it. Check turn_outcome and read history for the response. Timeout leaves the peer running. During a wait, inbound replies stay queued for your later turn.',
    {
      session_id: SESSION_ID,
      project_id: PROJECT_ID,
      message_id: { type: 'string', minLength: 1, maxLength: 200 },
      timeout_ms: { type: 'integer', minimum: 1, maximum: MAX_WAIT },
    }, ['session_id'],
    async ({ session_id: id, message_id: message, timeout_ms: timeout = 30_000, project_id: project }, caller, signal) => {
      const directory = await peerDirectory(ctx, caller, id, project, signal)
      await findSession(ctx, id, directory, signal)
      let stop
      let lastScan
      let suppressedWhenIdleAgent = null
      const deadline = performance.now() + timeout
      try {
        while (true) {
          signal.throwIfAborted()
          const current = state(ctx, id)
          if (current !== 'running') suppressedWhenIdleAgent = null
          const live = ctx.sessions.get(id)
          if (live) assertSession(id, live.header, directory)
          let outcome
          let details
          if (message === undefined) {
            if (current !== 'running') {
              const { events, inherited } = await observe(ctx, directory, id, signal)
              if (state(ctx, id) === current) {
                outcome = current
                details = recentTurn(events, inherited)
              }
            }
          } else {
            // A cold target is observed once. A live target uses its in-memory log.
            const { events, inherited } = await observe(ctx, directory, id, signal)
            const tailSeq = events.length > 0 ? events[events.length - 1]?.seq : undefined
            if (lastScan && lastScan.length === events.length && lastScan.inherited === inherited && lastScan.tailSeq === tailSeq) {
              details = lastScan.details
            } else {
              details = messageTurn(events, inherited, message, caller.id)
              lastScan = { length: events.length, inherited, tailSeq, details }
            }
            const now = state(ctx, id)
            if (details?.turn_end_seq !== undefined) outcome = OUTCOME.SETTLED
            else if (now === OUTCOME.INACTIVE || now === OUTCOME.ARCHIVED) outcome = now
            else if (now === OUTCOME.IDLE && !pending(ctx.agents.get(id)).some(item => item.id === message)) {
              // Guard against TOCTOU: target may have consumed `message` and finished its turn
              // during `await observe()` above. Re-observe once before declaring UNCONFIRMED.
              const retryObs = await observe(ctx, directory, id, signal)
              const retryTailSeq = retryObs.events.length > 0 ? retryObs.events[retryObs.events.length - 1]?.seq : undefined
              if (retryObs.events.length !== events.length || retryObs.inherited !== inherited || retryTailSeq !== tailSeq) {
                details = messageTurn(retryObs.events, retryObs.inherited, message, caller.id)
                lastScan = { length: retryObs.events.length, inherited: retryObs.inherited, tailSeq: retryTailSeq, details }
              }
              if (details?.turn_end_seq !== undefined) outcome = OUTCOME.SETTLED
              else if (state(ctx, id) === OUTCOME.IDLE && !pending(ctx.agents.get(id)).some(item => item.id === message)) {
                outcome = OUTCOME.UNCONFIRMED
              }
            }
          }
          const remaining = deadline - performance.now()
          if (outcome || remaining <= 0) {
            return {
              session_id: id,
              outcome: outcome ?? OUTCOME.TIMEOUT,
              ...(message !== undefined && { message_id: message }),
              ...details,
            }
          }
          stop ??= addWait(waits, caller.id, id)
          const targetAgent = ctx.agents.get(id)
          const { whenIdleResolvedFast } = await waitForChange({
            id,
            hub,
            agent: targetAgent,
            running: state(ctx, id) === 'running',
            armedWhenIdle: suppressedWhenIdleAgent === targetAgent,
            waitMs: remaining,
            signal,
          })
          if (whenIdleResolvedFast) suppressedWhenIdleAgent = targetAgent
        }
      } finally {
        stop?.()
      }
    }, { timeoutMs: MAX_WAIT + 5000, isConcurrencySafe: () => true })
}
