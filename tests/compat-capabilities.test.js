import assert from 'node:assert/strict'
import { test } from 'node:test'
import { detectCapabilities, requireCapability } from '../src/manager/compat/capabilities.js'
import { purgeSessionArtifacts } from '../src/manager/handle-era-ops.js'

const legacyWorkspace = () => ({
  archiveSession() {}, headers: new Map(), sessionPaths: new Map(), replaceHeaderIndex() {},
})

test('legacy JSONL shape keeps the verified destructive actions', () => {
  const value = detectCapabilities({
    persistence: { readFrom() {}, locate() {} }, workspaceRegistry: legacyWorkspace(),
  })
  assert.equal(value.persistence, 'legacy')
  // 新规范键名
  assert.equal(value.actions.physicalPurge.available, true)
  assert.equal(value.actions.relocateSession.available, true)
  assert.equal(value.actions.restoreIndexedSession.available, true)
  assert.equal(value.actions.softTrash.available, true)
  assert.equal(value.actions.readInspection.available, true)
  assert.equal(value.actions.archive.available, true)
  // 旧键名别名仍存在（client/路由过渡期兼容）
  assert.equal(value.actions.purge.available, true)
  assert.equal(value.actions.move.available, true)
  assert.equal(value.actions.restoreTrash.available, true)
})

test('SessionHandle shape: root derivable enables purge/move, otherwise degrade with reason', () => {
  // 无 root 实例字段：整体降级，理由说明「无法确认存储根目录」。
  const gated = detectCapabilities({ persistence: { open() {}, stat() {} }, workspaceRegistry: { archiveSession() {} } })
  assert.equal(gated.persistence, 'session-handle')
  assert.equal(gated.actions.readInspection.available, true)
  assert.equal(gated.actions.archive.available, true)
  assert.equal(gated.actions.softTrash.available, true)
  assert.equal(gated.actions.physicalPurge.available, false)
  assert.equal(gated.actions.relocateSession.available, false)
  assert.match(gated.actions.physicalPurge.reason, /存储根目录/)
  // restore 不再无条件宣称可用，但 stat 存在 → 可校验 → 可用
  assert.equal(gated.actions.restoreIndexedSession.available, true)

  // root 可推导 + workspaceRegistry 内部结构在位：物理删除与移动恢复可用
  // （2026-09-06 用户决策：沿用 legacy 半官方路线，守卫见 handle-era-paths.js）。
  const enabled = detectCapabilities({
    persistence: { open() {}, stat() {}, root: '/tmp/dsh-sessions' },
    workspaceRegistry: legacyWorkspace(),
  })
  assert.equal(enabled.actions.physicalPurge.available, true)
  assert.equal(enabled.actions.relocateSession.available, true)
  assert.equal(enabled.actions.purge.available, true)
  assert.equal(enabled.actions.move.available, true)

  // root 可推导但缺 workspaceRegistry 内部结构：移动降级、删除仍可用。
  const noRegistry = detectCapabilities({
    persistence: { open() {}, stat() {}, root: '/tmp/dsh-sessions' },
    workspaceRegistry: { archiveSession() {} },
  })
  assert.equal(noRegistry.actions.physicalPurge.available, true)
  assert.equal(noRegistry.actions.relocateSession.available, false)
  assert.match(noRegistry.actions.relocateSession.reason, /工作区注册表/)
})

test('restoreIndexedSession is unavailable when existence cannot be verified', () => {
  const value = detectCapabilities({ persistence: {}, workspaceRegistry: {} })
  assert.equal(value.actions.restoreIndexedSession.available, false)
  assert.match(value.actions.restoreIndexedSession.reason, /校验/)
  assert.equal(value.actions.softTrash.available, false)
})

test('legacy restore requires at least one existence-check path', () => {
  const value = detectCapabilities({ persistence: { locate() {} }, workspaceRegistry: legacyWorkspace() })
  // 无 readFrom 也无 stat：无法校验底层会话 → 恢复必须降级
  assert.equal(value.actions.restoreIndexedSession.available, false)
  assert.equal(value.actions.physicalPurge.available, true, 'purge 只依赖 locate')
})

test('requireCapability returns a stable conflict error', () => {
  const value = detectCapabilities({ persistence: { open() {} }, workspaceRegistry: {} })
  assert.throws(() => requireCapability(value, 'relocateSession'), (error) => {
    assert.equal(error.status, 409)
    assert.equal(error.code, 'DSM_CAPABILITY_UNAVAILABLE')
    return true
  })
  assert.throws(() => requireCapability(value, 'move'), (error) => {
    assert.equal(error.code, 'DSM_CAPABILITY_UNAVAILABLE')
    return true
  })
})

test('0.4 native deletion controls purge even when a private root exists', async () => {
  const service = {
    root: '/sessions', open() {}, stat() {},
    capabilities: () => ({ delete: false }),
    async reserveDeletion() { throw new Error('must not reserve') },
  }
  const disabled = detectCapabilities({ persistence: service, workspaceRegistry: legacyWorkspace() })
  assert.equal(disabled.actions.physicalPurge.available, false)
  assert.throws(() => requireCapability(disabled, 'purge'), { code: 'DSM_CAPABILITY_UNAVAILABLE' })
  await assert.rejects(purgeSessionArtifacts(service, 's', {}), { code: 'DSM_CAPABILITY_UNAVAILABLE' })
  service.capabilities = () => ({ delete: true })
  delete service.reserveDeletion
  assert.equal(detectCapabilities({ persistence: service }).actions.physicalPurge.available, false)
  service.reserveDeletion = async () => ({ async delete() {}, async release() {} })
  assert.equal(detectCapabilities({ persistence: service }).actions.physicalPurge.available, true)
})

test('native deletion reports an owned session and releases reservations on delete failure', async () => {
  const busy = Object.assign(new Error('already owned'), { name: 'SessionAlreadyOwnedError' })
  const service = { capabilities: () => ({ delete: true }), async reserveDeletion() { throw busy } }
  await assert.rejects(purgeSessionArtifacts(service, 's', {}), error => {
    assert.equal(error.code, 'DSM_SESSION_BUSY')
    assert.equal(error.status, 409)
    assert.match(error.message, /DSH.*关闭会话.*重试删除/)
    return true
  })
  let released = 0
  service.reserveDeletion = async () => ({
    async delete() { throw new Error('delete failed') },
    async release() { released++ },
  })
  await assert.rejects(purgeSessionArtifacts(service, 's', {}), /delete failed/)
  assert.equal(released, 1)
})

test('native deletion checks storage after releasing reservation', async () => {
  const calls = []
  const service = {
    capabilities: () => ({ delete: true }),
    async reserveDeletion() {
      return { async delete() { calls.push('delete') }, async release() { calls.push('release') } }
    },
    async stat() { calls.push('stat'); return { header: { id: 's' } } },
  }
  await assert.rejects(purgeSessionArtifacts(service, 's', {}), { code: 'DSM_PURGE_INCOMPLETE' })
  assert.deepEqual(calls, ['delete', 'release', 'stat'])
})
