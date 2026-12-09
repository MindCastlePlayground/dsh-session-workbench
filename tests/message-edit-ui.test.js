import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createReactHarness,
} from './helpers/dsh-ui-harness.mjs'

const reactHarness = createReactHarness()
reactHarness.installGlobals()

const {
  computeRowVisibility,
  extractClientNodeInfo,
  matchSwitcherToRow,
} = await import('../src/message-edit/client.jsx')

test('computeRowVisibility hides ranges and brackets unstamped assistant rows with their preceding prompt', () => {
  const rows = [
    { key: 'u1', seq: 2 },
    { key: 'a1', seq: null }, // unstamped assistant for u1 -> stays visible
    { key: 'u2-old', seq: 6 },
    { key: 'a2-old', seq: null }, // unstamped assistant for u2-old -> hidden!
    { key: 'u2-new', seq: 11 },
    { key: 'a2-new', seq: null }, // unstamped assistant for u2-new -> visible!
  ]
  const hidden = computeRowVisibility(rows, [{ start: 5, end: 8 }])
  assert.deepEqual(hidden, [false, false, true, true, false, false])
})

test('extractClientNodeInfo extracts real user text, attachments, and excludes injected messages', () => {
  const realUser = extractClientNodeInfo({
    key: 'n1',
    kind: 'user',
    anchorSeq: 6,
    data: {
      id: 'msg-6',
      source: { kind: 'user' },
      content: [
        { type: 'image', attachment: { attachmentId: 'att-9', name: 'err.png', mediaType: 'image/png' } },
        { type: 'text', text: 'fix this bug' },
      ],
    },
  }, 'n1')
  assert.equal(realUser.isRealUser, true)
  assert.equal(realUser.seq, 6)
  assert.equal(realUser.messageId, 'msg-6')
  assert.equal(realUser.text, 'fix this bug')
  assert.equal(realUser.attachments.length, 1)
  assert.equal(realUser.attachments[0].attachmentId, 'att-9')

  const injected = extractClientNodeInfo({
    key: 'n2',
    kind: 'user',
    anchorSeq: 7,
    data: {
      source: { kind: 'plugin:memory' },
      content: [{ type: 'text', text: 'memory context' }],
    },
  }, 'n2')
  assert.equal(injected.isRealUser, false)
})

test('matchSwitcherToRow matches by messageId first and falls back to userMsgSeq', () => {
  const switchers = [
    { branchPointId: 'bp:5', userMsgSeq: 11, messageId: 'msg-11', activeIndex: 1, total: 2 },
  ]
  assert.equal(matchSwitcherToRow(switchers, { seq: 99, messageId: 'msg-11' })?.branchPointId, 'bp:5')
  assert.equal(matchSwitcherToRow(switchers, { seq: 11, messageId: null })?.branchPointId, 'bp:5')
  assert.equal(matchSwitcherToRow(switchers, { seq: 2, messageId: 'msg-2' }), null)
})
