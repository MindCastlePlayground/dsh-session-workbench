import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildActiveDraftMap,
  DRAFT_SORT_MODES,
  DSH_WORKSPACE_VIEW_KEY,
  INPUT_HISTORY_TTL_MS,
  isWorkspaceManualSort,
  jumpInputSnapshot,
  loadHistoryState,
  prependQueueTextToDraft,
  pruneHistoryState,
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
