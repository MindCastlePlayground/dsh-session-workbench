import assert from 'node:assert/strict'
import test from 'node:test'
import { cancelSidechatOpen, openSidechat } from '../src/sidechat/navigation.js'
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

test('a direct click starts the official side before opening its parent and releases it at handoff', async t => {
  const calls = []
  let mounted = 'other', tab, pin, committed = false
  const byId = { p: {}, 'a/b': { origin: 'side', parentId: 'p' } }
  const services = {
    sessions: { list: { getSnapshot: () => ({ byId }) } },
    sidebarRightTabs: { get: kind => kind === 'sidechat' },
    resources: { pin(address, signal) { calls.push(address); pin = signal } },
    uiWorkspace: { openSession(id) { calls.push(id); mounted = id } },
    sidebarRight: {
      mounted: { getSnapshot: () => mounted, subscribe: () => () => calls.push('off') },
      isExpanded: () => !!tab,
      active: () => tab,
      openResourceIn(parent, contentId, { kind }) {
        assert.equal(parent, 'p')
        assert.equal(pin.aborted, false)
        if (committed) tab = { kind, contentId }
      },
    },
  }
  const ctx = { get: key => services[key] }
  const old = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = () => assert.fail('usable store should be adopted before first paint')
  t.after(() => {
    cancelSidechatOpen(ctx)
    if (old) globalThis.requestAnimationFrame = old
    else delete globalThis.requestAnimationFrame
  })
  const open = () => openSidechat(ctx, 'a/b', null, { reuseMounted: true })
  assert.equal(open(), true)
  assert.deepEqual(calls, ['dsh-resource://sidechat/session/a%2Fb', 'p'])
  assert.equal(pin.aborted, false)
  committed = true
  await Promise.resolve()
  assert.equal(tab.contentId, calls[0])
  assert.equal(pin.aborted, true)
  assert.equal(open(), true)
  assert.deepEqual(calls, [tab.contentId, 'p', 'off', 'off'])
})

test('superseded requests, ordinary navigation and errors release pins without replaying stale tabs', () => {
  const byId = { p: {}, a: { origin: 'side', parentId: 'p' }, b: { origin: 'side', parentId: 'p' } }
  const pins = [], subscribed = new Set()
  const services = {
    sessions: { list: { getSnapshot: () => ({ byId }) } },
    sidebarRightTabs: { get: () => true },
    resources: { pin(_, signal) { pins.push(signal) } },
    uiWorkspace: { openSession() {} },
    sidebarRight: {
      mounted: { getSnapshot: () => 'other', subscribe(fn) { subscribed.add(fn); return () => subscribed.delete(fn) } },
      openResourceIn: () => assert.fail('unexpected stale tab'),
    },
  }
  const ctx = { get: key => services[key] }
  openSidechat(ctx, 'a')
  openSidechat(ctx, 'b')
  assert.deepEqual(pins.map(s => s.aborted), [true, false])
  assert.equal(subscribed.size, 1)
  cancelSidechatOpen(ctx)
  assert.equal(pins[1].aborted, true)
  assert.equal(subscribed.size, 0)
  services.uiWorkspace.openSession = () => { throw new Error('navigation failed') }
  assert.throws(() => openSidechat(ctx, 'b'), /navigation failed/)
  assert.equal(pins[2].aborted, true)
  assert.equal(openSidechat(ctx, 'b', null, { signal: AbortSignal.abort() }), false)
  assert.equal(pins.length, 3)
})
