export const TIMESTAMPS_PROJECTION_KEY = 'dswbTimestamps'
export const TIMESTAMPS_STATE_VERSION = 2

export class SessionEventType {
  static USER_MESSAGE = 'user/message'
  static ASSISTANT_MESSAGE = 'assistant/message'
  static TURN_START = 'turn/start'
  static TURN_END = 'turn/end'
  static TURN_ERROR = 'turn/error'
  static SESSION_ERROR = 'session/error'
  static AGENT_ERROR = 'agent/error'
  static ERROR = 'error'
  static APPROVAL_ASKED = 'approval/asked'
  static APPROVAL_DECIDED = 'approval/decided'
  static TOOL_CALL = 'tool/call'
  static TOOL_RESULT = 'tool/result'
  static PTC_START = 'tool/ptc-dispatch-start'
  static PTC_RESULT = 'tool/ptc-dispatch'
  static JOB_STARTED = 'job/started'
  static JOB_CREATED = 'job/created'
  static JOB_COMPLETED = 'job/completed'
  static JOB_FAILED = 'job/failed'
  static JOB_KILLED = 'job/killed'
  static JOB_EXITED = 'job/exited'
}

export class SourceKind {
  static USER = 'user'
  static QUESTION_REPLY = 'user-question-reply'
}

export class ToolName {
  static ASK_USER_QUESTION = 'ask_user_question'
  static EXIT_PLAN_MODE = 'exit_plan_mode'
}

export class RequestPrefix {
  static APPROVAL = 'a:'
  static TOOL = 't:'
}

export class ToolErrorCode {
  static OUTCOME_UNKNOWN = 'TOOL_OUTCOME_UNKNOWN'
}

function finiteTime(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPendingToolContent(content) {
  if (!Array.isArray(content)) return false
  const textBlock = content.find((block) => block && block.type === 'text')
  if (!textBlock || typeof textBlock.text !== 'string') return false
  try {
    const parsed = JSON.parse(textBlock.text)
    return isPlainObject(parsed) && parsed.pending === true
  } catch {
    return false
  }
}

function extractErrorTextFromPayload(err) {
  if (!err) return ''
  if (typeof err === 'string') return err.trim()
  if (typeof err === 'object') {
    const parts = [
      typeof err.code === 'string' ? err.code.trim() : '',
      typeof err.message === 'string' ? err.message.trim() : '',
      typeof err.reason === 'string' ? err.reason.trim() : '',
      typeof err.detail === 'string' ? err.detail.trim() : '',
    ].filter(Boolean)
    if (parts.length) return [...new Set(parts)].join(': ')
  }
  return ''
}

function detectTurnEndFailure(data) {
  if (!isPlainObject(data)) return { failed: false, errorText: null }
  const reasonObj = isPlainObject(data.reason) ? data.reason : null
  const reasonKind = typeof reasonObj?.kind === 'string' ? reasonObj.kind : null
  const explicitFailed =
    reasonKind === 'error'
    || data.failed === true
    || data.status === 'error'
    || data.status === 'failed'
    || data.outcome === 'error'
    || data.outcome === 'failed'
    || data.stopReason === 'error'
    || data.error != null
    || (typeof data.errorMessage === 'string' && data.errorMessage.trim() !== '')
    || (reasonKind === 'aborted' && (reasonObj?.error != null || data.error != null || Boolean(data.errorMessage)))
  if (!explicitFailed) return { failed: false, errorText: null }
  const raw = extractErrorTextFromPayload(reasonObj?.error)
    || extractErrorTextFromPayload(data.error)
    || (typeof data.errorMessage === 'string' ? data.errorMessage.trim() : '')
    || extractErrorTextFromPayload(reasonObj)
    || (typeof data.reason === 'string' ? data.reason.trim() : '')
    || (typeof data.message === 'string' ? data.message.trim() : '')
  const normalized = raw.replace(/\s+/g, ' ').trim()
  return {
    failed: true,
    errorText: normalized ? (normalized.length > 120 ? `${normalized.slice(0, 119)}…` : normalized) : null,
  }
}

function sameView(left, right) {
  return left.lastUserAt === right.lastUserAt
    && left.lastFinishedAt === right.lastFinishedAt
    && left.pendingRequestAt === right.pendingRequestAt
    && left.lastTurnFailed === right.lastTurnFailed
    && left.lastErrorText === right.lastErrorText
    && left.activeBgJobs === right.activeBgJobs
}

function upsertRequest(requests, id, at, continued) {
  const index = requests.findIndex((entry) => entry.id === id)
  if (index >= 0) {
    const existing = requests[index]
    const nextContinued = existing.continued || continued
    const nextAt = existing.at
    if (existing.continued === nextContinued && existing.at === nextAt) return requests
    const copy = requests.slice()
    copy[index] = { id, at: nextAt, continued: nextContinued }
    return copy
  }
  return [...requests, { id, at, continued }]
}

function removeRequest(requests, id) {
  if (!requests.some((entry) => entry.id === id)) return requests
  return requests.filter((entry) => entry.id !== id)
}

function clearTurnScopedRequests(requests) {
  if (!requests.some((entry) => !entry.continued)) return requests
  return requests.filter((entry) => entry.continued)
}

function parseView(raw) {
  if (!isPlainObject(raw)) {
    throw new TypeError('dswbTimestamps view must be an object')
  }
  return {
    lastUserAt: finiteTime(raw.lastUserAt),
    lastFinishedAt: finiteTime(raw.lastFinishedAt),
    pendingRequestAt: finiteTime(raw.pendingRequestAt),
    lastTurnFailed: raw.lastTurnFailed === true,
    lastErrorText: typeof raw.lastErrorText === 'string' && raw.lastErrorText ? raw.lastErrorText : null,
    activeBgJobs: Number.isSafeInteger(raw.activeBgJobs) && raw.activeBgJobs >= 0 ? raw.activeBgJobs : 0,
  }
}

function parseState(raw) {
  if (!isPlainObject(raw) || !Array.isArray(raw.requests)) {
    throw new TypeError('dswbTimestamps state must carry view and requests')
  }
  const view = parseView(raw.view)
  const requests = []
  for (const entry of raw.requests) {
    if (!isPlainObject(entry) || typeof entry.id !== 'string') {
      throw new TypeError('dswbTimestamps request entry is invalid')
    }
    const at = finiteTime(entry.at)
    if (at === null) throw new TypeError('dswbTimestamps request timestamp must be finite')
    requests.push({
      id: entry.id,
      at,
      continued: entry.continued === true,
    })
  }
  const bgJobs = Array.isArray(raw.bgJobs) ? raw.bgJobs.filter((id) => typeof id === 'string' && id) : []
  return { view, requests, bgJobs, turnSawError: raw.turnSawError === true }
}

/** Init state for one session. */
export function initTimestampState() {
  return {
    view: {
      lastUserAt: null,
      lastFinishedAt: null,
      pendingRequestAt: null,
      lastTurnFailed: false,
      lastErrorText: null,
      activeBgJobs: 0,
    },
    requests: [],
    bgJobs: [],
    turnSawError: false,
  }
}

/** Pure fold over committed session events computing per-state timestamps, error & bg-job state. */
export function applyTimestampEvent(state, event) {
  if (!event || typeof event.type !== 'string') return state
  const eventAt = finiteTime(event.time)
  let nextUserAt = state.view.lastUserAt
  let nextFinishedAt = state.view.lastFinishedAt
  let nextTurnFailed = state.view.lastTurnFailed === true
  let nextErrorText = state.view.lastErrorText ?? null
  let nextRequests = state.requests
  let nextBgJobs = Array.isArray(state.bgJobs) ? state.bgJobs : []
  let nextTurnSawError = state.turnSawError === true

  switch (event.type) {
    case SessionEventType.USER_MESSAGE: {
      const source = event.data?.source
      if (source?.kind === SourceKind.USER && eventAt !== null) {
        nextUserAt = eventAt
        nextTurnFailed = false
        nextErrorText = null
        nextTurnSawError = false
      } else if (source?.kind === SourceKind.QUESTION_REPLY && typeof source.callId === 'string') {
        nextRequests = removeRequest(nextRequests, RequestPrefix.TOOL + source.callId)
      }
      break
    }
    case SessionEventType.ASSISTANT_MESSAGE: {
      if (eventAt !== null) nextFinishedAt = eventAt
      break
    }
    case SessionEventType.TURN_START: {
      nextRequests = clearTurnScopedRequests(nextRequests)
      nextTurnFailed = false
      nextErrorText = null
      nextTurnSawError = false
      break
    }
    case SessionEventType.TURN_END: {
      if (eventAt !== null) nextFinishedAt = eventAt
      nextRequests = clearTurnScopedRequests(nextRequests)
      const detected = detectTurnEndFailure(event.data)
      if (detected.failed) {
        nextTurnFailed = true
        nextErrorText = detected.errorText ?? nextErrorText
      } else if (!nextTurnSawError) {
        nextTurnFailed = false
        nextErrorText = null
      }
      break
    }
    case SessionEventType.TURN_ERROR:
    case SessionEventType.SESSION_ERROR:
    case SessionEventType.AGENT_ERROR:
    case SessionEventType.ERROR: {
      nextTurnFailed = true
      nextTurnSawError = true
      const raw = extractErrorTextFromPayload(event.data?.error)
        || extractErrorTextFromPayload(event.data)
      const normalized = raw.replace(/\s+/g, ' ').trim()
      if (normalized) {
        nextErrorText = normalized.length > 120 ? `${normalized.slice(0, 119)}…` : normalized
      }
      if (eventAt !== null) nextFinishedAt = eventAt
      break
    }
    case SessionEventType.JOB_STARTED:
    case SessionEventType.JOB_CREATED: {
      const jobId = typeof event.data?.jobId === 'string' ? event.data.jobId : (typeof event.data?.id === 'string' ? event.data.id : null)
      if (jobId && !nextBgJobs.includes(jobId)) {
        nextBgJobs = [...nextBgJobs, jobId]
      }
      break
    }
    case SessionEventType.JOB_COMPLETED:
    case SessionEventType.JOB_FAILED:
    case SessionEventType.JOB_KILLED:
    case SessionEventType.JOB_EXITED: {
      const jobId = typeof event.data?.jobId === 'string' ? event.data.jobId : (typeof event.data?.id === 'string' ? event.data.id : null)
      if (jobId && nextBgJobs.includes(jobId)) {
        nextBgJobs = nextBgJobs.filter((id) => id !== jobId)
      }
      break
    }
    case SessionEventType.APPROVAL_ASKED: {
      const id = event.data?.id
      if (typeof id === 'string' && eventAt !== null) {
        nextRequests = upsertRequest(nextRequests, RequestPrefix.APPROVAL + id, eventAt, false)
      }
      break
    }
    case SessionEventType.APPROVAL_DECIDED: {
      const id = event.data?.id
      if (typeof id === 'string') {
        nextRequests = removeRequest(nextRequests, RequestPrefix.APPROVAL + id)
      }
      break
    }
    case SessionEventType.TOOL_CALL: {
      const name = event.data?.name
      const callId = event.data?.callId
      if (
        (name === ToolName.ASK_USER_QUESTION || name === ToolName.EXIT_PLAN_MODE)
        && typeof callId === 'string'
        && eventAt !== null
      ) {
        nextRequests = upsertRequest(nextRequests, RequestPrefix.TOOL + callId, eventAt, false)
      }
      break
    }
    case SessionEventType.TOOL_RESULT: {
      const callId = event.data?.message?.toolCallId ?? event.data?.message?.source?.callId
      if (typeof callId === 'string') {
        const key = RequestPrefix.TOOL + callId
        const isContinued = isPendingToolContent(event.data?.message?.content)
          || event.data?.error?.code === ToolErrorCode.OUTCOME_UNKNOWN
        if (isContinued) {
          const existing = nextRequests.find((entry) => entry.id === key)
          if (existing || eventAt !== null) {
            nextRequests = upsertRequest(nextRequests, key, existing ? existing.at : eventAt, true)
          }
        } else {
          nextRequests = removeRequest(nextRequests, key)
        }
      }
      break
    }
    case SessionEventType.PTC_START: {
      const subCallId = event.data?.subCallId
      if (event.data?.name === ToolName.ASK_USER_QUESTION && typeof subCallId === 'string' && eventAt !== null) {
        nextRequests = upsertRequest(nextRequests, RequestPrefix.TOOL + subCallId, eventAt, false)
      }
      break
    }
    case SessionEventType.PTC_RESULT: {
      const subCallId = event.data?.subCallId
      if (event.data?.name === ToolName.ASK_USER_QUESTION && typeof subCallId === 'string') {
        const key = RequestPrefix.TOOL + subCallId
        const isPending = event.data?.isError !== true && isPendingToolContent(event.data?.content)
        if (isPending) {
          const existing = nextRequests.find((entry) => entry.id === key)
          if (existing || eventAt !== null) {
            nextRequests = upsertRequest(nextRequests, key, existing ? existing.at : eventAt, true)
          }
        } else {
          nextRequests = removeRequest(nextRequests, key)
        }
      }
      break
    }
    default:
      return state
  }

  const nextPendingAt = nextRequests.length > 0 ? nextRequests[nextRequests.length - 1].at : null
  const candidateView = {
    lastUserAt: nextUserAt,
    lastFinishedAt: nextFinishedAt,
    pendingRequestAt: nextPendingAt,
    lastTurnFailed: nextTurnFailed,
    lastErrorText: nextErrorText,
    activeBgJobs: nextBgJobs.length,
  }
  const viewChanged = !sameView(state.view, candidateView)
  if (!viewChanged && nextRequests === state.requests && nextBgJobs === state.bgJobs && nextTurnSawError === (state.turnSawError === true)) return state
  return {
    view: viewChanged ? candidateView : state.view,
    requests: nextRequests,
    bgJobs: nextBgJobs,
    turnSawError: nextTurnSawError,
  }
}

export const timestampsProjectionDefinition = {
  key: TIMESTAMPS_PROJECTION_KEY,
  stateVersion: TIMESTAMPS_STATE_VERSION,
  stateSchema: { parse: parseState },
  init: initTimestampState,
  apply: applyTimestampEvent,
  wire: {
    viewSchema: { parse: parseView },
    view: (state) => state.view,
    summary: true,
  },
}

/** Register the summary timestamp projection on the host context when sessionProjections exists. */
export function registerTimestampsProjection(ctx) {
  if (!ctx || typeof ctx.inject !== 'function') return
  ctx.inject(['sessionProjections'], (scope) => {
    const registry = scope?.sessionProjections ?? scope?.get?.('sessionProjections')
    if (!registry || typeof registry.register !== 'function') return undefined
    let disposed = false
    let resolvedHandle = null
    const disposeHandle = (target) => {
      if (typeof target === 'function') {
        void target()
      } else if (target && typeof target.dispose === 'function') {
        void target.dispose()
      }
    }
    try {
      const handle = registry.register(timestampsProjectionDefinition)
      if (handle && typeof handle.then === 'function') {
        handle.then(
          (res) => {
            if (disposed) disposeHandle(res)
            else resolvedHandle = res
          },
          () => {
            // Projection registration failure should not crash the workbench host plugin.
          },
        )
      } else {
        resolvedHandle = handle
      }
    } catch {
      // Projection registration failure should not crash the workbench host plugin.
    }
    return () => {
      disposed = true
      const target = resolvedHandle
      resolvedHandle = null
      disposeHandle(target)
    }
  })
}
