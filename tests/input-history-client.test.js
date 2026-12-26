import test from 'node:test'
import assert from 'node:assert/strict'
import { collectVNodes, createFakeDomEnv, createMockDshClientCtx, createReactHarness } from './helpers/dsh-ui-harness.mjs'
import { INPUT_HISTORY_STORAGE_KEY } from '../src/input-history/store.js'

const react = createReactHarness()
react.installGlobals()

async function setup(t, legacy = false) {
  const dom = createFakeDomEnv()
  const restore = dom.install()
  const savedStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const data = new Map()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) },
  })
  const ctx = createMockDshClientCtx()
  const listeners = new Set()
  t.after(() => {
    ctx.dispose()
    restore()
    if (savedStorage) Object.defineProperty(globalThis, 'localStorage', savedStorage)
    else delete globalThis.localStorage
    assert.equal(listeners.size, 0)
    assert.equal(dom.document.listenerCount('click'), 0)
  })
  let current = 'a'
  const subscribe = fn => {
    listeners.add(fn)
    return () => listeners.delete(fn)
  }
  if (!legacy) ctx.uiWorkspace.selection = { getSnapshot: () => ({ sessionId: current }), subscribe }
  ctx.sessions = { list: { getSnapshot: () => legacy ? { current } : { ids: ['a', 'b'] }, subscribe } }
  ctx.get = key => ctx[key]
  const client = await import(`../src/input-history/client.jsx?${t.name}`)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  client.apply(ctx)
  const editor = dom.document.createElement('div')
  editor.setAttribute('data-composer-input', '')
  editor.isConnected = true
  dom.document.body.appendChild(editor)
  const sendEvent = (type, props) => dom.document.dispatchEvent({ type, target: editor, ...props })
  return {
    ctx, dom, editor, sendEvent,
    input(text) { editor.innerText = text; sendEvent('input') },
    select(sid) { current = sid; for (const fn of listeners) fn() },
    history: sid => client.getSessionInputHistory(sid),
    draft: sid => client.getActiveDraftMap().get(sid),
    stored: sid => JSON.parse(data.get(INPUT_HISTORY_STORAGE_KEY) || '{}').sessions?.[sid],
  }
}

test('workspace selection routes composer history even when the session catalog has no current field', async t => {
  const { input, select, stored, sendEvent, history } = await setup(t)
  input('first')
  input('first complete')
  select('b')
  assert.equal(stored('a').entries.at(-1).text, 'first complete')
  input('second')
  sendEvent('focusout')
  assert.deepEqual(stored('b').entries.map(e => e.text), ['second'])
  select(undefined)
  input('no selected session')
  t.mock.timers.tick(1500)
  assert.equal(history('b').currentText, 'second')
})

test('draft time follows the latest input through debounce, blur and clear', async t => {
  const { input, sendEvent, draft, stored } = await setup(t)
  const start = Date.now()
  const clock = t.mock.method(Date, 'now', () => start)
  input('one')
  assert.equal(draft('a').editing, true)
  clock.mock.mockImplementation(() => start + 300)
  input('one two')
  clock.mock.mockImplementation(() => start + 1800)
  t.mock.timers.tick(1500)
  assert.equal(draft('a').lastInputAt, start + 300)
  assert.equal(draft('a').text, 'one two')
  sendEvent('focusout')
  t.mock.timers.tick(200)
  assert.equal(!!draft('a').editing, false)
  assert.equal(stored('a').lastInputAt, start + 300)
  input('')
  assert.equal(draft('a'), undefined)
  assert.equal(stored('a').lastInputAt, 0)
})

test('Desktop insertions handled in beforeinput update the focused draft without a second keystroke', async t => {
  const { dom, editor, sendEvent, draft } = await setup(t)
  dom.document.activeElement = editor
  sendEvent('beforeinput', { inputType: 'insertText' })
  editor.innerText = '整理发布记录'
  t.mock.timers.tick(1)
  assert.equal(draft('a').editing, true)
  assert.equal(draft('a').text, '整理发布记录')
  sendEvent('focusout')
  assert.equal(!!draft('a').editing, false)
})

test('Enter preserves the entire pending draft before DSH clears the editor', async t => {
  const { input, editor, sendEvent, stored, history } = await setup(t)
  input('part')
  input('complete message')
  sendEvent('keydown', { key: 'Enter', isComposing: true })
  assert.equal(stored('a'), undefined)
  sendEvent('keydown', { key: 'Enter' })
  assert.equal(stored('a').entries.at(-1).text, 'complete message')
  editor.innerText = ''
  t.mock.timers.tick(1500)
  assert.equal(history('a').hasDraft, false)
  assert.deepEqual(stored('a').entries.map(e => e.text), ['part', 'complete message', ''])
})

test('repeated restores update the session editor and ignore blur from a previous session', async t => {
  const { ctx, editor, input, select, sendEvent, history } = await setup(t)
  const card = document.createElement('div')
  card.setAttribute('data-composer-card', '')
  document.body.appendChild(card)
  card.appendChild(editor)
  const button = document.createElement('button')
  card.appendChild(button)
  input('start')
  input('full message')
  sendEvent('focusout')

  const [entry] = ctx.slots.getAll('conversation.input.left')
  const view = react.mount(entry.component, { sessionId: 'a' })
  t.after(() => view.unmount())
  const toggle = collectVNodes(view.tree, n => n.props?.['data-dswb-input-history-btn'])[0]
  toggle.props.ref.current = button
  const writes = []
  view.rerender({ sessionId: 'a', inputActions: { setDraft: text => writes.push(text) } })
  for (const text of ['start', 'full message']) {
    toggle.props.onClick()
    const item = collectVNodes(view.tree, n => n.props?.className?.startsWith('dswb-ih-item ')
      || n.props?.className === 'dswb-ih-item').find(n => n.props.children[0].props.children === text)
    item.props.onClick()
  }
  assert.deepEqual(writes, ['start', 'full message'])
  select('b')
  sendEvent('focusout')
  assert.equal(history('b').entries.length, 0)
})

test('queue recall only removes a plain text message after a successful same-session insertion', async t => {
  const { ctx, dom, editor, history, select } = await setup(t)
  const append = (parent, tag, attr, value = '') => {
    const el = document.createElement(tag)
    if (attr) el.setAttribute(attr, value)
    return parent.appendChild(el)
  }
  const conversation = append(document.body, 'div', 'data-conversation-session', 'a')
  const card = append(conversation, 'div', 'data-composer-card')
  card.appendChild(editor)
  editor.innerText = 'existing'
  const labels = { 'queue.edit': 'Editar mensaje en cola', 'queue.remove': 'Eliminar mensaje en cola' }
  const queue = [{ id: 'one', content: [{ type: 'text', text: 'line 1\nline 2' }] }]
  const calls = []
  let accept = false
  const inputActions = {
    captureInsertion: () => ({ draftRev: 8, start: 4, end: 4 }),
    insertText(text, span) { calls.push([text, span]); return accept },
  }
  const [entry] = ctx.slots.getAll('conversation.input.left')
  const view = react.mount(entry.component, { sessionId: 'a' })
  t.after(() => view.unmount())
  const toggle = collectVNodes(view.tree, n => n.props?.['data-dswb-input-history-btn'])[0]
  toggle.props.ref.current = append(card, 'button')
  view.rerender({ sessionId: 'a', inputActions, t: key => labels[key], useInput: fn => fn({ queue }) })
  const dock = append(conversation, 'div', 'data-queue-dock')
  const li = append(append(dock, 'ul'), 'li')
  const actions = append(li, 'div')
  const edit = append(actions, 'button', 'aria-label', labels['queue.edit'])
  const remove = append(actions, 'button', 'aria-label', labels['queue.remove'])
  const steer = append(actions, 'button', 'aria-label', 'Enviar ahora')
  remove.click = () => calls.push('remove')
  steer.click = () => calls.push('steer')
  dom.observers.forEach(observer => observer.trigger())
  const recall = li.querySelector('[data-dswb-queue-recall]')
  assert.ok(recall)
  const click = () => recall.listeners.get('click').forEach(fn => fn({ stopPropagation() {}, preventDefault() {} }))
  edit.disabled = true
  click()
  edit.disabled = false
  queue[0].content.push({ type: 'file' })
  click()
  queue[0].content.pop()
  editor.remove()
  click()
  card.appendChild(editor)
  select('b')
  click()
  select('a')
  assert.deepEqual(calls, [])
  click()
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], ['line 1\nline 2\n', { draftRev: 8, start: 0, end: 0 }])
  accept = true
  click()
  assert.deepEqual(calls.slice(1), [calls[0], 'remove'])
  assert.equal(history('a').currentText, 'line 1\nline 2\nexisting')
})

test('legacy session list still tracks drafts and ignores a late send check after switching sessions', async t => {
  const { input, sendEvent, select, history } = await setup(t, true)
  input('original')
  sendEvent('keydown', { key: 'Enter' })
  select('b')
  input('other session')
  t.mock.timers.tick(1500)
  assert.equal(history('a').currentText, 'original')
  assert.equal(history('b').currentText, 'other session')
})
