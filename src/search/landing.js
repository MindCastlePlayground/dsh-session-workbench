// A streamed step starts with a different event than the settled assistant message.
export function messageSeq(node) {
  return node.data?.finalNode?.seq ?? node.data?.seq ?? node.anchorSeq
}

export function resolveSearchNode(order, nodes, target, textOf, turnOf) {
  const kind = target.kind === 'question' ? 'user' : 'assistant-step'
  let candidate
  let ambiguous = false
  for (const key of order) {
    const node = nodes.get(key)
    if (!node || node.kind !== kind || node.visibility === 'hidden') continue
    const turn = turnOf(node)
    if (target.turn != null && turn != null && target.turn !== turn) continue
    if (target.seq != null && (messageSeq(node) === target.seq || node.anchorSeq === target.seq)) return key
    // No nearest-message fallback. An older page may still contain the real match.
    if (!target.anchor || turn == null || turn !== target.turn || !textOf(node).includes(target.anchor)) continue
    if (candidate !== undefined) ambiguous = true
    candidate = key
  }
  return ambiguous ? undefined : candidate
}

export function searchRow(sessionId, key, side = false) {
  const escape = value => CSS.escape(String(value))
  const selector = '[data-chat-node-key="' + escape(key) + '"]'
  const rows = side
    ? document.querySelector('[data-dswb-side="' + escape(sessionId) + '"]')?.closest('[data-sidechat]')?.querySelectorAll(selector)
    : document.querySelectorAll('[data-conversation-session="' + escape(sessionId) + '"] ' + selector)
  for (const row of rows ?? []) {
    if (row.closest(side ? '[inert]' : '[data-sidebar-right-tab], [data-sidechat], [inert]')) continue
    // DSH listens for the same reveal event used by the browser's Find command.
    for (let parent = row; parent; parent = parent.parentElement) {
      if (parent.getAttribute('hidden') === 'until-found') {
        parent.dispatchEvent(new Event('beforematch', { bubbles: true }))
        return null
      }
      if (parent.tagName === 'DETAILS' && !parent.open) parent.open = true
      if (parent.hasAttribute('data-conversation-session')) break
    }
    const rect = row.getBoundingClientRect()
    if (rect.width > 0 && rect.height > 0) return row
  }
  return null
}

export function nextMatch(items, selected, direction) {
  if (!items.length) return undefined
  const index = items.findIndex(item => item.id === selected)
  if (index < 0) return items[direction < 0 ? items.length - 1 : 0]
  return items[(index + direction + items.length) % items.length]
}

// The index keeps a prefix of the whole question, even for a hit many screens
// below it. Use the actual hit in the loaded text, preserving repeated paragraphs.
export function landingExcerpt(parts, index, prefix, words, normalize) {
  const offset = text => {
    const lower = text.toLowerCase()
    let first = -1
    for (const word of words) {
      if (!word) continue
      const at = lower.indexOf(word)
      if (at >= 0 && (first < 0 || at < first)) first = at
    }
    return first
  }
  if (index == null) index = parts.findIndex(text => offset(text) >= 0) + 1
  const part = parts[index - 1]
  if (!part) return { anchor: prefix, occurrence: 0 }
  const start = Math.max(0, offset(part) - 24)
  const anchor = part.slice(start, start + 80)
  const needle = normalize(anchor)
  let occurrence = 0
  if (needle) {
    for (let i = 0; i < index - 1; i++) {
      const text = normalize(parts[i])
      for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) occurrence++
    }
  }
  return { anchor, occurrence }
}
