import { computeTreeView, rebuildEditTree, isSeqHidden } from '../message-edit/tree.js'
import { sideOriginCut as persistedSideOriginCut } from './fork.js'

// Only offer the active version of the side conversation's own visible prose.
export function sideMessages(events, inherited, before = Infinity, sideOriginCut = inherited) {
  if (!Number.isSafeInteger(inherited) || inherited < 0) throw new Error('无法确认侧聊的继承范围')
  if (sideOriginCut === inherited) sideOriginCut = persistedSideOriginCut(events, inherited)
  if (!Number.isSafeInteger(sideOriginCut) || sideOriginCut < 0 || sideOriginCut > inherited) {
    throw new Error('无法确认侧聊的原始主会话截点')
  }
  const { hiddenRanges } = computeTreeView(rebuildEditTree(events))
  const items = []
  let size = 0
  // A side fork keeps the earlier side conversation in its inherited prefix.
  // Start at its original main-session cut so that copied side messages remain
  // visible while the main conversation body stays excluded.
  for (let i = events.length - 1; i >= sideOriginCut; i--) {
    const event = events[i]
    if (event.seq >= before || isSeqHidden(event.seq, hiddenRanges)) continue
    const answer = event.type === 'assistant/message'
    if (!answer && event.type !== 'user/message') continue
    const msg = answer ? event.data?.message : event.data
    if (!answer && !['user', 'agent-message', 'dsh-acp-bridge'].includes(msg?.source?.kind)) continue
    const text = msg?.content?.filter(part => part.type === 'text').map(part => part.text).join('').trim()
    if (!text) continue
    if (items.length && (items.length === 40 || size + text.length > 128000)) {
      return { before: items.at(-1).seq, items: items.reverse() }
    }
    items.push({ seq: event.seq, answer, text })
    size += text.length
  }
  return { items: items.reverse(), before: null }
}
