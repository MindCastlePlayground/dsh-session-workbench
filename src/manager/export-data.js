/**
 * Structured session export data builder for Session-to-Image rendering.
 *
 * Pure: no DOM, no I/O, no dsh imports. Mirrors `src/manager/markdown.js`
 * event semantics so every user prompt, assistant reply, reasoning block,
 * and tool call is faithfully represented for high-resolution image export.
 */
import { summarizeToolArguments } from './markdown.js'

const MAX_TOOL_RESULT_CHARS = 1200

function blocksOf(value) {
  return Array.isArray(value) ? value.filter((b) => b && typeof b === 'object') : []
}

function textFromBlocks(blocks) {
  const parts = []
  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n\n').trim()
}

function imageCountOf(blocks) {
  let count = 0
  for (const block of blocks) if (block.type === 'image') count++
  return count
}

function reasoningFromBlocks(blocks) {
  const parts = []
  for (const block of blocks) {
    if (block.type === 'reasoning' && typeof block.text === 'string' && block.text.trim()) {
      parts.push(block.text.trim())
    }
  }
  return parts.join('\n\n')
}

function eventTimestamp(ev) {
  const candidates = [ev?.time, ev?.timestamp, ev?.ts, ev?.createdAt, ev?.data?.timestamp]
  for (const c of candidates) {
    if (typeof c === 'number' && Number.isFinite(c) && c > 0) return c
  }
  return null
}

function createExportFold(items, header) {
  let title = typeof header.title === 'string' && header.title.trim() ? header.title.trim() : null
  let currentTurn = null
  const turnStartTs = new Map()
  const turnEndTs = new Map()

  return {
    get title() { return title },
    get turnDurations() {
      const out = {}
      for (const [turn, start] of turnStartTs.entries()) {
        const end = turnEndTs.get(turn)
        if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
          out[turn] = end - start
        }
      }
      return out
    },
    add(events) {
      const list = Array.isArray(events) ? events : []
      for (const ev of list) {
        if (!ev || typeof ev !== 'object') continue
        const data = ev.data && typeof ev.data === 'object' ? ev.data : {}
        const type = ev.type
        const ts = eventTimestamp(ev)

        if (type === 'session/title' && typeof data.title === 'string' && data.title.trim()) {
          title = data.title.trim()
          continue
        }

        if (type === 'turn/start') {
          if (Number.isInteger(data.turn)) {
            currentTurn = data.turn
            if (ts && !turnStartTs.has(currentTurn)) turnStartTs.set(currentTurn, ts)
          }
          continue
        }

        if (type === 'turn/end' || type === 'turn/finish') {
          if (currentTurn !== null && ts) turnEndTs.set(currentTurn, ts)
          continue
        }

        if (type === 'user/message') {
          if (data.source?.kind && data.source.kind !== 'user') continue
          const blocks = blocksOf(data.content)
          const text = textFromBlocks(blocks)
          const imageCount = imageCountOf(blocks)
          if (!text && imageCount === 0) continue
          if (currentTurn !== null && ts && !turnStartTs.has(currentTurn)) turnStartTs.set(currentTurn, ts)
          items.push({
            kind: 'user',
            turn: currentTurn,
            text,
            imageCount,
            timestamp: ts,
          })
          continue
        }

        if (type === 'assistant/message') {
          const message = data.message && typeof data.message === 'object' ? data.message : {}
          const blocks = blocksOf(message.content)
          const text = textFromBlocks(blocks)
          const reasoning = reasoningFromBlocks(blocks)
          if (!text && !reasoning) continue
          if (currentTurn !== null && ts) turnEndTs.set(currentTurn, ts)
          const messageId = typeof message.id === 'string' && message.id
            ? message.id
            : (typeof data.messageId === 'string' && data.messageId ? data.messageId : null)
          items.push({
            kind: 'assistant',
            turn: currentTurn,
            messageId,
            text,
            reasoning,
            timestamp: ts,
          })
          continue
        }

        if (type === 'tool/call') {
          const name = typeof data.name === 'string' && data.name ? data.name : 'tool'
          const summary = summarizeToolArguments(name, data.arguments)
          items.push({
            kind: 'tool',
            turn: currentTurn,
            name,
            summary,
            result: '',
            timestamp: ts,
          })
          continue
        }

        if (type === 'tool/result') {
          const message = data.message && typeof data.message === 'object' ? data.message : {}
          const blocks = blocksOf(message.content)
          let text = ''
          for (const block of blocks) {
            if (block.type === 'tool-result') text = textFromBlocks(blocksOf(block.content))
          }
          if (text) {
            const last = items.length > 0 ? items[items.length - 1] : null
            if (last && last.kind === 'tool' && !last.result) {
              last.result = text.slice(0, MAX_TOOL_RESULT_CHARS)
            } else {
              items.push({
                kind: 'tool',
                turn: currentTurn,
                name: 'tool-result',
                summary: '',
                result: text.slice(0, MAX_TOOL_RESULT_CHARS),
                timestamp: ts,
              })
            }
          }
        }
      }
    },
  }
}

/**
 * Streaming builder for structured session export data.
 * Matches `createSessionMarkdownBuilder` so large sessions can be streamed
 * via `persistence.inspectSession(sid, { onEvents })`.
 */
export function createSessionExportDataBuilder(meta = {}, options = {}) {
  const initialHeader = meta && typeof meta === 'object' ? meta : {}
  const items = []
  const fold = createExportFold(items, initialHeader)

  return {
    addEvents(events) {
      fold.add(events)
    },
    finish(metaOverride) {
      const header = metaOverride && typeof metaOverride === 'object' ? metaOverride : initialHeader
      const title = fold.title || (typeof header.title === 'string' && header.title.trim() ? header.title.trim() : null)
      const turnCount = items.reduce((acc, it) => (it.kind === 'user' ? acc + 1 : acc), 0)
      return {
        meta: {
          id: typeof header.id === 'string' ? header.id : '',
          title,
          cwd: typeof header.cwd === 'string' ? header.cwd : '',
          createdAt: typeof header.createdAt === 'number' && Number.isFinite(header.createdAt) ? header.createdAt : null,
          exportedAt: typeof options.exportedAt === 'number' && Number.isFinite(options.exportedAt)
            ? options.exportedAt
            : Date.now(),
          turnCount,
          itemCount: items.length,
          turnDurations: fold.turnDurations,
        },
        items,
      }
    },
  }
}

export function buildSessionExportData(meta, events, options = {}) {
  const builder = createSessionExportDataBuilder(meta, options)
  builder.addEvents(events)
  return builder.finish(meta)
}
