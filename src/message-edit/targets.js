import { EDIT_EVENT_SOURCE, rebuildEditTree } from './tree.js'

export function versionPath(tree, versionId) {
  const edits = []
  const seen = new Set()
  let version = tree.versions.get(versionId)
  while (version && !seen.has(version.id)) {
    seen.add(version.id)
    const point = tree.branchPoints.get(version.branchPointId)
    if (!point) break
    edits.unshift({ branchPointId: point.id, versionId: version.id,
      index: point.versionIds.indexOf(version.id) + 1, active: point.activeVersionId === version.id })
    version = tree.versions.get(point.parentVersionId)
  }
  return edits
}

// Each segment belongs to one version. Preserve the path to a nested match,
// including a currently selected child whose ancestor is inactive.
export function inactiveSegments(tree, events = []) {
  const segments = []
  for (const version of tree.versions.values()) {
    const edits = versionPath(tree, version.id)
    if (!edits.some(edit => !edit.active)) continue
    for (const { start, end } of version.segments) {
      segments.push({ start, end: end ?? Number.MAX_SAFE_INTEGER, edits })
    }
  }
  if (!segments.length) return segments
  for (const event of events) {
    const data = event?.data
    if (event?.type !== 'hook/invoked' || data?.source !== EDIT_EVENT_SOURCE || data?.op !== 'switch' || !Number.isSafeInteger(event.seq)) continue
    const edits = versionPath(tree, data.toVersionId)
    if (edits.some(edit => !edit.active)) segments.push({ start: event.seq, end: event.seq, edits })
  }
  return segments.sort((a, b) => a.start - b.start)
}

export function eventVersions(events) {
  if (!events.some(e => e?.type === 'hook/invoked' && e.data?.source === EDIT_EVENT_SOURCE)) return []
  return inactiveSegments(rebuildEditTree(events), events)
}

export function editsAt(segments, seq) {
  if (!Number.isSafeInteger(seq) || !segments?.length) return
  let lo = 0, hi = segments.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (segments[mid].start <= seq) lo = mid + 1
    else hi = mid
  }
  const range = segments[lo - 1]
  if (range && seq <= range.end) return range.edits
}
