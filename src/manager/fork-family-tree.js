// Pure data model & tree builder for the Fork Family Tree view.
//
// Extracts lightweight turn summaries from session events, infers parent/child
// fork edges across both explicit (`header.parentSession`) and native seeded
// (`isSeeded` + `session/end-seed`) forks, and builds a normalized tree where
// each child branch only carries its own post-fork turns (avoiding duplicated
// inherited prefixes).

import { canonicalForkCut, sharedForkPrefix } from './lineage.js'

const MAX_PREVIEW_LEN = 76

function isInjectedUserMessage(msg) {
  const src = msg && typeof msg === 'object' ? msg.source : null
  if (!src || typeof src !== 'object') return false
  if (src.form === 'instructions') return true
  return typeof src.kind === 'string' && src.kind !== 'user'
}

function extractTextFromContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    } else if (block.type === 'image') {
      parts.push('[图片]')
    }
  }
  return parts.join(' ')
}

function compactPreview(raw, maxLen = MAX_PREVIEW_LEN) {
  const s = String(raw || '').replace(/\s+/g, ' ').trim()
  if (!s) return ''
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s
}

/**
 * Extract lightweight turn descriptors from a session event log.
 * Returns turns sorted by ascending turn number / seq:
 *   [{ turn, startSeq, endSeq, preview, timestamp }]
 */
export function extractSessionTurns(events) {
  if (!Array.isArray(events) || events.length === 0) return []
  const turns = []
  let current = null
  let pendingUserText = ''
  let pendingUserMessageId = null
  let pendingUserSeq = null
  let pendingUserTs = null
  let autoTurn = 0

  const flushCurrent = (endSeq) => {
    if (!current) return
    if (Number.isSafeInteger(endSeq) && endSeq >= current.endSeq) {
      current.endSeq = endSeq
    }
    turns.push(current)
    current = null
  }

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]
    if (!ev || typeof ev !== 'object') continue
    const seq = Number.isSafeInteger(ev.seq) ? ev.seq : i
    const ts = Number.isFinite(ev.time) ? ev.time : (Number.isFinite(ev.timestamp) ? ev.timestamp : (Number.isFinite(ev.ts) ? ev.ts : null))

    if (ev.type === 'user/message') {
      if (!isInjectedUserMessage(ev.data)) {
        const text = compactPreview(extractTextFromContent(ev.data?.content))
        const messageId = typeof ev.data?.id === 'string' && ev.data.id ? ev.data.id : null
        // The inbox claim and its user/message describe the same prompt.
        // Further steering messages belong to this turn, never the next one.
        if (current) {
          if (!current.preview) current.preview = text
          if (!current.messageId) current.messageId = messageId
        } else if (text || messageId) {
          pendingUserText = text
          pendingUserMessageId = messageId
          pendingUserSeq = seq
          pendingUserTs = ts
        }
      }
      if (current) current.endSeq = Math.max(current.endSeq, seq)
      continue
    }

    if (ev.type === 'agent/inbox/spliced' && Array.isArray(ev.data?.inserted)) {
      for (const msg of ev.data.inserted) {
        if (!msg || isInjectedUserMessage(msg)) continue
        const text = compactPreview(extractTextFromContent(msg.content))
        const messageId = typeof msg.id === 'string' && msg.id ? msg.id : null
        if (text) {
          pendingUserText = text
          pendingUserMessageId = messageId
          pendingUserSeq = seq
          pendingUserTs = ts
          break
        }
      }
      if (current) current.endSeq = Math.max(current.endSeq, seq)
      continue
    }

    if (ev.type === 'turn/start') {
      flushCurrent(seq - 1)
      const explicitTurn = Number.isSafeInteger(ev.data?.turn) && ev.data.turn > 0 ? ev.data.turn : null
      autoTurn = explicitTurn ?? (autoTurn + 1)
      current = {
        turn: autoTurn,
        startSeq: pendingUserSeq !== null ? Math.min(pendingUserSeq, seq) : seq,
        endSeq: seq,
        preview: pendingUserText || '',
        messageId: pendingUserMessageId,
        timestamp: pendingUserTs ?? ts,
      }
      pendingUserText = ''
      pendingUserMessageId = null
      pendingUserSeq = null
      pendingUserTs = null
      continue
    }

    if (ev.type === 'turn/end') {
      if (current) {
        flushCurrent(seq)
      }
      continue
    }

    if (current) {
      current.endSeq = Math.max(current.endSeq, seq)
    }
  }

  if (current) {
    flushCurrent(current.endSeq)
  } else if (pendingUserText || pendingUserMessageId) {
    autoTurn += 1
    turns.push({
      turn: autoTurn,
      startSeq: pendingUserSeq ?? 0,
      endSeq: pendingUserSeq ?? 0,
      preview: pendingUserText,
      messageId: pendingUserMessageId,
      timestamp: pendingUserTs,
    })
  }

  return turns
}

/**
 * Resolve which turn in `parentTurns` corresponds to an inclusive fork cut
 * `inheritedEventCount` (`atSeq = inheritedEventCount - 1`).
 */
export function resolveForkTurn(parentTurns, inheritedEventCount) {
  if (!Array.isArray(parentTurns) || parentTurns.length === 0) return null
  if (!Number.isSafeInteger(inheritedEventCount) || inheritedEventCount <= 0) return null
  const atSeq = inheritedEventCount - 1
  let matched = null
  for (const t of parentTurns) {
    if (t.startSeq <= atSeq) {
      matched = t.turn
      if (t.endSeq >= atSeq) return t.turn
    } else {
      break
    }
  }
  return matched
}

/**
 * Build a normalized Fork Family Tree from all candidate sessions in the family.
 *
 * Each input entry:
 *   {
 *     id, title, cwd, workspaceId, createdAt,
 *     parentSession, inheritedEventCount,
 *     events, // optional array of events (used to infer native fork parent & extract turns)
 *     turns,  // optional pre-extracted turns
 *   }
 */
export function buildForkFamilyTree(rawSessions, currentSessionId) {
  const curId = currentSessionId == null ? '' : String(currentSessionId)
  const list = Array.isArray(rawSessions) ? rawSessions.filter((s) => s && s.id != null) : []
  if (!list.length) {
    return {
      currentSessionId: curId,
      stats: { sessionCount: 0, branchPointCount: 0, totalTurns: 0, maxFanout: 0 },
      root: null,
    }
  }

  const byId = new Map()
  for (const raw of list) {
    const id = String(raw.id)
    const events = Array.isArray(raw.events) ? raw.events : []
    const turns = Array.isArray(raw.turns) ? raw.turns : extractSessionTurns(events)
    const rawCut = Number.isSafeInteger(raw.inheritedEventCount) && raw.inheritedEventCount > 0
      ? raw.inheritedEventCount
      : null
    const canonicalCut = rawCut !== null && events.length
      ? canonicalForkCut(events, rawCut)
      : rawCut
    byId.set(id, {
      id,
      title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : `会话 ${id.slice(0, 8)}`,
      cwd: typeof raw.cwd === 'string' ? raw.cwd : null,
      workspaceId: raw.workspaceId ?? null,
      createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : null,
      parentSession: typeof raw.parentSession === 'string' && raw.parentSession ? raw.parentSession : null,
      inheritedEventCount: canonicalCut,
      events,
      turns,
    })
  }

  // Infer immediate parent for native seeded forks that omit `header.parentSession`.
  for (const s of byId.values()) {
    if (s.parentSession && byId.has(s.parentSession) && s.parentSession !== s.id) continue
    if (!Number.isSafeInteger(s.inheritedEventCount) || s.inheritedEventCount <= 0) continue
    if (!s.events.length) continue
    let bestParent = null
    let bestScore = -1
    for (const cand of byId.values()) {
      if (cand.id === s.id || !cand.events.length) continue
      if (cand.events.length < s.inheritedEventCount) continue
      // Prefer older / non-child sessions that share the full inherited prefix.
      const { firstMessage, count } = sharedForkPrefix(cand.events, s.events, s.inheritedEventCount)
      if (firstMessage > count || count < s.inheritedEventCount) continue
      const candCut = Number.isSafeInteger(cand.inheritedEventCount) ? cand.inheritedEventCount : 0
      // Avoid cycles: candidate should have a strictly smaller inherited prefix or earlier creation time.
      // A native fork at the same cut is a sibling, not evidence of ancestry.
      // Only a strictly earlier cut can identify an ancestor from shared prefix.
      if (candCut >= s.inheritedEventCount) continue
      // Deepest compatible ancestor wins; tie-break by earlier createdAt then id.
      const score = candCut * 1e6 + (cand.createdAt !== null && s.createdAt !== null && cand.createdAt <= s.createdAt ? 1000 : 0)
      if (
        score > bestScore ||
        (score === bestScore && bestParent && (cand.createdAt ?? Infinity) < (bestParent.createdAt ?? Infinity))
      ) {
        bestScore = score
        bestParent = cand
      }
    }
    if (bestParent) {
      s.parentSession = bestParent.id
    }
  }

  // Break any accidental cycles by checking ancestry before linking.
  const childrenMap = new Map()
  const parentOf = new Map()
  for (const s of byId.values()) {
    const p = s.parentSession
    if (!p || p === s.id || !byId.has(p)) continue
    // Verify adding s -> p does not create a cycle.
    let walker = p
    let cycle = false
    const seen = new Set([s.id])
    while (walker) {
      if (seen.has(walker)) { cycle = true; break }
      seen.add(walker)
      walker = parentOf.get(walker) || null
    }
    if (cycle) continue
    parentOf.set(s.id, p)
    if (!childrenMap.has(p)) childrenMap.set(p, [])
    childrenMap.get(p).push(s.id)
  }

  // Preserve sibling groups whose explicit parent log was deleted. The virtual
  // node is part of the returned tree contract and is never an openable session.
  const virtualNodes = new Map()
  for (const s of byId.values()) {
    const missingParent = s.parentSession
    if (!missingParent || byId.has(missingParent) || parentOf.has(s.id)) continue
    const virtualId = `__dsm_missing_parent__:${encodeURIComponent(missingParent)}`
    if (!virtualNodes.has(virtualId)) {
      virtualNodes.set(virtualId, {
        id: virtualId,
        title: '已删除的父会话',
        cwd: null,
        workspaceId: null,
        createdAt: null,
        parentSession: null,
        inheritedEventCount: null,
        events: [],
        turns: [],
        virtual: true,
        missingSessionId: missingParent,
      })
    }
    const virtual = virtualNodes.get(virtualId)
    const cut = Number.isSafeInteger(s.inheritedEventCount) ? s.inheritedEventCount : 0
    if (cut > virtual.events.length && s.events.length) {
      virtual.events = s.events.slice(0, cut)
      virtual.turns = extractSessionTurns(virtual.events)
    }
    parentOf.set(s.id, virtualId)
    if (!childrenMap.has(virtualId)) childrenMap.set(virtualId, [])
    childrenMap.get(virtualId).push(s.id)
  }
  const nodeById = new Map([...byId, ...virtualNodes])

  // Find root containing `currentSessionId`, or earliest root in the family.
  let rootId = null
  if (curId && byId.has(curId)) {
    let cur = curId
    const seen = new Set()
    while (parentOf.has(cur) && !seen.has(cur)) {
      seen.add(cur)
      cur = parentOf.get(cur)
    }
    rootId = cur
  } else {
    const roots = [...byId.values()].filter((s) => !parentOf.has(s.id))
    roots.sort((a, b) => (a.createdAt ?? Infinity) - (b.createdAt ?? Infinity) || a.id.localeCompare(b.id))
    rootId = roots[0]?.id || list[0].id
  }

  let sessionCount = 0
  let totalTurns = 0
  let branchPointCount = 0
  let maxFanout = 0

  const buildNode = (id, parentNode, depth) => {
    const s = nodeById.get(id)
    if (!s) return null
    if (!s.virtual) sessionCount += 1

    const forkTurn = parentNode
      ? resolveForkTurn(parentNode.turns, s.inheritedEventCount)
      : null

    const ownTurns = parentNode
      ? s.turns.filter((t) => {
        if (Number.isSafeInteger(s.inheritedEventCount) && s.inheritedEventCount > 0) {
          return t.startSeq >= s.inheritedEventCount
        }
        return forkTurn !== null ? t.turn > forkTurn : true
      })
      : s.turns

    totalTurns += ownTurns.length

    const rawKids = (childrenMap.get(id) || [])
      .map((kidId) => buildNode(kidId, s, depth + 1))
      .filter(Boolean)

    rawKids.sort((a, b) => {
      const fa = a.forkTurn ?? Number.MAX_SAFE_INTEGER
      const fb = b.forkTurn ?? Number.MAX_SAFE_INTEGER
      if (fa !== fb) return fa - fb
      const ca = a.createdAt ?? Number.MAX_SAFE_INTEGER
      const cb = b.createdAt ?? Number.MAX_SAFE_INTEGER
      if (ca !== cb) return ca - cb
      return a.id.localeCompare(b.id)
    })

    // Count branch points & fan-out on this session.
    const fanoutByTurn = new Map()
    for (const kid of rawKids) {
      const key = kid.forkTurn ?? 0
      fanoutByTurn.set(key, (fanoutByTurn.get(key) || 0) + 1)
    }
    branchPointCount += fanoutByTurn.size
    for (const cnt of fanoutByTurn.values()) {
      if (cnt > maxFanout) maxFanout = cnt
    }

    return {
      id: s.id,
      virtual: s.virtual === true,
      virtualReason: s.virtualReason ?? (s.virtual ? 'deleted-parent' : null),
      missingSessionId: s.missingSessionId ?? null,
      title: s.title,
      cwd: s.cwd,
      workspaceId: s.workspaceId,
      createdAt: s.createdAt,
      isCurrent: s.id === curId,
      depth,
      forkTurn,
      inheritedEventCount: s.inheritedEventCount,
      totalTurnCount: s.turns.length,
      ownTurns: ownTurns.map((t) => ({
        turn: t.turn,
        startSeq: t.startSeq,
        endSeq: t.endSeq,
        preview: t.preview || `第 ${t.turn} 轮`,
        messageId: t.messageId ?? null,
        timestamp: t.timestamp,
      })),
      children: rawKids,
    }
  }

  const root = buildNode(rootId, null, 0)

  return {
    currentSessionId: curId,
    stats: {
      sessionCount,
      branchPointCount,
      totalTurns,
      maxFanout,
    },
    root,
  }
}
