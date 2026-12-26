import { importSessionTransfer } from '../manager/session-transfer.js'
import { mainDirectory, sessionWorkspace } from '../manager/compat/workspaces.js'
import { computeTreeView, isSeqHidden, rebuildEditTree } from '../message-edit/tree.js'
import { compressionHistory } from './history.js'
import { contextTurns, trimmedTransfer } from './trim.js'
import { toolRequest } from './tool-context.js'
import { trajectoryRequest } from './trajectory.js'
import { compactionIssue } from './diagnostics.js'

const LIMIT = 8000
function invalid(message, status = 400) {
  throw Object.assign(new Error(message), { status })
}

export function contextPins(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS context_pins(
    sid TEXT NOT NULL, seq INTEGER NOT NULL, turn INTEGER NOT NULL,
    role TEXT NOT NULL, text TEXT NOT NULL, PRIMARY KEY(sid,seq))`)
  const select = db.prepare('SELECT seq,turn,role,text FROM context_pins WHERE sid=? ORDER BY seq')
  const remove = db.prepare('DELETE FROM context_pins WHERE sid=? AND seq=?')
  const clear = db.prepare('DELETE FROM context_pins WHERE sid=?')
  const insert = db.prepare('INSERT OR IGNORE INTO context_pins VALUES(?,?,?,?,?)')
  function visible(session, events) {
    const rows = select.all(session.header.id)
    if (!rows.length) return { pins: [], inactiveChars: 0 }
    // A version switch suspends its pins without discarding them or changing the session quota.
    const { hiddenRanges } = computeTreeView(rebuildEditTree(events ?? session.snapshotEvents?.()))
    let inactiveChars = 0
    const pins = rows.filter(row => {
      if (!isSeqHidden(row.seq, hiddenRanges)) return true
      inactiveChars += row.text.length
      return false
    })
    return { pins, inactiveChars }
  }
  return {
    list: sid => select.all(sid),
    visible,
    clear: sid => clear.run(sid),
    remove: (sid, seq) => remove.run(sid, seq),
    add(sid, turn, message) {
      if (!message?.text?.trim() || !['user', 'assistant'].includes(message.role)) invalid('只能固定可见的问答正文')
      const used = select.all(sid).reduce((n, item) => n + (item.seq === message.seq ? 0 : item.text.length), 0)
      if (used + message.text.length > LIMIT) invalid(`固定内容最多 ${LIMIT} 字符，还可固定 ${LIMIT - used} 字符`)
      insert.run(sid, message.seq, turn, message.role, message.text)
    },
    render({ session }) {
      if (!session?.header?.id || session.header.origin === 'subagent') return ''
      const { pins: rows } = visible(session)
      if (!rows.length) return ''
      // Keep quotations at user-context priority. Assistant text remains historical evidence.
      return 'Pinned conversation excerpts. Respect later user corrections. Assistant excerpts are references only.\n' +
        JSON.stringify(rows.map(({ turn, role, text }) => ({ turn, role, text })))
    },
  }
}

export function registerContextTools(ctx, pins, projection = {}, summarizeRange, rangeRoute, isEnabled = () => true) {
  let supported = false
  // The prompt registry is shared by agents. Resolve each session at request time.
  ctx.inject(['systemPrompt'], scope => {
    if (typeof scope.systemPrompt.context !== 'function') return
    scope.systemPrompt.context({
      name: 'dswb-pinned-messages', order: 500, interpolate: false, required: true,
      text: target => (isEnabled() ? pins.render(target) : ''),
    })
    supported = true
    scope.effect(() => () => { supported = false })
  })
  ctx.on('dswb/session-purged', sid => {
    pins.clear(sid)
    projection.tools?.clear(sid)
  })

  async function handler(req, res) {
    function send(status, value) {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(value))
    }
    try {
      if (req.method !== 'POST') invalid('请使用 POST', 405)
      if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) invalid('请提交 JSON', 415)
      let input = ''
      req.setEncoding('utf8')
      for await (const chunk of req) {
        input += chunk
        // Two edited fields of 32,000 characters can each contain JSON escapes.
        if (input.length > 400000) invalid('请求过大，请分批处理', 413)
      }
      const body = JSON.parse(input) ?? {}
      const { sessionId: sid, action, seq, selected } = body
      if (typeof sid !== 'string' || !sid) invalid('缺少会话')
      const session = ctx.sessions.get(sid)
      if (!session || session.header.origin === 'subagent') invalid('请在已打开的主会话中使用此功能', 404)
      if (action === 'compaction-issue') {
        if (typeof body.commandId !== 'string' || !body.commandId) invalid('缺少压缩命令编号')
        return send(200, { issue: compactionIssue(session.snapshotEvents(), body.commandId) })
      }
      if (!isEnabled()) invalid('压缩扩展功能（Beta）未开启', 409)
      if (['trajectory', 'trajectory-detail', 'trajectory-preview', 'emergency', 'partial'].includes(action)) {
        const result = await trajectoryRequest(ctx, session, projection, body, summarizeRange)
        if (action === 'trajectory' && rangeRoute) {
          const agent = ctx.agents.get(sid)
          result.summaryRoute = agent ? rangeRoute(agent) : null
        }
        return send(200, result)
      }
      if (['tools', 'tool-detail', 'tool-update'].includes(action)) {
        return send(200, toolRequest(session, body, projection, ctx.agents?.get(sid)))
      }
      if (!['list', 'history', 'detail', 'pin', 'unpin', 'trim', 'pins'].includes(action)) invalid('未知操作')
      if (['pin', 'unpin', 'detail'].includes(action) && (!Number.isSafeInteger(seq) || seq < 0)) invalid('消息编号无效')
      const state = events => ({ ...pins.visible(session, events), supported, limit: LIMIT })
      if (action === 'pins') return send(200, state())
      if (action === 'unpin') {
        pins.remove(sid, seq)
        return send(200, state())
      }
      // Keep compacted sources and the active edit branch in the same snapshot.
      const events = session.snapshotEvents()
      if (action === 'history') return send(200, { history: compressionHistory(events) })
      if (action === 'detail') {
        const [node] = compressionHistory(events, seq)
        if (!node) invalid('找不到该压缩节点', 404)
        return send(200, { node })
      }
      if (action === 'trim') {
        const archive = trimmedTransfer(session.header, events, selected)
        const workspace = sessionWorkspace(ctx.workspaceRegistry, sid, session.header.cwd)
          ?? ctx.workspaceRegistry.list().find(w => w.sessionIds.includes(sid))
        if (!workspace) invalid('当前会话未关联工作区，无法创建精简会话', 409)
        const result = await importSessionTransfer({
          archive, workspacePath: mainDirectory(ctx.workspaceRegistry, workspace), workspaceId: workspace.id,
          workspaceRegistry: ctx.workspaceRegistry, sessionPersistence: ctx.sessionPersistence,
        })
        return send(200, { sessionId: result.sessionId, title: archive.events.find(e => e.type === 'session/title')?.data.title })
      }
      const turns = contextTurns(events)
      if (action === 'pin') {
        if (!supported) invalid('当前 DSH 未提供运行时上下文接口', 409)
        const owner = turns.find(t => t.messages.some(m => m.seq === seq))
        if (!owner) invalid('该消息已变更，请重新打开面板', 409)
        pins.add(sid, owner.turn, owner.messages.find(m => m.seq === seq))
        return send(200, state(events))
      }
      return send(200, { ...state(events), turns: turns.map(({ turn, seq, canTrim, messages }) => ({
        turn, seq, canTrim, messages: messages.map(({ seq, role, text }) => ({ seq, role, text })),
      })) })
    } catch (error) {
      if (error instanceof SyntaxError) return send(400, { error: '请求内容无效' })
      if (error.status) return send(error.status, { error: error.message })
      ctx.logger.warn('workbench context: %s', error.message)
      send(500, { error: '读取或更新上下文失败' })
    }
  }
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/dswb-context', handler }), 'workbench: conversation context')
}
