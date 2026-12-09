/**
 * Pure in-session message-edit version tree engine (zero DSH runtime dependency).
 *
 * Design invariants:
 * - Never creates a new session and never touches fork/parentSession lineage.
 * - All state is reconstructed deterministically from `hook/invoked` events
 *   with `data.source === EDIT_EVENT_SOURCE` persisted inside the session's own
 *   append-only event log.
 * - Every event `seq` belongs to at most one version node. Switching versions
 *   closes the active open tail segment and opens a new tail segment on the
 *   target version's deepest active leaf, so users can switch back to an older
 *   version and continue chatting without corrupting other versions.
 * - Hidden ranges are the merged union of segments owned by inactive versions.
 */

export const EDIT_EVENT_SOURCE = 'dswb.msg-edit'

const FILE_MODIFY_TOOLS = new Set([
  'write',
  'edit',
  'multi_edit',
  'apply_patch',
  'notebook_edit',
  'delete_file',
  'write_file',
  'edit_file',
])

const ACP_DISPLAY_TOOL = 'acp_bridge_display'
const ACP_EDIT_KINDS = new Set(['edit', 'write', 'delete', 'move'])
const ACP_EDIT_DESC_RE = /(?:^|[\s_:/.-])(write|edit|patch|apply_patch|replace|str_replace|delete|remove|move|rename)/i
const ACP_PATH_KEYS = ['file_path', 'path', 'filePath', 'target_file', 'TargetFile', 'AbsolutePath', 'destination', 'dest']

function collectPathsFromObject(obj, out, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 4) return
  if (Array.isArray(obj)) {
    for (const item of obj) collectPathsFromObject(item, out, depth + 1)
    return
  }
  for (const key of ACP_PATH_KEYS) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim()) out.add(val.trim())
  }
  if (obj.input && typeof obj.input === 'object') {
    collectPathsFromObject(obj.input, out, depth + 1)
  }
}

/**
 * Whether an event is a real human-authored user message (excluding plugin
 * injections such as memory/skills/instructions or inter-session relays).
 */
export function isRealUserMessage(event) {
  if (!event || event.type !== 'user/message') return false
  if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') return false
  return event.data?.source?.kind === 'user'
}

/**
 * Extract plain text and image attachment refs from a user/message event's content.
 */
export function extractUserMessageContent(event) {
  const raw = event?.data?.content
  const textParts = []
  const attachments = []
  if (typeof raw === 'string') {
    return { text: raw, attachments }
  }
  if (!Array.isArray(raw)) return { text: '', attachments }
  for (let i = 0; i < raw.length; i++) {
    const block = raw[i]
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') {
      textParts.push(block.text)
    } else if (block.type === 'image' && block.attachment && typeof block.attachment === 'object') {
      const att = block.attachment
      const attachmentId = att.attachmentId != null ? String(att.attachmentId) : `img-${i}`
      attachments.push({
        index: i,
        attachmentId,
        name: typeof att.name === 'string' && att.name ? att.name : `image-${attachments.length + 1}`,
        mediaType: typeof att.mediaType === 'string' ? att.mediaType : 'image/png',
        block,
      })
    }
  }
  return { text: textParts.join(''), attachments }
}

export function previewText(text, maxLen = 48) {
  const flat = String(text || '').replace(/\s+/gu, ' ').trim()
  if (flat.length <= maxLen) return flat
  return `${flat.slice(0, maxLen)}…`
}

/**
 * Locate the turn-start seq immediately preceding `userMsgSeq` (if any), so that
 * hiding the version does not leave a dangling `turn/start` in the visible log.
 */
export function resolveTurnStartSeq(events, userMsgSeq) {
  if (!Array.isArray(events) || !Number.isSafeInteger(userMsgSeq) || userMsgSeq < 0) {
    return userMsgSeq
  }
  let pos = -1
  for (let i = 0; i < events.length; i++) {
    if (events[i]?.seq === userMsgSeq) {
      pos = i
      break
    }
  }
  if (pos < 0) return userMsgSeq
  let startSeq = userMsgSeq
  for (let i = pos - 1; i >= 0; i--) {
    const ev = events[i]
    if (!ev) continue
    if (ev.type === 'turn/start') {
      startSeq = ev.seq
      break
    }
    if (
      ev.type === 'turn/end' ||
      ev.type === 'assistant/message' ||
      ev.type === 'user/message' ||
      (ev.type === 'hook/invoked' && ev.data?.source === EDIT_EVENT_SOURCE)
    ) {
      break
    }
  }
  return startSeq
}

export function isSeqHidden(seq, hiddenRanges) {
  if (!Number.isSafeInteger(seq) || !Array.isArray(hiddenRanges) || hiddenRanges.length === 0) {
    return false
  }
  for (const r of hiddenRanges) {
    if (seq >= r.start && seq <= r.end) return true
  }
  return false
}

export function mergeRanges(ranges) {
  if (!Array.isArray(ranges) || ranges.length === 0) return []
  const valid = ranges
    .filter((r) => r && Number.isSafeInteger(r.start) && (Number.isSafeInteger(r.end) || r.end === Infinity) && r.start <= r.end)
    .map((r) => ({ start: r.start, end: r.end }))
    .sort((a, b) => a.start - b.start || a.end - b.end)
  if (valid.length === 0) return []
  const out = [valid[0]]
  for (let i = 1; i < valid.length; i++) {
    const prev = out[out.length - 1]
    const cur = valid[i]
    if (cur.start <= prev.end + 1) {
      if (cur.end > prev.end) prev.end = cur.end
    } else {
      out.push(cur)
    }
  }
  return out
}

function closeOpenSegment(tree, ownerId, endSeq) {
  if (!Number.isSafeInteger(endSeq)) return
  if (ownerId === 'root') return
  const ver = tree.versions.get(ownerId)
  if (!ver) return
  for (let i = ver.segments.length - 1; i >= 0; i--) {
    if (ver.segments[i].end === null) {
      if (endSeq >= ver.segments[i].start) {
        ver.segments[i].end = endSeq
      } else {
        ver.segments.splice(i, 1)
      }
      return
    }
  }
}

function splitOwnerSegmentsAt(tree, ownerId, cutSeq, endSeq) {
  const moved = []
  if (ownerId === 'root') {
    if (Number.isSafeInteger(endSeq) && endSeq >= cutSeq) {
      moved.push({ start: cutSeq, end: endSeq })
    }
    return moved
  }
  const owner = tree.versions.get(ownerId)
  if (!owner) return moved
  const kept = []
  for (const seg of owner.segments) {
    const segEnd = seg.end === null ? endSeq : seg.end
    if (segEnd < cutSeq) {
      kept.push(seg)
    } else if (seg.start >= cutSeq) {
      if (Number.isSafeInteger(segEnd) && segEnd >= seg.start) {
        moved.push({ start: seg.start, end: segEnd })
      }
    } else {
      // Segment spans across cutSeq: [seg.start .. cutSeq - 1] stays, [cutSeq .. segEnd] moves.
      kept.push({ start: seg.start, end: cutSeq - 1 })
      if (Number.isSafeInteger(segEnd) && segEnd >= cutSeq) {
        moved.push({ start: cutSeq, end: segEnd })
      }
    }
  }
  owner.segments = kept
  return moved
}

function findDeepestActiveLeaf(tree, startVersionId) {
  let cur = startVersionId
  const seen = new Set()
  while (cur && !seen.has(cur)) {
    seen.add(cur)
    let childBp = null
    for (const bp of tree.branchPoints.values()) {
      if (bp.parentVersionId === cur) {
        if (!childBp || bp.anchorCutSeq > childBp.anchorCutSeq) {
          childBp = bp
        }
      }
    }
    if (!childBp || !childBp.activeVersionId) break
    cur = childBp.activeVersionId
  }
  return cur
}

/**
 * Reconstruct the full in-session version tree by replaying `events`.
 */
export function rebuildEditTree(events) {
  const tree = {
    branchPoints: new Map(),
    versions: new Map(),
    openSegmentOwner: 'root',
    openSegmentStart: 0,
  }
  if (!Array.isArray(events) || events.length === 0) return tree

  const userMsgBySeq = new Map()
  const pendingBindVersions = []

  for (const ev of events) {
    if (!ev) continue
    if (isRealUserMessage(ev)) {
      userMsgBySeq.set(ev.seq, ev)
      // Bind newly opened version to its first real user message >= startSeq.
      for (let i = pendingBindVersions.length - 1; i >= 0; i--) {
        const ver = pendingBindVersions[i]
        if (ver.userMsgSeq === null && ver.segments.length > 0 && ev.seq >= ver.segments[0].start) {
          ver.userMsgSeq = ev.seq
          ver.messageId = typeof ev.data?.id === 'string' ? ev.data.id : null
          if (!ver.preview) {
            ver.preview = previewText(extractUserMessageContent(ev).text)
          }
          pendingBindVersions.splice(i, 1)
          break
        }
      }
      continue
    }

    if (ev.type !== 'hook/invoked' || ev.data?.source !== EDIT_EVENT_SOURCE) continue
    const d = ev.data

    if (d.op === 'branch') {
      const bpId = typeof d.branchPointId === 'string' ? d.branchPointId : ''
      const newVerId = typeof d.newVersionId === 'string' ? d.newVersionId : ''
      const anchorCutSeq = Number.isSafeInteger(d.anchorCutSeq) ? d.anchorCutSeq : null
      const closedTailEnd = Number.isSafeInteger(d.closedTailEnd) ? d.closedTailEnd : (ev.seq - 1)
      const newStartSeq = Number.isSafeInteger(d.newStartSeq) ? d.newStartSeq : (ev.seq + 1)
      if (!bpId || !newVerId || anchorCutSeq === null) continue

      const existingBp = tree.branchPoints.get(bpId)
      if (!existingBp) {
        const parentVersionId = typeof d.parentVersionId === 'string' && d.parentVersionId ? d.parentVersionId : 'root'
        const v0Id = typeof d.existingVersionId === 'string' && d.existingVersionId ? d.existingVersionId : `v:${anchorCutSeq}:0`
        const v0UserSeq = Number.isSafeInteger(d.existingUserMsgSeq) ? d.existingUserMsgSeq : null
        const v0Msg = v0UserSeq !== null ? userMsgBySeq.get(v0UserSeq) : null

        // Close any active tail first if it belonged to a nested child inside parentVersionId.
        const prevOwner = tree.openSegmentOwner
        if (prevOwner !== parentVersionId) {
          closeOpenSegment(tree, prevOwner, closedTailEnd)
        }
        // Move segments >= anchorCutSeq from parentVersionId to v0.
        const movedSegments = splitOwnerSegmentsAt(tree, parentVersionId, anchorCutSeq, closedTailEnd)
        if (movedSegments.length === 0 && closedTailEnd >= anchorCutSeq) {
          movedSegments.push({ start: anchorCutSeq, end: closedTailEnd })
        }

        // Reparent any nested branch points that started after anchorCutSeq under the same parent.
        for (const otherBp of tree.branchPoints.values()) {
          if (otherBp.parentVersionId === parentVersionId && otherBp.anchorCutSeq > anchorCutSeq) {
            otherBp.parentVersionId = v0Id
          }
        }

        const v0 = {
          id: v0Id,
          branchPointId: bpId,
          userMsgSeq: v0UserSeq,
          messageId: typeof v0Msg?.data?.id === 'string' ? v0Msg.data.id : null,
          segments: movedSegments,
          createdAt: Number.isFinite(v0Msg?.time) ? v0Msg.time : (ev.time ?? 0),
          preview: typeof d.existingPreview === 'string' && d.existingPreview
            ? d.existingPreview
            : previewText(extractUserMessageContent(v0Msg).text),
        }
        tree.versions.set(v0Id, v0)

        const bp = {
          id: bpId,
          anchorCutSeq,
          parentVersionId,
          versionIds: [v0Id, newVerId],
          activeVersionId: newVerId,
        }
        tree.branchPoints.set(bpId, bp)
      } else {
        closeOpenSegment(tree, tree.openSegmentOwner, closedTailEnd)
        if (!existingBp.versionIds.includes(newVerId)) {
          existingBp.versionIds.push(newVerId)
        }
        existingBp.activeVersionId = newVerId
      }

      const newVer = {
        id: newVerId,
        branchPointId: bpId,
        userMsgSeq: null,
        messageId: null,
        segments: [{ start: newStartSeq, end: null }],
        createdAt: ev.time ?? 0,
        preview: typeof d.newPreview === 'string' ? d.newPreview : '',
      }
      tree.versions.set(newVerId, newVer)
      pendingBindVersions.push(newVer)
      tree.openSegmentOwner = newVerId
      tree.openSegmentStart = newStartSeq
    } else if (d.op === 'switch') {
      const bpId = typeof d.branchPointId === 'string' ? d.branchPointId : ''
      const toVerId = typeof d.toVersionId === 'string' ? d.toVersionId : ''
      const closedTailEnd = Number.isSafeInteger(d.closedTailEnd) ? d.closedTailEnd : (ev.seq - 1)
      const newTailStart = Number.isSafeInteger(d.newTailStart) ? d.newTailStart : (ev.seq + 1)
      const bp = tree.branchPoints.get(bpId)
      if (!bp || !bp.versionIds.includes(toVerId)) continue

      closeOpenSegment(tree, tree.openSegmentOwner, closedTailEnd)
      bp.activeVersionId = toVerId
      const leafId = findDeepestActiveLeaf(tree, toVerId)
      const leaf = tree.versions.get(leafId)
      if (leaf) {
        leaf.segments.push({ start: newTailStart, end: null })
      }
      tree.openSegmentOwner = leafId
      tree.openSegmentStart = newTailStart
    }
  }

  return tree
}

/**
 * Compute active version IDs, merged hidden seq ranges, and client UI switchers.
 */
export function computeTreeView(tree) {
  const activeVersions = new Set(['root'])
  let changed = true
  while (changed) {
    changed = false
    for (const bp of tree.branchPoints.values()) {
      if (activeVersions.has(bp.parentVersionId) && bp.activeVersionId && !activeVersions.has(bp.activeVersionId)) {
        activeVersions.add(bp.activeVersionId)
        changed = true
      }
    }
  }

  const rawHidden = []
  for (const ver of tree.versions.values()) {
    if (activeVersions.has(ver.id)) continue
    for (const seg of ver.segments) {
      rawHidden.push({ start: seg.start, end: seg.end === null ? Infinity : seg.end })
    }
  }
  const hiddenRanges = mergeRanges(rawHidden)

  const switchers = []
  for (const bp of tree.branchPoints.values()) {
    if (!activeVersions.has(bp.parentVersionId)) continue
    if (bp.versionIds.length < 2) continue
    const activeVer = tree.versions.get(bp.activeVersionId)
    if (!activeVer) continue
    const activeIndex = bp.versionIds.indexOf(bp.activeVersionId)
    switchers.push({
      branchPointId: bp.id,
      anchorCutSeq: bp.anchorCutSeq,
      activeVersionId: bp.activeVersionId,
      activeIndex: activeIndex >= 0 ? activeIndex : 0,
      total: bp.versionIds.length,
      userMsgSeq: activeVer.userMsgSeq,
      messageId: activeVer.messageId ?? null,
      versions: bp.versionIds.map((vid) => {
        const v = tree.versions.get(vid)
        return {
          id: vid,
          userMsgSeq: v?.userMsgSeq ?? null,
          preview: v?.preview ?? '',
          createdAt: v?.createdAt ?? 0,
        }
      }),
    })
  }
  switchers.sort((a, b) => (a.anchorCutSeq ?? 0) - (b.anchorCutSeq ?? 0))

  return {
    activeVersionIds: [...activeVersions],
    hiddenRanges,
    switchers,
  }
}

/**
 * Find which version node currently owns `seq` along the active path.
 */
export function findOwnerVersionForSeq(tree, seq) {
  const { activeVersionIds } = computeTreeView(tree)
  const activeSet = new Set(activeVersionIds)
  // Check deepest/most specific active version containing seq.
  let owner = 'root'
  let bestStart = -1
  for (const ver of tree.versions.values()) {
    if (!activeSet.has(ver.id)) continue
    for (const seg of ver.segments) {
      const end = seg.end === null ? Infinity : seg.end
      if (seq >= seg.start && seq <= end && seg.start > bestStart) {
        bestStart = seg.start
        owner = ver.id
      }
    }
  }
  return owner
}

/**
 * Plan a `branch` hook event payload for editing `targetUserMsgSeq`.
 */
export function planBranchRecord(events, tree, targetUserMsgSeq, newText, nextHookSeq) {
  const targetEvent = events.find((e) => e && e.seq === targetUserMsgSeq)
  if (!targetEvent || !isRealUserMessage(targetEvent)) {
    throw new Error('只能编辑用户发送的消息')
  }
  const view = computeTreeView(tree)
  if (isSeqHidden(targetUserMsgSeq, view.hiddenRanges)) {
    throw new Error('目标消息位于非当前版本中，请先切换到该版本')
  }

  // Check if targetUserMsgSeq is already the initial user message of an active branch point version.
  let existingBp = null
  for (const bp of tree.branchPoints.values()) {
    if (!view.activeVersionIds.includes(bp.parentVersionId)) continue
    const activeVer = tree.versions.get(bp.activeVersionId)
    if (activeVer && activeVer.userMsgSeq === targetUserMsgSeq) {
      existingBp = bp
      break
    }
  }

  const closedTailEnd = nextHookSeq - 1
  const newStartSeq = nextHookSeq + 1

  if (existingBp) {
    const nextIdx = existingBp.versionIds.length
    const newVersionId = `v:${existingBp.anchorCutSeq}:${nextIdx}:${nextHookSeq}`
    return {
      source: EDIT_EVENT_SOURCE,
      op: 'branch',
      branchPointId: existingBp.id,
      anchorCutSeq: existingBp.anchorCutSeq,
      parentVersionId: existingBp.parentVersionId,
      existingVersionId: existingBp.activeVersionId,
      newVersionId,
      newPreview: previewText(newText),
      closedTailOwner: tree.openSegmentOwner,
      closedTailEnd,
      newStartSeq,
    }
  }

  const anchorCutSeq = resolveTurnStartSeq(events, targetUserMsgSeq)
  const parentVersionId = anchorCutSeq > 0 ? findOwnerVersionForSeq(tree, anchorCutSeq - 1) : 'root'
  const branchPointId = `bp:${anchorCutSeq}`
  const existingVersionId = `v:${anchorCutSeq}:0`
  const newVersionId = `v:${anchorCutSeq}:1:${nextHookSeq}`
  const existingPreview = previewText(extractUserMessageContent(targetEvent).text)

  return {
    source: EDIT_EVENT_SOURCE,
    op: 'branch',
    branchPointId,
    anchorCutSeq,
    parentVersionId,
    existingVersionId,
    existingUserMsgSeq: targetUserMsgSeq,
    existingPreview,
    newVersionId,
    newPreview: previewText(newText),
    closedTailOwner: tree.openSegmentOwner,
    closedTailEnd,
    newStartSeq,
  }
}

/**
 * Plan a `switch` hook event payload for navigating to `targetVersionId`.
 */
export function planSwitchRecord(tree, branchPointId, targetVersionId, nextHookSeq) {
  const bp = tree.branchPoints.get(branchPointId)
  if (!bp) throw new Error('找不到对应的编辑版本分支点')
  if (!bp.versionIds.includes(targetVersionId)) throw new Error('目标编辑版本不存在')
  if (bp.activeVersionId === targetVersionId) return null
  return {
    source: EDIT_EVENT_SOURCE,
    op: 'switch',
    branchPointId,
    fromVersionId: bp.activeVersionId,
    toVersionId: targetVersionId,
    closedTailOwner: tree.openSegmentOwner,
    closedTailEnd: nextHookSeq - 1,
    newTailStart: nextHookSeq + 1,
  }
}

/**
 * Scan visible events at or after `fromSeq` to report workspace file paths
 * modified by agent tools (so the UI can warn that disk files are not reverted).
 */
export function collectModifiedFilesAfter(events, fromSeq, hiddenRanges = []) {
  if (!Array.isArray(events) || !Number.isSafeInteger(fromSeq)) return []
  const files = new Set()
  for (const ev of events) {
    if (!ev || !Number.isSafeInteger(ev.seq) || ev.seq < fromSeq) continue
    if (isSeqHidden(ev.seq, hiddenRanges)) continue
    if (ev.type === 'workspace/changes') {
      const list = Array.isArray(ev.data?.files) ? ev.data.files : Array.isArray(ev.data?.changes) ? ev.data.changes : []
      for (const item of list) {
        const p = typeof item === 'string' ? item : (item?.path || item?.filePath || item?.file)
        if (typeof p === 'string' && p.trim()) files.add(p.trim())
      }
      continue
    }
    if (ev.type === 'tool/call') {
      const name = typeof ev.data?.name === 'string' ? ev.data.name.toLowerCase() : ''
      let args = ev.data?.arguments
      if (typeof args === 'string') {
        try { args = JSON.parse(args) } catch { args = null }
      }
      if (!args || typeof args !== 'object') continue
      if (FILE_MODIFY_TOOLS.has(name)) {
        collectPathsFromObject(args, files)
      } else if (name === ACP_DISPLAY_TOOL) {
        const kind = typeof args.kind === 'string' ? args.kind.toLowerCase() : ''
        const desc = typeof args.description === 'string' ? args.description : ''
        if (ACP_EDIT_KINDS.has(kind) || ACP_EDIT_DESC_RE.test(desc)) {
          collectPathsFromObject(args.input ?? args, files)
        }
      }
    }
  }
  return [...files].slice(0, 30)
}
