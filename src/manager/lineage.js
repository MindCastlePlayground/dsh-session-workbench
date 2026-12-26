// Lineage classification for sidebar grouping (issue #6).
//
// All inputs come from the public list() snapshot — header + sizeBytes — so
// classification costs zero log decoding, keeping the zero-decode listing
// design intact. Three kinds:
//   - subagent: official header.origin === 'subagent' (with parentSession and
//     a delegationDepth recursion budget, both persisted by the backend)
//   - fork branch: header.parentSession set without the subagent origin
//   - empty: the log holds only the generation header
//
// v3.7.0 (T1)：体积法**不再对外发布任何空白结论**——它历史上就有假阳性
// （长 cwd 抬高阈值把有内容的小日志标空 → 侧栏误隐藏，误隐藏严格重于误闪现）。
// isEmptyLogSize 降级为纯参考实现（阈值单测仍锁着）；空白与否现在只有三个来源：
// 解码精判的成功结论（true/false）、精判解码上限之外的日志（false = 必有内容）、
// 以及未知（null，交后台 refine 队列判定）。见 index.js refineEmpty.

import { isDeepStrictEqual } from 'node:util'

const EMPTY_BASE = 190

export function isEmptyLogSize(sizeBytes, cwd) {
  if (!Number.isFinite(sizeBytes) || sizeBytes < 0) return false
  const cwdLen = typeof cwd === 'string' ? cwd.length : 0
  return sizeBytes <= EMPTY_BASE + cwdLen
}

// ---- 0.1.3 空会话判定（事件类型法）---------------------------------------
// 0.1.3 起日志结构变了：头部帧之后恒定跟一帧「生命周期元数据」
// （permission/preset / sandbox/mode / approval/policy，实测约 150B 压缩），
// 且头部新增 isSeeded / delegationDepth / agentPreset 等字段，压缩后整本
// 约 300 + cwd.length 字节——上面的体积阈值（190 + cwd，alpha.2 基线）对
// 新格式永远判不中，空白会话全部漏判。压缩体积对头部扩容/压缩器参数天生
// 敏感，不再扩阈值，改为按事件类型判定：
//   空会话 = 头部之外只出现生命周期元数据事件，没有任何内容事件。
// 解码在宿主侧进行（index.js 的 refineEmptyLineage：只对压缩体积 ≤
// EMPTY_DECODE_LIMIT 的候选调官方 inspectSession），这里只放纯函数与常量。
//
// 已知的生命周期/状态事件（会话创建与运行中由 DSH 自身写入，不是内容）。
// 'session' 是头部行自身——inspectSession 若把头部当事件回传，它恒存在于每本日志，
// 放行不削弱判定；任何未知类型都按内容处理（宁可漏判，不可错杀）。
export const EMPTY_DECODE_LIMIT = 8192

const LIFECYCLE_EVENT_TYPES = new Set([
  'session',
  'permission/preset',
  'sandbox/mode',
  'approval/policy',
  // 0.2.2 起新增的状态/配置事件（0.2.2-rc.3 的 KNOWN_SESSION_EVENT_TYPES 复核）：
  // 预设选择、模型选择、计划模式、团队模式、工作目录切换等，全部只记录「设置」。
  // 放行它们不影响有内容的会话——本判定要求「所有事件都是噪声」才算空白，
  // 只要有一条 user/assistant/tool 事件就照旧判为非空。
  'agent-preset/selected',
  'model/selection',
  'subagent/model-selection-policy',
  'plan/mode',
  'team/mode',
  'working-directory/change',
  'goal/change',
  'schedule/change',
  'session/end-seed',
  'session/title',
])

// 注入型事件：`agent/inbox/spliced` 把消息写进下一轮的 inbox。它不是用户输入，
// 但它**可能**是插件塞进来的上下文/指令（issue #18 第 5 条：openviking-memory
// 之类的记忆插件会这么干）。这种会话在界面上空空如也，先前却被算作「有内容」
// → 永远进不了「空白」分类，只能一直占着列表。
//
// 判定按「插入项来源」做，而不是按事件类型一刀切——真实用户消息同样走这个
// 事件，绝不能连人打的字一起判空：
//   - 每条插入消息都带 source，且 source.form === 'instructions' 或
//     source.kind 以 'plugin:' 开头 → 纯注入，算噪声；
//   - 有任何一条没有 source / 是普通用户消息 → 算内容；
//   - 同时带 removedCount（删了东西）→ 算内容（可能删掉了真实消息）。
function isInjectedMessage(msg) {
  const src = msg && typeof msg === 'object' ? msg.source : null
  if (!src || typeof src !== 'object') return false
  if (src.form === 'instructions') return true
  return typeof src.kind === 'string' && src.kind.startsWith('plugin:')
}

// 单条事件是否属于「不构成内容」的噪声。接受两种形状：
//   - 旧形状：事件类型字符串（向后兼容，历史调用点与单测仍这样传）
//   - 新形状：{ type, data } —— 只有 inbox 注入需要看 data
export function isNoiseEvent(event) {
  const type = typeof event === 'string' ? event : event && typeof event === 'object' ? event.type : null
  if (typeof type !== 'string') return false
  if (LIFECYCLE_EVENT_TYPES.has(type)) return true
  if (type !== 'agent/inbox/spliced') return false
  const data = event && typeof event === 'object' ? event.data : null
  if (!data || typeof data !== 'object') return false
  const removed = Number(data.removedCount)
  if (Number.isFinite(removed) && removed > 0) return false
  // inserted 缺失/畸形一律按内容处理（宁可漏判，不可错杀）。
  if (!Array.isArray(data.inserted)) return false
  if (data.inserted.length === 0) return true
  return data.inserted.every(isInjectedMessage)
}

/**
 * @param {Array<string|{type?:string,data?:object}|undefined>} events 事件序列
 *        （类型字符串或带 data 的事件对象；不含头部也可，含头部也可——
 *        'session' 在放行清单里）。0 条 = 头部之外无任何事件，视为空。
 * @returns {boolean}
 */
export function isEmptyEventTypes(events) {
  if (!Array.isArray(events)) return false
  for (const ev of events) {
    if (!isNoiseEvent(ev)) return false
  }
  return true
}

// Structural lineage only (T1): a record is produced when the session is a
// subagent or a fork branch; `empty` is published as null (= not yet judged)
// and refined in the background. Ordinary top-level sessions return null —
// they only ever gain an entry once a real decode says empty:true.
export const SUBAGENT_CASCADE_LIMIT = 500

/**
 * 子代理后代（issue #18 第 4 条：子代理生命周期跟随父会话）。
 *
 * 只认官方 header 的 `origin === 'subagent'` + `parentSession`，零解码：
 * 删除父会话时由宿主把同一份 listEntries 快照传进来，一次扫描算出整棵子树。
 *
 * @param {Array<object>} headers 会话 header 列表（可为 null / 含畸形项）
 * @param {string} rootId 父会话 id
 * @param {number} [limit] 节点上限（默认 SUBAGENT_CASCADE_LIMIT，防病态血缘）
 * @returns {string[]} 后代 id（广度优先，含孙代；不含 rootId 自身）
 */
export function subagentDescendantsOf(headers, rootId, limit = SUBAGENT_CASCADE_LIMIT) {
  const root = rootId == null ? '' : String(rootId)
  if (!root) return []
  const kidsOf = new Map()
  for (const h of Array.isArray(headers) ? headers : []) {
    if (!h || typeof h !== 'object' || h.id == null || h.origin !== 'subagent') continue
    const id = String(h.id)
    const parent = h.parentSession != null ? String(h.parentSession) : ''
    // 自指 / 空父一律跳过：它们不构成「后代」边。
    if (!parent || parent === id) continue
    if (!kidsOf.has(parent)) kidsOf.set(parent, [])
    kidsOf.get(parent).push(id)
  }
  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : SUBAGENT_CASCADE_LIMIT
  const out = []
  const visited = new Set([root])
  const queue = [root]
  while (queue.length && out.length < max) {
    const cur = queue.shift()
    for (const kid of kidsOf.get(cur) || []) {
      if (visited.has(kid)) continue
      visited.add(kid)
      out.push(kid)
      queue.push(kid)
      if (out.length >= max) break
    }
  }
  return out
}

export function classifyLineage(header) {
  if (!header || typeof header !== 'object') return null
  const origin = header.origin === 'subagent' || header.origin === 'side' ? header.origin : null
  const parentSession = typeof header.parentSession === 'string' && header.parentSession
    ? header.parentSession
    : null
  const delegationDepth = Number.isSafeInteger(header.delegationDepth) && header.delegationDepth > 0
    ? header.delegationDepth
    : 0
  if (!origin && !parentSession) return null
  return { origin, parentSession, delegationDepth, empty: null }
}

// 空白精判候选：压缩体积在解码上限内的小日志。sizeBytes 缺失（legacy 列表
// 快照没有该观测）时返回 false —— 与历史行为一致：legacy 世代空白判定不生效。
export function emptyScanCandidate(sizeBytes) {
  return Number.isFinite(sizeBytes) && sizeBytes <= EMPTY_DECODE_LIMIT
}

// DSH's sidebar/header fork uses latestCompletedPrefixBoundary, which advances
// past `turn/end` over trailing non-turn events (`session/title`,
// `workspace/changes`, `session/end-seed`, `delivery-accepted`, etc.).
// Map such trailing cuts back to the completed `turn/end` so all forks of the
// same reply share one canonical anchor (`atSeq`, `turn`, `messageId`).
export function canonicalForkCut(events, count) {
  if (!Array.isArray(events) || !Number.isSafeInteger(count) || count <= 0) return count
  const index = count - 1
  if (events[index]?.seq !== index) return count
  const endEvent = events[index]
  if (
    endEvent.type === 'turn/end' ||
    endEvent.type === 'assistant/message' ||
    endEvent.type === 'user/message'
  ) {
    return count
  }
  for (let i = index; i >= 0; i -= 1) {
    const ev = events[i]
    if (!ev || ev.seq !== i) break
    if (ev.type === 'turn/end') return i + 1
    if (
      ev.type === 'turn/start' ||
      ev.type === 'assistant/message' ||
      ev.type === 'user/message' ||
      ev.type === 'agent/inbox/spliced'
    ) {
      break
    }
  }
  return count
}

// DSH persists the inclusive source cut as inheritedEventCount = atSeq + 1.
export function groupBranchPoints(events, branches) {
  const cuts = new Map()
  const unanchored = []
  for (const { inheritedEventCount, child } of branches) {
    const canonicalCount = canonicalForkCut(events, inheritedEventCount)
    const index = canonicalCount - 1
    if (!Number.isSafeInteger(canonicalCount) || events[index]?.seq !== index) {
      unanchored.push(child)
      continue
    }
    let point = cuts.get(index)
    if (!point) {
      point = { atSeq: index, recordIndex: index, turn: null, messageId: null, children: [] }
      cuts.set(index, point)
    }
    if (!point.children.some((c) => c && child && String(c.id) === String(child.id))) {
      point.children.push(child)
    }
  }

  let turn = null
  let messageId = null
  for (const event of events) {
    if (!event) continue
    if (event.type === 'turn/start') {
      turn = event.data?.turn ?? null
      messageId = null
    } else if (event.type === 'assistant/message' && turn !== null && (event.data?.turn ?? turn) === turn) {
      messageId = event.data?.message?.id ?? null
    }
    const point = cuts.get(event.seq)
    if (point && event.type === 'user/message') point.messageId = event.data?.id ?? null
    if (point && event.type === 'assistant/message') {
      point.messageId = event.data?.message?.id ?? null
      if (Number.isSafeInteger(event.data?.turn)) point.turn = event.data.turn
      else if (Number.isSafeInteger(turn)) point.turn = turn
    }
    if (point && Number.isSafeInteger(turn) && event.type === 'turn/end' && event.data?.turn === turn) {
      point.turn = turn
      point.messageId = messageId
    }
    if (event.type === 'turn/end') {
      turn = null
      messageId = null
    }
  }
  return { points: [...cuts.values()].sort((a, b) => a.atSeq - b.atSeq), unanchored }
}

// Group direct side conversations at the *turn*, even if creation happened
// during streaming or several metadata records were appended between forks.
export function groupSidePoints(events, sides) {
  const turns = new Map()
  const pending = []
  const unanchored = []
  const sorted = [...sides].sort((a, b) => a.cut - b.cut)
  let cursor = 0
  let turn = null
  for (const { cut, child } of sorted) {
    if (!Number.isSafeInteger(cut) || cut <= 0 || events[cut - 1]?.seq !== cut - 1) {
      unanchored.push(child)
      continue
    }
    while (cursor < cut) {
      const event = events[cursor++]
      if (event?.type === 'turn/start') turn = event.data?.turn ?? null
    }
    if (Number.isSafeInteger(turn)) pending.push({ turn, child })
    else unanchored.push(child)
  }
  if (pending.length) {
    let active = null
    for (const event of events) {
      if (event?.type === 'turn/start') active = event.data?.turn
      if (active == null) continue
      if (event.type === 'assistant/message' || event.type === 'turn/end') turns.set(active, event.seq + 1)
      if (event.type === 'turn/end') active = null
    }
  }
  const result = groupBranchPoints(events, pending.map(({ turn, child }) => ({ inheritedEventCount: turns.get(turn), child })))
  return { points: result.points, unanchored: unanchored.concat(result.unanchored) }
}

// Native ordinary forks copy the source prefix and append a tagged seed marker,
// but their public session header omits the parent ID.
export function nativeForkCut(log) {
  const count = log?.inheritedEventCount
  if (!Number.isSafeInteger(count) || count <= 0) return null
  const marker = log.events?.[count]
  if (marker?.seq !== count || marker.type !== 'session/end-seed' || marker.data?.inherited !== true) return null
  return count
}

export function nativeForkCuts(log) {
  const events = Array.isArray(log?.events) ? log.events : []
  const cuts = new Set()
  const primary = nativeForkCut(log)
  if (primary !== null) cuts.add(canonicalForkCut(events, primary))
  for (const event of events) {
    if (!event || !Number.isSafeInteger(event.seq) || event.seq <= 0) continue
    if (event.type === 'session/end-seed' && event.data?.inherited === true) {
      cuts.add(canonicalForkCut(events, event.seq))
    }
  }
  return [...cuts].sort((a, b) => a - b)
}

export function sharedForkPrefix(source, candidate, limit) {
  let firstMessage = Infinity
  let count = 0
  const end = Math.min(source.length, candidate.length, limit)
  for (let index = 0; index < end; index += 1) {
    const event = source[index]
    if (event?.seq !== index || !isDeepStrictEqual(event, candidate[index])) break
    count += 1
    if (event.type === 'user/message' && event.data?.id) firstMessage = Math.min(firstMessage, count)
    if (event.type === 'assistant/message' && event.data?.message?.id) firstMessage = Math.min(firstMessage, count)
  }
  return { firstMessage, count }
}

/**
 * Fast-fail check for whether `source` and `candidate` share an identical fork
 * prefix of length `cut` (containing at least one content message).
 * Checks the boundary event at `cut - 1` first so non-ancestors fail in O(1).
 */
export function sharesForkPrefixAt(source, candidate, cut) {
  if (!Array.isArray(source) || !Array.isArray(candidate)) return false
  if (!Number.isSafeInteger(cut) || cut <= 0) return false
  if (source.length < cut || candidate.length < cut) return false
  const lastIdx = cut - 1
  const sLast = source[lastIdx]
  const cLast = candidate[lastIdx]
  if (!sLast || !cLast || sLast.seq !== lastIdx || cLast.seq !== lastIdx || sLast.type !== cLast.type) {
    return false
  }
  if (!isDeepStrictEqual(sLast, cLast)) return false
  const { firstMessage, count } = sharedForkPrefix(source, candidate, cut)
  return firstMessage <= count && count >= cut
}

export function mergeBranchPoints(explicit, native) {
  const bySeq = new Map(explicit.points.map(point => [point.atSeq, point]))
  for (const point of native.points) {
    const existing = bySeq.get(point.atSeq)
    if (!existing) {
      bySeq.set(point.atSeq, point)
      continue
    }
    const ids = new Set(existing.children.map(child => child.id))
    for (const child of point.children) {
      if (!ids.has(child.id)) existing.children.push(child)
    }
  }
  const anchored = new Set([...bySeq.values()].flatMap(point => point.children.map(child => child.id)))
  return {
    points: [...bySeq.values()].sort((a, b) => a.atSeq - b.atSeq),
    unanchored: explicit.unanchored.filter(child => !anchored.has(child.id)),
  }
}

const RELATION_PRIORITY = { parent: 0, source: 1, child: 2, branch: 3 }

/**
 * Collect all sessions in the same fork family that share an exact branch point
 * with `sessionId`, regardless of which session in the family each branch was
 * forked from.
 *
 * Uses the tree bottleneck invariant: two sessions U and V in a fork tree share
 * the exact prefix `0 .. min(inheritedEventCount along path U<->V) - 1`.
 * A fork cut `(P -> C, count)` belongs to `sessionId`'s message at `count - 1`
 * if and only if `sharedCount(sessionId, C) >= count`.
 *
 * Deleted/hidden intermediate parents are preserved as virtual graph nodes so
 * sibling forks still link to each other even if their shared parent was removed.
 */
export function collectFamilyBranchPoints(sessionId, familySessions, sourceEvents) {
  const sid = sessionId == null ? '' : String(sessionId)
  if (!sid || !Array.isArray(familySessions) || !familySessions.length) {
    return { points: [], unanchored: [] }
  }

  const byId = new Map()
  for (const raw of familySessions) {
    if (!raw || typeof raw !== 'object' || raw.id == null || raw.origin === 'side') continue
    const id = String(raw.id)
    byId.set(id, {
      id,
      parentSession: typeof raw.parentSession === 'string' && raw.parentSession ? raw.parentSession : null,
      inheritedEventCount: Number.isSafeInteger(raw.inheritedEventCount) ? raw.inheritedEventCount : null,
      title: typeof raw.title === 'string' ? raw.title : '',
      cwd: typeof raw.cwd === 'string' ? raw.cwd : null,
      workspaceId: raw.workspaceId ?? null,
      createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : null,
    })
  }

  // Build undirected weighted adjacency list (weight = inheritedEventCount).
  const adj = new Map()
  const addEdge = (a, b, weight) => {
    if (!adj.has(a)) adj.set(a, [])
    adj.get(a).push({ to: b, weight })
  }
  for (const s of byId.values()) {
    if (!s.parentSession || s.parentSession === s.id) continue
    if (!Number.isSafeInteger(s.inheritedEventCount) || s.inheritedEventCount <= 0) continue
    addEdge(s.id, s.parentSession, s.inheritedEventCount)
    addEdge(s.parentSession, s.id, s.inheritedEventCount)
  }

  // Compute maximum shared prefix length from `sid` to every reachable node.
  const shared = new Map([[sid, Number.POSITIVE_INFINITY]])
  const queue = [sid]
  while (queue.length) {
    const u = queue.shift()
    const cap = shared.get(u)
    for (const edge of adj.get(u) || []) {
      const nextCap = Math.min(cap, edge.weight)
      if (nextCap > (shared.get(edge.to) ?? 0)) {
        shared.set(edge.to, nextCap)
        queue.push(edge.to)
      }
    }
  }

  const self = byId.get(sid) || null
  const cutPeers = new Map() // inheritedEventCount -> Map<peerId, { peer, relation }>
  const unanchoredBranches = []

  const registerPeer = (count, peer, relation) => {
    if (!peer || peer.id === sid) return
    let peers = cutPeers.get(count)
    if (!peers) {
      peers = new Map()
      cutPeers.set(count, peers)
    }
    const existing = peers.get(peer.id)
    if (!existing || RELATION_PRIORITY[relation] < RELATION_PRIORITY[existing.relation]) {
      peers.set(peer.id, { peer, relation })
    }
  }

  const relationFor = (peer, count, edgeParentId) => {
    if (self && self.parentSession === peer.id && self.inheritedEventCount === count) return 'parent'
    if (peer.parentSession === sid && peer.inheritedEventCount === count) return 'child'
    if (peer.id === edgeParentId) return 'source'
    return 'branch'
  }

  for (const s of byId.values()) {
    if (!s.parentSession || s.parentSession === s.id) continue
    const count = s.inheritedEventCount
    if (!Number.isSafeInteger(count) || count <= 0) {
      // Preserve existing unanchored disclosure for direct children with missing/invalid cut.
      if (s.parentSession === sid) {
        unanchoredBranches.push({
          inheritedEventCount: count,
          child: {
            id: s.id,
            title: s.title,
            cwd: s.cwd,
            workspaceId: s.workspaceId,
            relation: 'child',
          },
        })
      }
      continue
    }
    if ((shared.get(s.id) ?? 0) < count) continue

    registerPeer(count, s, relationFor(s, count, s.parentSession))
    const parentPeer = byId.get(s.parentSession)
    if (parentPeer) {
      registerPeer(count, parentPeer, relationFor(parentPeer, count, s.parentSession))
    }
  }

  const branches = [...unanchoredBranches]
  for (const [count, peersMap] of cutPeers.entries()) {
    const ordered = [...peersMap.values()].sort((a, b) => {
      const rp = RELATION_PRIORITY[a.relation] - RELATION_PRIORITY[b.relation]
      if (rp !== 0) return rp
      const ta = a.peer.createdAt ?? Number.POSITIVE_INFINITY
      const tb = b.peer.createdAt ?? Number.POSITIVE_INFINITY
      if (ta !== tb) return ta - tb
      return a.peer.id.localeCompare(b.peer.id)
    })
    for (const { peer, relation } of ordered) {
      branches.push({
        inheritedEventCount: count,
        child: {
          id: peer.id,
          title: peer.title,
          cwd: peer.cwd,
          workspaceId: peer.workspaceId,
          relation,
        },
      })
    }
  }

  return groupBranchPoints(Array.isArray(sourceEvents) ? sourceEvents : [], branches)
}
