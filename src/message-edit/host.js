/**
 * Host-side in-session message editing & version-switching service.
 *
 * Completely isolated from DSH native fork (`parentSession` / `branch-points`):
 * - Never creates a new session.
 * - Persists edit-version transitions as `hook/invoked` events (`source: 'dswb.msg-edit'`)
 *   in the session's own append-only log.
 * - Shadows `session.deriveMessages` so the LLM only sees the active version path.
 * - Immediately interrupts any running turn when submitting an edited message.
 */

import { randomUUID } from 'node:crypto'
import { inactiveSegments } from './targets.js'
import { editTurnNumbers } from '../manager/fork-family-tree.js'
import { activeMessages, projectTools } from '../compaction/tool-context.js'
import {
  collectModifiedFilesAfter,
  computeTreeView,
  extractUserMessageContent,
  isRealUserMessage,
  isSeqHidden,
  planBranchRecord,
  planSwitchRecord,
  rebuildEditTree,
} from './tree.js'

export const EDIT_API_BASE = '/dswb-msg-edit'
export const messageEditServices = ['webServer', 'sessions', 'agents']

const MAX_BODY_BYTES = 256 * 1024
const INTERRUPT_WAIT_MS = 3000
const MAX_TRACKED_SESSIONS = 128

function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        req.destroy()
        resolve(undefined)
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim()
        resolve(raw ? JSON.parse(raw) : {})
      } catch {
        resolve(undefined)
      }
    })
    req.on('error', () => resolve(undefined))
  })
}

function writeJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(data))
}

function eventsOf(session) {
  if (!session) return []
  if (typeof session.snapshotEvents === 'function') return session.snapshotEvents() ?? []
  return Array.isArray(session.events) ? session.events : []
}

function nextSeqOf(session, events) {
  if (session && Number.isSafeInteger(session.seq)) return session.seq
  return events.length
}

async function interruptAgentIfRunning(agent) {
  if (!agent || agent.status !== 'running') return false
  let timer
  try {
    if (typeof agent.cancel === 'function') {
      agent.cancel({ kind: 'user' }, { keepInbox: false })
    } else if (typeof agent.abort === 'function') {
      agent.abort()
    }
    if (typeof agent.whenIdle === 'function') {
      await Promise.race([
        agent.whenIdle(),
        new Promise((_, reject) => { timer = setTimeout(reject, INTERRUPT_WAIT_MS) }),
      ])
    }
    if (agent.status === 'running') throw new Error('busy')
    agent.inbox?.clear?.()
  } catch {
    throw Object.assign(new Error('上一轮尚未停止，请稍后重试'), { status: 409 })
  } finally {
    clearTimeout(timer)
  }
  return true
}

function invalidateTokenMeter(ctx, sessionId) {
  try {
    const tm = typeof ctx.get === 'function' ? ctx.get('tokenMeter') : ctx.tokenMeter
    if (tm && tm.states && typeof tm.states.delete === 'function') {
      tm.states.delete(sessionId)
    }
  } catch { /* optional service */ }
}

export function applyMessageEdit(ctx, projection = {}) {
  const { webServer, sessions, agents } = ctx
  const states = new Map()
  const locks = new Map()

  function withSessionLock(sid, fn) {
    const prev = locks.get(sid) || Promise.resolve()
    const run = prev.then(fn, fn)
    const cleanup = run.catch(() => {}).then(() => {
      if (locks.get(sid) === cleanup) locks.delete(sid)
    })
    locks.set(sid, cleanup)
    return run
  }

  function evictIfNeeded(protectedSid) {
    if (states.size <= MAX_TRACKED_SESSIONS) return
    for (const sid of Array.from(states.keys())) {
      if (states.size <= MAX_TRACKED_SESSIONS) return
      if (sid === protectedSid) continue
      const st = states.get(sid)
      if (st && !st.patched) states.delete(sid)
    }
  }

  function stateFor(sid) {
    let st = states.get(sid)
    if (!st) {
      st = {
        tree: null,
        hiddenRanges: [],
        switchers: [],
        lastEventCount: -1,
        patched: false,
        patch: null,
      }
      states.set(sid, st)
      evictIfNeeded(sid)
    }
    return st
  }

  function ensurePatched(session, st) {
    if (!session || typeof session.deriveMessages !== 'function') return
    if (st.patched && session.deriveMessages === st.patch) return
    st.restore?.()
    const descriptor = Object.getOwnPropertyDescriptor(session, 'deriveMessages')
    const original = session.deriveMessages
    let cacheSig = ''
    let cacheOut = []
    const wrapper = function deriveMessagesWithEditVersions() {
      const hidden = st.hiddenRanges
      if (!hidden.length && !st.toolEdits?.size) return original.call(this)
      let bounds = ''
      for (const r of hidden) bounds += `${r.start}-${r.end},`
      const surface = this.surface
      const nodes = surface?.nodes
      if (!Array.isArray(nodes) || typeof this.deriveEventMessage !== 'function') {
        return original.call(this)
      }
      const sig = `${nodes.length}:${bounds}:${surface.replaceGeneration ?? 0}:${surface.contentGeneration ?? 0}:${st.toolRevision}`
      if (sig === cacheSig) return cacheOut.slice()
      const out = projectTools(activeMessages(this, eventsOf(this), hidden), st.toolEdits)
      cacheSig = sig
      cacheOut = out
      return out.slice()
    }
    Object.defineProperty(session, 'deriveMessages', {
      configurable: true,
      writable: true,
      value: wrapper,
    })
    st.patch = wrapper
    st.restore = () => {
      if (session.deriveMessages !== wrapper) return
      if (descriptor) Object.defineProperty(session, 'deriveMessages', descriptor)
      else delete session.deriveMessages
    }
    st.patched = true
  }

  function syncSessionState(session, { force = false, toolsChanged = false } = {}) {
    const sid = String(session.id)
    const st = stateFor(sid)
    const events = eventsOf(session)
    if (!force && st.tree && st.lastEventCount === events.length && st.store === projection.tools && st.session === session) {
      if (st.hiddenRanges.length || st.toolEdits?.size) ensurePatched(session, st)
      return st
    }
    if (force || st.store !== projection.tools || st.session !== session) {
      st.session = session
      st.store = projection.tools
      st.toolEdits = projection.tools?.read(sid)
      st.toolRevision = (st.toolRevision ?? 0) + 1
    }
    const prevKey = st.hiddenRanges.map((r) => `${r.start}-${r.end}`).join(',')
    const tree = rebuildEditTree(events)
    const view = computeTreeView(tree)
    st.tree = tree
    st.inactive = inactiveSegments(tree, events)
    st.turnNumbers = undefined
    st.hiddenRanges = view.hiddenRanges
    st.hiddenTurns = view.hiddenRanges.length ? events
      .filter(e => e?.type === 'turn/start' && isSeqHidden(e.seq, view.hiddenRanges))
      .map(e => e.data.turn) : []
    st.switchers = view.switchers
    st.lastEventCount = events.length
    if (st.hiddenRanges.length || st.toolEdits?.size) {
      ensurePatched(session, st)
    }
    const nextKey = st.hiddenRanges.map((r) => `${r.start}-${r.end}`).join(',')
    if (prevKey !== nextKey || toolsChanged) {
      invalidateTokenMeter(ctx, session.id)
    }
    return st
  }

  function serializeState(session, st) {
    const agent = agents?.get?.(session.id)
    return {
      ok: true,
      sessionId: String(session.id),
      running: agent?.status === 'running',
      hiddenRanges: st.hiddenRanges.map((r) => ({ start: r.start, end: r.end })),
      hiddenTurns: st.hiddenTurns,
      switchers: st.switchers,
      inactive: st.inactive,
      turnNumbers: st.tree.branchPoints.size ? (st.turnNumbers ??= editTurnNumbers(eventsOf(session), st.tree)) : undefined,
    }
  }

  async function resolveLiveSessionAndAgent(sid, { needAgent = false } = {}) {
    let session = sessions?.get?.(sid)
    let agent = agents?.get?.(sid)
    if ((!session || (needAgent && !agent))) {
      const controller = typeof ctx.get === 'function' ? ctx.get('sessionController') : ctx.sessionController
      if (controller && typeof controller.resolveAgent === 'function') {
        const found = await controller.resolveAgent(sid)
        if (found && !('error' in found) && found.agent) {
          agent = found.agent
          session = session || found.agent.session
        }
      }
    }
    return { session, agent }
  }

  async function onState(req, res) {
    if (req.method !== 'GET') return writeJson(res, 405, { ok: false, error: 'GET only' })
    const url = new URL(req.url ?? '/', 'http://localhost')
    const sid = url.searchParams.get('sessionId') || ''
    if (!sid) return writeJson(res, 400, { ok: false, error: 'missing sessionId' })
    const session = sessions?.get?.(sid)
    if (!session) {
      return writeJson(res, 200, { ok: true, sessionId: sid, running: false, hiddenRanges: [], switchers: [] })
    }
    const st = syncSessionState(session)
    return writeJson(res, 200, serializeState(session, st))
  }

  async function onInspect(req, res) {
    if (req.method !== 'POST') return writeJson(res, 405, { ok: false, error: 'POST only' })
    const body = await readJsonBody(req)
    if (!body || typeof body.sessionId !== 'string' || !body.sessionId) {
      return writeJson(res, 400, { ok: false, error: 'missing sessionId' })
    }
    const seq = Number(body.seq)
    if (!Number.isSafeInteger(seq) || seq < 0) {
      return writeJson(res, 400, { ok: false, error: 'invalid seq' })
    }
    const { session, agent } = await resolveLiveSessionAndAgent(body.sessionId, { needAgent: false })
    if (!session) return writeJson(res, 404, { ok: false, error: '会话未加载' })

    const st = syncSessionState(session)
    const events = eventsOf(session)
    const target = events.find((e) => e && e.seq === seq)
    if (!target || !isRealUserMessage(target)) {
      return writeJson(res, 400, { ok: false, error: '只能编辑用户发送的消息' })
    }
    if (isSeqHidden(seq, st.hiddenRanges)) {
      return writeJson(res, 409, { ok: false, error: '该消息不在当前激活版本中' })
    }
    const { text, attachments } = extractUserMessageContent(target)
    const modifiedFiles = collectModifiedFilesAfter(events, seq, st.hiddenRanges)
    return writeJson(res, 200, {
      ok: true,
      sessionId: String(session.id),
      seq,
      text,
      attachments: attachments.map(({ index, attachmentId, name, mediaType }) => ({
        index,
        attachmentId,
        name,
        mediaType,
      })),
      modifiedFiles,
      running: agent?.status === 'running',
    })
  }

  async function onSubmit(req, res) {
    if (req.method !== 'POST') return writeJson(res, 405, { ok: false, error: 'POST only' })
    const body = await readJsonBody(req)
    if (!body || typeof body.sessionId !== 'string' || !body.sessionId) {
      return writeJson(res, 400, { ok: false, error: 'missing sessionId' })
    }
    const sid = body.sessionId
    const seq = Number(body.seq)
    if (!Number.isSafeInteger(seq) || seq < 0) {
      return writeJson(res, 400, { ok: false, error: 'invalid seq' })
    }
    const rawText = typeof body.text === 'string' ? body.text : ''
    const keepAttachmentIds = Array.isArray(body.keepAttachmentIds)
      ? new Set(body.keepAttachmentIds.map(String))
      : null

    return withSessionLock(sid, async () => {
      const { session, agent } = await resolveLiveSessionAndAgent(sid, { needAgent: true })
      if (!session || !agent) {
        return writeJson(res, 404, { ok: false, error: '无法解析当前会话或 Agent 实例' })
      }
      if (typeof session.append !== 'function' || typeof agent.followup !== 'function') {
        return writeJson(res, 501, { ok: false, error: '当前 DSH 版本不支持原地编辑重发' })
      }

      // Extract original message content before interrupting.
      const preEvents = eventsOf(session)
      const target = preEvents.find((e) => e && e.seq === seq)
      if (!target || !isRealUserMessage(target)) {
        return writeJson(res, 400, { ok: false, error: '只能编辑用户发送的消息' })
      }
      if (isSeqHidden(seq, syncSessionState(session).hiddenRanges)) {
        return writeJson(res, 409, { ok: false, error: '该消息不在当前激活版本中' })
      }
      const { attachments } = extractUserMessageContent(target)
      const keptBlocks = attachments
        .filter((att) => keepAttachmentIds === null || keepAttachmentIds.has(att.attachmentId))
        .map((att) => structuredClone(att.block))

      const trimmed = rawText.trim()
      if (!trimmed && keptBlocks.length === 0) {
        return writeJson(res, 400, { ok: false, error: '消息内容不能为空' })
      }

      // Interrupt any running reply immediately before closing the previous branch tail.
      const interrupted = await interruptAgentIfRunning(agent)

      const events = eventsOf(session)
      const st = syncSessionState(session, { force: true })
      const nextHookSeq = nextSeqOf(session, events)
      let record
      try {
        record = planBranchRecord(events, st.tree, seq, rawText, nextHookSeq)
      } catch (err) {
        return writeJson(res, 409, { ok: false, error: String(err?.message || err) })
      }

      session.append('hook/invoked', record)
      const nextState = syncSessionState(session, { force: true })
      try {
        ctx.emit?.('dswb:message-edit/context-changed', {
          sessionId: sid,
          op: 'branch',
          branchPointId: record.branchPointId,
          activeVersionId: record.newVersionId,
        })
      } catch { /* listener error isolated */ }

      const content = [...keptBlocks]
      if (rawText.length > 0) {
        content.push({ type: 'text', text: rawText })
      }
      const messageId = randomUUID()
      agent.followup({
        id: messageId,
        role: 'user',
        source: { kind: 'user' },
        content,
      })

      return writeJson(res, 200, {
        ...serializeState(session, nextState),
        interrupted,
        messageId,
        branchPointId: record.branchPointId,
        activeVersionId: record.newVersionId,
      })
    })
  }

  async function onSwitch(req, res) {
    if (req.method !== 'POST') return writeJson(res, 405, { ok: false, error: 'POST only' })
    const body = await readJsonBody(req)
    if (!body || typeof body.sessionId !== 'string' || !body.sessionId) {
      return writeJson(res, 400, { ok: false, error: 'missing sessionId' })
    }
    const sid = body.sessionId
    const edits = Array.isArray(body.edits) ? body.edits : [{ branchPointId: body.branchPointId, versionId: body.targetVersionId }]
    if (!edits.length || edits.some(e => typeof e?.branchPointId !== 'string' || typeof e?.versionId !== 'string')) {
      return writeJson(res, 400, { ok: false, error: '请选择编辑版本' })
    }

    return withSessionLock(sid, async () => {
      const { session, agent } = await resolveLiveSessionAndAgent(sid, { needAgent: false })
      if (!session) return writeJson(res, 404, { ok: false, error: '会话未加载' })
      if (typeof session.append !== 'function') {
        return writeJson(res, 501, { ok: false, error: '当前 DSH 版本不支持版本切换' })
      }

      const st = syncSessionState(session, { force: true })
      let parent
      let changed = false
      for (const edit of edits) {
        const bp = st.tree.branchPoints.get(edit.branchPointId)
        if (!bp?.versionIds.includes(edit.versionId) || (parent && bp.parentVersionId !== parent)) {
          return writeJson(res, 409, { ok: false, error: '该编辑版本已变化，请重新选择' })
        }
        parent = edit.versionId
        changed ||= bp.activeVersionId !== edit.versionId
      }
      const running = agent?.status === 'running'
      if (body.checkOnly) return writeJson(res, 200, { ok: true, running })
      if (changed && running && body.allowInterrupt !== true) {
        return writeJson(res, 409, { ok: false, requiresInterrupt: true })
      }
      if (changed && running) await interruptAgentIfRunning(agent)
      for (const edit of edits) {
        const events = eventsOf(session)
        const record = planSwitchRecord(rebuildEditTree(events), edit.branchPointId, edit.versionId, nextSeqOf(session, events))
        if (record) session.append('hook/invoked', record)
      }
      const { branchPointId, versionId: targetVersionId } = edits.at(-1)
      const nextState = syncSessionState(session, { force: true })
      if (changed) {
        try {
          ctx.emit?.('dswb:message-edit/context-changed', {
            sessionId: sid,
            op: 'switch',
            branchPointId,
            activeVersionId: targetVersionId,
          })
        } catch { /* listener error isolated */ }
      }
      return writeJson(res, 200, serializeState(session, nextState))
    })
  }

  const withErr = (fn) => async (req, res) => {
    try {
      await fn(req, res)
    } catch (error) {
      if (error?.status === 409) return writeJson(res, 409, { ok: false, error: error.message })
      console.error('[dswb-msg-edit]', error?.stack || String(error))
      try {
        writeJson(res, 500, { ok: false, error: String(error?.message || error).slice(0, 160) })
      } catch { /* response already ended */ }
    }
  }

  if (webServer && typeof webServer.register === 'function') {
    ctx.effect(() => webServer.register({ kind: 'exact', path: `${EDIT_API_BASE}/state`, handler: withErr(onState) }))
    ctx.effect(() => webServer.register({ kind: 'exact', path: `${EDIT_API_BASE}/inspect`, handler: withErr(onInspect) }))
    ctx.effect(() => webServer.register({ kind: 'exact', path: `${EDIT_API_BASE}/submit`, handler: withErr(onSubmit) }))
    ctx.effect(() => webServer.register({ kind: 'exact', path: `${EDIT_API_BASE}/switch`, handler: withErr(onSwitch) }))
  }

  // Ensure deriveMessages is patched before any LLM step runs (covers restarts & resumed sessions).
  if (typeof ctx.on === 'function') {
    for (const agent of agents?.list?.() ?? []) {
      if (agent.session) syncSessionState(agent.session)
    }
    ctx.on('agent/created', ({ agent }) => {
      if (agent?.session) syncSessionState(agent.session)
    }, { global: true })
    ctx.on('agent/pre-step', (payload, next) => {
      try {
        const session = payload?.agent?.session
        if (session) syncSessionState(session)
      } catch (error) {
        console.error('[dswb-msg-edit] pre-step sync failed:', error)
      }
      return typeof next === 'function' ? next() : undefined
    }, { global: true })

    ctx.on('agent/disposed', (payload) => {
      try {
        const agent = payload?.agent
        const sid = agent?.id !== undefined ? String(agent.id) : null
        if (!sid) return
        const st = states.get(sid)
        if (st?.session && agent.session && agent.session !== st.session) return
        st?.restore?.()
        states.delete(sid)
      } catch { /* ignore */ }
    }, { global: true })
  }

  // Unwind all deriveMessages patches on plugin unload/reload.
  ctx.effect(() => () => {
    for (const st of states.values()) st.restore?.()
    states.clear()
  })

  return { syncSessionState, states }
}
