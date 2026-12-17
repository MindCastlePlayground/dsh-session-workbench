import assert from 'node:assert/strict'
import test from 'node:test'
import { inputSlot, runCompaction } from '../src/compaction/aaa.js'

function fixture() {
  const calls = []
  let status = { mode: 'acp', supported: true }
  let failure
  const slots = {
    entries(slot) {
      assert.equal(slot, inputSlot)
      return [{
        options: { id: 'aaa-compact' },
        inject(id) {
          assert.equal(id, 's')
          return { async call(method, params) {
            calls.push(method)
            assert.deepEqual(params, { sessionId: 's' })
            if (failure) throw failure
            return method === 'compactStatus' ? status : { mode: 'acp', noop: true }
          } }
        },
      }]
    },
  }
  const native = id => { calls.push('native'); assert.equal(id, 's'); return 'native' }
  return { calls, slots, native, status: value => { status = value }, fail: error => { failure = error } }
}

test('without AAA or with an old button, use native or report disconnection', async () => {
  assert.equal(await runCompaction({}, 's', () => 'native', false), 'native')
  await assert.rejects(runCompaction({}, 's', () => assert.fail(), true), /无法连接/)
})

test('recheck status on every invocation and route only to the selected backend', async () => {
  const f = fixture()
  assert.equal((await runCompaction(f.slots, 's', f.native, true)).noop, true)
  f.status({ mode: 'native' })
  assert.equal(await runCompaction(f.slots, 's', f.native, true), 'native')
  f.status({ mode: 'acp', supported: true })
  assert.equal((await runCompaction(f.slots, 's', f.native, true)).noop, true)
  assert.deepEqual(f.calls, ['compactStatus', 'runCompact', 'compactStatus', 'native', 'compactStatus', 'runCompact'])
})

test('busy, unsupported and unknown status never fall back to native', async () => {
  for (const [status, error] of [
    [{ mode: 'acp', busy: true, supported: true }, /正在执行/],
    [{ mode: 'acp', supported: false, reason: 'unsupported' }, /unsupported/],
    [{ mode: 'unknown' }, /无法确认/],
    [null, /无法确认/],
  ]) {
    const f = fixture()
    f.status(status)
    await assert.rejects(runCompaction(f.slots, 's', f.native, true), error)
    assert.deepEqual(f.calls, ['compactStatus'])
  }
})

test('RPC errors propagate without native fallback', async () => {
  const f = fixture()
  const error = new Error('RPC failed')
  f.fail(error)
  await assert.rejects(runCompaction(f.slots, 's', f.native, true), e => e === error)
  assert.deepEqual(f.calls, ['compactStatus'])
  const slots = { entries: () => [{ options: { id: 'aaa-compact' }, inject: () => ({
    call: async method => {
      if (method === 'compactStatus') return { mode: 'acp', supported: true }
      throw error
    },
  }) }] }
  await assert.rejects(runCompaction(slots, 's', () => assert.fail(), true), e => e === error)
})
