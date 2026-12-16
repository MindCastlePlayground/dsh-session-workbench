import { isContextEventHidden } from './history.js'

function invalid(message, status = 400) {
  throw Object.assign(new Error(message), { status })
}

// Store only overrides. The session log and the host's frozen messages remain intact.
export function toolEditStore(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS context_tool_overrides(
    sid TEXT NOT NULL, seq INTEGER NOT NULL, call_id TEXT NOT NULL,
    result_id TEXT NOT NULL, mode TEXT NOT NULL, args TEXT, text TEXT, PRIMARY KEY(sid,seq))`)
  const query = db.prepare('SELECT * FROM context_tool_overrides WHERE sid=?')
  const save = db.prepare('INSERT OR REPLACE INTO context_tool_overrides VALUES(?,?,?,?,?,?,?)')
  const remove = db.prepare('DELETE FROM context_tool_overrides WHERE sid=? AND seq=?')
  const clear = db.prepare('DELETE FROM context_tool_overrides WHERE sid=?')
  return {
    read: sid => new Map(query.all(sid).map(row => [row.seq, row])),
    clear: sid => clear.run(sid),
    update(sid, pairs, { mode, args, text }) {
      db.exec('BEGIN IMMEDIATE')
      try {
        for (const { seq, call, result, override } of pairs) {
          if (mode === 'original') remove.run(sid, seq)
          else save.run(sid, seq, call.id, result.id, mode, args ?? override?.args ?? null, text ?? override?.text ?? null)
        }
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
  }
}

export function activeMessages(session, events, hidden) {
  const messages = []
  for (const seq of session.surface.nodes) {
    const event = session.eventAt ? session.eventAt(seq) : events[seq]
    if (!event || (event.type !== 'system/message' && isContextEventHidden(event, hidden))) continue
    const message = session.deriveEventMessage(event)
    if (message) messages.push({ seq, turn: event.data?.turn, message })
  }
  return messages
}

// Pair within one assistant response. Parallel calls may complete out of order,
// and a later step can reuse a provider's call id.
function pairsOf(messages, edits) {
  const pairs = new Map()
  const pending = new Map()
  for (const { seq, turn, message } of messages) {
    if (message.role === 'assistant') {
      pending.clear()
      for (const call of message.content) {
        if (call.type === 'tool-call' && call.id) {
          pending.set(call.id, pending.has(call.id) ? null : { call, turn })
        }
      }
    } else if (message.role === 'tool') {
      const id = message.toolCallId ?? message.source?.callId
      const parent = pending.get(id)
      if (!parent || !message.id) continue
      pending.delete(id)
      const edit = edits.get(seq)
      const override = edit?.call_id === id && edit.result_id === message.id ? edit : null
      pairs.set(seq, { ...parent, seq, turn: turn ?? parent.turn, result: message, override })
    } else if (message.role === 'user') pending.clear()
  }
  return pairs
}

export function projectTools(messages, edits) {
  if (!edits?.size) return messages.map(row => row.message)
  const removed = new Set()
  const replacements = new Map()
  for (const { seq, call, result, override } of pairsOf(messages, edits).values()) {
    if (!override) continue
    if (override.mode === 'omit') {
      removed.add(call)
      removed.add(result)
    } else {
      if (override.args !== null) {
        const args = typeof call.arguments === 'string' ? override.args : JSON.parse(override.args)
        replacements.set(call, { ...call, arguments: args })
      }
      if (override.text !== null) replacements.set(seq, { ...result, content: [{ type: 'text', text: override.text }] })
    }
  }
  const out = []
  for (const { message, seq } of messages) {
    if (removed.has(message)) continue
    if (message.role === 'assistant' && message.content.some(block => removed.has(block) || replacements.has(block))) {
      const content = message.content.filter(block => !removed.has(block)).map(block => replacements.get(block) ?? block)
      if (content.some(block => block.type === 'tool-call' || (block.type === 'text' && block.text?.trim()))) {
        out.push({ ...message, content })
      }
    } else out.push(replacements.get(seq) ?? message)
  }
  return out
}

function describe({ seq, call, turn, result, override }, detail = false) {
  const rawArgs = typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {})
  const args = override?.args ?? rawArgs
  const original = result.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
  const text = override?.text ?? original
  if (detail) return { args, text, textEditable: result.content.every(block => block.type === 'text') }
  const mode = override?.mode ?? 'original'
  return {
    seq, turn, name: call.name, args: args.slice(0, 200), preview: text.slice(0, 180), mode,
    chars: rawArgs.length + original.length,
    effectiveChars: mode === 'omit' ? 0 : args.length + text.length,
  }
}

export function toolRequest(session, body, projection, agent) {
  if (!projection.sync || !projection.tools || !Array.isArray(session.surface?.nodes)
    || typeof session.deriveEventMessage !== 'function' || typeof session.deriveMessages !== 'function') {
    invalid('当前宿主不支持编辑工具上下文', 409)
  }
  const state = projection.sync(session)
  const messages = activeMessages(session, session.snapshotEvents(), state.hiddenRanges)
  let pairs = pairsOf(messages, state.toolEdits)
  const requirePair = seq => {
    if (!Number.isSafeInteger(seq) || seq < 0) invalid('工具编号无效')
    const pair = pairs.get(seq)
    if (!pair) invalid('工具调用已不在当前上下文，请重新打开面板', 409)
    return pair
  }
  if (body.action === 'tool-detail') return describe(requirePair(body.seq), true)
  if (body.action === 'tool-update') {
    if (agent?.status === 'running') invalid('请等当前回复结束后再调整工具上下文', 409)
    const { mode, seqs, text, args } = body
    if (!['original', 'omit', 'edit'].includes(mode) || !Array.isArray(seqs) || !seqs.length) invalid('请选择工具调用和处理方式')
    const selected = [...new Set(seqs)].map(requirePair)
    if (mode === 'edit') {
      if (seqs.length !== 1 || (args === undefined && text === undefined)) invalid('请修改一条调用的参数或结果')
      if (text !== undefined) {
        if (typeof text !== 'string' || !text.trim() || text.length > 32000) invalid('结果须为 1 至 32000 个字符')
        if (selected[0].result.content.some(block => block.type !== 'text')) invalid('含非文本内容的结果不能改写')
      }
      if (args !== undefined) {
        if (typeof args !== 'string' || args.length > 32000) invalid('调用参数最多 32000 个字符')
        let parsed
        try { parsed = JSON.parse(args) } catch { invalid('调用参数须为有效的 JSON 对象') }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) invalid('调用参数须为 JSON 对象')
      }
    }
    projection.tools.update(session.id, selected, mode === 'edit' ? { mode, args, text } : { mode })
    const changed = projection.sync(session, { force: true, toolsChanged: true })
    pairs = pairsOf(messages, changed.toolEdits)
  }
  return { items: Array.from(pairs.values(), pair => describe(pair)) }
}
