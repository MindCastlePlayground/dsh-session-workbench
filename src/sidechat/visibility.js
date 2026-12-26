// The official panel only exposes first-use records while it holds the
// source projection. The manager also knows cold and pre-projection sides.
let usage = new Map()
const listeners = new Set()

export const getSideUsage = () => usage

export function subscribeSideUsage(listener) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function updateSideUsage(lineage) {
  const next = new Map()
  for (const [id, info] of lineage) {
    if (info?.origin === 'side' && typeof info.empty === 'boolean') next.set(id, !info.empty)
  }
  if (next.size === usage.size && [...next].every(([id, value]) => usage.get(id) === value)) return
  usage = next
  for (const listener of listeners) listener()
}
