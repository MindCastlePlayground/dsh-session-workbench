import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { collectModifiedFilesAfter } from '../src/message-edit/tree.js'
import { EDIT_API_BASE, applyMessageEdit } from '../src/message-edit/host.js'
import { historyPage } from '../src/coordination/history.js'

test('collectModifiedFilesAfter recognizes acp_bridge_display file edits by kind or description', () => {
  const events = [
    { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } },
    {
      seq: 2,
      type: 'tool/call',
      data: {
        name: 'acp_bridge_display',
        arguments: JSON.stringify({
          description: 'Apply change',
          kind: 'edit',
          input: { file_path: 'src/acp-edited.js' },
        }),
      },
    },
    {
      seq: 3,
      type: 'tool/call',
      data: {
        name: 'acp_bridge_display',
        arguments: JSON.stringify({
          description: 'Read file',
          kind: 'read',
          input: { file_path: 'src/read-only.js' },
        }),
      },
    },
    {
      seq: 4,
      type: 'tool/call',
      data: {
        name: 'acp_bridge_display',
        arguments: JSON.stringify({
          description: 'write_file',
          input: { path: 'src/acp-written.js' },
        }),
      },
    },
  ]
  const files = collectModifiedFilesAfter(events, 1, [])
  assert.deepEqual(files, ['src/acp-edited.js', 'src/acp-written.js'])
})

test('coordination historyPage includes dsh-acp-bridge inter-session messages', () => {
  const events = [
    {
      seq: 1,
      type: 'user/message',
      data: {
        source: { kind: 'dsh-acp-bridge', form: 'notice', senderSessionId: 'acp-parent-1' },
        content: [{ type: 'text', text: '[Message from DSH session acp-parent-1]\nPlease review' }],
      },
    },
  ]
  const page = historyPage(events, 0, Infinity, 10)
  assert.equal(page.messages.length, 1)
  assert.equal(page.messages[0].role, 'user')
  assert.equal(page.messages[0].sender_session_id, 'acp-parent-1')
})

test('message-edit host emits dswb:message-edit/context-changed on submit and switch for ACP docking', async () => {
  const events = [
    { seq: 0, type: 'session', data: {} },
    { seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, type: 'user/message', surfaceOp: 'append', data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: 'v1' }] } },
    { seq: 3, type: 'assistant/message', surfaceOp: 'append', data: { turn: 1, message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'r1' }] } } },
    { seq: 4, type: 'turn/end', data: { turn: 1 } },
  ]
  const session = {
    id: 'acp-s1',
    get seq() { return events.length },
    snapshotEvents: () => events.slice(),
    surface: { get nodes() { return events.filter(e => e.surfaceOp === 'append').map(e => e.seq) }, replaceGeneration: 0 },
    deriveEventMessage: () => null,
    deriveMessages: () => [],
    append(type, data, extra = {}) {
      const ev = { seq: events.length, type, data, ...extra }
      events.push(ev)
      return ev
    },
  }
  const agent = {
    id: 'acp-s1',
    session,
    status: 'idle',
    followup(input) {
      session.append('turn/start', { turn: 2 })
      session.append('user/message', { id: input.id, source: input.source, content: input.content }, { surfaceOp: 'append' })
    },
  }
  const routes = new Map()
  const emitted = []
  const ctx = {
    webServer: { register: (d) => { routes.set(d.path, d.handler); return () => {} } },
    sessions: new Map([['acp-s1', session]]),
    agents: new Map([['acp-s1', agent]]),
    on() {},
    effect(fn) { fn() },
    emit(ev, payload) { emitted.push({ ev, payload }) },
  }
  applyMessageEdit(ctx)

  async function post(path, body) {
    const req = new EventEmitter()
    req.method = 'POST'
    req.url = path
    let out = ''
    const res = { writeHead() {}, end(s) { out = s } }
    const p = routes.get(path)(req, res)
    req.emit('data', Buffer.from(JSON.stringify(body), 'utf8'))
    req.emit('end')
    await p
    return JSON.parse(out)
  }

  const sub = await post(`${EDIT_API_BASE}/submit`, { sessionId: 'acp-s1', seq: 2, text: 'v2' })
  assert.equal(sub.ok, true)
  assert.equal(emitted.length, 1)
  assert.equal(emitted[0].ev, 'dswb:message-edit/context-changed')
  assert.equal(emitted[0].payload.op, 'branch')

  const sw = await post(`${EDIT_API_BASE}/switch`, {
    sessionId: 'acp-s1',
    branchPointId: sub.branchPointId,
    targetVersionId: sub.switchers[0].versions[0].id,
  })
  assert.equal(sw.ok, true)
  assert.equal(emitted.length, 2)
  assert.equal(emitted[1].payload.op, 'switch')
})
