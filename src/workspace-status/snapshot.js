// One activity calculation feeds Messages, workspace rows and the manager.
// Keep text drafts out of this shared snapshot.
let current = new Map()
const listeners = new Set()
export const getActivityRows = () => current

export function subscribeActivity(listener) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function publishActivity(rows, drafts) {
  const next = new Map(rows.map(row => [row.id, row]))
  // Draft-only side chats belong in the manager's empty tab, outside Messages.
  for (const [id, draft] of drafts ?? []) {
    if (!draft.hasDraft || next.has(id)) continue
    next.set(id, { id, hasDraft: true, editing: Boolean(draft.editing), lastInputAt: draft.lastInputAt || 0 })
  }
  if (current.size === next.size) {
    let changed = false
    for (const [id, row] of next) {
      const prev = current.get(id)
      if (!prev || Object.keys(prev).length !== Object.keys(row).length || Object.keys(row).some(key => row[key] !== prev[key])) {
        changed = true
        break
      }
    }
    if (!changed) return
  }
  current = next
  for (const listener of listeners) listener(current)
}
