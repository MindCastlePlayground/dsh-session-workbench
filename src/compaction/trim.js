import { randomUUID } from 'node:crypto'
import { createSessionTransfer } from '../manager/session-transfer.js'
import { computeTreeView, isSeqHidden, rebuildEditTree } from '../message-edit/tree.js'

function badRequest(message) {
  const error = new Error(message)
  error.status = 400
  error.code = 'DSWB_TRIM_INVALID'
  return error
}

function validateEvents(events) {
  if (!Array.isArray(events)) throw badRequest('会话事件列表无效')
  for (let i = 0; i < events.length; i++) {
    const event = events[i]
    if (!event || typeof event !== 'object' || Array.isArray(event) ||
        event.seq !== i || !Number.isSafeInteger(event.time) || event.time < 0 ||
        typeof event.type !== 'string' || !event.type) {
      throw badRequest('会话事件序号或内容无效')
    }
  }
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function visibleMessages(event, hiddenRanges) {
  if (isSeqHidden(event.seq, hiddenRanges) ||
      (event.surfaceOp !== undefined && event.surfaceOp !== 'append')) return null
  if (event.type === 'user/message' && event.data?.source?.kind === 'user') {
    const text = textOf(event.data?.content)
    return text.trim() ? { seq: event.seq, role: 'user', text } : null
  }
  if (event.type === 'assistant/message' && event.data?.message?.role === 'assistant') {
    const text = textOf(event.data.message.content)
    return text.trim() ? { seq: event.seq, role: 'assistant', text } : null
  }
  return null
}

/** Return ended turns with only visible human text and assistant text replies. */
export function contextTurns(events) {
  validateEvents(events)
  const hiddenRanges = computeTreeView(rebuildEditTree(events)).hiddenRanges
  const turns = []
  let current = null

  for (const event of events) {
    if (event.type === 'turn/start') {
      if (current) throw badRequest('会话轮次起始事件未闭合')
      if (!Number.isSafeInteger(event.data?.turn) || event.data.turn < 0) throw badRequest('会话轮次编号无效')
      current = { turn: event.data.turn, seq: event.seq, messages: [] }
      continue
    }
    if (!current) continue
    if (event.type === 'turn/end') {
      if (event.data?.turn !== current.turn) throw badRequest('会话轮次结束事件不匹配')
      const turn = current
      turn.ended = true
      turn.reason = event.data?.reason?.kind ?? null
      turn.canTrim = turn.reason === 'completed' &&
        turn.messages.some((message) => message.role === 'user') &&
        turn.messages.some((message) => message.role === 'assistant')
      turns.push(turn)
      current = null
      continue
    }
    const message = visibleMessages(event, hiddenRanges)
    if (message) current.messages.push(message)
  }
  return turns
}

function validateHeader(header) {
  if (!header || typeof header !== 'object' || Array.isArray(header) ||
      header.version !== 4 || typeof header.id !== 'string' || !header.id ||
      !Number.isSafeInteger(header.createdAt) || header.createdAt < 0 ||
      typeof header.isSeeded !== 'boolean') {
    throw badRequest('会话 header 无效或版本不兼容')
  }
}

function modelRoute(events, messageSeq) {
  const event = events[messageSeq]
  const source = event?.data?.message?.source
  if (source?.kind !== 'model' || typeof source.provider !== 'string' || !source.provider ||
      typeof source.model !== 'string' || !source.model) {
    throw badRequest('所选回复缺少有效的模型来源')
  }
  return { kind: 'model', provider: source.provider, model: source.model }
}

/** Build a fresh, text-only transfer archive from selected completed turns. */
export function trimmedTransfer(header, events, selectedSeqs) {
  validateHeader(header)
  if (!Array.isArray(selectedSeqs) || selectedSeqs.length === 0 ||
      selectedSeqs.some((seq) => !Number.isSafeInteger(seq) || seq < 0) ||
      new Set(selectedSeqs).size !== selectedSeqs.length) {
    throw badRequest('请选择不重复的有效轮次')
  }

  const available = contextTurns(events)
  const bySeq = new Map(available.map((turn) => [turn.seq, turn]))
  const selected = selectedSeqs.map((seq) => {
    const turn = bySeq.get(seq)
    if (!turn || !turn.canTrim) throw badRequest('所选轮次未成功完成或缺少可见问答')
    return turn
  }).sort((a, b) => a.seq - b.seq)

  const sourceTitle = events.findLast((event) => event.type === 'session/title')?.data?.title
  const title = `裁剪 · ${typeof sourceTitle === 'string' && sourceTitle.trim() ? sourceTitle.trim() : '会话'}`
  const startTime = Date.now()
  const output = []
  const push = (type, data, surfaceOp) => {
    const event = { seq: output.length, time: startTime, type, data }
    if (surfaceOp !== undefined) event.surfaceOp = surfaceOp
    output.push(event)
  }
  push('session/title', { title, messageSeqs: [], source: { kind: 'user' } })

  let newTurn = 0
  for (const turn of selected) {
    newTurn++
    push('turn/start', { turn: newTurn })
    let step = 0
    let openStep = false
    const endStep = () => {
      if (!openStep) return
      push('step/end', { turn: newTurn, step })
      openStep = false
    }
    for (const message of turn.messages) {
      if (!openStep) {
        step++
        push('step/start', { turn: newTurn, step })
        if (newTurn === 1 && step === 1) {
          // DSH replaces this protected first node with the current host prompt on resume.
          push('system/message', {
            turn: newTurn, step,
            message: { id: randomUUID(), role: 'system', source: { kind: 'system-prompt' }, content: [] },
          }, 'append')
        }
        openStep = true
      }
      if (message.role === 'user') {
        push('user/message', {
          id: randomUUID(),
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: message.text }],
        }, 'append')
      } else {
        push('assistant/message', {
          turn: newTurn,
          step,
          message: {
            id: randomUUID(),
            role: 'assistant',
            source: modelRoute(events, message.seq),
            content: [{ type: 'text', text: message.text }],
          },
          stream: [],
        }, 'append')
        endStep()
      }
    }
    endStep()
    push('turn/end', { turn: newTurn, reason: { kind: 'completed' } })
  }

  const archiveHeader = {
    version: 4,
    id: `session-${randomUUID()}`,
    createdAt: startTime,
    isSeeded: false,
    delegationDepth: 0,
  }
  return createSessionTransfer(archiveHeader, output, 0)
}
