// Lowercase matches use UTF-16 offsets, but display ranges must index the
// original text. For example, İ becomes i followed by a combining dot.
export function extraLowercaseUnits(text, lower) {
  if (text.length === lower.length) return null
  const added = new Uint32Array(lower.length - text.length)
  let offset = 0
  let count = 0
  for (const char of text) {
    const width = char.toLowerCase().length
    for (let i = char.length; i < width; i++) added[count++] = offset + i
    if (count === added.length) break
    offset += width
  }
  return added
}

export function originalOffset(text, added, at, end = false) {
  if (added) {
    // At an insert, an inclusive start belongs to the original character.
    // An exclusive end already includes it.
    let lo = 0, hi = added.length
    const unit = end ? at - 1 : at
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (added[mid] <= unit) lo = mid + 1
      else hi = mid
    }
    at -= lo
  }
  return text.codePointAt(at - 1) > 0xffff ? at + (end ? 1 : -1) : at
}

export function firstHitOffset(text, words) {
  const lower = text.toLowerCase()
  let first = -1
  for (const word of words) {
    if (!word) continue
    const at = lower.indexOf(word)
    if (at >= 0 && (first < 0 || at < first)) first = at
  }
  return first <= 0 ? first : originalOffset(text, extraLowercaseUnits(text, lower), first)
}

// Keep entire characters at both edges without exceeding the end offset.
export function sliceText(text, start, end) {
  if (text.codePointAt(start - 1) > 0xffff) start--
  if (text.codePointAt(end - 1) > 0xffff) end--
  return text.slice(start, end)
}
