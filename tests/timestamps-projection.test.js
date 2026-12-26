import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applyTimestampEvent,
  initTimestampState,
  timestampsProjectionDefinition,
} from '../src/workspace-status/timestamps-projection.js'

function createFold() {
  let state = initTimestampState()
  return {
    event(type, time, data = {}, extra = {}) {
      state = applyTimestampEvent(state, { type, time, data, ...extra })
      return state
    },
    get state() { return state },
  }
}

test('main timestamps follow actual prompt, turn and assistant events', () => {
  const fold = createFold()
  const initial = fold.state
  assert.equal(fold.event('session/title', 1), initial)
  fold.event('turn/start', 10, { turn: 1 })
  fold.event('user/message', 11, { source: { kind: 'user' } }, { surfaceOp: 'append' })
  fold.event('user/message', 12, { source: { kind: 'plugin:context' } }, { surfaceOp: 'append' })
  fold.event('user/message', 13, { source: { kind: 'user' } }, { surfaceOp: { op: 'replace', start: 1, end: 1 } })
  assert.equal(fold.state.view.lastStartedAt, 10)
  assert.equal(fold.state.view.lastUserAt, 11)
  fold.event('assistant/message', 20)
  assert.equal(fold.state.view.lastFinishedAt, null, 'an assistant message can precede more tool calls')
  fold.event('turn/end', 25, { turn: 1, reason: { kind: 'completed' } })
  assert.equal(fold.state.view.lastFinishedAt, 25)
  fold.event('user/message', NaN, { source: { kind: 'user' } })
  assert.equal(fold.state.view.lastUserAt, 11)
})

test('registered jobs settle independently and only failed jobs report an error', () => {
  const fold = createFold()
  fold.event('job/registered', 10, { jobId: 'a', startedAt: 9, owner: 'session' })
  fold.event('job/registered', 11, { jobId: 'b', startedAt: 11, owner: 'session' })
  fold.event('job/registered', 12, { jobId: 'b', startedAt: 11 })
  assert.equal(fold.state.view.activeBgJobs, 2)
  assert.equal(fold.state.view.lastJobAt, 11)
  fold.event('job/settled', 20, { jobId: 'a', finishedAt: 19, status: 'failed', detail: '\u001b[31mFailed\n' + 'x'.repeat(150) })
  assert.equal(fold.state.view.activeBgJobs, 1)
  assert.equal(fold.state.view.lastJobAt, 19)
  assert.equal(fold.state.view.lastJobFailed, true)
  assert.equal(fold.state.view.lastJobError.length, 120)
  assert.match(fold.state.view.lastJobError, /^Failed /)
  assert.equal(fold.state.view.lastTurnFailed, false)
  fold.event('job/settled', 30, { jobId: 'b', finishedAt: 29, status: 'killed' })
  assert.equal(fold.state.view.activeBgJobs, 0)
  assert.equal(fold.state.view.lastJobFailed, false)
  assert.equal(fold.state.view.lastJobError, null)
  assert.equal(fold.state.view.lastFinishedAt, null)
  const settled = fold.state
  assert.equal(fold.event('job/settled', 31, { jobId: 'b', status: 'failed' }), settled)
})

test('failed turns retain structured errors until the next turn; jobs never fail the turn', () => {
  const fold = createFold()
  fold.event('turn/start', 1, { turn: 1 })
  fold.event('turn/end', 2, { turn: 1, reason: { kind: 'error', error: { code: 'SERVER', message: 'Bad\nGateway' } } })
  assert.equal(fold.state.view.lastTurnFailed, true)
  assert.equal(fold.state.view.lastErrorText, 'SERVER: Bad Gateway')
  fold.event('job/registered', 3, { jobId: 'a' })
  fold.event('job/settled', 4, { jobId: 'a', status: 'failed', detail: 'job failed' })
  assert.equal(fold.state.view.lastTurnFailed, true)
  fold.event('turn/start', 5, { turn: 2 })
  assert.equal(fold.state.view.lastTurnFailed, false)
  assert.equal(fold.state.view.lastErrorText, null)
  assert.equal(fold.state.view.lastJobFailed, false)
  fold.event('turn/end', 6, { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } })
  assert.equal(fold.state.view.lastTurnFailed, false)
})

test('fork seed preserves history and drops inherited live jobs and requests', () => {
  const fold = createFold()
  fold.event('turn/start', 1, { turn: 1 })
  fold.event('user/message', 2, { source: { kind: 'user' } })
  fold.event('assistant/message', 3)
  fold.event('job/registered', 4, { jobId: 'parent', owner: 'parent' })
  fold.event('approval/asked', 5, { id: 'approval' })
  fold.event('session/end-seed', 6, { inherited: true })
  assert.equal(fold.state.view.activeBgJobs, 0)
  assert.equal(fold.state.view.pendingRequestAt, null)
  assert.equal(fold.state.view.lastUserAt, 2)
  fold.event('turn/end', 6, { turn: 1, reason: { kind: 'forked' } })
  assert.equal(fold.state.view.lastFinishedAt, null)
  assert.equal(fold.state.view.lastJobAt, null)
  const fork = fold.state
  assert.equal(fold.event('job/settled', 7, { jobId: 'parent', status: 'failed' }), fork)
  fold.event('job/registered', 8, { jobId: 'child', owner: 'child' })
  assert.equal(fold.state.view.activeBgJobs, 1)
  assert.deepEqual(timestampsProjectionDefinition.stateSchema.parse(structuredClone(fold.state)), fold.state)
  assert.deepEqual(timestampsProjectionDefinition.wire.viewSchema.parse(fold.state.view), fold.state.view)
})

test('legacy job events and turn errors remain readable', () => {
  const fold = createFold()
  fold.event('job/started', 1, { id: 'legacy' })
  fold.event('job/failed', 2, { id: 'legacy', error: { message: 'failed' } })
  assert.equal(fold.state.view.activeBgJobs, 0)
  assert.equal(fold.state.view.lastJobError, 'failed')
  fold.event('turn/error', 3, { error: { message: 'proxy failure' } })
  fold.event('turn/end', 4, { reason: { kind: 'aborted', error: { code: 'PROXY', message: 'Bad Gateway' } } })
  assert.equal(fold.state.view.lastTurnFailed, true)
  assert.equal(fold.state.view.lastErrorText, 'PROXY: Bad Gateway')
})

test('displayed job errors remove terminal controls and common credentials', () => {
  const fold = createFold()
  fold.event('job/registered', 1, { jobId: 'a' })
  fold.event('job/settled', 2, {
    jobId: 'a', status: 'failed', detail: '\u001b]8;;https://example.test\u0007Error\u001b]8;;\u0007 Bearer secret-token api_key=secret-key',
  })
  assert.equal(fold.state.view.lastJobError, 'Error Bearer [redacted] api_key=[redacted]')
})
