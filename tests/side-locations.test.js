import assert from 'node:assert/strict'
import test from 'node:test'
import { openSidechat } from '../src/sidechat/navigation.js'
import { resolveSideSourceTurn, sideOwnTurns } from '../src/sidechat/locations.js'

function turn(seq, rawTurn, id) {
  const content = [{ type: 'text', text: id }]
  return [
    { seq, type: 'user/message', data: { id: 'u-' + id, source: { kind: 'user' }, content } },
    { seq: seq + 1, type: 'turn/start', data: { turn: rawTurn } },
    { seq: seq + 2, type: 'assistant/message', data: { turn: rawTurn, message: { id: 'a-' + id, content } } },
    { seq: seq + 3, type: 'turn/end', data: { turn: rawTurn } },
  ]
}

test('source cut resolves the actual source turn, including streaming and trailing metadata', () => {
  const events = [...turn(0, 7, 'first'), ...turn(4, 12, 'second'), { seq: 8, type: 'session/title' }]
  assert.deepEqual(resolveSideSourceTurn(events, 7), {
    turn: 2, rawTurn: 12, startSeq: 4, endSeq: 7, messageId: 'u-second', preview: 'second',
  })
  assert.equal(resolveSideSourceTurn(events, 6).turn, 2)
  assert.equal(resolveSideSourceTurn(events, 9).turn, 2)
  assert.equal(resolveSideSourceTurn(events, 10), null)
  assert.equal(resolveSideSourceTurn(events, 0), null)
  assert.equal(resolveSideSourceTurn([{ seq: 0, type: 'session/title' }], 1), null)
})

test('only own turns appear after the seed and retain host numbering', () => {
  const prefix = [...turn(0, 7, 'first'), ...turn(4, 12, 'second')]
  const empty = [...prefix, { seq: 8, type: 'session/end-seed', data: { inherited: true } },
    { seq: 9, type: 'session/title' }, { seq: 10, type: 'model/change' }]
  assert.deepEqual(sideOwnTurns(empty, 8), [])
  const used = [...empty, ...turn(11, 19, 'side one'), ...turn(15, 24, 'side two')]
  assert.deepEqual(sideOwnTurns(used, 8).map(t => [t.turn, t.rawTurn, t.startSeq, t.preview]), [
    [1, 19, 11, 'side one'], [2, 24, 15, 'side two'],
  ])
  assert.deepEqual(sideOwnTurns(used, undefined), [])
})

test('a cut in an automatic group keeps the logical owner and exact host turn', () => {
  const events = [...turn(0, 7, 'first'),
    { seq: 4, type: 'turn/start', data: { turn: 8 } },
    { seq: 5, type: 'assistant/message', data: { turn: 8, message: { id: 'auto-answer' } } },
    { seq: 6, type: 'turn/end', data: { turn: 8 } }]
  const source = resolveSideSourceTurn(events, 6)
  assert.deepEqual([source.turn, source.rawTurn, source.startSeq, source.endSeq, source.messageId], [1, 8, 4, 6, 'auto-answer'])
  const running = resolveSideSourceTurn(events.slice(0, 5), 5)
  assert.deepEqual([running.turn, running.rawTurn, running.startSeq, running.endSeq], [1, 8, 4, 4])
  assert.equal(resolveSideSourceTurn(events, 4).endSeq, 3)
})

test('a cold sidebar can ignore its first request, and Back cancels any retry', async () => {
  let tab, attempts = 0, subscribed = false
  const byId = { parent: {}, child: { origin: 'side', parentId: 'parent' } }
  const services = {
    sessions: { list: { getSnapshot: () => ({ byId }) } },
    uiWorkspace: { openSession() {} },
    sidebarRightTabs: { get: kind => kind === 'sidechat' },
    sidebarRight: {
      mounted: { getSnapshot: () => 'parent', subscribe() { subscribed = true; return () => { subscribed = false } } },
      active: () => tab,
      isExpanded: () => !!tab,
      openResourceIn(_, contentId, { kind }) {
        if (++attempts === 2) tab = { kind, contentId }
      },
    },
  }
  const ctx = { get: key => services[key] }
  assert.equal(openSidechat(ctx, 'child'), true)
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(tab.contentId, 'dsh-resource://sidechat/session/child')
  assert.equal(attempts, 2)
  assert.equal(subscribed, false)
  tab = undefined
  const controller = new AbortController()
  openSidechat(ctx, 'child', null, { signal: controller.signal })
  controller.abort()
  await new Promise(resolve => setTimeout(resolve, 160))
  assert.equal(subscribed, false)
  assert.equal(attempts, 3)
})
