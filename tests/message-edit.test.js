import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  EDIT_EVENT_SOURCE,
  collectModifiedFilesAfter,
  computeTreeView,
  isRealUserMessage,
  isSeqHidden,
  planBranchRecord,
  planSwitchRecord,
  rebuildEditTree,
  resolveTurnStartSeq,
} from '../src/message-edit/tree.js'
import { EDIT_API_BASE, applyMessageEdit } from '../src/message-edit/host.js'

function mkEvent(seq, type, data = {}, extra = {}) {
  return { seq, type, time: 1700000000000 + seq * 1000, data, ...extra }
}

function mkUser(seq, text, { id = `u-${seq}`, source = { kind: 'user' }, extraBlocks = [] } = {}) {
  return mkEvent(seq, 'user/message', {
    id,
    source,
    content: [...extraBlocks, { type: 'text', text }],
  }, { surfaceOp: 'append' })
}

function mkAsst(seq, text, { id = `a-${seq}`, turn = 1 } = {}) {
  return mkEvent(seq, 'assistant/message', {
    turn,
    message: { id, role: 'assistant', content: [{ type: 'text', text }] },
  }, { surfaceOp: 'append' })
}

function createMockSession(id, initialEvents = []) {
  const events = [...initialEvents]
  const session = {
    id,
    header: { id, cwd: '/workspace/demo' },
    get seq() { return events.length },
    get events() { return events },
    snapshotEvents() { return events.slice() },
    surface: {
      get nodes() {
        return events.filter((e) => e.surfaceOp === 'append').map((e) => e.seq)
      },
      replaceGeneration: 0,
    },
    deriveEventMessage(ev) {
      if (!ev) return null
      if (ev.type === 'user/message') {
        const text = (ev.data?.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('')
        return { seq: ev.seq, role: 'user', text, content: ev.data?.content }
      }
      if (ev.type === 'assistant/message') {
        const text = (ev.data?.message?.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('')
        return { seq: ev.seq, role: 'assistant', text }
      }
      return null
    },
    deriveMessages() {
      const out = []
      for (const seq of this.surface.nodes) {
        const msg = this.deriveEventMessage(events[seq])
        if (msg) out.push(msg)
      }
      return out
    },
    append(type, data, extra = {}) {
      const ev = mkEvent(events.length, type, data, extra)
      events.push(ev)
      return ev
    },
  }
  return session
}

function createMockHost(session, { running = false } = {}) {
  const routes = new Map()
  const listeners = new Map()
  const disposers = []
  const followups = []
  let cancelledCount = 0
  let inboxCleared = 0
  let tokenMeterDeleted = 0

  let idleResolve = null
  const agent = {
    id: session.id,
    session,
    status: running ? 'running' : 'idle',
    inbox: {
      clear() { inboxCleared++ },
    },
    cancel(reason, opts) {
      cancelledCount++
      agent.lastCancel = { reason, opts }
      if (agent.status === 'running') {
        // Simulate interrupted turn appending turn/end before becoming idle.
        session.append('turn/end', { turn: 2, reason: { kind: 'interrupted' } })
        agent.status = 'idle'
        if (idleResolve) {
          const fn = idleResolve
          idleResolve = null
          fn()
        }
      }
    },
    whenIdle() {
      if (agent.status !== 'running') return Promise.resolve()
      return new Promise((resolve) => { idleResolve = resolve })
    },
    followup(input) {
      followups.push(input)
      // Simulate immediate user turn admission into session log.
      session.append('turn/start', { turn: 99 })
      session.append('user/message', {
        id: input.id,
        source: input.source,
        content: input.content,
      }, { surfaceOp: 'append' })
    },
  }

  const sessions = new Map([[session.id, session]])
  const agents = new Map([[session.id, agent]])
  const tokenMeter = {
    states: {
      delete() { tokenMeterDeleted++ },
    },
  }

  const ctx = {
    webServer: {
      register(def) {
        routes.set(def.path, def.handler)
        return () => routes.delete(def.path)
      },
    },
    sessions,
    agents,
    get(key) {
      if (key === 'tokenMeter') return tokenMeter
      return undefined
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
    },
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
    },
  }

  const service = applyMessageEdit(ctx)

  async function callRoute(path, { method = 'GET', query = '', body = null } = {}) {
    const handler = routes.get(path)
    assert.ok(handler, `route ${path} should be registered`)
    const req = new EventEmitter()
    req.method = method
    req.url = `${path}${query}`
    let status = 200
    let payload = ''
    const res = {
      writeHead(code) { status = code },
      end(str) { payload = str || '' },
    }
    const p = handler(req, res)
    if (body !== null) {
      req.emit('data', Buffer.from(JSON.stringify(body), 'utf8'))
    }
    req.emit('end')
    await p
    return { status, data: JSON.parse(payload) }
  }

  return {
    ctx,
    agent,
    service,
    callRoute,
    followups,
    get cancelledCount() { return cancelledCount },
    get inboxCleared() { return inboxCleared },
    get tokenMeterDeleted() { return tokenMeterDeleted },
    emitHook(event, payload) {
      for (const fn of listeners.get(event) || []) fn(payload, () => {})
    },
    dispose() {
      for (const d of disposers) d()
    },
  }
}

test('isRealUserMessage distinguishes human messages from plugin injections and relays', () => {
  assert.equal(isRealUserMessage(mkUser(1, 'hello')), true)
  assert.equal(isRealUserMessage(mkUser(2, 'injected', { source: { kind: 'plugin:memory' } })), false)
  assert.equal(isRealUserMessage(mkUser(3, 'relay', { source: { kind: 'agent-message', form: 'relay' } })), false)
  assert.equal(isRealUserMessage(mkAsst(4, 'reply')), false)
})

test('resolveTurnStartSeq aligns to turn/start without crossing previous turn/end', () => {
  const events = [
    mkEvent(0, 'session'),
    mkEvent(1, 'turn/start', { turn: 1 }),
    mkUser(2, 'turn 1'),
    mkAsst(3, 'ans 1', { turn: 1 }),
    mkEvent(4, 'turn/end', { turn: 1 }),
    mkEvent(5, 'turn/start', { turn: 2 }),
    mkUser(6, 'turn 2'),
  ]
  assert.equal(resolveTurnStartSeq(events, 6), 5)
  assert.equal(resolveTurnStartSeq(events, 2), 1)
})

test('in-session version tree supports multi-version edits, switching back, continuing chat, and nested edits', () => {
  // Turn 1 (seq 1..4), Turn 2 (seq 5..8)
  const events = [
    mkEvent(0, 'session'),
    mkEvent(1, 'turn/start', { turn: 1 }),
    mkUser(2, 'T1 user'),
    mkAsst(3, 'T1 asst', { turn: 1 }),
    mkEvent(4, 'turn/end', { turn: 1 }),
    mkEvent(5, 'turn/start', { turn: 2 }),
    mkUser(6, 'T2 v1'),
    mkAsst(7, 'T2 v1 reply', { turn: 2 }),
    mkEvent(8, 'turn/end', { turn: 2 }),
  ]

  // Edit Turn 2 -> v2
  let tree = rebuildEditTree(events)
  const b1 = planBranchRecord(events, tree, 6, 'T2 v2', events.length)
  events.push(mkEvent(events.length, 'hook/invoked', b1)) // seq 9
  events.push(mkEvent(events.length, 'turn/start', { turn: 3 })) // seq 10
  events.push(mkUser(events.length, 'T2 v2')) // seq 11
  events.push(mkAsst(events.length, 'T2 v2 reply', { turn: 3 })) // seq 12
  events.push(mkEvent(events.length, 'turn/end', { turn: 3 })) // seq 13

  tree = rebuildEditTree(events)
  let view = computeTreeView(tree)
  assert.deepEqual(view.hiddenRanges, [{ start: 5, end: 8 }])
  assert.equal(view.switchers.length, 1)
  assert.equal(view.switchers[0].activeIndex, 1)
  assert.equal(view.switchers[0].total, 2)
  assert.equal(view.switchers[0].userMsgSeq, 11)

  const bpId = view.switchers[0].branchPointId
  const v0Id = view.switchers[0].versions[0].id
  const v1Id = view.switchers[0].versions[1].id

  // Edit Turn 2 again -> v3 (3 versions total!)
  const b2 = planBranchRecord(events, tree, 11, 'T2 v3', events.length)
  events.push(mkEvent(events.length, 'hook/invoked', b2)) // seq 14
  events.push(mkEvent(events.length, 'turn/start', { turn: 4 })) // seq 15
  events.push(mkUser(events.length, 'T2 v3')) // seq 16
  events.push(mkAsst(events.length, 'T2 v3 reply', { turn: 4 })) // seq 17
  events.push(mkEvent(events.length, 'turn/end', { turn: 4 })) // seq 18

  tree = rebuildEditTree(events)
  view = computeTreeView(tree)
  assert.equal(view.switchers[0].total, 3)
  assert.equal(view.switchers[0].activeIndex, 2)
  assert.equal(isSeqHidden(6, view.hiddenRanges), true)
  assert.equal(isSeqHidden(11, view.hiddenRanges), true)
  assert.equal(isSeqHidden(16, view.hiddenRanges), false)

  // Switch back to v0, then continue chatting Turn 3 on v0!
  const sw1 = planSwitchRecord(tree, bpId, v0Id, events.length)
  events.push(mkEvent(events.length, 'hook/invoked', sw1)) // seq 19
  events.push(mkEvent(events.length, 'turn/start', { turn: 5 })) // seq 20
  events.push(mkUser(events.length, 'T3 on v0')) // seq 21
  events.push(mkAsst(events.length, 'T3 on v0 reply', { turn: 5 })) // seq 22
  events.push(mkEvent(events.length, 'turn/end', { turn: 5 })) // seq 23

  tree = rebuildEditTree(events)
  view = computeTreeView(tree)
  assert.equal(view.switchers[0].activeIndex, 0)
  assert.equal(isSeqHidden(6, view.hiddenRanges), false)
  assert.equal(isSeqHidden(21, view.hiddenRanges), false)
  assert.equal(isSeqHidden(11, view.hiddenRanges), true)
  assert.equal(isSeqHidden(16, view.hiddenRanges), true)

  // Switch to v1 -> both disjoint segments of v0 (5..8 AND 20..23) are hidden!
  const sw2 = planSwitchRecord(tree, bpId, v1Id, events.length)
  events.push(mkEvent(events.length, 'hook/invoked', sw2)) // seq 24
  tree = rebuildEditTree(events)
  view = computeTreeView(tree)
  assert.equal(view.switchers[0].activeIndex, 1)
  assert.equal(isSeqHidden(6, view.hiddenRanges), true)
  assert.equal(isSeqHidden(21, view.hiddenRanges), true)
  assert.equal(isSeqHidden(11, view.hiddenRanges), false)
  assert.equal(isSeqHidden(16, view.hiddenRanges), true)
})

test('collectModifiedFilesAfter reports workspace/changes and edit/write tool calls on visible events only', () => {
  const events = [
    mkUser(1, 'prompt'),
    mkEvent(2, 'tool/call', { name: 'edit', arguments: JSON.stringify({ file_path: 'src/a.js' }) }),
    mkEvent(3, 'workspace/changes', { files: [{ path: 'src/b.js' }, { path: 'src/a.js' }] }),
    mkEvent(4, 'tool/call', { name: 'write', arguments: { file_path: 'src/hidden.js' } }),
  ]
  const files = collectModifiedFilesAfter(events, 1, [{ start: 4, end: 4 }])
  assert.deepEqual(files, ['src/a.js', 'src/b.js'])
})

test('an unfinished cancellation cannot admit a new version or leave a late assistant message in its context', async t => {
  const session = createMockSession('interrupted', [
    mkEvent(0, 'turn/start', { turn: 1 }), mkUser(1, 'A'), mkAsst(2, 'Answer A'),
    mkEvent(3, 'turn/end', { turn: 1 }),
    mkEvent(4, 'turn/start', { turn: 2 }), mkUser(5, 'B'), mkAsst(6, 'B.5', { turn: 2 }),
  ])
  const host = createMockHost(session, { running: true })
  t.after(() => host.dispose())
  host.agent.cancel = () => {}
  host.agent.whenIdle = async () => {}
  const submit = () => host.callRoute(`${EDIT_API_BASE}/submit`, {
    method: 'POST', body: { sessionId: session.id, seq: 5, text: 'C' },
  })
  assert.equal((await submit()).status, 409)
  assert.equal(session.seq, 7)
  assert.equal(host.followups.length, 0)
  host.agent.whenIdle = async () => {
    session.append('assistant/message', mkAsst(7, 'late', { turn: 2 }).data, { surfaceOp: 'append' })
    session.append('turn/end', { turn: 2, reason: { kind: 'cancelled' } })
    host.agent.status = 'idle'
  }
  const result = await submit()
  assert.equal(result.status, 200)
  assert.deepEqual(result.data.hiddenTurns, [2])
  assert.deepEqual(session.deriveMessages().map(m => m.text), ['A', 'Answer A', 'C'])
  host.agent.status = 'running'
  host.agent.cancel = () => assert.fail('a stale edit must not cancel the new turn')
  assert.equal((await submit()).status, 409)
  assert.equal(host.followups.length, 1)
})

test('host routes: submit interrupts running turn, preserves attachments, patches deriveMessages, and switches versions without forking', async () => {
  const imgBlock = { type: 'image', attachment: { attachmentId: 'att-1', name: 'shot.png', mediaType: 'image/png' } }
  const imgBlock2 = { type: 'image', attachment: { attachmentId: 'att-2', name: 'drop.png', mediaType: 'image/png' } }
  const session = createMockSession('sess-1', [
    mkEvent(0, 'session'),
    mkEvent(1, 'turn/start', { turn: 1 }),
    mkUser(2, 'first prompt'),
    mkAsst(3, 'first reply', { turn: 1 }),
    mkEvent(4, 'turn/end', { turn: 1 }),
    mkEvent(5, 'turn/start', { turn: 2 }),
    mkUser(6, 'second prompt', { extraBlocks: [imgBlock, imgBlock2] }),
    mkEvent(7, 'tool/call', { name: 'edit', arguments: JSON.stringify({ file_path: 'src/app.js' }) }),
    mkAsst(8, 'streaming partial reply...', { turn: 2 }),
  ])

  const original = session.deriveMessages
  const host = createMockHost(session, { running: true })

  // 1) Inspect target message
  const inspectRes = await host.callRoute(`${EDIT_API_BASE}/inspect`, {
    method: 'POST',
    body: { sessionId: 'sess-1', seq: 6 },
  })
  assert.equal(inspectRes.status, 200)
  assert.equal(inspectRes.data.text, 'second prompt')
  assert.equal(inspectRes.data.running, true)
  assert.deepEqual(inspectRes.data.modifiedFiles, ['src/app.js'])
  assert.equal(inspectRes.data.attachments.length, 2)

  // 2) Submit edited message while running -> must interrupt first, keep only att-1, and stay in SAME session
  const submitRes = await host.callRoute(`${EDIT_API_BASE}/submit`, {
    method: 'POST',
    body: {
      sessionId: 'sess-1',
      seq: 6,
      text: 'second prompt EDITED',
      keepAttachmentIds: ['att-1'],
    },
  })
  assert.equal(submitRes.status, 200)
  assert.equal(submitRes.data.interrupted, true)
  assert.deepEqual(submitRes.data.hiddenTurns, [2])
  assert.equal(host.cancelledCount, 1)
  assert.equal(host.inboxCleared, 1)
  assert.equal(host.followups.length, 1)
  assert.deepEqual(host.followups[0].content, [imgBlock, { type: 'text', text: 'second prompt EDITED' }])
  assert.equal(host.ctx.sessions.size, 1, 'must NOT create any new session')

  // Verify deriveMessages hides old Turn 2 (including interrupted partial reply) and shows edited Turn 2
  const activeMsgs = session.deriveMessages()
  assert.deepEqual(
    activeMsgs.map((m) => m.text),
    ['first prompt', 'first reply', 'second prompt EDITED'],
  )

  // 3) Query /state -> switcher binds new user message and shows 2 / 2
  const stateRes = await host.callRoute(`${EDIT_API_BASE}/state`, {
    method: 'GET',
    query: '?sessionId=sess-1',
  })
  assert.equal(stateRes.status, 200)
  assert.equal(stateRes.data.switchers.length, 1)
  assert.equal(stateRes.data.switchers[0].activeIndex, 1)
  assert.equal(stateRes.data.switchers[0].total, 2)
  const bpId = stateRes.data.switchers[0].branchPointId
  const v0Id = stateRes.data.switchers[0].versions[0].id

  // 4) Switch back to v0 -> deriveMessages immediately restores v0 and hides edited v1
  const swRes = await host.callRoute(`${EDIT_API_BASE}/switch`, {
    method: 'POST',
    body: { sessionId: 'sess-1', branchPointId: bpId, targetVersionId: v0Id },
  })
  assert.equal(swRes.status, 200)
  assert.equal(swRes.data.switchers[0].activeIndex, 0)
  assert.deepEqual(
    session.deriveMessages().map((m) => m.text),
    ['first prompt', 'first reply', 'second prompt', 'streaming partial reply...'],
  )
  assert.ok(host.tokenMeterDeleted >= 2)

  // A search preview and an unconfirmed switch must both leave a running response intact.
  host.agent.status = 'running'
  const edits = swRes.data.inactive[0].edits
  const switchBack = extra => host.callRoute(`${EDIT_API_BASE}/switch`, {
    method: 'POST', body: { sessionId: session.id, edits, ...extra },
  })
  const before = session.seq
  assert.equal((await switchBack({ checkOnly: true })).data.running, true)
  assert.equal((await switchBack({})).data.requiresInterrupt, true)
  assert.equal(host.agent.status, 'running')
  assert.equal(session.seq, before)
  const accepted = await switchBack({ allowInterrupt: true })
  assert.equal(accepted.data.switchers[0].activeIndex, 1)
  assert.equal(host.agent.status, 'idle')

  // 5) Plugin dispose cleanly unwinds deriveMessages patch
  host.dispose()
  assert.equal(session.deriveMessages, original)
})

test('editing Turn 1 works in-place without creating a new session', async () => {
  const session = createMockSession('sess-t1', [
    mkEvent(0, 'session'),
    mkEvent(1, 'turn/start', { turn: 1 }),
    mkUser(2, 'hello v1'),
    mkAsst(3, 'hi v1', { turn: 1 }),
    mkEvent(4, 'turn/end', { turn: 1 }),
  ])
  const host = createMockHost(session, { running: false })
  const res = await host.callRoute(`${EDIT_API_BASE}/submit`, {
    method: 'POST',
    body: { sessionId: 'sess-t1', seq: 2, text: 'hello v2' },
  })
  assert.equal(res.status, 200)
  assert.deepEqual(session.deriveMessages().map((m) => m.text), ['hello v2'])
  host.dispose()
})
