import { randomUUID } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { purgeSessionArtifacts } from './handle-era-ops.js'
import { byDirectory, destinationEvents } from './compat/workspaces.js'

export const SESSION_TRANSFER_FORMAT = 'dsh-session-transfer'
export const SESSION_TRANSFER_VERSION = 1

export function createSessionTransfer(header, events, inheritedEventCount = 0) {
  if (!header || typeof header !== 'object' || typeof header.id !== 'string') {
    throw transferError('DSM_TRANSFER_HEADER_INVALID', '会话档案缺少有效 header')
  }
  if (!Array.isArray(events) || events.some((event) => !event || typeof event !== 'object' || Array.isArray(event))) {
    throw transferError('DSM_TRANSFER_EVENTS_INVALID', '会话档案事件列表无效')
  }
  return {
    format: SESSION_TRANSFER_FORMAT,
    version: SESSION_TRANSFER_VERSION,
    header: structuredClone(header),
    inheritedEventCount,
    events,
  }
}

export function validateSessionTransfer(archive) {
  if (!archive || archive.format !== SESSION_TRANSFER_FORMAT || archive.version !== SESSION_TRANSFER_VERSION) {
    throw transferError('DSM_TRANSFER_FORMAT_UNSUPPORTED', '不支持此会话档案格式或版本')
  }
  if (!archive.header || typeof archive.header !== 'object' || typeof archive.header.id !== 'string' || !archive.header.id) {
    throw transferError('DSM_TRANSFER_HEADER_INVALID', '会话档案缺少有效 header')
  }
  const { version, createdAt, isSeeded, delegationDepth } = archive.header
  if (version !== 4 || !Number.isSafeInteger(createdAt) || createdAt < 0 ||
      typeof isSeeded !== 'boolean' ||
      (delegationDepth !== undefined && (!Number.isSafeInteger(delegationDepth) || delegationDepth < 0))) {
    throw transferError('DSM_TRANSFER_HEADER_INVALID', '会话档案 header 与当前 DSH 格式不兼容')
  }
  if (!Array.isArray(archive.events) || archive.events.some((event) => !event || typeof event.type !== 'string' || !event.type || !Number.isSafeInteger(event.time) || event.data === undefined)) {
    throw transferError('DSM_TRANSFER_EVENTS_INVALID', '会话档案事件列表无效')
  }
  if (!Number.isSafeInteger(archive.inheritedEventCount) || archive.inheritedEventCount < 0 || archive.inheritedEventCount > archive.events.length) {
    throw transferError('DSM_TRANSFER_INHERITED_CUT_INVALID', '会话档案继承边界无效')
  }
  if (!archive.header.isSeeded && archive.inheritedEventCount !== 0) {
    throw transferError('DSM_TRANSFER_INHERITED_CUT_INVALID', '未标记为分支的会话不能包含继承边界')
  }
  if (archive.header.isSeeded) {
    const marker = archive.events[archive.inheritedEventCount]
    if (archive.inheritedEventCount < archive.events.length && !(marker?.type === 'session/end-seed' && marker.data?.inherited === true)) {
      throw transferError('DSM_TRANSFER_INHERITED_CUT_INVALID', '分支会话缺少 DSH 继承边界标记')
    }
  }
  if (archive.events.some((event, index) => event.seq !== index)) {
    throw transferError('DSM_TRANSFER_EVENTS_INVALID', '会话档案事件序号不连续')
  }
  for (const { type, data } of archive.events) {
    if (type === 'session/title' && (typeof data?.title !== 'string' || !data.title ||
        !Array.isArray(data.messageSeqs) || !data.source?.kind)) {
      throw transferError('DSM_TRANSFER_EVENTS_INVALID', '会话档案的标题记录不完整')
    }
    if (type === 'environment/change' && (typeof data?.id !== 'string' || !data.id)) {
      throw transferError('DSM_TRANSFER_EVENTS_INVALID', '会话档案缺少有效的环境标识')
    }
  }
  return archive
}

export async function importSessionTransfer({ archive, workspacePath, workspaceId, workspaceRegistry, sessionPersistence, permissionDefaults }) {
  validateSessionTransfer(archive)
  if (typeof workspacePath !== 'string' || !workspacePath.trim()) {
    throw transferError('DSM_TRANSFER_WORKSPACE_REQUIRED', '请选择目标工作区')
  }
  if (!workspaceRegistry || typeof workspaceRegistry.list !== 'function') {
    throw transferError('DSM_TRANSFER_WORKSPACE_UNAVAILABLE', '工作区服务不可用')
  }
  if (!sessionPersistence || typeof sessionPersistence.create !== 'function' || typeof sessionPersistence.open !== 'function' || typeof sessionPersistence.stat !== 'function') {
    throw transferError('DSM_TRANSFER_PERSISTENCE_UNAVAILABLE', '当前 DSH 持久化服务不支持导入会话')
  }

  const target = byDirectory(workspaceRegistry, workspacePath, workspaceId)
  if (!target) throw transferError('DSM_TRANSFER_WORKSPACE_UNKNOWN', '目标目录不是当前 DSH 工作区')
  const canonical = await realpath(workspacePath)
  if (canonical !== workspacePath || !(await stat(canonical)).isDirectory()) {
    throw transferError('DSM_TRANSFER_WORKSPACE_INVALID', '工作区目录已变更，请重新选择')
  }

  // Keep the seed boundary, but never bind an import to a local parent,
  // delegated agent, or preset just because identifiers happen to match.
  const sessionId = `session-${randomUUID()}`
  const { version, createdAt, isSeeded } = archive.header
  const header = { id: sessionId, version, createdAt, isSeeded, cwd: canonical, delegationDepth: 0 }

  // The old reader cannot resolve an environment. Retain its original id as
  // opaque history only in the imported copy. Removing records would shift
  // fork boundaries, compaction ranges and every later seq reference.
  const importedEvents = target.defaultEnvironmentId
    ? destinationEvents(archive.events.slice(), target.defaultEnvironmentId)
    : archive.events.map(event => event.type === 'environment/change'
      ? { ...event, type: 'dsh-session-workbench/imported-environment', ignorable: true }
      : event)
  const preset = importedEvents.findLast(e => e.type === 'permission/preset')
  const sandbox = importedEvents.findLast(e => e.type === 'sandbox/mode')
  const approval = importedEvents.findLast(e => e.type === 'approval/policy')
  if ((preset || sandbox || approval) && (!permissionDefaults ||
      preset?.data?.preset !== permissionDefaults.preset || sandbox?.data?.mode !== permissionDefaults.sandbox ||
      approval?.data?.policy !== permissionDefaults.approval)) {
    if (!permissionDefaults || typeof permissionDefaults.preset !== 'string' || !permissionDefaults.preset ||
        !['read-only', 'workspace-write', 'danger-full-access'].includes(permissionDefaults.sandbox) ||
        !['ask', 'never'].includes(permissionDefaults.approval)) {
      throw transferError('DSM_TRANSFER_PERMISSION_DEFAULTS_UNAVAILABLE', '无法读取当前 DSH 权限默认值，不能安全导入此会话')
    }
    // Keep the original audit history, then make the imported session's active
    // permission knobs match this host instead of replaying the source host's.
    const time = Date.now()
    importedEvents.push(
      { seq: importedEvents.length, time, type: 'permission/preset', data: { preset: permissionDefaults.preset } },
      { seq: importedEvents.length + 1, time, type: 'sandbox/mode', data: { mode: permissionDefaults.sandbox } },
      { seq: importedEvents.length + 2, time, type: 'approval/policy', data: { policy: permissionDefaults.approval } },
    )
  }

  let handle
  let created = false
  try {
    handle = await sessionPersistence.create(header, { inheritedEventCount: archive.inheritedEventCount })
    created = true
    if (!handle || typeof handle.append !== 'function' || typeof handle.flush !== 'function' || typeof handle.close !== 'function') {
      throw transferError('DSM_TRANSFER_PERSISTENCE_UNAVAILABLE', 'DSH 未返回完整的会话写入句柄')
    }
    if (importedEvents.length) await handle.append(importedEvents)
    await handle.flush()
    await handle.close()
    handle = null
    // Some backends validate payloads on cold open, after accepting append.
    // Do this before publishing membership or adding the header to the index.
    const reader = await sessionPersistence.open(sessionId, 'read')
    if (reader) {
      try { await reader.read(0, 1) } finally { await reader.close() }
    }
    byDirectory(workspaceRegistry, canonical, target.id)
    workspaceRegistry.headers?.set?.(sessionId, header)
    workspaceRegistry.sessionPaths?.set?.(sessionId, canonical)
    await target.attachSession(sessionId)
    if (!target.sessionIds.includes(sessionId)) {
      throw transferError('DSM_TRANSFER_WORKSPACE_ASSIGN_FAILED', '导入完成，但会话未能加入目标工作区')
    }
  } catch (error) {
    try { if (handle) await handle.close() } catch (closeError) {
      error = new AggregateError([error, closeError], '导入失败且会话句柄关闭失败')
    }
    if (created) {
      try {
        if (target.sessionIds?.includes(sessionId)) await target.detachSession(sessionId)
        workspaceRegistry.headers?.delete?.(sessionId)
        workspaceRegistry.sessionPaths?.delete?.(sessionId)
        const committed = await sessionPersistence.stat(sessionId)
        if (committed) await purgeSessionArtifacts(sessionPersistence, sessionId, committed.header || header)
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], '导入失败且新建会话清理失败')
      }
    }
    throw error
  }

  return { sessionId, workspaceId: target.id, workspacePath: canonical, eventCount: importedEvents.length }
}

function transferError(code, message) {
  const error = new Error(message)
  error.code = code
  error.status = code === 'DSM_TRANSFER_FORMAT_UNSUPPORTED' || code.endsWith('_INVALID') || code.endsWith('_REQUIRED') ? 400 : 409
  return error
}
