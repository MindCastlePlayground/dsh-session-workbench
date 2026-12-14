import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import { preferences } from '../src/compaction/host.js'
import { registerContextTools } from '../src/compaction/context.js'
import { planBranchRecord, planSwitchRecord, rebuildEditTree } from '../src/message-edit/tree.js'

test('fixed excerpts survive reopening and compaction, stay session-local and can be withdrawn', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dswb-pins-'))
  const path = join(dir, 'settings.sqlite')
  let store = preferences(path)
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const target = { session: { header: { id: 'main' } } }
  const msg = { seq: 8, role: 'user', text: '保留 {{变量}}，先不发版。' }
  store.pins.add('main', 1, msg)
  store.pins.add('main', 1, msg)
  store.pins.add('main', 2, { seq: 14, role: 'assistant', text: '测试方案' })
  store.close()
  store = preferences(path)
  assert.equal(store.pins.list('main').length, 2)
  assert.match(store.pins.render(target), /保留 {{变量}}，先不发版。/)
  assert.equal(store.pins.render({ session: { header: { id: 'fork' } } }), '')
  assert.equal(store.pins.render({ session: { header: { id: 'main', origin: 'subagent' } } }), '')
  assert.equal(store.pins.render({}), '')
  assert.throws(() => store.pins.add('main', 3, { ...msg, seq: 15, text: 'a'.repeat(8000) }), /8000/)
  assert.throws(() => store.pins.add('main', 3, { ...msg, seq: 15, role: 'tool' }), /正文/)
  store.pins.remove('main', 8)
  assert.doesNotMatch(store.pins.render(target), /先不发版/)
  assert.match(store.pins.render(target), /测试方案/)
  store.pins.clear('main')
  assert.equal(store.pins.render(target), '')
})

test('multiple sessions share one prompt provider and only accept visible messages from their own snapshot', async t => {
  const store = preferences(':memory:')
  t.after(() => store.close())
  const prompts = []
  const events = [
    { seq: 0, time: 0, type: 'turn/start', data: { turn: 1 } },
    ...['user', 'runtime-context'].map((kind, i) => ({
      seq: i + 1, time: 1, type: 'user/message', surfaceOp: 'append',
      data: { source: { kind }, content: [{ type: 'text', text: kind + ' text' }] },
    })),
    { seq: 3, time: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const get = id => ({ header: { id, origin: id === 'child' ? 'subagent' : 'main' }, snapshotEvents: () => events })
  let endpoint, purge
  const ctx = {
    sessions: { get },
    effect: effect => effect(),
    on(name, fn) { if (name === 'dswb/session-purged') purge = fn },
    webServer: { register(route) { endpoint = route.handler } },
    inject(_, apply) {
      apply({ effect: ctx.effect, systemPrompt: { context: provider => prompts.push(provider) } })
    },
  }
  registerContextTools(ctx, store.pins)
  async function send(sessionId, action, seq) {
    const req = Readable.from([JSON.stringify({ sessionId, action, seq, text: 'external text' })])
    req.method = 'POST'
    req.headers = { 'content-type': 'application/json' }
    const res = { writeHead(status) { this.status = status }, end(body) { this.body = JSON.parse(body) } }
    await endpoint(req, res)
    return res
  }
  assert.equal((await send('first', 'pin', 1)).status, 200)
  assert.equal((await send('first', 'pin', 2)).status, 409)
  assert.equal((await send('second', 'list')).body.pins.length, 0)
  assert.equal((await send('child', 'pin', 1)).status, 404)
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].interpolate, false)
  const render = id => prompts[0].text({ session: get(id) })
  assert.match(render('first'), /user text/)
  assert.doesNotMatch(render('first'), /external text|runtime-context/)
  assert.equal(render('second'), '')
  const edit = planBranchRecord(events, rebuildEditTree(events), 1, 'replacement', events.length)
  events.push({ seq: events.length, time: events.length, type: 'hook/invoked', data: edit })
  assert.equal(render('first'), '')
  const hidden = (await send('first', 'list')).body
  assert.deepEqual(hidden.pins, [])
  assert.equal(hidden.inactiveChars, 'user text'.length)
  assert.equal((await send('first', 'pin', 1)).status, 409)
  const back = planSwitchRecord(rebuildEditTree(events), edit.branchPointId, edit.existingVersionId, events.length)
  events.push({ seq: events.length, time: events.length, type: 'hook/invoked', data: back })
  assert.match(render('first'), /user text/)
  assert.equal((await send('first', 'pins')).body.pins.length, 1)
  purge('first')
  assert.equal(render('first'), '')
})
