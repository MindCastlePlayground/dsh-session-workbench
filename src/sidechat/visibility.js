// The official panel only exposes first-use records while it holds the
// source projection. The manager also knows cold and pre-projection sides.
let usage = new Map()
let hidden = new Set()
export const getHiddenSides = () => hidden
const listeners = new Set()

export const getSideUsage = () => usage

export function subscribeSideUsage(listener) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function updateSideUsage(lineage) {
  const next = new Map()
  const inactive = new Set()
  for (const [id, info] of lineage) {
    if (info?.origin === 'side' && info.inactive) inactive.add(id)
    if (info?.origin === 'side' && typeof info.empty === 'boolean') next.set(id, !info.empty)
  }
  if (inactive.size === hidden.size && [...inactive].every(id => hidden.has(id)) && next.size === usage.size && [...next].every(([id, value]) => usage.get(id) === value)) return
  hidden = inactive
  usage = next
  for (const listener of listeners) listener()
}
