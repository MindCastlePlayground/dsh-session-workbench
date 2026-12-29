import test from 'node:test'
import assert from 'node:assert/strict'
import { createHistory } from '../src/navigation.js'
import { landingExcerpt, nextMatch, resolveSearchNode, searchRow } from '../src/search/landing.js'
import { extraLowercaseUnits, firstHitOffset, originalOffset, sliceText } from '../src/search/text-offsets.js'

test('navigation preserves both directions across hot replacement and branches only on a new visit', () => {
  const data = { stack: [], future: [] }
  let history = createHistory(data)
  const a = { sessionId: 'a', view: 'chat' }
  const b = { sessionId: 'b', view: 'chat' }
  const c = { ...b, view: 'trace' }
  for (const dest of [a, b, c]) history.visit(dest)
  assert.equal(history.back(), b)
  history = createHistory(data)
  assert.equal(history.visit({ ...b }), false)
  assert.equal(history.next, c)
  assert.equal(history.forward(), c)
  assert.equal(history.forward(), undefined)
  assert.equal(history.back(dest => dest !== b), a)
  assert.equal(history.next, c)
  history.visit({ panel: 'global-search' })
  assert.equal(history.forward(), undefined)
  assert.equal(history.back(), a)
})

test('a long question lands near its hit, while a repeated paragraph keeps its exact occurrence', () => {
  const parts = ['开头', '重复', '长段'.repeat(500) + '蓝鲸', '重复']
  const hit = landingExcerpt(parts, undefined, '开头', ['蓝鲸'], String)
  assert.ok(hit.anchor.includes('蓝鲸'))
  assert.deepEqual(landingExcerpt(parts, 4, '重复', ['重复'], String), { anchor: '重复', occurrence: 1 })
  assert.deepEqual(landingExcerpt(parts, 0, 'test.js', ['test'], String), { anchor: 'test.js', occurrence: 0 })
})

test('case expansion maps every matching unit back to the complete original character', () => {
  for (const text of ['普通🧭A', 'İ🧭航线', '🗺İİ南港🧭İ', '𐐀İ🇯🇵 İa', 'İ'.repeat(60) + ' 北港🧭']) {
    const lower = text.toLowerCase()
    const added = extraLowercaseUnits(text, lower)
    assert.equal(added === null, text.length === lower.length)
    let at = 0
    for (const character of text) {
      for (let i=0; i<character.toLowerCase().length; i++, at++) {
        const start = originalOffset(text, added, at)
        const end = originalOffset(text, added, at + 1, true)
        assert.equal(text.slice(start, end), character)
      }
    }
    assert.equal(at, lower.length)
    assert.equal(firstHitOffset(text, ['不存在','🧭']),text.indexOf('🧭'))
  }
})

test('landing excerpts keep the actual hit and do not cut a surrogate pair at either edge', () => {
  const tail = 'İ'.repeat(90) + '北港🧭'
  const hit = landingExcerpt([tail, tail], 2, '开头', ['🧭'], s => s.toLowerCase())
  assert.ok(hit.anchor.endsWith('北港🧭'))
  assert.equal(hit.occurrence,1)
  assert.equal(sliceText('a🧭b🗺c', 2, 5),'🧭b')
  assert.equal(sliceText('a'.repeat(79) + '🧭', 0, 80),'a'.repeat(79))
})

test('a repeated answer in another turn never substitutes for unloaded history', () => {
  const data = {
    one: { kind: 'assistant-step', anchorSeq: 2, turn: 1, text: 'same' },
    two: { kind: 'assistant-step', anchorSeq: 19, turn: 2, text: 'same' },
    streamed: { kind: 'assistant-step', anchorSeq: 22, data: { finalNode: { seq: 29 } }, turn: 2, text: 'same' },
  }
  const resolve = (keys, overrides) => resolveSearchNode(keys, { get: k => data[k] },
    { kind: 'paragraph', seq: 29, turn: 2, anchor: 'same', ...overrides }, n => n.text, n => n.turn)
  assert.equal(resolve(['one']), undefined)
  assert.equal(resolve(Object.keys(data)), 'streamed')
  assert.equal(resolve(['two', 'streamed'], { seq: 35 }), undefined)
  assert.equal(resolve(['two'], { anchor: 'missing' }), undefined)
  assert.equal(resolve(['two'], { kind: 'question' }), undefined)
})

test('Find advances relative to the current result and wraps in both directions', () => {
  const hits = [{ id: 'first' }, { id: 'second' }]
  assert.equal(nextMatch(hits, null, 1), hits[0])
  assert.equal(nextMatch(hits, 'first', 1), hits[1])
  assert.equal(nextMatch(hits, 'first', -1), hits[1])
  assert.equal(nextMatch(hits, 'second', 1), hits[0])
  assert.equal(nextMatch([], 'first', 1), undefined)
})

test('landing waits for DSH to reveal a folded message and ignores sidebar copies', () => {
  const hidden = { getAttribute: () => 'until-found', dispatchEvent: e => { hidden.event = e.type } }
  const row = {
    closest: () => null, parentElement: hidden, getAttribute: () => null,
    hasAttribute: () => false, getBoundingClientRect: () => ({ width: 320, height: 40 }),
  }
  const save = { document: globalThis.document, CSS: globalThis.CSS }
  try {
    globalThis.CSS = { escape: x => x }
    globalThis.document = { querySelectorAll(selector) {
      assert.equal(selector, '[data-conversation-session="wanted"] [data-chat-node-key="answer"]')
      return [{ closest: () => true }, row]
    } }
    assert.equal(searchRow('wanted', 'answer'), null)
    assert.equal(hidden.event, 'beforematch')
    row.parentElement = null
    assert.equal(searchRow('wanted', 'answer'), row)
  } finally {
    Object.assign(globalThis, save)
  }
})

test('a side landing uses the native conversation even without a tools button', () => {
  const row = {
    closest: () => null, getAttribute: () => null, hasAttribute: () => false,
    getBoundingClientRect: () => ({ width: 400, height: 60 }),
  }
  const save = { document: globalThis.document, CSS: globalThis.CSS }
  try {
    globalThis.CSS = { escape: x => x }
    globalThis.document = { querySelectorAll(selector) {
      assert.equal(selector, '[data-sidechat] [data-conversation-session="child"] [data-chat-node-key="shared"]')
      return [{ closest: selector => selector === '[inert]' }, row]
    } }
    assert.equal(searchRow('child', 'shared', true), row)
  } finally {
    Object.assign(globalThis, save)
  }
})

test('a search jump and its automatic sidebar opening return to the same result list in one step', () => {
  const history = createHistory()
  const branch = { sessionId: 's1', view: 'dswb-fork-family-tree' }
  const search = { panel: 'global-search' }
  const chat = { sessionId: 's1', view: 'chat' }
  history.visit(branch)
  history.visit(search)
  history.visit(chat)
  history.visit({ ...chat, tab: { id: 'find', kind: 'conversation-search' } }, true)
  assert.equal(history.back(), search)
  assert.equal(history.visit({ ...search }), false)
  history.visit({ sessionId: 's2', view: 'chat' })
  assert.equal(history.back(), search)
  assert.equal(history.back(), branch)
  assert.equal(history.previous, undefined)
})

test('a closed settings window does not reopen on back, and native panels are not hardcoded', () => {
  const history = createHistory()
  const chat = { sessionId: 's1', view: 'chat' }
  const panel = { panel: 'any-native-panel' }
  history.visit(chat)
  history.visit(panel)
  history.visit({ ...panel, settings: 'general' })
  history.visit({ ...panel, settings: 'models' })
  assert.equal(history.back().settings, 'general')
  history.visit(panel)
  assert.equal(history.back(), chat)
})

test('a restored sidebar query survives re-render but is dismissed by the next Back', () => {
  const history = createHistory()
  const chat = { sessionId: 's1', view: 'chat' }
  const search = { ...chat, search: { query: '检查', index: 2 } }
  history.visit(chat)
  history.visit(search)
  history.visit(chat, false, true)
  assert.equal(history.back(), search)
  assert.equal(history.visit(chat), false)
  assert.equal(history.back(), chat)
  assert.equal(history.previous, undefined)
})

test('picking from a fullscreen search tab preserves the tab as a return destination', () => {
  const history = createHistory()
  const chat = { sessionId: 's1', view: 'chat' }
  const search = { ...chat, tab: { id: 't', kind: 'conversation-search' }, fullscreen: true }
  history.visit(chat)
  history.visit(search)
  history.visit(chat, false, true)
  assert.equal(history.back(), search)
  history.visit(chat)
  assert.equal(history.previous, undefined)
})
