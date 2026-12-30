/**
 * Incremental, allocation-light request trajectory state machine for DSH
 * running turns.
 *
 * Consumes `SessionEventWindow` snapshots from `binding.eventSource`:
 * - `append`: O(1) fold over newly appended entries (typically 1 event).
 * - `settle-assistant`: O(1) settlement of one assistant attempt.
 * - `prepend`: O(0) ignored (older history never alters the live turn tail).
 * - `replace` / revision gap: tail-bounded reverse scan to the latest
 *   `turn/start`, avoiding full-history scans even in 200+ turn sessions.
 *
 * Steady-state streaming deltas (`text-delta`, `reasoning-delta`, same-tool
 * `tool-call-delta`) mutate internal counters in place and report
 * `changed: false`, keeping React re-renders off the token hot path.
 */

export const TRACE_PHASE = Object.freeze({
  IDLE: 'idle',
  PREPARING: 'preparing',
  COMPACTING: 'compacting',
  TTFT: 'ttft',
  REASONING: 'reasoning',
  GENERATING: 'generating',
  PREPARING_TOOL: 'preparing_tool',
  TOOL_RUNNING: 'tool_running',
  WAITING_APPROVAL: 'waiting_approval',
  WAITING_USER: 'waiting_user',
  RETRYING: 'retrying',
  STEP_GAP: 'step_gap',
})

export const TRACE_MODES = Object.freeze({
  BAR: 'bar',       // Scheme A (default): inline pill + compact breadcrumb + expandable steps
  INLINE: 'inline', // Scheme B: strict single-line pill + hover/click popover
  OFF: 'off',       // Disabled: native DSH RunningStatus untouched
})

export const TRACE_MODE_STORAGE_KEY = 'dswb:request-trace-mode:v1'

const USER_WAIT_TOOLS = new Set(['ask_user_question', 'exit_plan_mode', 'request_user_input'])
const MAX_TAIL_SCAN = 2500

export function normalizeTraceMode(value) {
  if (value === TRACE_MODES.INLINE || value === TRACE_MODES.OFF || value === TRACE_MODES.BAR) {
    return value
  }
  return TRACE_MODES.BAR
}

function finiteTime(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

export function compactToolName(raw) {
  if (typeof raw !== 'string') return 'tool'
  const trimmed = raw.trim()
  if (!trimmed) return 'tool'
  // Shorten namespaced MCP tool identifiers such as `mcp__server__action` -> `action`
  let name = trimmed
  const dunder = name.lastIndexOf('__')
  if (dunder > 0 && dunder < name.length - 2) {
    name = name.slice(dunder + 2)
  } else {
    const slash = name.lastIndexOf('/')
    if (slash > 0 && slash < name.length - 1) name = name.slice(slash + 1)
  }
  if (name.length > 20) return `${name.slice(0, 19)}…`
  return name
}

export function formatPhaseDuration(ms) {
  const safe = Number.isFinite(ms) && ms > 0 ? ms : 0
  if (safe < 10_000) {
    return `${(safe / 1000).toFixed(1)}s`
  }
  const whole = Math.floor(safe / 1000)
  if (whole < 60) return `${whole}s`
  const minutes = Math.floor(whole / 60)
  const seconds = whole % 60
  if (minutes < 60) return `${minutes}m${seconds}s`
  const hours = Math.floor(minutes / 60)
  const remMin = minutes % 60
  return `${hours}h${remMin}m`
}

function extractRetryMeta(data) {
  const retry = Number.isSafeInteger(data?.retry) ? data.retry : 1
  const maximum = Number.isSafeInteger(data?.maxRetries)
    ? data.maxRetries
    : Number.isSafeInteger(data?.maximum)
      ? data.maximum
      : null
  const delayMs = finiteTime(data?.delayMs) ?? finiteTime(data?.delay) ?? 0
  const failure = data?.failure && typeof data.failure === 'object'
    ? data.failure
    : data?.error && typeof data.error === 'object'
      ? data.error
      : null
  const status = Number.isSafeInteger(failure?.status) ? failure.status : null
  const code = typeof failure?.code === 'string' && failure.code ? failure.code : null
  const message = typeof failure?.message === 'string' && failure.message ? failure.message.trim() : null
  let reason = ''
  if (status) reason = `HTTP ${status}`
  else if (code && code !== 'UNKNOWN') reason = code
  else if (message) reason = message.length > 32 ? `${message.slice(0, 31)}…` : message
  return { retry, maximum, delayMs, status, reason }
}

function isSubstantiveDelta(chunk) {
  if (!chunk || typeof chunk !== 'object') return false
  if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
    return typeof chunk.text === 'string' && chunk.text.trim() !== ''
  }
  if (chunk.type === 'tool-call-delta') {
    return Boolean(chunk.name) || (typeof chunk.argumentsDelta === 'string' && chunk.argumentsDelta !== '')
  }
  return false
}

function createStepRecord(stepNumber, startAt) {
  return {
    step: stepNumber,
    startAt,
    endAt: null,
    ttftStartAt: startAt,
    ttftMs: null,
    reasoningMs: 0,
    generatingMs: 0,
    preparingToolMs: 0,
    toolMs: 0,
    retryMs: 0,
    approvalMs: 0,
    retries: 0,
    retryReason: '',
    tools: [],
    preparingToolNames: [],
    activeSubPhase: { kind: TRACE_PHASE.TTFT, startAt },
  }
}

export class RequestTraceTracker {
  constructor() {
    this.reset()
    this.lastRevision = -1
  }

  reset(turn = null, startAt = null) {
    this.turn = turn
    this.turnStartAt = startAt
    this.phase = turn === null ? TRACE_PHASE.IDLE : TRACE_PHASE.PREPARING
    this.phaseStartAt = startAt ?? 0
    this.phaseMeta = {}
    this.steps = []
    this.currentStep = null
    this.openTools = new Map()
    this.openApprovals = new Map()
    this.openCompactionAt = null
    this.pendingRetry = null
    this.lastEventAt = startAt ?? 0
    this.lastChunkAt = 0
    this.turnClosed = false
    this.version = (this.version || 0) + 1
  }

  _closeActiveSubPhase(step, at) {
    if (!step || !step.activeSubPhase) return
    const { kind, startAt } = step.activeSubPhase
    const delta = at > startAt ? at - startAt : 0
    if (kind === TRACE_PHASE.REASONING) step.reasoningMs += delta
    else if (kind === TRACE_PHASE.GENERATING) step.generatingMs += delta
    else if (kind === TRACE_PHASE.PREPARING_TOOL) step.preparingToolMs += delta
    else if (kind === TRACE_PHASE.TOOL_RUNNING) step.toolMs += delta
    else if (kind === TRACE_PHASE.RETRYING) step.retryMs += delta
    else if (kind === TRACE_PHASE.WAITING_APPROVAL || kind === TRACE_PHASE.WAITING_USER) {
      step.approvalMs += delta
    }
    step.activeSubPhase = null
  }

  _enterSubPhase(step, kind, at) {
    if (!step) return
    if (step.activeSubPhase && step.activeSubPhase.kind === kind) return
    this._closeActiveSubPhase(step, at)
    step.activeSubPhase = { kind, startAt: at }
  }

  _setPhase(phase, at, meta = {}) {
    const samePhase = this.phase === phase
    const nextMeta = meta
    let metaChanged = false
    const prevKeys = Object.keys(this.phaseMeta)
    const nextKeys = Object.keys(nextMeta)
    if (prevKeys.length !== nextKeys.length) {
      metaChanged = true
    } else {
      for (let i = 0; i < nextKeys.length; i += 1) {
        const k = nextKeys[i]
        if (this.phaseMeta[k] !== nextMeta[k]) {
          metaChanged = true
          break
        }
      }
    }
    if (samePhase && !metaChanged) return false
    if (!samePhase) {
      this.phase = phase
      this.phaseStartAt = at
    }
    this.phaseMeta = nextMeta
    this.version += 1
    return true
  }

  _ensureStep(turnNumber, stepNumber, at) {
    const stepNo = Number.isSafeInteger(stepNumber) && stepNumber > 0
      ? stepNumber
      : (this.currentStep ? this.currentStep.step : 1)
    if (this.turn === null) {
      this.turn = Number.isSafeInteger(turnNumber) ? turnNumber : 1
      this.turnStartAt = at
      this.turnClosed = false
    }
    if (this.currentStep && this.currentStep.step === stepNo) return this.currentStep
    if (this.currentStep && this.currentStep.endAt === null) {
      this._closeActiveSubPhase(this.currentStep, at)
      this.currentStep.endAt = at
    }
    const existing = this.steps.find((s) => s.step === stepNo)
    if (existing) {
      this.currentStep = existing
      return existing
    }
    const created = createStepRecord(stepNo, at)
    this.steps.push(created)
    this.currentStep = created
    return created
  }

  _recomputeToolPhase(at) {
    if (this.openCompactionAt !== null) {
      return this._setPhase(TRACE_PHASE.COMPACTING, this.openCompactionAt, {})
    }
    if (this.openApprovals.size > 0) {
      const latest = [...this.openApprovals.values()].at(-1)
      if (this.currentStep) this._enterSubPhase(this.currentStep, TRACE_PHASE.WAITING_APPROVAL, at)
      return this._setPhase(TRACE_PHASE.WAITING_APPROVAL, latest.startAt, {
        toolName: latest.toolName || '',
        count: this.openApprovals.size,
      })
    }
    if (this.openTools.size > 0) {
      let userWaitTool = null
      const activeNames = []
      let earliestStart = Infinity
      for (const tool of this.openTools.values()) {
        if (tool.startAt < earliestStart) earliestStart = tool.startAt
        if (USER_WAIT_TOOLS.has(tool.rawName)) userWaitTool = tool
        activeNames.push(tool.name)
      }
      if (userWaitTool) {
        if (this.currentStep) this._enterSubPhase(this.currentStep, TRACE_PHASE.WAITING_USER, at)
        return this._setPhase(TRACE_PHASE.WAITING_USER, userWaitTool.startAt, {
          toolName: userWaitTool.name,
        })
      }
      const stepTools = this.currentStep ? this.currentStep.tools : []
      const doneCount = stepTools.reduce((n, item) => n + (item.endAt !== null ? 1 : 0), 0)
      const totalCount = stepTools.length || this.openTools.size
      const phaseAt = Number.isFinite(earliestStart) ? earliestStart : at
      if (this.currentStep) this._enterSubPhase(this.currentStep, TRACE_PHASE.TOOL_RUNNING, at)
      const displayNames = activeNames.length <= 2
        ? activeNames.join(', ')
        : `${activeNames.slice(0, 2).join(', ')} 等${activeNames.length}项`
      return this._setPhase(TRACE_PHASE.TOOL_RUNNING, phaseAt, {
        toolName: displayNames || 'tool',
        toolNames: activeNames.join(', '),
        activeCount: this.openTools.size,
        doneCount,
        totalCount,
      })
    }
    return false
  }

  /** Fold a single durable or transient event. Returns true if visible state changed. */
  applyEvent(event) {
    if (!event || typeof event.type !== 'string') return false
    const at = finiteTime(event.time) ?? this.lastEventAt ?? Date.now()
    if (at > this.lastEventAt) this.lastEventAt = at
    const data = event.data && typeof event.data === 'object' ? event.data : {}

    switch (event.type) {
      case 'turn/start': {
        const turnNo = Number.isSafeInteger(data.turn) ? data.turn : (this.turn ?? 0) + 1
        this.reset(turnNo, at)
        return true
      }

      case 'turn/end': {
        if (this.currentStep && this.currentStep.endAt === null) {
          this._closeActiveSubPhase(this.currentStep, at)
          this.currentStep.endAt = at
        }
        this.openTools.clear()
        this.openApprovals.clear()
        this.openCompactionAt = null
        this.pendingRetry = null
        this.turnClosed = true
        return this._setPhase(TRACE_PHASE.IDLE, at, {})
      }

      case 'session/end-seed': {
        if (data.inherited === true) {
          this.reset(null, null)
          return true
        }
        return false
      }

      case 'compaction/start': {
        this.openCompactionAt = at
        return this._setPhase(TRACE_PHASE.COMPACTING, at, {})
      }

      case 'compaction/end': {
        if (this.openCompactionAt === null) return false
        this.openCompactionAt = null
        if (this.openApprovals.size > 0 || this.openTools.size > 0) {
          return this._recomputeToolPhase(at)
        }
        if (this.currentStep && this.currentStep.endAt === null) {
          return this._setPhase(this.currentStep.activeSubPhase?.kind || TRACE_PHASE.TTFT, at, {})
        }
        return this._setPhase(TRACE_PHASE.PREPARING, at, {})
      }

      case 'step/start': {
        this.openTools.clear()
        this.openApprovals.clear()
        this.pendingRetry = null
        const step = this._ensureStep(data.turn, data.step, at)
        step.startAt = at
        step.ttftStartAt = at
        step.activeSubPhase = { kind: TRACE_PHASE.TTFT, startAt: at }
        return this._setPhase(TRACE_PHASE.TTFT, at, { step: step.step })
      }

      case 'step/end': {
        let closedStep = false
        if (this.currentStep && this.currentStep.endAt === null) {
          this._closeActiveSubPhase(this.currentStep, at)
          this.currentStep.endAt = at
          closedStep = true
          this.version += 1
        }
        this.openTools.clear()
        this.openApprovals.clear()
        this.pendingRetry = null
        return this._setPhase(TRACE_PHASE.STEP_GAP, at, {}) || closedStep
      }

      case 'llm/retry': {
        const step = this._ensureStep(data.turn, data.step, at)
        const meta = extractRetryMeta(data)
        this.pendingRetry = { ...meta, at }
        step.retries += 1
        if (meta.reason) step.retryReason = meta.reason
        this._enterSubPhase(step, TRACE_PHASE.RETRYING, at)
        return this._setPhase(TRACE_PHASE.RETRYING, at, meta)
      }

      case 'llm/retry-started': {
        const step = this._ensureStep(data.turn, data.step, at)
        this._closeActiveSubPhase(step, at)
        const retryNum = Number.isSafeInteger(data.retry) ? data.retry : step.retries
        this.pendingRetry = null
        // Reset TTFT clock for the retried attempt
        step.ttftStartAt = at
        step.ttftMs = null
        step.activeSubPhase = { kind: TRACE_PHASE.TTFT, startAt: at }
        return this._setPhase(TRACE_PHASE.TTFT, at, { step: step.step, retry: retryNum })
      }

      case 'assistant/live-chunk': {
        const chunk = data.chunk
        if (!chunk || typeof chunk !== 'object') return false
        if (chunk.type === 'usage' || chunk.type === 'finish') return false
        const step = this._ensureStep(data.turn, data.step, at)
        this.lastChunkAt = at

        // Lock TTFT on the first substantive token or tool-call delta of this step
        let lockedTtft = false
        if (step.ttftMs === null && isSubstantiveDelta(chunk)) {
          step.ttftMs = Math.max(0, at - step.ttftStartAt)
          lockedTtft = true
        }

        if (chunk.type === 'reasoning-delta' || (chunk.type === 'block-start' && chunk.blockType === 'reasoning')) {
          if (chunk.type === 'reasoning-delta' && step.ttftMs === null) return false
          // Steady-state fast path: already in reasoning -> zero alloc, no UI update
          if (this.phase === TRACE_PHASE.REASONING && !lockedTtft) return false
          this._enterSubPhase(step, TRACE_PHASE.REASONING, at)
          return this._setPhase(TRACE_PHASE.REASONING, at, {}) || lockedTtft
        }

        if (chunk.type === 'text-delta' || (chunk.type === 'block-start' && chunk.blockType === 'text')) {
          if (chunk.type === 'text-delta' && step.ttftMs === null) return false
          // Steady-state fast path: already in generating -> zero alloc, no UI update
          if (this.phase === TRACE_PHASE.GENERATING && !lockedTtft) return false
          this._enterSubPhase(step, TRACE_PHASE.GENERATING, at)
          return this._setPhase(TRACE_PHASE.GENERATING, at, {}) || lockedTtft
        }

        if (chunk.type === 'tool-call-delta' || (chunk.type === 'block-start' && chunk.blockType === 'tool-call')) {
          const toolName = chunk.type === 'tool-call-delta' && chunk.name
            ? compactToolName(chunk.name)
            : (this.phase === TRACE_PHASE.PREPARING_TOOL ? this.phaseMeta.toolName || '' : '')
          if (toolName && !step.preparingToolNames.includes(toolName)) {
            step.preparingToolNames.push(toolName)
          }
          // Steady-state fast path: same tool streaming arguments -> zero alloc, no UI update
          if (this.phase === TRACE_PHASE.PREPARING_TOOL && this.phaseMeta.toolName === toolName && !lockedTtft) {
            return false
          }
          this._enterSubPhase(step, TRACE_PHASE.PREPARING_TOOL, at)
          return this._setPhase(TRACE_PHASE.PREPARING_TOOL, at, { toolName }) || lockedTtft
        }

        return lockedTtft
      }

      case 'assistant/message': {
        if (event.surfaceOp && event.surfaceOp !== 'append') return false
        const step = this._ensureStep(data.turn, data.step, at)
        this._closeActiveSubPhase(step, at)
        const content = Array.isArray(data.message?.content) ? data.message.content : []
        const hasTools = content.some((b) => b && b.type === 'tool-call')
        if (hasTools && this.openTools.size === 0 && this.openApprovals.size === 0) {
          const firstTool = content.find((b) => b && b.type === 'tool-call')
          const name = firstTool?.name ? compactToolName(firstTool.name) : ''
          this._enterSubPhase(step, TRACE_PHASE.TOOL_RUNNING, at)
          return this._setPhase(TRACE_PHASE.TOOL_RUNNING, at, {
            toolName: name || 'tool',
            toolNames: name || 'tool',
            activeCount: content.filter((b) => b && b.type === 'tool-call').length,
            doneCount: 0,
            totalCount: content.filter((b) => b && b.type === 'tool-call').length,
          })
        }
        return false
      }

      case 'tool/call': {
        const callId = typeof data.callId === 'string' ? data.callId : String(data.callId || '')
        if (!callId) return false
        const step = this._ensureStep(data.turn, data.step, at)
        const rawName = typeof data.name === 'string' ? data.name : 'tool'
        const name = compactToolName(rawName)
        let entry = this.openTools.get(callId)
        if (!entry) {
          entry = { callId, rawName, name, startAt: at, endAt: null, isError: false }
          this.openTools.set(callId, entry)
          step.tools.push(entry)
        }
        return this._recomputeToolPhase(at)
      }

      case 'tool/result': {
        const callId = data.message?.source?.callId ?? data.message?.toolCallId ?? data.callId
        const id = typeof callId === 'string' ? callId : ''
        if (!id) return false
        const entry = this.openTools.get(id)
        if (entry) {
          entry.endAt = at
          entry.isError = data.message?.isError === true || Boolean(data.error)
          this.openTools.delete(id)
        }
        if (this.openApprovals.size > 0 || this.openTools.size > 0) {
          return this._recomputeToolPhase(at)
        }
        if (this.currentStep) this._closeActiveSubPhase(this.currentStep, at)
        return this._setPhase(TRACE_PHASE.STEP_GAP, at, {})
      }

      case 'tool/ptc-dispatch-start': {
        const subId = typeof data.subCallId === 'string' ? data.subCallId : ''
        if (!subId) return false
        const step = this._ensureStep(data.turn, data.step, at)
        const rawName = typeof data.name === 'string' ? data.name : 'tool'
        const name = compactToolName(rawName)
        if (!this.openTools.has(subId)) {
          const entry = { callId: subId, rawName, name, startAt: at, endAt: null, isError: false }
          this.openTools.set(subId, entry)
          step.tools.push(entry)
        }
        return this._recomputeToolPhase(at)
      }

      case 'tool/ptc-dispatch': {
        const subId = typeof data.subCallId === 'string' ? data.subCallId : ''
        if (!subId) return false
        const entry = this.openTools.get(subId)
        if (entry) {
          entry.endAt = at
          entry.isError = data.isError === true || Boolean(data.error)
          this.openTools.delete(subId)
        }
        if (this.openApprovals.size > 0 || this.openTools.size > 0) {
          return this._recomputeToolPhase(at)
        }
        return false
      }

      case 'approval/asked': {
        const id = typeof data.id === 'string' ? data.id : String(data.id || '')
        if (!id) return false
        const toolName = typeof data.toolName === 'string'
          ? compactToolName(data.toolName)
          : typeof data.name === 'string'
            ? compactToolName(data.name)
            : ''
        this.openApprovals.set(id, { id, toolName, startAt: at })
        return this._recomputeToolPhase(at)
      }

      case 'approval/decided': {
        const id = typeof data.id === 'string' ? data.id : String(data.id || '')
        if (!id || !this.openApprovals.has(id)) return false
        this.openApprovals.delete(id)
        if (this.openApprovals.size > 0 || this.openTools.size > 0) {
          return this._recomputeToolPhase(at)
        }
        return this._setPhase(TRACE_PHASE.TOOL_RUNNING, at, { toolName: 'tool' })
      }

      default:
        return false
    }
  }

  /**
   * Tail-bounded rebuild from a complete event window: walks backwards only
   * to the latest `turn/start` (never scanning full multi-hundred-turn logs).
   */
  rebuildFromEntries(entries) {
    this.reset(null, null)
    if (!Array.isArray(entries) || entries.length === 0) return true

    const floor = Math.max(0, entries.length - MAX_TAIL_SCAN)
    let startIdx = -1
    for (let i = entries.length - 1; i >= floor; i -= 1) {
      const ev = entries[i]?.event ?? entries[i]
      if (!ev || typeof ev.type !== 'string') continue
      if (ev.type === 'turn/start') {
        startIdx = i
        break
      }
      if (ev.type === 'turn/end' || (ev.type === 'session/end-seed' && ev.data?.inherited === true)) {
        // Latest turn already ended; nothing active in the event log yet.
        this.turnClosed = true
        return true
      }
    }
    if (startIdx < 0) return true

    for (let i = startIdx; i < entries.length; i += 1) {
      const ev = entries[i]?.event ?? entries[i]
      if (ev) this.applyEvent(ev)
    }
    return true
  }

  /**
   * Consume a `SessionEventWindow` incrementally.
   * Returns `true` ONLY when visible trace state actually changed.
   */
  acceptWindow(window) {
    if (!window || typeof window !== 'object') return false
    const rev = typeof window.revision === 'number' ? window.revision : -1
    if (rev >= 0 && rev === this.lastRevision) return false

    const change = window.change
    const contiguous = this.lastRevision >= 0 && rev === this.lastRevision + 1

    if (contiguous && change && change.kind === 'prepend') {
      // Loading older pages never affects the live tail turn.
      this.lastRevision = rev
      return false
    }

    if (contiguous && change && change.kind === 'append') {
      this.lastRevision = rev
      let changed = false
      const added = Array.isArray(change.entries) ? change.entries : []
      for (let i = 0; i < added.length; i += 1) {
        const ev = added[i]?.event ?? added[i]
        if (ev && this.applyEvent(ev)) changed = true
      }
      return changed
    }

    if (contiguous && change && change.kind === 'settle-assistant') {
      this.lastRevision = rev
      const ev = change.entry?.event ?? change.entry
      return ev ? this.applyEvent(ev) : false
    }

    this.lastRevision = rev
    return this.rebuildFromEntries(window.entries)
  }

  /**
   * Compute a lightweight immutable display model at timestamp `now`.
   * Called ONLY on phase transitions or the throttled clock tick (250ms–1000ms).
   */
  buildView(now = Date.now(), { running = true, fallbackStartAt = null } = {}) {
    const effectiveNow = Number.isFinite(now) ? now : Date.now()

    // Fallback when running=true arrived before `turn/start` landed in eventSource
    const hasActiveTurn = this.turn !== null && !this.turnClosed && this.phase !== TRACE_PHASE.IDLE
    const phase = hasActiveTurn
      ? this.phase
      : (running ? TRACE_PHASE.PREPARING : TRACE_PHASE.IDLE)
    if (phase === TRACE_PHASE.IDLE) return null

    const phaseStartAt = hasActiveTurn
      ? (this.phaseStartAt || this.turnStartAt || fallbackStartAt || effectiveNow)
      : (fallbackStartAt || effectiveNow)
    const phaseElapsedMs = Math.max(0, effectiveNow - phaseStartAt)

    const currentStep = hasActiveTurn ? this.currentStep : null
    const stepNumber = currentStep ? currentStep.step : (this.steps.length || 1)
    const meta = hasActiveTurn ? this.phaseMeta : {}

    // Primary badge copy & tone
    let label = '准备请求中'
    let detail = ''
    let tone = 'ttft'
    let countdownSec = null

    switch (phase) {
      case TRACE_PHASE.PREPARING:
        label = '准备请求中'
        tone = 'ttft'
        break
      case TRACE_PHASE.COMPACTING:
        label = '压缩上下文中'
        tone = 'reason'
        break
      case TRACE_PHASE.TTFT:
        label = meta.retry ? '重试等待首字' : '等待首字'
        tone = 'ttft'
        break
      case TRACE_PHASE.REASONING:
        label = '深度思考中'
        tone = 'reason'
        break
      case TRACE_PHASE.GENERATING:
        label = '生成输出中'
        tone = 'gen'
        break
      case TRACE_PHASE.PREPARING_TOOL:
        label = '构建工具参数'
        detail = meta.toolName || ''
        tone = 'tool'
        break
      case TRACE_PHASE.TOOL_RUNNING: {
        label = '等待工具返回'
        const progress = meta.totalCount > 1 ? ` (${meta.doneCount}/${meta.totalCount})` : ''
        detail = meta.toolName ? `${meta.toolName}${progress}` : progress.trim()
        tone = 'tool'
        break
      }
      case TRACE_PHASE.WAITING_APPROVAL:
        label = '等待用户审批'
        detail = meta.toolName || ''
        tone = 'tool'
        break
      case TRACE_PHASE.WAITING_USER:
        label = '等待用户回复'
        tone = 'tool'
        break
      case TRACE_PHASE.RETRYING: {
        const retryTag = meta.maximum ? ` (${meta.retry}/${meta.maximum})` : (meta.retry ? ` (#${meta.retry})` : '')
        label = `等待重试${retryTag}`
        if (meta.delayMs > 0) {
          const remainMs = Math.max(0, (phaseStartAt + meta.delayMs) - effectiveNow)
          countdownSec = Math.ceil(remainMs / 1000)
          detail = `${countdownSec}s`
        } else if (meta.reason) {
          detail = meta.reason
        }
        tone = 'retry'
        break
      }
      case TRACE_PHASE.STEP_GAP:
        label = '准备下一步'
        tone = 'ttft'
        break
    }

    // Build step summaries (for Scheme A breadcrumb & expanded card, and Scheme B popover)
    let ttftSum = 0
    let ttftCount = 0
    let totalModelMs = 0
    let totalToolMs = 0
    let totalRetries = 0

    const steps = this.steps.map((s) => {
      const liveSub = s.activeSubPhase
      const liveDelta = liveSub ? Math.max(0, effectiveNow - liveSub.startAt) : 0
      const reasoningMs = s.reasoningMs + (liveSub?.kind === TRACE_PHASE.REASONING ? liveDelta : 0)
      const generatingMs = s.generatingMs + (liveSub?.kind === TRACE_PHASE.GENERATING ? liveDelta : 0)
      const preparingToolMs = s.preparingToolMs + (liveSub?.kind === TRACE_PHASE.PREPARING_TOOL ? liveDelta : 0)
      const toolMs = s.toolMs + (liveSub?.kind === TRACE_PHASE.TOOL_RUNNING ? liveDelta : 0)
      const retryMs = s.retryMs + (liveSub?.kind === TRACE_PHASE.RETRYING ? liveDelta : 0)
      const approvalMs = s.approvalMs + (
        (liveSub?.kind === TRACE_PHASE.WAITING_APPROVAL || liveSub?.kind === TRACE_PHASE.WAITING_USER) ? liveDelta : 0
      )
      const ttftMs = s.ttftMs !== null
        ? s.ttftMs
        : (liveSub?.kind === TRACE_PHASE.TTFT ? Math.max(0, effectiveNow - s.ttftStartAt) : null)
      const ttftDone = s.ttftMs !== null

      if (ttftDone) {
        ttftSum += s.ttftMs
        ttftCount += 1
      }
      totalModelMs += (ttftMs || 0) + reasoningMs + generatingMs + preparingToolMs
      totalToolMs += toolMs
      totalRetries += s.retries

      const totalMs = s.endAt !== null
        ? Math.max(0, s.endAt - s.startAt)
        : Math.max(0, effectiveNow - s.startAt)

      // Summarize tool calls by name (preserve order)
      const tools = s.tools.map((t) => ({
        callId: t.callId,
        name: t.name,
        done: t.endAt !== null,
        isError: t.isError,
        durationMs: t.endAt !== null ? Math.max(0, t.endAt - t.startAt) : Math.max(0, effectiveNow - t.startAt),
      }))

      return {
        step: s.step,
        isLive: s.endAt === null,
        totalMs,
        ttftMs,
        ttftDone,
        reasoningMs,
        generatingMs,
        preparingToolMs,
        toolMs,
        retryMs,
        approvalMs,
        retries: s.retries,
        retryReason: s.retryReason,
        tools,
        activeKind: liveSub?.kind || null,
      }
    })

    // Build compact breadcrumb items for the current step (Scheme A row 2)
    const activeStepView = steps.at(-1) || null
    const trail = []
    if (phase === TRACE_PHASE.PREPARING && !activeStepView) {
      trail.push({ kind: 'ttft', text: `准备请求 ${formatPhaseDuration(phaseElapsedMs)}`, active: true })
    } else if (phase === TRACE_PHASE.COMPACTING) {
      trail.push({ kind: 'reason', text: `压缩上下文 ${formatPhaseDuration(phaseElapsedMs)}`, active: true })
    } else if (activeStepView) {
      if (activeStepView.retryMs > 0 && phase !== TRACE_PHASE.RETRYING) {
        trail.push({ kind: 'retry', text: `重试 ${formatPhaseDuration(activeStepView.retryMs)}`, active: false })
      }
      if (phase === TRACE_PHASE.RETRYING) {
        const suffix = meta.reason ? `${meta.reason}，` : ''
        const cd = countdownSec !== null ? `${countdownSec}s 后重试` : formatPhaseDuration(phaseElapsedMs)
        trail.push({ kind: 'retry', text: `${suffix}${cd}`, active: true })
      } else {
        if (activeStepView.ttftMs !== null) {
          trail.push({
            kind: 'ttft',
            text: activeStepView.ttftDone
              ? `首字 ${formatPhaseDuration(activeStepView.ttftMs)}`
              : `等待模型首字 ${formatPhaseDuration(activeStepView.ttftMs)}`,
            active: !activeStepView.ttftDone && phase === TRACE_PHASE.TTFT,
          })
        }
        if (activeStepView.reasoningMs > 0 || phase === TRACE_PHASE.REASONING) {
          trail.push({
            kind: 'reason',
            text: `思考 ${formatPhaseDuration(activeStepView.reasoningMs)}`,
            active: phase === TRACE_PHASE.REASONING,
          })
        }
        if (activeStepView.preparingToolMs > 0 && phase === TRACE_PHASE.PREPARING_TOOL) {
          const tn = meta.toolName ? ` ${meta.toolName}` : ''
          trail.push({
            kind: 'tool',
            text: `构建${tn} ${formatPhaseDuration(phaseElapsedMs)}`,
            active: true,
          })
        }
        if (activeStepView.tools.length > 0 || phase === TRACE_PHASE.TOOL_RUNNING || phase === TRACE_PHASE.WAITING_APPROVAL || phase === TRACE_PHASE.WAITING_USER) {
          if (phase === TRACE_PHASE.WAITING_APPROVAL) {
            trail.push({
              kind: 'tool',
              text: `等待授权${meta.toolName ? ` ${meta.toolName}` : ''} ${formatPhaseDuration(phaseElapsedMs)}`,
              active: true,
            })
          } else if (phase === TRACE_PHASE.WAITING_USER) {
            trail.push({
              kind: 'tool',
              text: `等待回复 ${formatPhaseDuration(phaseElapsedMs)}`,
              active: true,
            })
          } else {
            const runningTool = activeStepView.tools.findLast((t) => !t.done)
            const tLabel = runningTool
              ? `工具 ${runningTool.name} ${formatPhaseDuration(runningTool.durationMs)}`
              : `工具 ×${activeStepView.tools.length} ${formatPhaseDuration(activeStepView.toolMs)}`
            trail.push({
              kind: 'tool',
              text: tLabel,
              active: phase === TRACE_PHASE.TOOL_RUNNING,
            })
          }
        }
        if (activeStepView.generatingMs > 0 || phase === TRACE_PHASE.GENERATING) {
          trail.push({
            kind: 'gen',
            text: `输出 ${formatPhaseDuration(activeStepView.generatingMs)}`,
            active: phase === TRACE_PHASE.GENERATING,
          })
        }
        if (phase === TRACE_PHASE.STEP_GAP) {
          trail.push({
            kind: 'ttft',
            text: '准备下一步',
            active: true,
          })
        }
      }
    }

    const previousSteps = steps.length > 1 ? steps.slice(0, -1) : []
    const lastSettledTtftMs = activeStepView?.ttftDone
      ? activeStepView.ttftMs
      : (ttftCount > 0 ? Math.round(ttftSum / ttftCount) : null)

    return {
      turn: this.turn,
      stepNumber,
      stepCount: steps.length || 1,
      phase,
      tone,
      label,
      detail,
      phaseElapsedMs,
      phaseElapsedText: countdownSec !== null ? '' : formatPhaseDuration(phaseElapsedMs),
      countdownSec,
      avgTtftMs: ttftCount > 0 ? Math.round(ttftSum / ttftCount) : null,
      lastSettledTtftMs,
      totalModelMs,
      totalToolMs,
      totalRetries,
      previousSteps,
      trail,
      steps,
      meta,
    }
  }
}
