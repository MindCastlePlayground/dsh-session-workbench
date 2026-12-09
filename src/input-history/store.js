/**
 * Persistent per-session composer input history (48-hour / 2-day retention)
 * and live draft tracking store.
 *
 * Pure storage + state helpers so both browser runtime and Node unit tests can
 * exercise undo/redo, 2-day TTL pruning, draft detection, and sort mode prefs.
 */

export const INPUT_HISTORY_STORAGE_KEY = 'dswb:input-history:v1'
export const DRAFT_SORT_MODE_KEY = 'dswb:draft-sort-mode:v1'
export const DSH_CONVERSATION_KEY_PREFIX = 'dsh.conversation.'
export const DSH_WORKSPACE_VIEW_KEY = 'dsh.workspace.view.v5'

export const INPUT_HISTORY_TTL_MS = 2 * 24 * 60 * 60 * 1000 // 2 days (48h)
export const MAX_ENTRIES_PER_SESSION = 80
export const MAX_SESSIONS_STORED = 120
export const MAX_TEXT_LENGTH = 32000

export const DRAFT_SORT_MODES = Object.freeze({
  RECENCY: 'recency',       // Mode 1: lastInputAt participates as updatedAt in time sorting
  PINNED_GROUP: 'pinned',   // Mode 2: drafting sessions float to top / dedicated group in MessagesView
})

function safeStorage(storage) {
  if (storage && typeof storage.getItem === 'function') return storage
  try {
    if (typeof localStorage !== 'undefined') return localStorage
  } catch { /* ignore */ }
  return null
}

export function normalizeDraftSortMode(raw) {
  if (raw === DRAFT_SORT_MODES.PINNED_GROUP || raw === 'pinned-group' || raw === 'mode2') {
    return DRAFT_SORT_MODES.PINNED_GROUP
  }
  return DRAFT_SORT_MODES.RECENCY
}

export function readDraftSortMode(storage) {
  const st = safeStorage(storage)
  if (!st) return DRAFT_SORT_MODES.RECENCY
  try {
    return normalizeDraftSortMode(st.getItem(DRAFT_SORT_MODE_KEY))
  } catch {
    return DRAFT_SORT_MODES.RECENCY
  }
}

export function writeDraftSortMode(mode, storage) {
  const normalized = normalizeDraftSortMode(mode)
  const st = safeStorage(storage)
  if (st) {
    try { st.setItem(DRAFT_SORT_MODE_KEY, normalized) } catch { /* ignore */ }
  }
  return normalized
}

/**
 * Detect whether DSH's native workspace sidebar is currently in manual sort mode.
 */
export function isWorkspaceManualSort(storage) {
  const st = safeStorage(storage)
  if (!st) return false
  try {
    const raw = st.getItem(DSH_WORKSPACE_VIEW_KEY)
    if (!raw) return false
    const parsed = JSON.parse(raw)
    return Boolean(parsed && parsed.orderBy === 'manual')
  } catch {
    return false
  }
}

/**
 * Extract plain draft text from a DSH `dsh.conversation.<sid>` localStorage value.
 */
export function parseDshConversationDraft(raw) {
  if (!raw || typeof raw !== 'string') return ''
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return ''
    const d = parsed.draft
    if (typeof d === 'string') return d
    if (d && typeof d === 'object' && typeof d.text === 'string') return d.text
  } catch { /* ignore */ }
  return ''
}

/**
 * Scan all `dsh.conversation.<sid>` entries in localStorage for active non-empty drafts.
 * @returns {Map<string, string>} sessionId -> draftText
 */
export function scanNativeDshDrafts(storage) {
  const out = new Map()
  const st = safeStorage(storage)
  if (!st || typeof st.length !== 'number' || typeof st.key !== 'function') return out
  try {
    for (let i = 0; i < st.length; i++) {
      const k = st.key(i)
      if (!k || !k.startsWith(DSH_CONVERSATION_KEY_PREFIX)) continue
      const sid = k.slice(DSH_CONVERSATION_KEY_PREFIX.length)
      if (!sid) continue
      const text = parseDshConversationDraft(st.getItem(k))
      if (text && text.trim().length > 0) {
        out.set(sid, text)
      }
    }
  } catch { /* ignore */ }
  return out
}

export function pruneHistoryState(state, now = Date.now(), ttlMs = INPUT_HISTORY_TTL_MS) {
  const cutoff = now - ttlMs
  const sessions = {}
  const src = state && state.sessions && typeof state.sessions === 'object' ? state.sessions : {}
  const ranked = []

  for (const [sid, rec] of Object.entries(src)) {
    if (!sid || !rec || typeof rec !== 'object') continue
    const rawEntries = Array.isArray(rec.entries) ? rec.entries : []
    const entries = rawEntries
      .filter((e) => e && typeof e.text === 'string' && Number.isFinite(e.ts) && e.ts >= cutoff)
      .slice(-MAX_ENTRIES_PER_SESSION)
      .map((e) => ({
        text: e.text.length > MAX_TEXT_LENGTH ? e.text.slice(0, MAX_TEXT_LENGTH) : e.text,
        ts: Number(e.ts),
      }))
    const lastInputAt = Number.isFinite(rec.lastInputAt)
      ? Number(rec.lastInputAt)
      : (entries.length ? entries[entries.length - 1].ts : 0)
    if (!entries.length && lastInputAt < cutoff) continue
    const cursor = entries.length === 0
      ? -1
      : Math.max(0, Math.min(entries.length - 1, Number.isInteger(rec.cursor) ? rec.cursor : entries.length - 1))
    const currentText = typeof rec.currentText === 'string'
      ? rec.currentText
      : (cursor >= 0 ? entries[cursor].text : '')
    const hasDraft = currentText.trim().length > 0
    ranked.push({
      sid,
      rec: { entries, cursor, lastInputAt, currentText, hasDraft },
    })
  }

  ranked.sort((a, b) => (b.rec.lastInputAt || 0) - (a.rec.lastInputAt || 0))
  for (const item of ranked.slice(0, MAX_SESSIONS_STORED)) {
    sessions[item.sid] = item.rec
  }

  return { version: 1, sessions }
}

export function loadHistoryState(storage, now = Date.now(), ttlMs = INPUT_HISTORY_TTL_MS) {
  const st = safeStorage(storage)
  if (!st) return { version: 1, sessions: {} }
  try {
    const raw = st.getItem(INPUT_HISTORY_STORAGE_KEY)
    if (!raw) return { version: 1, sessions: {} }
    return pruneHistoryState(JSON.parse(raw), now, ttlMs)
  } catch {
    return { version: 1, sessions: {} }
  }
}

export function saveHistoryState(state, storage, now = Date.now(), ttlMs = INPUT_HISTORY_TTL_MS) {
  const pruned = pruneHistoryState(state, now, ttlMs)
  const st = safeStorage(storage)
  if (st) {
    try {
      st.setItem(INPUT_HISTORY_STORAGE_KEY, JSON.stringify(pruned))
    } catch {
      // Quota fallback: keep half the sessions
      try {
        const trimmed = { version: 1, sessions: {} }
        const keys = Object.keys(pruned.sessions).slice(0, Math.max(10, Math.floor(MAX_SESSIONS_STORED / 2)))
        for (const k of keys) trimmed.sessions[k] = pruned.sessions[k]
        st.setItem(INPUT_HISTORY_STORAGE_KEY, JSON.stringify(trimmed))
      } catch { /* ignore */ }
    }
  }
  return pruned
}

/**
 * Record a new text snapshot for `sessionId`.
 * Truncates any redo tail beyond `cursor`, deduplicates identical consecutive text,
 * and updates `lastInputAt` / `hasDraft`.
 */
export function recordInputSnapshot(state, sessionId, rawText, now = Date.now()) {
  const sid = String(sessionId || '')
  if (!sid) return { state, changed: false }
  const text = String(rawText ?? '').slice(0, MAX_TEXT_LENGTH)
  const prev = state.sessions[sid] || { entries: [], cursor: -1, lastInputAt: 0, currentText: '', hasDraft: false }
  const prevEntries = Array.isArray(prev.entries) ? prev.entries : []
  const prevCursor = Number.isInteger(prev.cursor) ? prev.cursor : prevEntries.length - 1
  const currentEntry = prevCursor >= 0 && prevCursor < prevEntries.length ? prevEntries[prevCursor] : null

  if (currentEntry && currentEntry.text === text) {
    const hasDraft = text.trim().length > 0
    if (prev.hasDraft === hasDraft && prev.currentText === text) {
      return { state, changed: false }
    }
    const nextRec = { ...prev, currentText: text, hasDraft }
    return {
      state: { ...state, sessions: { ...state.sessions, [sid]: nextRec } },
      changed: true,
    }
  }

  // Drop redo branch if user typed after undoing
  const base = prevCursor >= 0 ? prevEntries.slice(0, prevCursor + 1) : []
  // Skip recording an initial empty string when history is completely empty
  if (base.length === 0 && text === '') {
    return { state, changed: false }
  }
  const nextEntries = [...base, { text, ts: now }].slice(-MAX_ENTRIES_PER_SESSION)
  const nextRec = {
    entries: nextEntries,
    cursor: nextEntries.length - 1,
    lastInputAt: now,
    currentText: text,
    hasDraft: text.trim().length > 0,
  }
  return {
    state: { ...state, sessions: { ...state.sessions, [sid]: nextRec } },
    changed: true,
  }
}

/**
 * Step backward (undo) in a session's persisted input history.
 * @returns {{ state: object, text: string | null, changed: boolean }}
 */
export function undoInputSnapshot(state, sessionId) {
  const sid = String(sessionId || '')
  const rec = sid ? state.sessions[sid] : null
  if (!rec || !Array.isArray(rec.entries) || rec.entries.length === 0) {
    return { state, text: null, changed: false }
  }
  const cursor = Number.isInteger(rec.cursor) ? rec.cursor : rec.entries.length - 1
  if (cursor <= 0) return { state, text: null, changed: false }
  const nextCursor = cursor - 1
  const target = rec.entries[nextCursor]
  const nextRec = {
    ...rec,
    cursor: nextCursor,
    currentText: target.text,
    hasDraft: target.text.trim().length > 0,
  }
  return {
    state: { ...state, sessions: { ...state.sessions, [sid]: nextRec } },
    text: target.text,
    changed: true,
  }
}

/**
 * Step forward (redo) in a session's persisted input history.
 * @returns {{ state: object, text: string | null, changed: boolean }}
 */
export function redoInputSnapshot(state, sessionId) {
  const sid = String(sessionId || '')
  const rec = sid ? state.sessions[sid] : null
  if (!rec || !Array.isArray(rec.entries) || rec.entries.length === 0) {
    return { state, text: null, changed: false }
  }
  const cursor = Number.isInteger(rec.cursor) ? rec.cursor : rec.entries.length - 1
  if (cursor >= rec.entries.length - 1) return { state, text: null, changed: false }
  const nextCursor = cursor + 1
  const target = rec.entries[nextCursor]
  const nextRec = {
    ...rec,
    cursor: nextCursor,
    currentText: target.text,
    hasDraft: target.text.trim().length > 0,
  }
  return {
    state: { ...state, sessions: { ...state.sessions, [sid]: nextRec } },
    text: target.text,
    changed: true,
  }
}

/**
 * Jump directly to a specific entry index in a session's persisted input history.
 */
export function jumpInputSnapshot(state, sessionId, index) {
  const sid = String(sessionId || '')
  const rec = sid ? state.sessions[sid] : null
  if (!rec || !Array.isArray(rec.entries) || !Number.isInteger(index) || index < 0 || index >= rec.entries.length) {
    return { state, text: null, changed: false }
  }
  const target = rec.entries[index]
  const nextRec = {
    ...rec,
    cursor: index,
    currentText: target.text,
    hasDraft: target.text.trim().length > 0,
  }
  return {
    state: { ...state, sessions: { ...state.sessions, [sid]: nextRec } },
    text: target.text,
    changed: true,
  }
}

/**
 * Prepend a recalled queue message to the front of the current composer text.
 * Multiple recalls or recalls into a non-empty composer stack in reverse order
 * at the very top (each recalled message inserted as leading line(s)).
 */
export function prependQueueTextToDraft(existingText, recalledText) {
  const incoming = String(recalledText ?? '').replace(/\r\n?/g, '\n').trimEnd()
  const current = String(existingText ?? '').replace(/\r\n?/g, '\n')
  if (!incoming) return current
  if (!current.trim()) return incoming
  return `${incoming}\n${current}`
}

/**
 * Build a merged map of currently active (non-empty) drafts across all sessions,
 * combining our persisted history timestamps with DSH's native `dsh.conversation.<sid>` drafts.
 * @returns {Map<string, { hasDraft: true, lastInputAt: number, text: string }>}
 */
export function buildActiveDraftMap(state, nativeDrafts = null, now = Date.now()) {
  const out = new Map()
  const sessions = state && state.sessions ? state.sessions : {}
  const nativeMap = nativeDrafts instanceof Map ? nativeDrafts : new Map()

  for (const [sid, rec] of Object.entries(sessions)) {
    if (!rec) continue
    // If native localStorage has an explicit entry for this session, prefer its live emptiness
    if (nativeMap.has(sid)) {
      const nativeText = nativeMap.get(sid) || ''
      if (nativeText.trim().length > 0) {
        out.set(sid, {
          hasDraft: true,
          lastInputAt: rec.lastInputAt || now,
          text: nativeText,
        })
      }
      continue
    }
    if (rec.hasDraft && typeof rec.currentText === 'string' && rec.currentText.trim().length > 0) {
      out.set(sid, {
        hasDraft: true,
        lastInputAt: rec.lastInputAt || now,
        text: rec.currentText,
      })
    }
  }

  for (const [sid, text] of nativeMap.entries()) {
    if (out.has(sid) || !text || !text.trim()) continue
    const rec = sessions[sid]
    out.set(sid, {
      hasDraft: true,
      lastInputAt: (rec && rec.lastInputAt) || now,
      text,
    })
  }

  return out
}
