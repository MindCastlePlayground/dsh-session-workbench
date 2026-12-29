import test from 'node:test'
import assert from 'node:assert/strict'
import {
  FakeElement,
  collectVNodes,
  createFakeDomEnv,
  createMockDshClientCtx,
  createReactHarness,
} from './helpers/dsh-ui-harness.mjs'

const reactHarness = createReactHarness()
reactHarness.installGlobals()

const { installBranchPointsIntegration } = await import('../src/manager/client/branch-points.jsx')

test('an interrupted cold session does not compete with the next history open for branch data', async () => {
  const restore = createFakeDomEnv().install()
  const fetch = globalThis.fetch
  const requested = []
  const ctx = createMockDshClientCtx()
  try {
    globalThis.fetch = async (_, { body }) => {
      requested.push(JSON.parse(body).sessionId)
      return { ok: true, json: async () => ({ points: [] }) }
    }
    installBranchPointsIntegration(ctx, {})
    const seat = ctx.slots.getAll('conversation.session.header.utilities')[0]
    const props = (sessionId, openState) => ({ sessionId, useSession: select => select({ openState }) })
    const mounted = reactHarness.mount(seat.component, props('a', 'cold'))
    mounted.rerender(props('a', 'loading'))
    mounted.rerender(props('b', 'loading'))
    assert.deepEqual(requested, [])
    mounted.rerender(props('b', 'open'))
    mounted.rerender(props('b', 'open'))
    assert.deepEqual(requested, ['b'])
    mounted.unmount()
  } finally {
    ctx.dispose()
    globalThis.fetch = fetch
    restore()
  }
})

test('BranchPointsHeaderSeat ignores right-sidebar rows, mounts late DOM anchors, and cleans up listeners when hidden', async () => {
  const dom = createFakeDomEnv()
  const restoreDom = dom.install()
  const origFetch = globalThis.fetch

  try {
    let pointsPayload = {
      ok: true,
      points: [
        {
          turn: 1,
          messageId: 'msg-1',
          seq: 10,
          children: [{ id: 'fork-child-1', title: 'Child Fork', cwd: '/proj' }],
        },
      ],
      unanchored: [],
    }

    globalThis.fetch = async () => ({
      ok: true,
      json: async () => pointsPayload,
    })

    const ctx = createMockDshClientCtx()
    installBranchPointsIntegration(ctx, {
      getSessionCwd: () => '/proj',
      getAuthoritativeTitle: () => null,
      openSession: () => {},
      notify: () => {},
    })

    const headerSlot = ctx.slots.getAll('conversation.session.header.utilities')[0]
    assert.ok(headerSlot, 'BranchPointsHeaderSeat must register on conversation.session.header.utilities')

    // 1. Place a matching node ONLY inside the right sidebar — must NOT receive inline anchor!
    const rightSidebar = new FakeElement('aside')
    rightSidebar.setAttribute('data-sidebar-right-tab', 'preview')
    const rightRow = new FakeElement('div')
    rightRow.setAttribute('data-chat-node-key', 'msg-1')
    rightSidebar.appendChild(rightRow)
    dom.document.body.appendChild(rightSidebar)

    const chatState = {
      order: ['msg-1'],
      nodes: { 'msg-1': { key: 'msg-1', kind: 'assistant', messageId: 'msg-1', turn: 1 } },
    }
    const useChat = (sel) => sel(chatState)

    // Mount header BEFORE [data-conversation-scroll] exists (tests late container mount)
    const mounted = reactHarness.mount(headerSlot.component, {
      sessionId: 'sess-1',
      useChat,
    })

    // Allow fetchBranchPoints microtasks to settle
    await new Promise((r) => setTimeout(r, 15))
    mounted.rerender({
      sessionId: 'sess-1',
      useChat,
    })

    assert.equal(
      rightRow.querySelector('[data-dsm-branch-anchor]'),
      null,
      'findMainChatRow must never fall back to a node inside [data-sidebar-right-tab]',
    )

    // 2. Now mount the main conversation scroll container late and trigger MutationObserver
    const scrollEl = new FakeElement('div')
    scrollEl.setAttribute('data-conversation-scroll', 'true')
    const mainRow = new FakeElement('div')
    mainRow.setAttribute('data-chat-node-key', 'msg-1')
    scrollEl.appendChild(mainRow)
    dom.document.body.appendChild(scrollEl)

    for (const obs of dom.observers) obs.trigger()
    assert.ok(
      mainRow.querySelector('[data-dsm-branch-anchor]'),
      'inline branch anchor must appear when conversation container mounts after header',
    )

    // 3. Open the header popover, verify listeners attached, then hide seat -> listeners must detach!
    const btns = collectVNodes(mounted.tree, (n) => n.type === 'button' && n.props?.className?.includes('dsm-bp-hdr-btn'))
    assert.equal(btns.length, 1)
    btns[0].props.onClick({ stopPropagation() {} })
    assert.equal(dom.document.listenerCount('keydown'), 1)
    assert.equal(dom.document.listenerCount('mousedown'), 1)

    // Switch to a session with no branch points -> seat hides -> global listeners must be cleaned up!
    pointsPayload = { ok: true, points: [], unanchored: [] }
    mounted.rerender({ sessionId: 'sess-empty', useChat: (sel) => sel({ order: [], nodes: {} }) })
    await new Promise((r) => setTimeout(r, 15))
    mounted.rerender({ sessionId: 'sess-empty', useChat: (sel) => sel({ order: [], nodes: {} }) })
    assert.equal(dom.document.listenerCount('keydown'), 0, 'Escape/keydown listener must not leak when seat hides')
    assert.equal(dom.document.listenerCount('mousedown'), 0, 'mousedown listener must not leak when seat hides')

    mounted.unmount()
    ctx.dispose()
  } finally {
    globalThis.fetch = origFetch
    restoreDom()
  }
})

test('AssistantActionsBranchSeat ref-counts duplicate turn slots and cleans up listeners on hide', async () => {
  const dom = createFakeDomEnv()
  const restoreDom = dom.install()
  const origFetch = globalThis.fetch

  try {
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({
        ok: true,
        points: [
          {
            turn: 2,
            messageId: null,
            seq: 20,
            children: [{ id: 'fork-a', title: 'Fork A', cwd: '/proj' }],
          },
        ],
        unanchored: [],
      }),
    })

    const ctx = createMockDshClientCtx()
    installBranchPointsIntegration(ctx, {
      getSessionCwd: () => '/proj',
      getAuthoritativeTitle: () => null,
      openSession: () => {},
      notify: () => {},
    })

    const headerSlot = ctx.slots.getAll('conversation.session.header.utilities')[0]
    const actionSlot = ctx.slots.getAll('conversation.chat.assistant-actions')[0]
    assert.ok(actionSlot, 'AssistantActionsBranchSeat must register on conversation.chat.assistant-actions')

    const scrollEl = new FakeElement('div')
    scrollEl.setAttribute('data-conversation-scroll', 'true')
    const mainRow = new FakeElement('div')
    mainRow.setAttribute('data-chat-node-key', 'turn-2-node')
    scrollEl.appendChild(mainRow)
    dom.document.body.appendChild(scrollEl)

    const useChat2 = (sel) => sel({
      order: ['turn-2-node'],
      nodes: { 'turn-2-node': { key: 'turn-2-node', kind: 'assistant', turn: 2 } },
    })
    const header = reactHarness.mount(headerSlot.component, {
      sessionId: 'sess-2',
      useChat: useChat2,
    }, 'hdr-2')
    await new Promise((r) => setTimeout(r, 15))

    // Mount TWO duplicate assistant action seats matching the same turn-2 branch point
    const seatA = reactHarness.mount(actionSlot.component, { sessionId: 'sess-2', turn: 2 }, 'seat-a')
    const seatB = reactHarness.mount(actionSlot.component, { sessionId: 'sess-2', turn: 2 }, 'seat-b')
    header.rerender({ sessionId: 'sess-2', useChat: useChat2 })

    // While both seats are mounted, slot owns the point -> no duplicate DOM anchor
    assert.equal(mainRow.querySelector('[data-dsm-branch-anchor]'), null)

    // Unmount seatA — seatB is STILL mounted, so slotKeys ref-count stays 1 -> STILL no duplicate DOM anchor!
    seatA.unmount()
    header.rerender({ sessionId: 'sess-2', useChat: useChat2 })
    assert.equal(
      mainRow.querySelector('[data-dsm-branch-anchor]'),
      null,
      'unmounting one duplicate slot must not drop slotKeys while another slot still renders the point',
    )

    // Open seatB popover, then switch seatB to non-matching turn -> listeners must clean up!
    const seatBtns = collectVNodes(seatB.tree, (n) => n.type === 'button')
    assert.equal(seatBtns.length, 1)
    seatBtns[0].props.onClick({ stopPropagation() {} })
    assert.equal(dom.document.listenerCount('keydown'), 1)

    seatB.rerender({ sessionId: 'sess-2', turn: 999 })
    assert.equal(dom.document.listenerCount('keydown'), 0, 'slot keydown listener must detach when matchedPoint disappears')

    seatB.unmount()
    header.unmount()
    ctx.dispose()
  } finally {
    globalThis.fetch = origFetch
    restoreDom()
  }
})
