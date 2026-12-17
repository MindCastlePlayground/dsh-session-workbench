import { isContextEventHidden } from './history.js'

export function resultId(message) {
  return message.toolCallId ?? message.source?.callId ?? message.content.find(b => b.type === 'tool-result')?.toolCallId
}

export function blockText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(block => {
    if (block.type === 'text') return block.text
    if (block.type === 'tool-result') return blockText(block.content)
    if (block.type === 'image' || block.type === 'file') return '[附件未摘录]'
    return ''
  }).filter(Boolean).join('\n')
}

const preview = text => text.slice(0, 180).replace(/\s+/gu, ' ')
const duration = (from, to) => Number.isFinite(to - from) && to >= from ? to - from : undefined

function callDetail(call, edits, prices) {
  const { block, result, started } = call
  const message = result?.message
  const edit = edits?.get(result?.seq)
  const override = edit && edit.call_id === block.id && edit.result_id === message?.id ? edit : null
  if (override?.mode === 'omit') return null
  const args = override?.args ?? (typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {}))
  const text = override?.text ?? blockText(message?.content)
  const original = call.original
  const error = result?.error || message?.isError || original?.error || original?.message.isError ||
    message?.content.some(b => b.type === 'tool-result' && b.isError)
  return {
    name: block.name, id: block.id, args, text, resultSeq: result?.seq ?? null,
    status: !result ? 'pending' : error ? 'error' : 'ok',
    ms: duration(started, (original ?? result)?.time), tokens: prices.get(result?.seq)?.tokens,
    edited: !!override, pruned: !!original,
    original: original && !override && !edits?.has(original.seq) ? blockText(original.message.content) : undefined,
  }
}

// The append-only log retains calls after their messages leave the surface.
// Link by response first, then by id. Pruning replaces a result at its original
// position even when its new log seq is many turns later.
export function timeline(session, events, state, prices, runs) {
  const selectable = new Map()
  runs.forEach((run, i) => run.steps.forEach(step => selectable.set(step.start, i)))
  const rows = []
  const results = new Map()
  const pending = new Map()
  const turns = new Map()
  let turn = 1
  let stepStart
  for (const event of events) {
    const { seq, type, data, time, surfaceOp } = event
    if (type === 'turn/start' || type === 'step/start') {
      turn = data.turn ?? turn
      pending.clear()
      stepStart = time
      continue
    }
    if (!['user/message', 'developer/message', 'assistant/message', 'tool/call', 'tool/result'].includes(type)) continue
    if (type === 'assistant/message' || type === 'user/message') pending.clear()
    if (isContextEventHidden(event, state.hiddenRanges)) continue
    const origin = surfaceOp?.op === 'replace' ? surfaceOp.startSeq : undefined
    const number = data.turn ?? turns.get(origin) ?? turn
    turns.set(seq, number)
    const base = { seq, turn: number, step: data.step, tokens: prices.get(seq)?.tokens, calls: [], text: '' }
    if (type === 'tool/call') {
      const existing = pending.get(data.callId)
      if (existing) existing.started = time
      else {
        const call = { block: { id: data.callId, name: data.name, arguments: data.arguments }, started: time }
        pending.set(data.callId, call)
        rows.push({ ...base, kind: 'tool', calls: [call] })
      }
      continue
    }
    const message = session.deriveEventMessage(event)
    if (!message) continue
    if (type === 'tool/result') {
      const id = resultId(message)
      let call = origin === undefined ? pending.get(id) : results.get(origin)
      if (!call) {
        if (origin !== undefined) continue
        call = { block: { id, name: message.source?.name ?? '工具结果' } }
        rows.push({ ...base, kind: 'tool', calls: [call] })
      }
      if (origin === undefined) pending.delete(id)
      else call.original ??= call.result
      call.result = { seq, message, time, error: data.error }
      results.set(seq, call)
      continue
    }
    const source = message.source?.kind
    let kind = message.role
    if (source === 'compact-checkpoint') kind = 'checkpoint'
    if (source === 'runtime-context') kind = 'context'
    if (source === 'goal') kind = 'goal'
    const row = { ...base, kind, text: blockText(message.content) }
    if (kind === 'assistant') {
      const usage = data.usage
      row.ms = duration(stepStart, time)
      row.input = usage?.inputTokens
      row.output = usage?.outputTokens
      for (const block of message.content) {
        if (block.type !== 'tool-call') continue
        const call = { block, started: time }
        row.calls.push(call)
        pending.set(block.id, call)
      }
    }
    rows.push(row)
  }
  return rows.flatMap(row => {
    const calls = row.calls.map(call => callDetail(call, state.toolEdits, prices)).filter(Boolean)
    if (!calls.length && !row.text.trim()) return []
    const run = selectable.get(row.seq)
    return [{ ...row, calls, run, selectable: run !== undefined }]
  })
}

export function previewRows(rows) {
  return rows.map(({ text, calls, ...row }) => ({
    ...row, preview: preview(text), calls: calls.map(({ args, text, original, ...call }) => ({
      ...call, args: preview(args), preview: preview(text), chars: text.length,
    })),
  }))
}
