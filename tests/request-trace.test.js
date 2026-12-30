import test from 'node:test'
import assert from 'node:assert/strict'
import {
  RequestTraceTracker,
  TRACE_MODES,
  TRACE_MODE_STORAGE_KEY,
  TRACE_PHASE,
  compactToolName,
  formatPhaseDuration,
  normalizeTraceMode,
} from '../src/request-trace/model.js'
import { createFakeDomEnv, createMockDshClientCtx, createReactHarness } from './helpers/dsh-ui-harness.mjs'

const react = createReactHarness()
react.installGlobals()

const requestTraceClient = await import('../src/request-trace/client.jsx')

function ev(seq, time, type, data = {}, extra = {}) {
  return { type: type === 'assistant/live-chunk' ? 'transient' : 'event', event: { seq, time, type, data, ...extra } }
}

test('compactToolName and formatPhaseDuration format edge cases cleanly', () => {
  assert.equal(compactToolName('read'), 'read')
  assert.equal(compactToolName('mcp__github__list_pull_requests'), 'list_pull_requests')
  assert.equal(compactToolName('server/sub/very_long_tool_identifier_name_here'), 'very_long_tool_iden…')
  assert.equal(compactToolName(''), 'tool')

  assert.equal(formatPhaseDuration(0), '0.0s')
  assert.equal(formatPhaseDuration(1450), '1.4s')
  assert.equal(formatPhaseDuration(9940), '9.9s')
  assert.equal(formatPhaseDuration(12400), '12s')
  assert.equal(formatPhaseDuration(75000), '1m15s')
  assert.equal(formatPhaseDuration(3665000), '1h1m')

  assert.equal(normalizeTraceMode(undefined), TRACE_MODES.BAR)
  assert.equal(normalizeTraceMode('invalid'), TRACE_MODES.BAR)
  assert.equal(normalizeTraceMode('bar'), TRACE_MODES.BAR)
  assert.equal(normalizeTraceMode('inline'), TRACE_MODES.INLINE)
  assert.equal(normalizeTraceMode('off'), TRACE_MODES.OFF)
})

test('RequestTraceTracker tracks full multi-step turn: TTFT, reasoning, tool prep, parallel tools, approval, retry, and streaming', () => {
  const tracker = new RequestTraceTracker()
  // Seed baseline at revision 0 before verifying hot-path appends never touch window.entries
  tracker.acceptWindow({ revision: 0, hasMore: false, change: { kind: 'replace', entries: [] }, entries: [] })
  let rev = 1
  const push = (entry) => tracker.acceptWindow({
    revision: rev++,
    hasMore: false,
    change: { kind: 'append', entries: [entry] },
    get entries() { throw new Error('Hot-path append must NOT materialize window.entries!') },
  })

  // Turn start -> preparing
  assert.equal(push(ev(1, 1000, 'turn/start', { turn: 1 })), true)
  let view = tracker.buildView(1200)
  assert.equal(view.phase, TRACE_PHASE.PREPARING)
  assert.equal(view.label, '准备请求中')

  // Compaction before step 1
  assert.equal(push(ev(2, 1200, 'compaction/start', {})), true)
  assert.equal(tracker.buildView(1500).phase, TRACE_PHASE.COMPACTING)
  assert.equal(push(ev(3, 1600, 'compaction/end', {})), true)

  // Step 1 start -> TTFT
  assert.equal(push(ev(4, 2000, 'step/start', { turn: 1, step: 1 })), true)
  view = tracker.buildView(3400)
  assert.equal(view.phase, TRACE_PHASE.TTFT)
  assert.equal(view.label, '等待首字')
  assert.equal(view.phaseElapsedText, '1.4s')

  // Whitespace-only delta does NOT lock TTFT
  assert.equal(push(ev(4.1, 3450, 'assistant/live-chunk', {
    attemptId: 'a1', turn: 1, step: 1, chunk: { type: 'reasoning-delta', index: 0, text: '   ' },
  })), false)
  assert.equal(tracker.buildView(3500).phase, TRACE_PHASE.TTFT)

  // First substantive reasoning chunk locks TTFT at 1500ms and enters REASONING
  assert.equal(push(ev(4.2, 3500, 'assistant/live-chunk', {
    attemptId: 'a1', turn: 1, step: 1, chunk: { type: 'reasoning-delta', index: 0, text: '先检查' },
  })), true)
  view = tracker.buildView(5000)
  assert.equal(view.phase, TRACE_PHASE.REASONING)
  assert.equal(view.label, '深度思考中')
  assert.equal(view.steps[0].ttftMs, 1500)
  assert.equal(view.steps[0].ttftDone, true)

  // Subsequent reasoning deltas stay silent (no React re-render trigger!)
  for (let i = 0; i < 50; i += 1) {
    assert.equal(push(ev(4.2 + (i + 1) * 0.001, 3600 + i * 20, 'assistant/live-chunk', {
      attemptId: 'a1', turn: 1, step: 1, chunk: { type: 'reasoning-delta', index: 0, text: '词' },
    })), false)
  }

  // Tool call argument streaming -> PREPARING_TOOL
  assert.equal(push(ev(4.5, 5500, 'assistant/live-chunk', {
    attemptId: 'a1', turn: 1, step: 1,
    chunk: { type: 'tool-call-delta', index: 1, id: 'c1', name: 'bash', argumentsDelta: '{"cmd":' },
  })), true)
  assert.equal(tracker.buildView(6000).phase, TRACE_PHASE.PREPARING_TOOL)
  assert.equal(tracker.buildView(6000).detail, 'bash')
  // Further argument deltas for the same tool do NOT re-trigger renders
  assert.equal(push(ev(4.6, 5600, 'assistant/live-chunk', {
    attemptId: 'a1', turn: 1, step: 1,
    chunk: { type: 'tool-call-delta', index: 1, id: 'c1', argumentsDelta: '"npm test"}' },
  })), false)

  // Two parallel tool calls dispatched
  assert.equal(push(ev(5, 6500, 'tool/call', { turn: 1, step: 1, callId: 'c1', name: 'read' })), true)
  assert.equal(push(ev(6, 6520, 'tool/call', { turn: 1, step: 1, callId: 'c2', name: 'bash' })), true)
  view = tracker.buildView(7000)
  assert.equal(view.phase, TRACE_PHASE.TOOL_RUNNING)
  assert.equal(view.label, '等待工具返回')
  assert.match(view.detail, /read, bash \(0\/2\)/)

  // Approval requested while tools are running -> WAITING_APPROVAL
  assert.equal(push(ev(7, 7000, 'approval/asked', { id: 'ap1', toolName: 'bash' })), true)
  view = tracker.buildView(9000)
  assert.equal(view.phase, TRACE_PHASE.WAITING_APPROVAL)
  assert.equal(view.label, '等待用户审批')
  assert.equal(view.detail, 'bash')

  // Approval decided -> back to TOOL_RUNNING without double counting approval time into toolMs
  assert.equal(push(ev(8, 9000, 'approval/decided', { id: 'ap1' })), true)
  assert.equal(tracker.buildView(9200).phase, TRACE_PHASE.TOOL_RUNNING)

  // First tool finishes -> 1/2 remaining
  assert.equal(push(ev(9, 9500, 'tool/result', { message: { source: { callId: 'c1' } } })), true)
  view = tracker.buildView(10000)
  assert.equal(view.phase, TRACE_PHASE.TOOL_RUNNING)
  assert.equal(view.detail, 'bash (1/2)')

  // Second tool finishes -> STEP_GAP, then step/end
  assert.equal(push(ev(10, 10500, 'tool/result', { message: { source: { callId: 'c2' } } })), true)
  assert.equal(tracker.buildView(10600).phase, TRACE_PHASE.STEP_GAP)
  assert.equal(push(ev(11, 10600, 'step/end', { turn: 1, step: 1 })), true)
  // Step 1 toolMs = (7000 - 6500) + (10500 - 9000) = 2000ms (excludes 2000ms approval wait!)
  assert.equal(tracker.steps[0].toolMs, 2000)
  assert.equal(tracker.steps[0].approvalMs, 2000)

  // Step 2: retry (HTTP 429) -> retry-started -> TTFT -> GENERATING
  assert.equal(push(ev(12, 11000, 'step/start', { turn: 1, step: 2 })), true)
  assert.equal(push(ev(13, 12000, 'llm/retry', {
    turn: 1, step: 2, retry: 1, maxRetries: 3, delayMs: 4000, failure: { status: 429, code: 'RATE_LIMIT' },
  })), true)
  view = tracker.buildView(13100)
  assert.equal(view.phase, TRACE_PHASE.RETRYING)
  assert.equal(view.label, '等待重试 (1/3)')
  assert.equal(view.countdownSec, 3)
  assert.equal(view.meta.reason, 'HTTP 429')

  // Retry starts -> resets TTFT clock
  assert.equal(push(ev(14, 16000, 'llm/retry-started', { turn: 1, step: 2, retry: 1 })), true)
  view = tracker.buildView(17200)
  assert.equal(view.phase, TRACE_PHASE.TTFT)
  assert.equal(view.phaseElapsedText, '1.2s')

  // Text token arrives -> locks Step 2 TTFT at 1200ms and enters GENERATING
  assert.equal(push(ev(14.1, 17200, 'assistant/live-chunk', {
    attemptId: 'a2', turn: 1, step: 2, chunk: { type: 'text-delta', index: 0, text: '已定位' },
  })), true)
  view = tracker.buildView(19200)
  assert.equal(view.phase, TRACE_PHASE.GENERATING)
  assert.equal(view.label, '生成输出中')
  assert.equal(view.stepCount, 2)
  assert.equal(view.previousSteps.length, 1)
  assert.equal(view.steps[1].ttftMs, 1200)
  assert.equal(view.avgTtftMs, 1350) // avg(1500, 1200)

  // Turn ends -> IDLE, buildView returns null
  assert.equal(push(ev(15, 20000, 'turn/end', { turn: 1, reason: { kind: 'completed' } })), true)
  assert.equal(tracker.buildView(20100, { running: false }), null)
})

test('RequestTraceTracker handles ask_user_question waiting state', () => {
  const tracker = new RequestTraceTracker()
  tracker.applyEvent(ev(1, 1000, 'turn/start', { turn: 1 }).event)
  tracker.applyEvent(ev(2, 1100, 'step/start', { turn: 1, step: 1 }).event)
  tracker.applyEvent(ev(3, 1500, 'tool/call', { turn: 1, step: 1, callId: 'q1', name: 'ask_user_question' }).event)
  const view = tracker.buildView(2500)
  assert.equal(view.phase, TRACE_PHASE.WAITING_USER)
  assert.equal(view.label, '等待用户回复')
})

test('Performance: prepend is O(0), tail rebuild skips 10k old events, and 2k streaming chunks emit 0 extra updates', () => {
  const tracker = new RequestTraceTracker()

  // Simulate 10,000 historical events across 200 completed turns + 1 active turn at the tail
  const bigHistory = []
  let seq = 1
  for (let t = 1; t <= 200; t += 1) {
    const base = t * 1000
    bigHistory.push(ev(seq++, base, 'turn/start', { turn: t }))
    bigHistory.push(ev(seq++, base + 10, 'step/start', { turn: t, step: 1 }))
    for (let k = 0; k < 46; k += 1) {
      bigHistory.push(ev(seq++, base + 20 + k, 'user/message', { text: 'noop' }))
    }
    bigHistory.push(ev(seq++, base + 500, 'step/end', { turn: t, step: 1 }))
    bigHistory.push(ev(seq++, base + 510, 'turn/end', { turn: t, reason: { kind: 'completed' } }))
  }
  const liveBase = 300_000
  bigHistory.push(ev(seq++, liveBase, 'turn/start', { turn: 201 }))
  bigHistory.push(ev(seq++, liveBase + 50, 'step/start', { turn: 201, step: 1 }))

  const t0 = performance.now()
  assert.equal(tracker.acceptWindow({
    revision: 1,
    hasMore: true,
    change: { kind: 'replace', entries: bigHistory },
    entries: bigHistory,
  }), true)
  const rebuildMs = performance.now() - t0
  assert.equal(tracker.turn, 201)
  assert.equal(tracker.steps.length, 1)
  assert.ok(rebuildMs < 30, `Tail rebuild over 10k events should be fast (<30ms), took ${rebuildMs.toFixed(2)}ms`)

  // Prepending older history page must be O(0) and return false without reading entries
  assert.equal(tracker.acceptWindow({
    revision: 2,
    hasMore: true,
    change: { kind: 'prepend', entries: [ev(0, 1, 'user/message', {})] },
    get entries() { throw new Error('prepend must not read entries') },
  }), false)

  // First token flips phase once; next 2,000 streaming deltas produce ZERO updates
  let rev = 3
  assert.equal(tracker.acceptWindow({
    revision: rev++,
    hasMore: true,
    change: {
      kind: 'append',
      entries: [ev(seq + 0.0001, liveBase + 900, 'assistant/live-chunk', {
        attemptId: 'att', turn: 201, step: 1, chunk: { type: 'text-delta', index: 0, text: 'Hello' },
      })],
    },
    get entries() { throw new Error('append must not read entries') },
  }), true)

  const streamStart = performance.now()
  let updates = 0
  for (let i = 1; i <= 2000; i += 1) {
    const changed = tracker.acceptWindow({
      revision: rev++,
      hasMore: true,
      change: {
        kind: 'append',
        entries: [ev(seq + i * 0.0001, liveBase + 900 + i, 'assistant/live-chunk', {
          attemptId: 'att', turn: 201, step: 1, chunk: { type: 'text-delta', index: 0, text: 'x' },
        })],
      },
      get entries() { throw new Error('append must not read entries') },
    })
    if (changed) updates += 1
  }
  const streamMs = performance.now() - streamStart
  assert.equal(updates, 0, 'Steady-state streaming chunks must trigger zero UI state updates')
  assert.ok(streamMs < 40, `2,000 streaming chunks should fold in <40ms, took ${streamMs.toFixed(2)}ms`)
})

test('request-trace client registers dock + settings slots, defaults to Scheme A, persists mode switches, and cleans up', async (t) => {
  const dom = createFakeDomEnv()
  const restore = dom.install()
  const ctx = createMockDshClientCtx()
  const storage = new Map()
  globalThis.localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  }
  t.after(() => {
    ctx.dispose()
    restore()
    delete globalThis.localStorage
  })

  // Reset preference to default
  requestTraceClient.setRequestTraceMode(TRACE_MODES.BAR)
  assert.equal(requestTraceClient.getRequestTraceMode(), TRACE_MODES.BAR)

  requestTraceClient.apply(ctx)

  // Style injected
  const styleEl = document.getElementById('dswb-request-trace-css')
  assert.ok(styleEl, 'request-trace CSS style tag should be mounted')
  assert.match(styleEl.textContent, /data-dswb-rt/)

  // Both conversation.composer.dock and settings.general.group.display.item registered
  const dockEntry = ctx.slots.getAll('conversation.composer.dock').find((e) => e.id === 'dswb-request-trace')
  const settingsEntry = ctx.slots.getAll('settings.general.group.display.item').find((e) => e.id === 'dswb-request-trace-mode')
  assert.ok(dockEntry, 'must register into conversation.composer.dock (covers main + sidechat)')
  assert.ok(settingsEntry, 'must register into settings.general.group.display.item')

  // Mode preference switches cleanly between Scheme A (bar), Scheme B (inline), and off
  const seen = []
  const unsub = requestTraceClient.subscribeRequestTraceMode((m) => seen.push(m))
  requestTraceClient.setRequestTraceMode(TRACE_MODES.INLINE)
  assert.equal(requestTraceClient.getRequestTraceMode(), TRACE_MODES.INLINE)
  assert.equal(storage.get(TRACE_MODE_STORAGE_KEY), TRACE_MODES.INLINE)
  requestTraceClient.setRequestTraceMode(TRACE_MODES.OFF)
  assert.equal(requestTraceClient.getRequestTraceMode(), TRACE_MODES.OFF)
  requestTraceClient.setRequestTraceMode(TRACE_MODES.BAR)
  unsub()
  assert.deepEqual(seen, [TRACE_MODES.INLINE, TRACE_MODES.OFF, TRACE_MODES.BAR])

  // Render settings row and verify 3 radio buttons exist and toggle mode
  const mounted = react.mount(requestTraceClient.RequestTraceSettingsRow, {})
  const collectButtons = (node, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (Array.isArray(node)) { node.forEach((n) => collectButtons(n, out)); return out }
    if (node.type === 'button') out.push(node)
    if (node.props?.children) collectButtons(node.props.children, out)
    return out
  }
  const btns = collectButtons(mounted.tree)
  assert.equal(btns.length, 3)
  assert.equal(btns[0].props['aria-checked'], true) // bar default
  btns[1].props.onClick()
  assert.equal(requestTraceClient.getRequestTraceMode(), TRACE_MODES.INLINE)
  mounted.unmount()

  // Disposal removes style tag
  ctx.dispose()
  assert.equal(document.getElementById('dswb-request-trace-css'), null)
})

test('Dual-pane isolation: main chat and sidechat attach only to their own [data-chat-running] and clean up when idle', () => {
  const dom = createFakeDomEnv()
  const restore = dom.install()
  const ctx = createMockDshClientCtx()
  const storage = new Map()
  globalThis.localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  }

  function makeEventSource(entries) {
    const win = { revision: 1, hasMore: false, change: { kind: 'replace', entries }, entries }
    return {
      getSnapshot: () => win,
      subscribe: () => () => {},
    }
  }

  const mainSource = makeEventSource([
    ev(1, Date.now() - 2000, 'turn/start', { turn: 1 }),
    ev(2, Date.now() - 1800, 'step/start', { turn: 1, step: 1 }),
  ])
  const sideSource = makeEventSource([
    ev(1, Date.now() - 4000, 'turn/start', { turn: 1 }),
    ev(2, Date.now() - 3800, 'step/start', { turn: 1, step: 1 }),
    ev(3, Date.now() - 2500, 'tool/call', { turn: 1, step: 1, callId: 't1', name: 'bash' }),
  ])

  const sources = { 'sess-main': mainSource, 'sess-side': sideSource }
  ctx.sessions = {
    binding: (id) => (sources[id] ? { eventSource: sources[id] } : undefined),
  }

  let mMain = null
  let mSide = null
  try {
    requestTraceClient.setRequestTraceMode(TRACE_MODES.BAR)
    requestTraceClient.apply(ctx)

    // Build two isolated conversation DOM panes (main + embedded sidechat)
    function buildPane(sessionId, variant) {
      const pane = document.createElement('div')
      pane.setAttribute('data-conversation-content', '')
      pane.setAttribute('data-conversation-variant', variant)
      pane.setAttribute('data-conversation-session', sessionId)
      const flow = document.createElement('div')
      flow.setAttribute('data-chat-flow', '')
      const running = document.createElement('div')
      running.setAttribute('data-chat-running', '')
      const content = document.createElement('span')
      const whale = document.createElement('span')
      const text = document.createElement('span')
      text.textContent = '深度求索中，用时 2秒 ···'
      content.appendChild(whale)
      content.appendChild(text)
      running.appendChild(content)
      flow.appendChild(running)
      pane.appendChild(flow)
      document.body.appendChild(pane)
      return { pane, running, content }
    }

    const mainPane = buildPane('sess-main', 'main')
    const sidePane = buildPane('sess-side', 'embedded')

    const dockEntry = ctx.slots.getAll('conversation.composer.dock').find((e) => e.id === 'dswb-request-trace')
    assert.ok(dockEntry)

    const useRunning = (sel) => sel({ running: true })
    const useIdle = (sel) => sel({ running: false })

    mMain = react.mount(requestTraceClient.RequestTraceController, { ctx, sessionId: 'sess-main', useSession: useRunning }, 'main-rt')
    mSide = react.mount(requestTraceClient.RequestTraceController, { ctx, sessionId: 'sess-side', useSession: useRunning }, 'side-rt')

    assert.equal(mainPane.running.getAttribute('data-dswb-rt'), '1')
    assert.equal(sidePane.running.getAttribute('data-dswb-rt'), '1')
    assert.equal(mainPane.running.getAttribute('data-dswb-rt-mode'), 'bar')
    assert.equal(sidePane.running.getAttribute('data-dswb-rt-mode'), 'bar')

    // Verify portals mounted into each pane's own running row without cross-talk
    const mainInline = mainPane.content.querySelector('[data-dswb-rt-inline]')
    const sideInline = sidePane.content.querySelector('[data-dswb-rt-inline]')
    assert.ok(mainInline && sideInline)
    assert.notEqual(mainInline, sideInline)

    // Switch live from Scheme A -> Scheme B: both panes update mode attribute in place
    requestTraceClient.setRequestTraceMode(TRACE_MODES.INLINE)
    assert.equal(mainPane.running.getAttribute('data-dswb-rt-mode'), 'inline')
    assert.equal(sidePane.running.getAttribute('data-dswb-rt-mode'), 'inline')

    // Stopping main session cleans up ONLY main pane; sidechat remains enhanced
    mMain.rerender({ ctx, sessionId: 'sess-main', useSession: useIdle })
    assert.equal(mainPane.running.getAttribute('data-dswb-rt'), null)
    assert.equal(mainPane.content.querySelector('[data-dswb-rt-inline]'), null)
    assert.equal(sidePane.running.getAttribute('data-dswb-rt'), '1')

    mMain.unmount()
    mMain = null
    mSide.unmount()
    mSide = null
    assert.equal(sidePane.running.getAttribute('data-dswb-rt'), null)
  } finally {
    try { mMain?.unmount() } catch { /* ignore */ }
    try { mSide?.unmount() } catch { /* ignore */ }
    ctx.dispose()
    restore()
    delete globalThis.localStorage
  }
})
