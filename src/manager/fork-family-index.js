// fork-family-index.js — 会话分支家族指纹的**磁盘**持久索引。
//
// 目的：消除打开会话时 `/archived-sessions/branch-points` 对全库无关会话的
// 重复整本解压与重放（Session.create）。
//
// 关键不变量（DSH 日志只追加、不改写）：
//   1. 每条会话的首条内容消息 ID（`firstMsgId`：首个 `user/message` 或
//      `assistant/message` 的 id）一旦写入即终身不变；两个会话若不在同一条
//      首消息上，不可能共享分叉前缀（`sharedForkPrefix` 必不满足
//      `firstMessage <= count`）。
//   2. 原生分叉的 `isSeeded`、`inheritedEventCount` 及 `session/end-seed`
//      （`inherited: true`）在分叉创建当刻固定，后续对话追加不会改变。
//   3. 因此已解析出 `firstMsgId` 的条目可跨重启永久复用（零磁盘读）；仅新会话、
//      或此前为空（`firstMsgId === null`）且文件指纹增长的会话才做增量扫描。
//   4. 写盘沿用 `title-persist-index` / `empty-scan-index` 的串行化原子替换；
//      `rev:` 实例内令牌绝不落盘；文件损坏静默回退为空索引。

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { canonicalForkCut, nativeForkCut, nativeForkCuts } from './lineage.js'

export const FORK_FAMILY_SCHEMA_VERSION = 1

const MAX_ENTRIES = 20000

export function firstContentMessage(events) {
  if (!Array.isArray(events)) return { firstMsgId: null, firstMsgSeq: null }
  for (const event of events) {
    if (!event || !Number.isSafeInteger(event.seq)) continue
    if (event.type === 'user/message' && typeof event.data?.id === 'string' && event.data.id) {
      return { firstMsgId: event.data.id, firstMsgSeq: event.seq }
    }
    if (event.type === 'assistant/message' && typeof event.data?.message?.id === 'string' && event.data.message.id) {
      return { firstMsgId: event.data.message.id, firstMsgSeq: event.seq }
    }
  }
  return { firstMsgId: null, firstMsgSeq: null }
}

export function extractForkIdentity(events, { isSeeded = false, inheritedEventCount = 0 } = {}) {
  const list = Array.isArray(events) ? events : []
  const { firstMsgId, firstMsgSeq } = firstContentMessage(list)
  const seeded = Boolean(isSeeded)
  const inherited = Number.isSafeInteger(inheritedEventCount) && inheritedEventCount > 0 ? inheritedEventCount : 0
  if (!seeded) {
    return {
      firstMsgId,
      firstMsgSeq,
      isSeeded: false,
      inheritedEventCount: 0,
      rawCut: null,
      canonicalCut: null,
      allCuts: [],
    }
  }
  const log = { inheritedEventCount: inherited, events: list }
  const rawCut = nativeForkCut(log)
  const canonicalCut = rawCut !== null ? canonicalForkCut(list, rawCut) : null
  const allCuts = nativeForkCuts(log)
  return {
    firstMsgId,
    firstMsgSeq,
    isSeeded: true,
    inheritedEventCount: inherited,
    rawCut,
    canonicalCut,
    allCuts,
  }
}

export function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null
  const firstMsgId = typeof raw.firstMsgId === 'string' && raw.firstMsgId ? raw.firstMsgId : null
  const firstMsgSeq = Number.isSafeInteger(raw.firstMsgSeq) && raw.firstMsgSeq >= 0 ? raw.firstMsgSeq : null
  const isSeeded = raw.isSeeded === true
  const inheritedEventCount = Number.isSafeInteger(raw.inheritedEventCount) && raw.inheritedEventCount >= 0
    ? raw.inheritedEventCount
    : 0
  const rawCut = Number.isSafeInteger(raw.rawCut) && raw.rawCut > 0 ? raw.rawCut : null
  const canonicalCut = Number.isSafeInteger(raw.canonicalCut) && raw.canonicalCut > 0 ? raw.canonicalCut : null
  const allCuts = Array.isArray(raw.allCuts)
    ? [...new Set(raw.allCuts.filter((n) => Number.isSafeInteger(n) && n > 0))].sort((a, b) => a - b)
    : []
  const rawFp = typeof raw.fingerprint === 'string' && raw.fingerprint ? raw.fingerprint : null
  const fingerprint = rawFp && !rawFp.startsWith('rev:') ? rawFp : null
  const updatedAt = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0
  // 无 firstMsgId 时必须有可校验的持久化指纹，否则无法判断日志是否已写入首消息。
  if (!firstMsgId && !fingerprint) return null
  return {
    firstMsgId,
    firstMsgSeq,
    isSeeded,
    inheritedEventCount,
    rawCut,
    canonicalCut,
    allCuts,
    fingerprint,
    updatedAt,
  }
}

export function normalizeForkFamilyIndex(raw) {
  const entries = {}
  if (raw && typeof raw === 'object' && raw.entries && typeof raw.entries === 'object') {
    for (const [id, entry] of Object.entries(raw.entries)) {
      if (typeof id !== 'string' || !id || id.length > 200) continue
      const normalized = normalizeEntry(entry)
      if (normalized) entries[id] = normalized
    }
  }
  return { schemaVersion: FORK_FAMILY_SCHEMA_VERSION, entries }
}

export function forkEntryUsable(entry, { isSeeded = false, fingerprint = null } = {}) {
  if (!entry || typeof entry !== 'object') return false
  if (entry.isSeeded !== Boolean(isSeeded)) return false
  if (entry.firstMsgId) {
    if (!entry.isSeeded) return true
    if (entry.rawCut !== null || entry.inheritedEventCount === 0) return true
  }
  return Boolean(fingerprint && entry.fingerprint && entry.fingerprint === fingerprint)
}

export function mergeEntries(left, right) {
  const merged = { ...left }
  for (const [id, entry] of Object.entries(right)) merged[id] = entry
  const ids = Object.keys(merged)
  if (ids.length > MAX_ENTRIES) {
    ids.sort((a, b) => (merged[a].updatedAt || 0) - (merged[b].updatedAt || 0))
    for (const id of ids.slice(0, ids.length - MAX_ENTRIES)) delete merged[id]
  }
  return merged
}

export function createForkFamilyStore({ dir, file }) {
  let cache = null
  let byFirstMsgId = null
  let chain = Promise.resolve()
  const path = file || join(dir, 'fork-family-index.json')

  function rebuildInvertedIndex(store) {
    const index = new Map()
    for (const [id, entry] of Object.entries(store || {})) {
      const fmid = entry?.firstMsgId
      if (!fmid) continue
      let set = index.get(fmid)
      if (!set) {
        set = new Set()
        index.set(fmid, set)
      }
      set.add(id)
    }
    byFirstMsgId = index
    return index
  }

  async function readRaw() {
    try {
      return normalizeForkFamilyIndex(JSON.parse(await readFile(path, 'utf8')))
    } catch (e) {
      return normalizeForkFamilyIndex(null)
    }
  }

  async function writeAtomic(next) {
    await mkdir(dirname(path), { recursive: true })
    const tmp = join(dirname(path), `.fork-family-${process.pid}-${Date.now()}.tmp`)
    await writeFile(tmp, JSON.stringify({ schemaVersion: FORK_FAMILY_SCHEMA_VERSION, entries: next }), { encoding: 'utf8', mode: 0o600 })
    await rename(tmp, path)
    cache = next
    rebuildInvertedIndex(next)
  }

  function enqueue(mutator) {
    const operation = chain.then(async () => {
      if (!cache) {
        cache = (await readRaw()).entries
        rebuildInvertedIndex(cache)
      }
      if (mutator) await mutator(cache)
      return cache
    })
    chain = operation.catch(() => {})
    return operation
  }

  return {
    peek() {
      return cache
    },
    entries() {
      // session/created queues a merge without waiting for disk I/O. Read in
      // queue order so the next branch query sees the same snapshot as the index.
      return enqueue()
    },
    idsByFirstMsgId(firstMsgId) {
      if (!firstMsgId || !byFirstMsgId) return []
      const set = byFirstMsgId.get(firstMsgId)
      return set ? [...set] : []
    },
    async merge(batch) {
      const right = {}
      for (const [id, entry] of Object.entries(batch || {})) {
        const normalized = normalizeEntry(entry)
        if (normalized) right[String(id)] = normalized
      }
      if (!Object.keys(right).length) return false
      await enqueue(async (store) => {
        const next = mergeEntries(store, right)
        await writeAtomic(next)
      })
      return true
    },
    async remove(ids) {
      const wanted = new Set((ids || []).map(String))
      if (!wanted.size) return false
      await enqueue(async (store) => {
        let changed = false
        for (const id of wanted) {
          if (id in store) { delete store[id]; changed = true }
        }
        if (!changed) return
        await writeAtomic(store)
      })
      return true
    },
    async sync({ merge: batch, remove: ids } = {}) {
      const right = {}
      for (const [id, entry] of Object.entries(batch || {})) {
        const normalized = normalizeEntry(entry)
        if (normalized) right[String(id)] = normalized
      }
      const wanted = new Set((ids || []).map(String))
      if (!Object.keys(right).length && !wanted.size) return false
      let wrote = false
      await enqueue(async (store) => {
        let next = Object.keys(right).length ? mergeEntries(store, right) : store
        let changed = Object.keys(right).length > 0
        for (const id of wanted) {
          if (id in next) {
            if (next === store) next = { ...store }
            delete next[id]
            changed = true
          }
        }
        if (!changed) return
        await writeAtomic(next)
        wrote = true
      })
      return wrote
    },
  }
}
