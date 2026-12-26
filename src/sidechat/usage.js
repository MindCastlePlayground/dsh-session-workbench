// Match DSH SideChat's archiveUnused policy after the fork boundary.
// A seed, restored state, title or model selection alone is not activity.
export function isSideUsageEvent(event) {
  const type = event?.type
  if (type === 'agent/inbox/spliced') {
    return event.data?.inserted?.some(message => message?.source?.kind === 'user') === true
  }
  return type === 'turn/start' || type === 'user/message' || type === 'command/run'
    || (typeof type === 'string' && type.startsWith('compaction/'))
}

export function hasSideUsage(events, inheritedEventCount) {
  if (!Array.isArray(events) || !Number.isSafeInteger(inheritedEventCount) || inheritedEventCount < 0) return false
  for (let i = inheritedEventCount; i < events.length; i++) {
    if (isSideUsageEvent(events[i])) return true
  }
  return false
}
