import { computeTreeView, isSeqHidden, rebuildEditTree } from '../message-edit/tree.js'

function trajectoryOperation(event) {
  if (event.type !== 'user/message' || event.data?.source?.kind !== 'compact-checkpoint' || event.surfaceOp?.op !== 'replace') return
  return /^【(紧急压缩|部分压缩)】/u.exec(event.data.content?.[0]?.text)?.[1]
}

// A range can belong to a shared turn before the edited tail. Its checkpoint
// is appended later, but must follow the visibility of the original turn.
export function isContextEventHidden(event, hiddenRanges) {
  const seq = trajectoryOperation(event) ? event.surfaceOp.startSeq : event.seq
  return isSeqHidden(seq, hiddenRanges)
}

function textBlocks(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim()
}

function messageText(event) {
  if (event?.type === 'user/message') return textBlocks(event.data?.content)
  if (event?.type === 'tool/result') {
    const parts = []
    for (const block of event.data?.message?.content ?? []) {
      if (block?.type === 'tool-result') parts.push(textBlocks(block.content))
      else if (block?.type === 'text') parts.push(block.text)
    }
    return parts.filter(Boolean).join('\n').trim()
  }
  return ''
}

function summaryText(value) {
  if (typeof value === 'string') return value.trim()
  return textBlocks(value)
}

function toolCallText(data) {
  const name = typeof data?.name === 'string' && data.name ? data.name : 'tool'
  let args = data?.arguments
  if (typeof args === 'string') {
    try { args = JSON.parse(args) } catch { /* retain the original tool arguments */ }
  }
  const rendered = typeof args === 'string' ? args : args === undefined ? '' : JSON.stringify(args)
  return rendered ? `${name}\n${rendered}` : name
}

function assistantOriginals(event) {
  const content = event.data?.message?.content
  if (!Array.isArray(content)) return []
  const originals = []
  let text = []
  const flushText = () => {
    const value = text.join('\n').trim()
    if (value) originals.push({ seq: event.seq, role: 'assistant', text: value })
    text = []
  }
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      text.push(block.text)
    } else if (block?.type === 'tool-call') {
      flushText()
      const value = toolCallText(block)
      if (value) originals.push({ seq: event.seq, role: 'tool-call', text: value })
    } else if (block?.type !== 'reasoning') {
      flushText()
    }
  }
  flushText()
  return originals
}

function originalFor(event, validCheckpointSeqs) {
  if (!event || !Number.isSafeInteger(event.seq)) return null
  if (event.type === 'user/message') {
    const kind = event.data?.source?.kind
    if (kind === 'compact-checkpoint' && validCheckpointSeqs.has(event.seq)) {
      return { seq: event.seq, role: 'checkpoint', text: messageText(event) }
    }
    if (kind !== 'user' || (event.surfaceOp !== undefined && event.surfaceOp !== 'append')) return null
    const text = messageText(event)
    return text ? { seq: event.seq, role: 'user', text } : null
  }
  if (event.type === 'assistant/message') {
    if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') return null
    return assistantOriginals(event)
  }
  if (event.type === 'tool/call') {
    const text = toolCallText(event.data)
    return text ? { seq: event.seq, role: 'tool-call', text } : null
  }
  if (event.type === 'tool/result') {
    if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') return null
    const text = messageText(event)
    return text ? { seq: event.seq, role: 'tool', text } : null
  }
  return null
}

function preview(text, limit = 140) {
  const flat = text.replace(/\s+/gu, ' ').trim()
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat
}

/**
 * Read persisted compression checkpoints and, optionally, their exact source region.
 * System/injected messages, hidden edit versions, and non-text reasoning are omitted.
 */
export function compressionHistory(events, detailSeq = null) {
  if (!Array.isArray(events) || events.length === 0) return []

  const hiddenRanges = computeTreeView(rebuildEditTree(events)).hiddenRanges

  const summariesById = new Map()
  for (const event of events) {
    if (event?.type !== 'compaction/summary' ||
        typeof event.data?.compactionId !== 'string') continue
    const id = event.data.compactionId
    if (!summariesById.has(id)) summariesById.set(id, [])
    summariesById.get(id).push(event)
  }

  const checkpoints = []
  const validCheckpointSeqs = new Set()
  for (const event of events) {
    if (event?.type !== 'user/message' || isContextEventHidden(event, hiddenRanges) ||
        event.data?.source?.kind !== 'compact-checkpoint') continue
    const source = event.data.source
    if (typeof source.compactionId !== 'string' || event.surfaceOp?.op !== 'replace') continue
    const sourceSeqs = Array.isArray(event.sourceEventSeqs) ? event.sourceEventSeqs : []
    const sourceSeqSet = new Set(sourceSeqs)
    const operation = trajectoryOperation(event)
    const candidates = (summariesById.get(source.compactionId) ?? []).filter((candidate) =>
      candidate.seq < event.seq
      && (operation || !isSeqHidden(candidate.seq, hiddenRanges))
      && Array.isArray(candidate.data?.shadowedSeqs)
      && candidate.data.shadowedSeqs.every((seq) => Number.isSafeInteger(seq) && seq >= 0)
      && candidate.data.shadowedSeqs.every((seq) => sourceSeqSet.has(seq)),
    )
    const linked = candidates.filter((candidate) => sourceSeqSet.has(candidate.seq))
    const summaryEvent = linked.length === 1 ? linked[0] : linked.length === 0 && candidates.length === 1 ? candidates[0] : null
    if (!summaryEvent) continue
    const shadowedSeqs = [...new Set(summaryEvent.data.shadowedSeqs)]
    // Older persisted checkpoints omit the summary seq; accept only one unique
    // earlier summary with the same compaction id and fully matching sources.
    validCheckpointSeqs.add(event.seq)
    const summary = summaryText(summaryEvent.data.summary) || messageText(event)
    const commandId = source.sourceCommandId ?? summaryEvent.data.sourceCommandId ?? null
    checkpoints.push({
      ...(operation && { operation }),
      seq: event.seq,
      time: event.time ?? null,
      id: source.compactionId,
      commandId,
      manual: commandId !== null,
      provider: summaryEvent.data.provider ?? null,
      model: summaryEvent.data.model ?? null,
      tokens: Number.isSafeInteger(summaryEvent.data.shadowedTokenCount) ? summaryEvent.data.shadowedTokenCount : null,
      count: summaryEvent.data.shadowedSeqs.length,
      preview: preview(summary),
      detail: { summary, shadowedSeqs },
    })
  }
  checkpoints.sort((a, b) => b.seq - a.seq)

  if (detailSeq !== null) {
    const checkpoint = checkpoints.find((item) => item.seq === detailSeq)
    if (!checkpoint) return []
    const bySeq = new Map()
    for (const event of events) {
      if (Number.isSafeInteger(event?.seq) && !bySeq.has(event.seq)) bySeq.set(event.seq, event)
    }
    const originals = []
    let missing = 0
    let beforeChars = 0
    for (const seq of checkpoint.detail.shadowedSeqs) {
      const event = bySeq.get(seq)
      if (event && isContextEventHidden(event, hiddenRanges)) continue
      if (!event) {
        missing++
        continue
      }
      const original = originalFor(event, validCheckpointSeqs)
      if (!original) {
        continue
      }
      const entries = Array.isArray(original) ? original : [original]
      for (const entry of entries) {
        beforeChars += entry.text.length
        originals.push(entry)
      }
    }
    const { detail, ...item } = checkpoint
    return [{
      ...item,
      summary: detail.summary,
      originals,
      missing,
      beforeChars,
      afterChars: detail.summary.length,
    }]
  }

  return checkpoints.map(({ detail, ...item }) => item)
}
