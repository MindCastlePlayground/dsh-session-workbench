import test from 'node:test'
import assert from 'node:assert/strict'
import { followSessionLayout } from '../src/sidechat/session-switch.js'
import { openSidechat } from '../src/sidechat/navigation.js'

test('session layout suppresses transitions until two frames or user interaction', () => {
  const attrs = new Set()
  const grid = {
    hasAttribute: key => attrs.has(key),
    setAttribute: key => attrs.add(key),
    removeAttribute: key => attrs.delete(key),
  }
  const listeners = new Map(), frames = new Map()
  let id = 0, current = 'first', listener
  const mounted = {
    getSnapshot: () => current,
    subscribe(fn) { listener = fn; return () => { listener = null } },
  }
  const view = {
    document: { querySelector: () => ({ parentElement: grid }) },
    addEventListener: (name, fn) => listeners.set(name, fn),
    removeEventListener: name => listeners.delete(name),
    requestAnimationFrame: fn => { frames.set(++id, fn); return id },
    cancelAnimationFrame: key => frames.delete(key),
  }
  function tick() {
    const [key, fn] = frames.entries().next().value
    frames.delete(key)
    fn()
  }
  const stop = followSessionLayout(mounted, view)
  listener()
  assert.equal(frames.size, 0)
  current = 'second'
  listener()
  assert.ok(attrs.has('data-dswb-opening'))
  tick()
  assert.ok(attrs.has('data-dswb-opening'))
  tick()
  assert.equal(attrs.size, 0)
  assert.equal(listeners.size, 0)
  current = 'third'
  listener()
  current = 'fourth'
  listener()
  assert.equal(frames.size, 1, 'a new session cancels the previous frame')
  listeners.get('pointerdown')()
  assert.equal(frames.size, 0)
  assert.equal(attrs.size, 0)
  attrs.add('data-dragging')
  current = 'dragging'
  listener()
  assert.equal(frames.size, 0)
  assert.ok(!attrs.has('data-dswb-opening'))
  attrs.delete('data-dragging')
  current = 'fifth'
  listener()
  stop()
  assert.equal(listener, null)
  assert.equal(frames.size, 0)
  assert.equal(listeners.size, 0)
  assert.equal(attrs.size, 0)
})

test('a message restores a collapsed split before opening the tab, without reselecting its parent', () => {
  let expanded = false, opening = false, tab
  const changes = []
  const grid = {
    hasAttribute: () => false,
    setAttribute: key => { opening = key === 'data-dswb-opening' },
    removeAttribute: () => { opening = false },
  }
  const view = {
    document: { querySelector: () => ({ parentElement: grid }) },
    addEventListener() {}, removeEventListener() {},
    requestAnimationFrame: () => 1, cancelAnimationFrame() {},
  }
  const mounted = { getSnapshot: () => 'p', subscribe: () => () => {} }
  const row = { origin: 'side', parentId: 'p' }
  const services = {
    sessions: { list: { getSnapshot: () => ({ byId: { p: {}, a: row, b: row } }) } },
    sidebarRightTabs: { get: () => true },
    uiWorkspace: { openSession: () => assert.fail('the parent must stay mounted') },
    sidebarRight: {
      mounted, isExpanded: () => expanded, active: () => tab,
      openResourceIn(_, contentId, { kind }) {
        changes.push(opening)
        expanded = true
        tab = { kind, contentId }
      },
    },
  }
  const ctx = { get: key => services[key] }
  const open = id => openSidechat(ctx, id, null, { reuseMounted: true })
  const stop = followSessionLayout(mounted, view)
  assert.equal(open('a'), true)
  stop()
  assert.equal(opening, false)
  const unwatch = followSessionLayout(mounted, view)
  assert.equal(open('b'), true)
  unwatch()
  expanded = false
  assert.equal(open('a'), true)
  assert.deepEqual(changes, [true, false, false])
})
