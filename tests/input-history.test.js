import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildActiveDraftMap,
  DRAFT_SORT_MODES,
  DSH_CONVERSATION_KEY_PREFIX,
  DSH_WORKSPACE_VIEW_KEY,
  INPUT_HISTORY_STATE_VERSION,
  INPUT_HISTORY_STORAGE_KEY,
  INPUT_HISTORY_TTL_MS,
  isWorkspaceManualSort,
  jumpInputSnapshot,
  loadHistoryState,
  prependQueueTextToDraft,
  pruneHistoryState,
  reconcileHistoryWithNativeDrafts,
  recordInputSnapshot,
  redoInputSnapshot,
  saveHistoryState,
  undoInputSnapshot,
} from '../src/input-history/store.js'
import { MESSAGE_GROUP, projectActivity } from '../src/workspace-status/activity.js'

function makeMemoryStorage() {
  const map = new Map()
  return {
    get length() { return map.size },
    key(i) { return [...map.keys()][i] ?? null },
    getItem(k) { return map.has(k) ? map.get(k) : null },
    setItem(k, v) { map.set(k, String(v)) },
    removeItem(k) { map.delete(k) },
  }
}

test('input history persists undo/redo snapshots and prunes entries older than 2 days', () => {
  const storage = makeMemoryStorage()
  const now = 1_700_000_000_000
  let state = loadHistoryState(storage, now)

  // Old entry (> 2d ago) should be pruned
  state = recordInputSnapshot(state, 's1', 'expired draft', now - INPUT_HISTORY_TTL_MS - 5000).state
  // Fresh entries within 2d
  state = recordInputSnapshot(state, 's1', 'first draft', now - 3600_000).state
  state = recordInputSnapshot(state, 's1', 'second draft', now - 1000).state
  state = saveHistoryState(state, storage, now)

  const reloaded = loadHistoryState(storage, now)
  assert.equal(reloaded.sessions.s1.entries.length, 2)
  assert.equal(reloaded.sessions.s1.entries[0].text, 'first draft')
  assert.equal(reloaded.sessions.s1.entries[1].text, 'second draft')

  const u1 = undoInputSnapshot(reloaded, 's1')
  assert.equal(u1.changed, true)
  assert.equal(u1.text, 'first draft')

  const r1 = redoInputSnapshot(u1.state, 's1')
  assert.equal(r1.changed, true)
  assert.equal(r1.text, 'second draft')

  const j0 = jumpInputSnapshot(r1.state, 's1', 0)
  assert.equal(j0.changed, true)
  assert.equal(j0.text, 'first draft')
  assert.equal(pruneHistoryState(j0.state, now + INPUT_HISTORY_TTL_MS + 1000).sessions.s1, undefined)
})

test('expiring older drafts preserves the selected snapshot and the redo tail across reloads', () => {
  const storage = makeMemoryStorage()
  const now = 1_700_000_000_000
  let state = loadHistoryState(storage, now)
  state = recordInputSnapshot(state, 's', 'old', now - INPUT_HISTORY_TTL_MS - 1).state
  state = recordInputSnapshot(state, 's', 'selected', now - 1000).state
  state = recordInputSnapshot(state, 's', 'newer', now).state
  state = undoInputSnapshot(state, 's').state
  saveHistoryState(state, storage, now)
  const reloaded = loadHistoryState(storage, now)
  const rec = reloaded.sessions.s
  assert.equal(rec.entries[rec.cursor].text, 'selected')
  assert.equal(redoInputSnapshot(reloaded, 's').text, 'newer')

  const expired = pruneHistoryState(reloaded, now + INPUT_HISTORY_TTL_MS - 500)
  assert.equal(expired.sessions.s.cursor, -1)
  assert.equal(redoInputSnapshot(expired, 's').text, 'newer')
})

test('isWorkspaceManualSort detects DSH manual orderBy mode cleanly', () => {
  const storage = makeMemoryStorage()
  assert.equal(isWorkspaceManualSort(storage), false)
  storage.setItem(DSH_WORKSPACE_VIEW_KEY, JSON.stringify({ orderBy: 'updated' }))
  assert.equal(isWorkspaceManualSort(storage), false)
  storage.setItem(DSH_WORKSPACE_VIEW_KEY, JSON.stringify({ orderBy: 'manual' }))
  assert.equal(isWorkspaceManualSort(storage), true)
})

test('projectActivity supports Mode 1 (recency) and Mode 2 (pinned drafting group)', () => {
  const now = 1_700_000_000_000
  const byId = {
    sOldDraft: { id: 'sOldDraft', title: 'Old with draft', updatedAt: now - 100_000, blank: false },
    sNewClean: { id: 'sNewClean', title: 'Newer no draft', updatedAt: now - 10_000, blank: false },
  }
  const items = [{ workspaceId: 'w1', title: 'proj', sessionIds: ['sOldDraft', 'sNewClean'] }]
  const draftMap = buildActiveDraftMap(
    recordInputSnapshot({ version: 1, sessions: {} }, 'sOldDraft', 'typing...', now - 1000).state,
    null,
    now,
  )

  // Mode 1 (recency): lastInputAt lifts sOldDraft above sNewClean in time order
  const m1 = projectActivity(items, byId, new Map(), [], undefined, {
    draftMap,
    draftSortMode: DRAFT_SORT_MODES.RECENCY,
  })
  assert.equal(m1.rows[0].id, 'sOldDraft')
  assert.equal(m1.rows[0].hasDraft, true)
  assert.equal(m1.rows[0].group, MESSAGE_GROUP.FINISHED)
  assert.equal(m1.rows[0].updatedAt, now - 1000)

  // Mode 2 (pinned): sOldDraft goes into dedicated top MESSAGE_GROUP.DRAFTING
  const m2 = projectActivity(items, byId, new Map(), [], undefined, {
    draftMap,
    draftSortMode: DRAFT_SORT_MODES.PINNED_GROUP,
  })
  assert.equal(m2.rows[0].id, 'sOldDraft')
  assert.equal(m2.rows[0].group, MESSAGE_GROUP.DRAFTING)
  assert.equal(m2.rows[1].id, 'sNewClean')
  assert.equal(m2.rows[1].group, MESSAGE_GROUP.FINISHED)
})

test('prependQueueTextToDraft stacks recalled queue messages in reverse order at the top of composer', () => {
  assert.equal(prependQueueTextToDraft('', 'first queued'), 'first queued')
  assert.equal(prependQueueTextToDraft('existing draft', 'Q1'), 'Q1\nexisting draft')
  // Recalling Q2 after Q1 prepends Q2 ahead of Q1 (reverse stacking at the very top)
  const afterQ1 = prependQueueTextToDraft('existing draft', 'Q1')
  const afterQ2 = prependQueueTextToDraft(afterQ1, 'Q2')
  assert.equal(afterQ2, 'Q2\nQ1\nexisting draft')
  assert.equal(prependQueueTextToDraft('keep me', '   '), 'keep me')
})

test('deleting draft completely clears hasDraft, lastInputAt, activeDraftMap and restores activity sorting', () => {
  const now = 1_700_000_000_000
  const byId = {
    sOldDraft: { id: 'sOldDraft', title: 'Old with draft', updatedAt: now - 100_000, blank: false },
    sNewClean: { id: 'sNewClean', title: 'Newer no draft', updatedAt: now - 10_000, blank: false },
  }
  const items = [{ workspaceId: 'w1', title: 'proj', sessionIds: ['sOldDraft', 'sNewClean'] }]

  let state = { version: INPUT_HISTORY_STATE_VERSION, sessions: {} }
  state = recordInputSnapshot(state, 'sOldDraft', 'typing...', now - 2000).state
  assert.equal(state.sessions.sOldDraft.hasDraft, true)
  assert.equal(state.sessions.sOldDraft.lastInputAt, now - 2000)

  // Completely delete the draft text
  state = recordInputSnapshot(state, 'sOldDraft', '', now - 1000).state
  assert.equal(state.sessions.sOldDraft.hasDraft, false)
  assert.equal(state.sessions.sOldDraft.lastInputAt, 0)
  assert.equal(state.sessions.sOldDraft.currentText, '')
  // Undo history still keeps the previous text + cleared snapshot
  assert.equal(state.sessions.sOldDraft.entries.length, 2)

  const draftMap = buildActiveDraftMap(state, null, now)
  assert.equal(draftMap.has('sOldDraft'), false)

  // Mode 1 (recency) & Mode 2 (pinned) both revert to sNewClean first and original updatedAt
  const m1 = projectActivity(items, byId, new Map(), [], undefined, {
    draftMap,
    draftSortMode: DRAFT_SORT_MODES.RECENCY,
  })
  assert.equal(m1.rows[0].id, 'sNewClean')
  assert.equal(m1.rows[1].id, 'sOldDraft')
  assert.equal(m1.rows[1].hasDraft, false)
  assert.equal(m1.rows[1].lastInputAt, 0)
  assert.equal(m1.rows[1].updatedAt, now - 100_000)

  const m2 = projectActivity(items, byId, new Map(), [], undefined, {
    draftMap,
    draftSortMode: DRAFT_SORT_MODES.PINNED_GROUP,
  })
  assert.equal(m2.rows[0].id, 'sNewClean')
  assert.equal(m2.rows[1].group, MESSAGE_GROUP.FINISHED)

  // Undo back to non-empty draft restores hasDraft & lastInputAt; redo to empty clears both again
  const undone = undoInputSnapshot(state, 'sOldDraft')
  assert.equal(undone.state.sessions.sOldDraft.hasDraft, true)
  assert.equal(undone.state.sessions.sOldDraft.lastInputAt, now - 2000)

  const redone = redoInputSnapshot(undone.state, 'sOldDraft')
  assert.equal(redone.state.sessions.sOldDraft.hasDraft, false)
  assert.equal(redone.state.sessions.sOldDraft.lastInputAt, 0)

  // Whitespace / zero-width-space only is also treated as cleared
  const ws = recordInputSnapshot(undone.state, 'sOldDraft', ' \u200B\n ', now - 500).state
  assert.equal(ws.sessions.sOldDraft.hasDraft, false)
  assert.equal(ws.sessions.sOldDraft.lastInputAt, 0)
})

test('upgrade migration from v1 clears residual draft flags and timestamps while keeping active native drafts', () => {
  const storage = makeMemoryStorage()
  const now = 1_700_000_000_000

  // Simulate legacy v1 persisted store with residual markers
  storage.setItem(INPUT_HISTORY_STORAGE_KEY, JSON.stringify({
    version: 1,
    sessions: {
      // Case 1: already cleared in v1, but lastInputAt remained non-zero
      sClearedResidualTime: {
        entries: [
          { text: 'old', ts: now - 5000 },
          { text: '', ts: now - 2000 },
        ],
        cursor: 1,
        lastInputAt: now - 2000,
        currentText: '',
        hasDraft: false,
      },
      // Case 2: v1 still thinks hasDraft=true, but native DSH draft is now empty
      sStaleFlagNativeEmpty: {
        entries: [{ text: 'ghost draft', ts: now - 4000 }],
        cursor: 0,
        lastInputAt: now - 4000,
        currentText: 'ghost draft',
        hasDraft: true,
      },
      // Case 3: v1 still thinks hasDraft=true, and native DSH key is missing altogether
      sStaleFlagNativeMissing: {
        entries: [{ text: 'deleted long ago', ts: now - 3000 }],
        cursor: 0,
        lastInputAt: now - 3000,
        currentText: 'deleted long ago',
        hasDraft: true,
      },
      // Case 4: orphan record with no entries and residual lastInputAt
      sOrphan: {
        entries: [],
        cursor: -1,
        lastInputAt: now - 1000,
        currentText: '',
        hasDraft: false,
      },
      // Case 5: genuine active draft backed by native DSH storage
      sRealDraft: {
        entries: [{ text: 'still typing', ts: now - 1500 }],
        cursor: 0,
        lastInputAt: now - 1500,
        currentText: 'still typing',
        hasDraft: true,
      },
    },
  }))

  storage.setItem(`${DSH_CONVERSATION_KEY_PREFIX}sStaleFlagNativeEmpty`, JSON.stringify({ draft: '' }))
  storage.setItem(`${DSH_CONVERSATION_KEY_PREFIX}sRealDraft`, JSON.stringify({ draft: { text: 'still typing' } }))

  const migrated = loadHistoryState(storage, now)
  assert.equal(migrated.version, INPUT_HISTORY_STATE_VERSION)

  // Case 1: lastInputAt cleared, undo entries preserved
  assert.equal(migrated.sessions.sClearedResidualTime.hasDraft, false)
  assert.equal(migrated.sessions.sClearedResidualTime.lastInputAt, 0)
  assert.equal(migrated.sessions.sClearedResidualTime.entries.length, 2)

  // Case 2 & 3: stale hasDraft & lastInputAt cleared, undo entries preserved
  assert.equal(migrated.sessions.sStaleFlagNativeEmpty.hasDraft, false)
  assert.equal(migrated.sessions.sStaleFlagNativeEmpty.lastInputAt, 0)
  assert.equal(migrated.sessions.sStaleFlagNativeEmpty.currentText, '')
  assert.equal(migrated.sessions.sStaleFlagNativeEmpty.entries.length, 1)

  assert.equal(migrated.sessions.sStaleFlagNativeMissing.hasDraft, false)
  assert.equal(migrated.sessions.sStaleFlagNativeMissing.lastInputAt, 0)
  assert.equal(migrated.sessions.sStaleFlagNativeMissing.currentText, '')
  assert.equal(migrated.sessions.sStaleFlagNativeMissing.entries.length, 1)

  // Case 4: orphan pruned
  assert.equal(migrated.sessions.sOrphan, undefined)

  // Case 5: real draft preserved
  assert.equal(migrated.sessions.sRealDraft.hasDraft, true)
  assert.equal(migrated.sessions.sRealDraft.lastInputAt, now - 1500)
  assert.equal(migrated.sessions.sRealDraft.currentText, 'still typing')

  // Migrated v2 state is immediately persisted back to storage
  const persisted = JSON.parse(storage.getItem(INPUT_HISTORY_STORAGE_KEY))
  assert.equal(persisted.version, INPUT_HISTORY_STATE_VERSION)
  assert.equal(persisted.sessions.sStaleFlagNativeEmpty.hasDraft, false)
  assert.equal(persisted.sessions.sStaleFlagNativeEmpty.lastInputAt, 0)
  assert.equal(persisted.sessions.sOrphan, undefined)

  // Direct reconcile helper is idempotent once clean
  const again = reconcileHistoryWithNativeDrafts(migrated, new Map([['sRealDraft', 'still typing']]), now)
  assert.equal(again.changed, false)
})
