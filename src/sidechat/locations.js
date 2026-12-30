import { extractSessionTurns } from '../manager/fork-family-tree.js'
import { groupSidePoints } from '../manager/lineage.js'
import { findOwnerVersionForSeq, rebuildEditTree } from '../message-edit/tree.js'
import { editsAt, inactiveSegments, versionPath } from '../message-edit/targets.js'

/** Resolve the edit-version path containing the event immediately before cut. */
export function sideSourceVersion(events, cut) {
  if (!Array.isArray(events) || !Number.isSafeInteger(cut) || cut <= 0 || cut > events.length || events[cut - 1]?.seq !== cut - 1) return null
  const tree = rebuildEditTree(events)
  if (!tree.branchPoints.size) return { hidden: false, edits: [] }
  const seq = cut - 1
  const eventPath = editsAt(inactiveSegments(tree, events), seq)
  let targetVersionId = eventPath?.at(-1)?.versionId ?? findOwnerVersionForSeq(tree, seq)
  if (targetVersionId === 'root') {
    const switchEvent = events.find(event => event?.seq === seq && event.type === 'hook/invoked'
      && event.data?.source === 'dswb.msg-edit' && event.data?.op === 'switch')
    targetVersionId = switchEvent?.data?.toVersionId ?? targetVersionId
  }
  const path = versionPath(tree, targetVersionId)
  return {
    hidden: path.some(edit => !edit.active),
    edits: path.map(({ branchPointId, versionId, index }) => ({ branchPointId, versionId, index })),
  }
}

function turnSummary(turn, index = null) {
  return {
    turn: index === null ? turn.turn : index + 1,
    rawTurn: turn.rawTurn ?? turn.turn,
    startSeq: turn.startSeq,
    endSeq: turn.endSeq,
    messageId: turn.messageId ?? null,
    preview: turn.preview || `第 ${turn.turn} 轮`,
  }
}

// The stored inherited count is the source's exclusive event boundary. Resolve
// it against the source log, including cuts made during streaming or after
// trailing metadata. Never interpret a side's raw turn as a source turn.
export function resolveSideSourceTurn(events, cut, turns = extractSessionTurns(events)) {
  if (!Array.isArray(events) || !Number.isSafeInteger(cut) || cut <= 0 || cut > events.length || events[cut - 1]?.seq !== cut - 1) return null
  const { points } = groupSidePoints(events, [{ cut, child: { id: 'side' } }])
  // A running turn can be forked before its first assistant message. An
  // automatic turn can also be grouped into the preceding logical turn.
  let start = null
  for (let i = cut - 1; i >= 0; i--) {
    if (events[i]?.type === 'turn/start') { start = i; break }
  }
  if (start === null) return null
  let owner = turns.findLast(t => t.startSeq <= start && t.endSeq >= start)
  if (!owner) {
    // A switch at the tail may leave the last physical turn on an inactive path.
    const version = sideSourceVersion(events, cut)
    if (!version || version.hidden) return null
    owner = turns.findLast(t => t.startSeq < cut)
    if (!owner) return null
    return turnSummary(owner)
  }
  const rawTurn = events[start].data?.turn
  if (!Number.isSafeInteger(rawTurn)) return null
  // Preserve the exact host turn and event range inside the logical group.
  let end = start
  while (end + 1 < events.length && events[end + 1]?.type !== 'turn/start') {
    end++
    if (events[end]?.type === 'turn/end') break
  }
  const segment = extractSessionTurns(events.slice(start, end + 1))[0]
  const isOwnerTurn = (owner.rawTurn ?? owner.turn) === rawTurn
  return {
    ...turnSummary(owner),
    rawTurn,
    startSeq: isOwnerTurn ? owner.startSeq : start,
    endSeq: end,
    messageId: isOwnerTurn ? owner.messageId ?? points[0]?.messageId ?? null : segment?.messageId ?? points[0]?.messageId ?? null,
  }
}

// Extract only the suffix so automatic turns cannot merge into an inherited
// turn. Event seq and turn fields retain the host's original numbering.
export function sideOwnTurns(events, cut) {
  if (!Array.isArray(events) || !Number.isSafeInteger(cut) || cut <= 0 || cut > events.length) return []
  return extractSessionTurns(events.slice(cut)).filter(t => t.startSeq >= cut).map((t, i) => turnSummary(t, i))
}
