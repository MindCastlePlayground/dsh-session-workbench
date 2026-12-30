import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { sharesForkPrefixAt } from '../src/manager/lineage.js'
import { createForkFamilyStore } from '../src/manager/fork-family-index.js'
import { buildForkFamilyTree, extractSessionTurns, resolveForkTurn } from '../src/manager/fork-family-tree.js'
import { EDIT_EVENT_SOURCE, resolveTurnStartSeq } from '../src/message-edit/tree.js'
import {
  TIMESTAMPS_PROJECTION_KEY,
  applyTimestampEvent,
  initTimestampState,
} from '../src/workspace-status/timestamps-projection.js'
import { projectActivity, rowPriorityTier } from '../src/workspace-status/activity.js'
import { resolvePermissionSegments } from '../src/permission-control/model.js'

test('Item 1: sharesForkPrefixAt fast-fails at boundary and matches identical prefixes', () => {
  const base = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'user/message', data: { id: 'm1', content: 'hello', source: { kind: 'user' } } },
    { seq: 2, type: 'turn/end', data: { turn: 1 } },
  ]
  const same = structuredClone(base)
  const divergedAtCut = [
    base[0],
    base[1],
    { seq: 2, type: 'turn/end', data: { turn: 99 } },
  ]
  assert.equal(sharesForkPrefixAt(base, same, 3), true)
  assert.equal(sharesForkPrefixAt(base, divergedAtCut, 3), false)
  assert.equal(sharesForkPrefixAt(base, same, 4), false)
})

test('Item 1: fork-family store maintains O(1) firstMsgId inverted index and coalesced sync', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dswb-ffi-'))
  try {
    const store = createForkFamilyStore({ dir })
    await store.entries()
    await store.sync({
      merge: {
        s1: { firstMsgId: 'msg-a', firstMsgSeq: 1, isSeeded: false, inheritedEventCount: 0, rawCut: null, canonicalCut: null, allCuts: [], fingerprint: 'sz:100', updatedAt: 1 },
        s2: { firstMsgId: 'msg-a', firstMsgSeq: 1, isSeeded: true, inheritedEventCount: 5, rawCut: 5, canonicalCut: 5, allCuts: [5], fingerprint: 'sz:200', updatedAt: 2 },
        s3: { firstMsgId: 'msg-b', firstMsgSeq: 1, isSeeded: false, inheritedEventCount: 0, rawCut: null, canonicalCut: null, allCuts: [], fingerprint: 'sz:120', updatedAt: 3 },
      },
    })
    assert.deepEqual(store.idsByFirstMsgId('msg-a').sort(), ['s1', 's2'])
    assert.deepEqual(store.idsByFirstMsgId('msg-b'), ['s3'])

    await store.sync({
      merge: {
        s4: { firstMsgId: 'msg-a', firstMsgSeq: 1, isSeeded: true, inheritedEventCount: 6, rawCut: 6, canonicalCut: 6, allCuts: [6], fingerprint: 'sz:220', updatedAt: 4 },
      },
      remove: ['s2'],
    })
    assert.deepEqual(store.idsByFirstMsgId('msg-a').sort(), ['s1', 's4'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Item 1: resolveForkTurn binary search resolves exact and between-turn cuts', () => {
  const turns = [
    { turn: 1, startSeq: 0, endSeq: 4 },
    { turn: 2, startSeq: 5, endSeq: 11 },
    { turn: 3, startSeq: 12, endSeq: 18 },
  ]
  assert.equal(resolveForkTurn(turns, 1), 1)
  assert.equal(resolveForkTurn(turns, 5), 1)
  assert.equal(resolveForkTurn(turns, 6), 2)
  assert.equal(resolveForkTurn(turns, 12), 2)
  assert.equal(resolveForkTurn(turns, 19), 3)
})

test('Item 2: edit/resend keeps logical turns continuous, counts hidden forks and restores them on selection', () => {
  const events = [
    // Turn 1
    { seq: 0, type: 'turn/start', data: { turn: 1 }, time: 100 },
    { seq: 1, type: 'user/message', data: { id: 'u1', content: '第一轮提问', source: { kind: 'user' } }, time: 101 },
    { seq: 2, type: 'turn/end', data: { turn: 1 }, time: 102 },
    // Turn 2 (v1 - later edited)
    { seq: 3, type: 'turn/start', data: { turn: 2 }, time: 200 },
    { seq: 4, type: 'user/message', data: { id: 'u2-v1', content: '旧版本 v1 提问', source: { kind: 'user' } }, time: 201 },
    { seq: 5, type: 'turn/end', data: { turn: 2 }, time: 202 },
    // Edit branch -> v2 (latest)
    {
      seq: 6,
      type: 'hook/invoked',
      time: 300,
      data: {
        source: EDIT_EVENT_SOURCE,
        op: 'branch',
        branchPointId: 'bp:3',
        anchorCutSeq: 3,
        parentVersionId: 'root',
        existingVersionId: 'v:3:0',
        existingUserMsgSeq: 4,
        existingPreview: '旧版本 v1 提问',
        newVersionId: 'v:3:1:6',
        newPreview: '最新重发 v2 提问',
        closedTailOwner: 'root',
        closedTailEnd: 5,
        newStartSeq: 7,
      },
    },
    { seq: 7, type: 'turn/start', data: { turn: 3 }, time: 301 },
    { seq: 8, type: 'user/message', data: { id: 'u2-v2', content: '最新重发 v2 提问', source: { kind: 'user' } }, time: 302 },
    { seq: 9, type: 'turn/end', data: { turn: 3 }, time: 303 },
    // Turn 3 (raw turn 4)
    { seq: 10, type: 'turn/start', data: { turn: 4 }, time: 400 },
    { seq: 11, type: 'user/message', data: { id: 'u3', content: '第三轮继续', source: { kind: 'user' } }, time: 401 },
    { seq: 12, type: 'turn/end', data: { turn: 4 }, time: 402 },
  ]

  const turns = extractSessionTurns(events)
  assert.equal(turns.length, 3)
  assert.deepEqual(turns.map((t) => t.turn), [1, 2, 3])
  assert.deepEqual(turns.map((t) => t.rawTurn), [1, 3, 4])
  assert.equal(turns[1].preview, '最新重发 v2 提问')
  assert.equal(turns[1].editHistory.totalVersions, 2)
  assert.equal(turns[1].editHistory.versions[0].preview, '旧版本 v1 提问')
  assert.equal(turns[1].editHistory.versions[1].isLatest, true)

  // Child forked from old v1 at seq 6 (inheritedEventCount = 6 -> atSeq = 5 inside v:3:0 [3..5])
  const childEvents = [
    ...events.slice(0, 6),
    { seq: 6, type: 'turn/start', data: { turn: 3 }, time: 500 },
    { seq: 7, type: 'user/message', data: { id: 'c1', content: '从旧版分叉', source: { kind: 'user' } }, time: 501 },
    { seq: 8, type: 'turn/end', data: { turn: 3 }, time: 502 },
  ]
  const tree = buildForkFamilyTree([
    { id: 'parent', title: '主会话', events, createdAt: 100 },
    { id: 'child', title: '旧版分叉', parentSession: 'parent', inheritedEventCount: 6, events: childEvents, createdAt: 500 },
  ], 'parent')
  const t2 = tree.root.ownTurns[1]
  assert.equal(t2.editHistory.versions[0].forkCount, 1)
  assert.deepEqual(tree.root.children, [])
  assert.equal(tree.stats.sessionCount, 1)
  const switched = buildForkFamilyTree([
    { id: 'parent', events: [...events, {
      seq: 13, type: 'hook/invoked', time: 600,
      data: { source: EDIT_EVENT_SOURCE, op: 'switch', branchPointId: 'bp:3', toVersionId: 'v:3:0', closedTailEnd: 12, newTailStart: 14 },
    }] },
    { id: 'child', parentSession: 'parent', inheritedEventCount: 6, events: childEvents },
  ], 'parent')
  assert.equal(switched.root.ownTurns[1].preview, '旧版本 v1 提问')
  assert.equal(switched.root.ownTurns[1].editHistory.versions[0].forkCount, 1)
  assert.deepEqual(switched.root.children.map(c => [c.id, c.forkEditVersionIndex]), [['child', 1]])
})

test('Item 3: Goal mode turns merge into the triggering turn node and do not break resolveTurnStartSeq', () => {
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 }, time: 100 },
    { seq: 1, type: 'user/message', data: { id: 'u1', content: '普通第一轮', source: { kind: 'user' } }, time: 101 },
    { seq: 2, type: 'turn/end', data: { turn: 1 }, time: 102 },
    // Turn 2 triggers goal mode
    { seq: 3, type: 'turn/start', data: { turn: 2 }, time: 200 },
    { seq: 4, type: 'user/message', data: { id: 'u2', content: '启动目标模式自动完成重构', source: { kind: 'user' } }, time: 201 },
    { seq: 5, type: 'goal/change', data: { status: 'active' }, time: 202 },
    { seq: 6, type: 'turn/end', data: { turn: 2 }, time: 203 },
    // Goal auto-driven turn 3
    { seq: 7, type: 'turn/start', data: { turn: 3 }, time: 300 },
    { seq: 8, type: 'user/message', data: { id: 'g1', content: '继续推进目标步骤 1', source: { kind: 'goal' } }, time: 301 },
    { seq: 9, type: 'turn/end', data: { turn: 3 }, time: 302 },
    // Goal auto-driven turn 4
    { seq: 10, type: 'turn/start', data: { turn: 4 }, time: 400 },
    { seq: 11, type: 'user/message', data: { id: 'g2', content: '继续推进目标步骤 2', source: { kind: 'goal' } }, time: 401 },
    { seq: 12, type: 'turn/end', data: { turn: 4 }, time: 402 },
    // Next human turn (raw turn 5 -> logical turn 3)
    { seq: 13, type: 'turn/start', data: { turn: 5 }, time: 500 },
    { seq: 14, type: 'user/message', data: { id: 'g-injected', content: 'goal context', source: { kind: 'goal' } }, time: 500 },
    { seq: 15, type: 'user/message', data: { id: 'u3', content: '验证最终结果', source: { kind: 'user' } }, time: 501 },
    { seq: 16, type: 'turn/end', data: { turn: 5 }, time: 502 },
  ]

  const turns = extractSessionTurns(events)
  assert.equal(turns.length, 3)
  assert.deepEqual(turns.map((t) => t.turn), [1, 2, 3])
  assert.deepEqual(turns.map((t) => t.rawTurn), [1, 2, 5])
  assert.deepEqual(turns[1].goalGroup, {
    count: 3,
    goalTurns: 2,
    startRawTurn: 2,
    endRawTurn: 4,
  })
  assert.equal(turns[1].endSeq, 12)
  // resolveTurnStartSeq skips intervening goal user/message to reach turn/start at seq 13
  assert.equal(resolveTurnStartSeq(events, 15), 13)
})

test('Item 4: timestamps projection captures reverse-proxy SSE errors and bg jobs; projectActivity surfaces backgroundWaiting and read failures', () => {
  let state = initTimestampState()
  state = applyTimestampEvent(state, { type: 'turn/start', time: 1000, data: { turn: 1 } })
  state = applyTimestampEvent(state, { type: 'job/started', time: 1010, data: { jobId: 'job-1' } })
  assert.equal(state.view.activeBgJobs, 1)
  state = applyTimestampEvent(state, {
    type: 'turn/end',
    time: 1050,
    data: { turn: 1, reason: { kind: 'aborted', error: { code: 'SSE_PROXY_502', message: 'Bad Gateway mid-stream' } } },
  })
  assert.equal(state.view.lastTurnFailed, true)
  assert.match(state.view.lastErrorText, /SSE_PROXY_502/)

  // New turn clears prior failure
  state = applyTimestampEvent(state, { type: 'turn/start', time: 2000, data: { turn: 2 } })
  assert.equal(state.view.lastTurnFailed, false)
  state = applyTimestampEvent(state, { type: 'job/completed', time: 2010, data: { jobId: 'job-1' } })
  assert.equal(state.view.activeBgJobs, 0)

  // projectActivity distinguishes backgroundWaiting (grandchild subagent + bg job) and surfaces read failures
  const items = [{ workspaceId: 'ws-1', title: 'Repo', sessionIds: ['main-bg', 'sse-err'] }]
  const byId = {
    'main-bg': { id: 'main-bg', title: 'Main BG', updatedAt: 100, running: false },
    'sub-1': { id: 'sub-1', origin: 'subagent', parentId: 'main-bg', running: false },
    'sub-2': { id: 'sub-2', origin: 'subagent', parentId: 'sub-1', running: true },
    'sse-err': {
      id: 'sse-err',
      title: 'SSE Broken',
      updatedAt: 90,
      running: false,
      projectionValues: {
        [TIMESTAMPS_PROJECTION_KEY]: {
          lastUserAt: 80,
          lastFinishedAt: 90,
          pendingRequestAt: null,
          lastTurnFailed: true,
          lastErrorText: 'SSE_PROXY_502: Bad Gateway',
          activeBgJobs: 0,
        },
      },
    },
  }
  const statuses = new Map([
    ['sse-err', { running: false, completionUnread: false, completionFailed: false }],
  ])

  const { workspaceExtras, rows } = projectActivity(items, byId, statuses, [])
  const bgRow = rows.find((r) => r.id === 'main-bg')
  const errRow = rows.find((r) => r.id === 'sse-err')

  assert.equal(bgRow.backgroundWaiting, true)
  assert.equal(bgRow.subagentRunningCount, 1)
  assert.equal(errRow.failed, true)
  assert.equal(errRow.errorText, 'SSE_PROXY_502: Bad Gateway')
  assert.deepEqual(workspaceExtras.get('ws-1'), { selfRunning: 0, bgWaiting: 1, failed: 1 })

  // Failed read session has unread-tier priority (not collapsed into read tier 3)
  assert.equal(rowPriorityTier(errRow), 2)
})

test('Item 5: resolvePermissionSegments returns 3 states by default and 4 states when auto review is enabled', () => {
  const tri = resolvePermissionSegments([
    { value: 'read-only' },
    { value: 'workspace-write' },
    { value: 'danger-full-access' },
  ])
  assert.deepEqual(tri.map((s) => s.value), ['read-only', 'workspace-write', 'danger-full-access'])
  assert.deepEqual(tri.map((s) => s.shortLabel), ['只读', '询问', '完全'])

  const quad = resolvePermissionSegments([
    { value: 'read-only' },
    { value: 'workspace-write' },
    { value: 'auto' },
    { value: 'danger-full-access' },
  ])
  assert.deepEqual(quad.map((s) => s.value), ['read-only', 'workspace-write', 'auto', 'danger-full-access'])
  assert.deepEqual(quad.map((s) => s.shortLabel), ['只读', '询问', '自动', '完全'])
})

test('Item 6: background job, subagent wake, and schedule turns merge into preceding turn node with kinds breakdown', () => {
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 }, time: 100 },
    { seq: 1, type: 'user/message', data: { id: 'u1', content: '启动后台构建并派发子代理', source: { kind: 'user' } }, time: 101 },
    { seq: 2, type: 'turn/end', data: { turn: 1 }, time: 102 },
    // Background job wake turn
    { seq: 3, type: 'turn/start', data: { turn: 2 }, time: 200 },
    { seq: 4, type: 'user/message', data: { id: 'j1', content: 'job completed', source: { kind: 'tool-jobs' } }, time: 201 },
    { seq: 5, type: 'turn/end', data: { turn: 2 }, time: 202 },
    // Subagent wake turn
    { seq: 6, type: 'turn/start', data: { turn: 3 }, time: 300 },
    { seq: 7, type: 'user/message', data: { id: 's1', content: 'subagent done', source: { kind: 'subagent' } }, time: 301 },
    { seq: 8, type: 'turn/end', data: { turn: 3 }, time: 302 },
    // Schedule wake turn
    { seq: 9, type: 'turn/start', data: { turn: 4 }, time: 400 },
    { seq: 10, type: 'user/message', data: { id: 'sc1', content: 'scheduled check', source: { kind: 'schedule' } }, time: 401 },
    { seq: 11, type: 'turn/end', data: { turn: 4 }, time: 402 },
    // Next real user turn
    { seq: 12, type: 'turn/start', data: { turn: 5 }, time: 500 },
    { seq: 13, type: 'user/message', data: { id: 'u2', content: '确认全部结果', source: { kind: 'user' } }, time: 501 },
    { seq: 14, type: 'turn/end', data: { turn: 5 }, time: 502 },
  ]

  const turns = extractSessionTurns(events)
  assert.equal(turns.length, 2)
  assert.deepEqual(turns.map((t) => t.turn), [1, 2])
  assert.deepEqual(turns.map((t) => t.rawTurn), [1, 5])
  assert.deepEqual(turns[0].autoGroup, {
    count: 4,
    autoTurns: 3,
    startRawTurn: 1,
    endRawTurn: 4,
    kinds: { job: 1, subagent: 1, schedule: 1 },
  })
  assert.equal(turns[0].endSeq, 11)

  const tree = buildForkFamilyTree([
    { id: 'root', title: '运行中主会话', isRunning: true, events, createdAt: 100 },
  ], 'root')
  assert.equal(tree.root.isRunning, true)
  assert.equal(tree.root.ownTurns[0].autoGroup.kinds.job, 1)
  assert.equal(tree.root.ownTurns[0].autoGroup.kinds.subagent, 1)
})

test('Item 7: notice/relay notification turns (webhook, timeline-priority, agent-message, user+form:notice) merge into preceding turn', () => {
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 }, time: 100 },
    { seq: 1, type: 'user/message', data: { id: 'u1', content: '等待通知', source: { kind: 'user' } }, time: 101 },
    { seq: 2, type: 'turn/end', data: { turn: 1 }, time: 102 },
    // webhook notice
    { seq: 3, type: 'turn/start', data: { turn: 2 }, time: 200 },
    { seq: 4, type: 'user/message', data: { id: 'n1', content: 'webhook fired', source: { kind: 'webhook', form: 'notice', summary: 'CI done' } }, time: 201 },
    { seq: 5, type: 'turn/end', data: { turn: 2 }, time: 202 },
    // agent-message relay
    { seq: 6, type: 'turn/start', data: { turn: 3 }, time: 300 },
    { seq: 7, type: 'user/message', data: { id: 'n2', content: 'peer msg', source: { kind: 'agent-message', form: 'relay' } }, time: 301 },
    { seq: 8, type: 'turn/end', data: { turn: 3 }, time: 302 },
    // plugin notice with kind:user + form:notice
    { seq: 9, type: 'turn/start', data: { turn: 4 }, time: 400 },
    { seq: 10, type: 'user/message', data: { id: 'n3', content: 'plugin notice', source: { kind: 'user', form: 'notice' } }, time: 401 },
    { seq: 11, type: 'turn/end', data: { turn: 4 }, time: 402 },
    // subagent-settled notice
    { seq: 12, type: 'turn/start', data: { turn: 5 }, time: 500 },
    { seq: 13, type: 'user/message', data: { id: 'n4', content: 'subagent settled', source: { kind: 'subagent-settled', form: 'notice' } }, time: 501 },
    { seq: 14, type: 'turn/end', data: { turn: 5 }, time: 502 },
  ]

  const turns = extractSessionTurns(events)
  assert.equal(turns.length, 1)
  assert.equal(turns[0].turn, 1)
  assert.deepEqual(turns[0].autoGroup, {
    count: 5,
    autoTurns: 4,
    startRawTurn: 1,
    endRawTurn: 5,
    kinds: { notice: 3, subagent: 1 },
  })
})
