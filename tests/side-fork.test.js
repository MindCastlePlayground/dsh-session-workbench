import assert from 'node:assert/strict'
import test from 'node:test'
import { forkSidechat, SIDE_ORIGIN_EVENT, sideOriginCut } from '../src/sidechat/fork.js'
import { createSideReader } from '../src/sidechat/reader.js'
import { sideMessages } from '../src/sidechat/history.js'

function event(seq, type, data = {}) { return { seq, type, data } }

function fixture({ inherited = 4, marker } = {}) {
  const events = [
    event(0, 'turn/start', { turn: 1 }),
    event(1, 'user/message', { id: 'main-user', source: { kind: 'user' }, content: [{ type: 'text', text: 'main context' }] }),
    event(2, 'assistant/message', { message: { id: 'main-answer', content: [{ type: 'text', text: 'main answer' }] } }),
    event(3, 'turn/end', { turn: 1 }),
    event(4, 'turn/start', { turn: 2 }),
    event(5, 'user/message', { id: 'side-user', source: { kind: 'user' }, content: [{ type: 'text', text: 'side context' }] }),
    event(6, 'assistant/message', { message: { id: 'side-answer', content: [{ type: 'text', text: 'side answer' }] } }),
    event(7, 'turn/end', { turn: 2 }),
    ...(marker ? [{ ...event(8, SIDE_ORIGIN_EVENT, marker), ignorable: true }] : []),
  ]
  const source = {
    header: { origin: 'side', parentSession: 'main-session' },
    inheritedEventCount: inherited,
    cursor: events.length - 1,
    persistedEventCount: events.length,
    data: { readEvents: async () => events },
  }
  let plan
  let appended = []
  const ctx = {
    sessions: { list: () => [] },
    workspaceRegistry: { archivedSessionIds: [] },
    sessionController: {
      forkSession: async (_id, planner) => {
        plan = await planner(source)
        const agent = {
          inbox: { clear() {} },
          session: {
            header: { parentSession: 'main-session' },
            inheritedEventCount: events.length,
            snapshotEvents: () => events,
            append: (type, data) => appended.push(event(events.length + appended.length, type, data)),
          },
        }
        await plan.beforePresetMount({}, agent)
        await plan.afterPresetMount({
          sessionProjections: { getProjections: () => ({ values: {} }) },
        }, agent)
        return { sessionId: 'forked-side' }
      },
    },
  }
  const writeRecord = (session, type, data) => appended.push({ ...event(events.length + appended.length, type, data), ignorable: true })
  return { ctx, source, writeRecord, get plan() { return plan }, get appended() { return appended } }
}

test('forkSidechat preserves the original parent and persists the original main cut', async () => {
  const f = fixture({ inherited: 4, marker: { sideOriginCut: 2, sourceSideSession: 'older-side' } })
  const result = await forkSidechat(f.ctx, 'source-side', undefined, f.writeRecord)
  assert.deepEqual(result, { id: 'forked-side', parentSession: 'main-session' })
  assert.deepEqual(f.plan.meta, { origin: 'side', parentSession: 'main-session' })
  assert.deepEqual(f.plan.cut, { kind: 'exact', seq: 8 })
  assert.equal(f.appended.at(-1).type, SIDE_ORIGIN_EVENT)
  assert.deepEqual(f.appended.at(-1).data, {
    version: 1, sideOriginCut: 2, sourceSideSession: 'source-side', parentSession: 'main-session',
  })
})

test('explicit atSeq is inclusive and rejects unavailable event sequences', async () => {
  const f = fixture({ inherited: 4 })
  await forkSidechat(f.ctx, 'source-side', 6, f.writeRecord)
  assert.deepEqual(f.plan.cut, { kind: 'exact', seq: 6 })
  await assert.rejects(() => forkSidechat(f.ctx, 'source-side', 2), /侧聊自身/)
  await assert.rejects(() => forkSidechat(f.ctx, 'source-side', 90), /超出已保存/)
})

test('derived side readers retain source cut while search usage uses the new inherited boundary', async () => {
  const events = [
    event(0, 'turn/start'), event(1, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'main context' }] }),
    event(2, 'assistant/message', { message: { id: 'main-answer', content: [{ type: 'text', text: 'main answer' }] } }), event(3, 'turn/end'),
    event(4, 'turn/start'), event(5, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'side context' }] }),
    event(6, 'assistant/message', { message: { id: 'side-answer', content: [{ type: 'text', text: 'side answer' }] } }), event(7, 'turn/end'),
    event(8, 'session/end-seed', { inherited: true }),
    { ...event(9, SIDE_ORIGIN_EVENT, { sideOriginCut: 3, sourceSideSession: 'source-side' }), ignorable: true },
  ]
  const reader = createSideReader({
    get: () => ({ get: () => ({ inheritedEventCount: 8,
      readEvents: (start, end) => events.slice(start, end) }) }),
  })
  const state = await reader('forked-side', { revision: 'r1' })
  assert.deepEqual(state, {
    cut: 3, sideOriginCut: 3, inheritedCut: 8, sourceSideSession: 'source-side', used: false,
  })
  assert.equal(sideOriginCut(events, 8), 3)
  const history = sideMessages(events, 8, Infinity, state.sideOriginCut)
  assert.deepEqual(history.items.map(item => item.text), ['side context', 'side answer'])
})

test('main inherited body remains excluded from visible side conversation history', () => {
  const events = [
    event(0, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'main private body' }] }),
    event(1, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'side prompt' }] }),
  ]
  assert.deepEqual(sideMessages(events, 2, Infinity, 1).items, [{ seq: 1, answer: false, text: 'side prompt' }])
})
