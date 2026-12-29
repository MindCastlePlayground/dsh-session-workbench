import test from 'node:test'
import assert from 'node:assert/strict'
import { followSessionLayout } from '../src/sidechat/session-switch.js'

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
