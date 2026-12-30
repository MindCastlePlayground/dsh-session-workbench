// Pure data model & tree builder for the Fork Family Tree view.
//
// Extracts lightweight turn summaries from session events, infers parent/child
// fork edges across both explicit (`header.parentSession`) and native seeded
// (`isSeeded` + `session/end-seed`) forks, and builds a normalized tree where
// each child branch only carries its own post-fork turns (avoiding duplicated
// inherited prefixes).

import { canonicalForkCut, sharesForkPrefixAt } from './lineage.js'
import { EDIT_EVENT_SOURCE, computeTreeView, isSeqHidden, rebuildEditTree } from '../message-edit/tree.js'
import { editsAt, eventVersions } from '../message-edit/targets.js'

const MAX_PREVIEW_LEN = 76

const INJECTED_SOURCE_FORMS = new Set(['instructions', 'notice', 'notification', 'relay', 'catalog', 'snapshot', 'recall'])

function isInjectedUserMessage(msg) {
  const src = msg && typeof msg === 'object' ? msg.source : null
  if (!src || typeof src !== 'object') return false
  if (typeof src.form === 'string' && INJECTED_SOURCE_FORMS.has(src.form)) return true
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

function classifyAutoSourceKind(msg) {
  const src = msg && typeof msg === 'object' ? msg.source : null
  if (!src || typeof src !== 'object') return null
  const form = typeof src.form === 'string' ? src.form.toLowerCase() : ''
  const kind = typeof src.kind === 'string' ? src.kind.toLowerCase() : ''
  if (kind === 'user' && !INJECTED_SOURCE_FORMS.has(form)) return null
  if (kind === 'goal' || kind.startsWith('goal/')) return 'goal'
  if (kind === 'tool-jobs' || kind === 'job' || kind === 'background-job' || kind.startsWith('job/') || kind.startsWith('job-')) return 'job'
  if (kind === 'subagent' || kind.startsWith('subagent/') || kind.startsWith('subagent-') || kind === 'agent-wake') return 'subagent'
  if (kind === 'schedule' || kind === 'scheduled' || kind === 'cron' || kind === 'timer') return 'schedule'
  if (
    form === 'notice'
    || form === 'notification'
    || form === 'relay'
    || kind === 'webhook'
    || kind === 'timeline-priority'
    || kind === 'agent-message'
    || kind === 'team-message'
    || kind === 'cua-held-inputs'
    || kind === 'cua-inputs-released'
    || kind === 'notification'
    || kind.endsWith('-notice')
  ) {
    return 'notice'
  }
  if (INJECTED_SOURCE_FORMS.has(form) || kind) return 'auto'
  return null
}

/**
 * Compute the selected view of an in-session edit tree:
 * for each branchPoint on the active path, its selected version is treated as
 * the primary trunk, while inactive versions are collected in `supersededRanges`.
 */
function buildActiveEditView(events) {
  let hasEditHook = false
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]
    if (ev?.type === 'hook/invoked' && ev.data?.source === EDIT_EVENT_SOURCE) {
      hasEditHook = true
      break
    }
  }
  if (!hasEditHook) return null
  const tree = rebuildEditTree(events)
  if (!tree.branchPoints.size) return null

  const { activeVersionIds, hiddenRanges: supersededRanges } = computeTreeView(tree)
  const mainVersions = new Set(activeVersionIds)

  const editHistories = []
  for (const bp of tree.branchPoints.values()) {
    if (!mainVersions.has(bp.parentVersionId) || bp.versionIds.length < 2) continue
    const latestId = bp.versionIds[bp.versionIds.length - 1]
    const activeVer = tree.versions.get(bp.activeVersionId)
    if (!activeVer) continue
    const activeStart = activeVer.segments?.[0]?.start ?? null
    editHistories.push({
      branchPointId: bp.id,
      anchorCutSeq: bp.anchorCutSeq,
      latestVersionId: latestId,
      activeVersionId: bp.activeVersionId,
      activeUserMsgSeq: activeVer.userMsgSeq,
      activeStartSeq: activeStart,
      totalVersions: bp.versionIds.length,
      versions: bp.versionIds.map((vid, idx) => {
        const v = tree.versions.get(vid)
        return {
          id: vid,
          index: idx + 1,
          isLatest: vid === latestId,
          isActive: vid === bp.activeVersionId,
          userMsgSeq: v?.userMsgSeq ?? null,
          messageId: v?.messageId ?? null,
          preview: v?.preview ?? '',
          createdAt: v?.createdAt ?? 0,
          segments: Array.isArray(v?.segments) ? v.segments.map((sg) => ({ start: sg.start, end: sg.end })) : [],
          forkCount: 0,
        }
      }),
    })
  }

  return { supersededRanges, editHistories }
}

/**
 * Extract lightweight turn descriptors from a session event log.
 * - Filters out superseded edit versions from the main trunk while attaching
 *   `editHistory` to the selected turn (so old messages remain accessible).
 * - Merges Goal-mode triggered turns into the preceding triggering turn node
 *   with `goalGroup` metadata instead of emitting standalone Goal nodes.
 * - Assigns continuous 1-based logical `turn` numbers while preserving `rawTurn`.
 */
export function extractSessionTurns(events) {
  if (!Array.isArray(events) || events.length === 0) return []
  const editView = buildActiveEditView(events)
  const supersededRanges = editView?.supersededRanges ?? []
  const rawTurns = collectRawTurns(events, supersededRanges)
  return groupTurns(rawTurns, editView)
}

// Each edit starts at its parent's last logical turn. A switch resumes that
// version's counter, even when a different version was appended in between.
export function editTurnNumbers(events, tree = rebuildEditTree(events)) {
  if (!tree.branchPoints.size) return
  const ranges = []
  for (const version of tree.versions.values()) {
    const parent = tree.branchPoints.get(version.branchPointId)?.parentVersionId
    for (const segment of version.segments) ranges.push({ ...segment, id: version.id, parent })
  }
  ranges.sort((a, b) => a.start - b.start)
  const counters = new Map()
  const numbers = {}
  let index = 0
  for (const turn of collectRawTurns(events, [])) {
    while (index < ranges.length && (ranges[index].end ?? Infinity) < turn.endSeq) index++
    const range = ranges[index]?.start <= turn.endSeq ? ranges[index] : null
    const id = range?.id ?? 'root'
    let number = counters.get(id) ?? counters.get(range?.parent) ?? 0
    if (turn.hasRealUser || !number) number++
    counters.set(id, number)
    if (number !== turn.rawTurn) numbers[turn.rawTurn] = number
  }
  return numbers
}

function collectRawTurns(events, supersededRanges) {
  const rawTurns = []
  let current = null
  let pendingUserText = ''
  let pendingUserMessageId = null
  let pendingUserSeq = null
  let pendingUserTs = null
  let pendingAutoKind = null
  let autoRawTurn = 0

  const flushCurrent = (endSeq) => {
    if (!current) return
    if (Number.isSafeInteger(endSeq) && endSeq >= current.endSeq) {
      current.endSeq = endSeq
    }
    rawTurns.push(current)
    current = null
  }

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]
    if (!ev || typeof ev !== 'object') continue
    const seq = Number.isSafeInteger(ev.seq) ? ev.seq : i
    if (supersededRanges.length && isSeqHidden(seq, supersededRanges)) continue
    const ts = Number.isFinite(ev.time) ? ev.time : (Number.isFinite(ev.timestamp) ? ev.timestamp : (Number.isFinite(ev.ts) ? ev.ts : null))

    if (ev.type === 'user/message') {
      const autoKind = classifyAutoSourceKind(ev.data)
      if (autoKind) {
        if (current) {
          if (!current.hasRealUser && (!current.autoKind || current.autoKind === 'auto')) {
            current.autoKind = autoKind
          }
        } else if (!pendingAutoKind || pendingAutoKind === 'auto') {
          pendingAutoKind = autoKind
        }
      } else if (!isInjectedUserMessage(ev.data)) {
        const text = compactPreview(extractTextFromContent(ev.data?.content))
        const messageId = typeof ev.data?.id === 'string' && ev.data.id ? ev.data.id : null
        // The inbox claim and its user/message describe the same prompt.
        // Further steering messages belong to this turn, never the next one.
        if (current) {
          if (!current.preview) current.preview = text
          if (!current.messageId) current.messageId = messageId
          current.hasRealUser = true
          current.autoKind = null
        } else if (text || messageId) {
          pendingUserText = text
          pendingUserMessageId = messageId
          pendingUserSeq = seq
          pendingUserTs = ts
          pendingAutoKind = null
        }
      }
      if (current) current.endSeq = Math.max(current.endSeq, seq)
      continue
    }

    if (ev.type === 'agent/inbox/spliced' && Array.isArray(ev.data?.inserted)) {
      // An active turn may queue multiple follow-ups. Their user/message
      // events identify the actual prompts once each new turn starts.
      if (current && ev.data.target === 'next-turn') {
        current.endSeq = Math.max(current.endSeq, seq)
        continue
      }
      for (const msg of ev.data.inserted) {
        if (!msg) continue
        const autoKind = classifyAutoSourceKind(msg)
        if (autoKind) {
          if (!current && !pendingUserText && !pendingUserMessageId && (!pendingAutoKind || pendingAutoKind === 'auto')) {
            pendingAutoKind = autoKind
          }
          continue
        }
        if (isInjectedUserMessage(msg)) continue
        const text = compactPreview(extractTextFromContent(msg.content))
        const messageId = typeof msg.id === 'string' && msg.id ? msg.id : null
        if (text) {
          pendingUserText = text
          pendingUserMessageId = messageId
          pendingUserSeq = seq
          pendingUserTs = ts
          pendingAutoKind = null
          break
        }
      }
      if (current) current.endSeq = Math.max(current.endSeq, seq)
      continue
    }

    if (ev.type === 'turn/start') {
      flushCurrent(seq - 1)
      const explicitTurn = Number.isSafeInteger(ev.data?.turn) && ev.data.turn > 0 ? ev.data.turn : null
      autoRawTurn = explicitTurn ?? (autoRawTurn + 1)
      const hasRealUser = Boolean(pendingUserText || pendingUserMessageId)
      current = {
        rawTurn: autoRawTurn,
        startSeq: pendingUserSeq !== null ? Math.min(pendingUserSeq, seq) : seq,
        endSeq: seq,
        preview: pendingUserText || '',
        messageId: pendingUserMessageId,
        timestamp: pendingUserTs ?? ts,
        hasRealUser,
        autoKind: hasRealUser ? null : (pendingAutoKind || 'auto'),
      }
      pendingUserText = ''
      pendingUserMessageId = null
      pendingUserSeq = null
      pendingUserTs = null
      pendingAutoKind = null
      continue
    }

    if (ev.type === 'turn/end') {
      if (current) {
        if (ev.data?.interrupted === true || ['interrupted', 'aborted', 'cancelled', 'canceled'].includes(ev.data?.reason?.kind)) {
          current.interrupted = true
          current.interruption = { seq, ...(ev.data?.reason ? { reason: ev.data.reason } : {}) }
        }
        flushCurrent(seq)
      }
      continue
    }

    if (current) {
      if (ev.data?.interrupted === true) {
        current.interrupted = true
        current.interruption = { seq, ...(ev.data?.reason ? { reason: ev.data.reason } : {}) }
      }
      current.endSeq = Math.max(current.endSeq, seq)
    }
  }

  if (current) {
    flushCurrent(current.endSeq)
  } else if (pendingUserText || pendingUserMessageId) {
    autoRawTurn += 1
    rawTurns.push({
      rawTurn: autoRawTurn,
      startSeq: pendingUserSeq ?? 0,
      endSeq: pendingUserSeq ?? 0,
      preview: pendingUserText,
      messageId: pendingUserMessageId,
      timestamp: pendingUserTs,
      hasRealUser: true,
      autoKind: null,
    })
  }

  return rawTurns
}

function groupTurns(rawTurns, editView) {
  // Merge non-user auto-triggered turns (goal, background job wake, subagent wake,
  // schedule, or other non-human triggers) into the preceding turn node, and assign
  // continuous 1-based logical turn numbers while keeping `rawTurn`.
  const turns = []
  for (const rt of rawTurns) {
    if (!rt.hasRealUser && turns.length > 0) {
      const prev = turns[turns.length - 1]
      const kind = rt.autoKind || 'auto'
      prev.endSeq = Math.max(prev.endSeq, rt.endSeq)
      if (rt.interrupted) {
        prev.interrupted = true
        prev.interruption = rt.interruption
      }
      if (!prev.autoGroup) {
        prev.autoGroup = {
          count: 2,
          autoTurns: 1,
          startRawTurn: prev.rawTurn,
          endRawTurn: rt.rawTurn,
          kinds: { [kind]: 1 },
        }
      } else {
        prev.autoGroup.count += 1
        prev.autoGroup.autoTurns += 1
        prev.autoGroup.endRawTurn = rt.rawTurn
        prev.autoGroup.kinds[kind] = (prev.autoGroup.kinds[kind] || 0) + 1
      }
      if (kind === 'goal') {
        if (!prev.goalGroup) {
          prev.goalGroup = {
            count: prev.autoGroup.count,
            goalTurns: 1,
            startRawTurn: prev.rawTurn,
            endRawTurn: rt.rawTurn,
          }
        } else {
          prev.goalGroup.count = prev.autoGroup.count
          prev.goalGroup.goalTurns += 1
          prev.goalGroup.endRawTurn = rt.rawTurn
        }
      } else if (prev.goalGroup) {
        prev.goalGroup.count = prev.autoGroup.count
        prev.goalGroup.endRawTurn = rt.rawTurn
      }
      continue
    }
    const entry = {
      turn: turns.length + 1,
      rawTurn: rt.rawTurn,
      startSeq: rt.startSeq,
      endSeq: rt.endSeq,
      preview: rt.preview,
      messageId: rt.messageId,
      timestamp: rt.timestamp,
      interrupted: rt.interrupted === true,
      ...(rt.interruption ? { interruption: rt.interruption } : {}),
    }
    turns.push(entry)
  }

  // Attach editHistory to the corresponding main-trunk turn.
  if (editView?.editHistories?.length && turns.length) {
    for (const eh of editView.editHistories) {
      let target = null
      if (Number.isSafeInteger(eh.activeUserMsgSeq)) {
        target = turns.find((t) => eh.activeUserMsgSeq >= t.startSeq && eh.activeUserMsgSeq <= t.endSeq)
      }
      if (!target && Number.isSafeInteger(eh.activeStartSeq)) {
        target = turns.find((t) => t.startSeq >= eh.activeStartSeq)
      }
      if (target) {
        target.editHistory = {
          branchPointId: eh.branchPointId,
          anchorCutSeq: eh.anchorCutSeq,
          latestVersionId: eh.latestVersionId,
          activeVersionId: eh.activeVersionId,
          totalVersions: eh.totalVersions,
          versions: eh.versions,
        }
      }
    }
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
  let lo = 0
  let hi = parentTurns.length - 1
  let matchedIdx = -1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (parentTurns[mid].startSeq <= atSeq) {
      matchedIdx = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return matchedIdx >= 0 ? parentTurns[matchedIdx].turn : null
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
  const list = Array.isArray(rawSessions) ? rawSessions.filter((s) => s && s.id != null && s.origin !== 'side') : []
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
      isRunning: raw.isRunning === true,
      events,
      turns,
      inactive: Array.isArray(raw.inactive) ? raw.inactive : null,
    })
  }

  // Infer immediate parent for native seeded forks that omit `header.parentSession`.
  for (const s of byId.values()) {
    if (s.parentSession && byId.has(s.parentSession) && s.parentSession !== s.id) continue
    if (!Number.isSafeInteger(s.inheritedEventCount) || s.inheritedEventCount <= 0) continue
    if (!s.events.length) continue
    let bestParent = null
    let bestCut = -1
    let bestScore = -1
    for (const cand of byId.values()) {
      if (cand.id === s.id || !cand.events.length) continue
      if (cand.events.length < s.inheritedEventCount) continue
      const candCut = Number.isSafeInteger(cand.inheritedEventCount) ? cand.inheritedEventCount : 0
      // Avoid cycles and skip siblings/descendants BEFORE expensive prefix comparison.
      if (candCut >= s.inheritedEventCount) continue
      // Prune candidates that cannot beat the current best deepest ancestor.
      if (candCut < bestCut) continue
      if (!sharesForkPrefixAt(cand.events, s.events, s.inheritedEventCount)) continue
      // Deepest compatible ancestor wins; tie-break by earlier createdAt then id.
      const score = candCut * 1e6 + (cand.createdAt !== null && s.createdAt !== null && cand.createdAt <= s.createdAt ? 1000 : 0)
      if (
        score > bestScore ||
        (score === bestScore && bestParent && (cand.createdAt ?? Infinity) < (bestParent.createdAt ?? Infinity))
      ) {
        bestCut = candCut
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
  const hiddenForkCounts = new Map()
  const parentOf = new Map()
  for (const s of byId.values()) {
    const p = s.parentSession
    if (!p || p === s.id || !byId.has(p)) continue
    // A fork made on an unselected edit can still be opened independently.
    // Do not draw an edge to a different version of its parent.
    const parent = byId.get(p)
    if (Number.isSafeInteger(s.inheritedEventCount) && s.inheritedEventCount > 0) {
      parent.inactive ??= eventVersions(parent.events)
      const inactive = editsAt(parent.inactive, s.inheritedEventCount - 1)
      if (inactive) {
        // Keep the count in the version picker without drawing the hidden subtree.
        const versionId = inactive.at(-1)?.versionId
        if (versionId) {
          const counts = hiddenForkCounts.get(p) ?? new Map()
          counts.set(versionId, (counts.get(versionId) ?? 0) + 1)
          hiddenForkCounts.set(p, counts)
        }
        continue
      }
    }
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
  const virtualMaxSource = new Map()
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
    const cut = Number.isSafeInteger(s.inheritedEventCount) ? s.inheritedEventCount : 0
    const prev = virtualMaxSource.get(virtualId)
    if (s.events.length && (!prev || cut > prev.cut)) {
      virtualMaxSource.set(virtualId, { cut, events: s.events })
    }
    parentOf.set(s.id, virtualId)
    if (!childrenMap.has(virtualId)) childrenMap.set(virtualId, [])
    childrenMap.get(virtualId).push(s.id)
  }
  for (const [virtualId, best] of virtualMaxSource.entries()) {
    const virtual = virtualNodes.get(virtualId)
    if (virtual && best.cut > 0) {
      virtual.events = best.events.slice(0, best.cut)
      virtual.turns = extractSessionTurns(virtual.events)
    }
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

    // Visible children belong to the selected version, which may not be the newest.
    const editForkCounts = hiddenForkCounts.get(id) ?? new Map()
    for (const kid of rawKids) {
      if (!Number.isSafeInteger(kid.inheritedEventCount) || kid.inheritedEventCount <= 0) continue
      const atSeq = kid.inheritedEventCount - 1
      for (const t of ownTurns) {
        if (!t.editHistory?.versions?.length) continue
        for (const v of t.editHistory.versions) {
          if (!v.isActive) continue
          const hit = Array.isArray(v.segments) && v.segments.some((sg) => atSeq >= sg.start && atSeq <= (sg.end ?? Infinity))
          if (hit) {
            kid.forkEditVersionId = v.id
            kid.forkEditVersionIndex = v.index
            editForkCounts.set(v.id, (editForkCounts.get(v.id) || 0) + 1)
            break
          }
        }
      }
    }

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
      isRunning: s.isRunning === true,
      depth,
      forkTurn,
      inheritedEventCount: s.inheritedEventCount,
      totalTurnCount: s.turns.length,
      ownTurns: ownTurns.map((t) => ({
        turn: t.turn,
        rawTurn: t.rawTurn ?? t.turn,
        startSeq: t.startSeq,
        endSeq: t.endSeq,
        preview: t.preview || `第 ${t.turn} 轮`,
        messageId: t.messageId ?? null,
        timestamp: t.timestamp,
        interrupted: t.interrupted === true,
        ...(t.interruption ? { interruption: { ...t.interruption } } : {}),
        ...(t.autoGroup ? { autoGroup: { ...t.autoGroup, kinds: { ...t.autoGroup.kinds } } } : {}),
        ...(t.goalGroup ? { goalGroup: { ...t.goalGroup } } : {}),
        ...(t.editHistory ? {
          editHistory: {
            branchPointId: t.editHistory.branchPointId,
            anchorCutSeq: t.editHistory.anchorCutSeq,
            latestVersionId: t.editHistory.latestVersionId,
            activeVersionId: t.editHistory.activeVersionId,
            totalVersions: t.editHistory.totalVersions,
            versions: t.editHistory.versions.map((v) => ({
              id: v.id,
              index: v.index,
              isLatest: v.isLatest,
              isActive: v.isActive,
              userMsgSeq: v.userMsgSeq,
              messageId: v.messageId,
              preview: v.preview,
              createdAt: v.createdAt,
              forkCount: editForkCounts.get(v.id) || 0,
            })),
          },
        } : {}),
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
