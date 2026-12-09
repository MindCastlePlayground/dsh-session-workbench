export const DEFAULT_CLIENT_PERF_INTERVAL_MS = 60_000
const SLOW_CALL_THRESHOLD_MS = 16
const MAX_REPORTED_METRICS = 24

function round2(n) {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0
}

function nowMs() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now()
}

function makeClientId() {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return 'c-' + crypto.randomUUID().slice(0, 8)
    }
  } catch {}
  return 'c-' + Math.random().toString(36).slice(2, 10)
}

const CLIENT_ID = makeClientId()
let metricsMap = new Map()
let loafState = { totalFrames: 0, pluginFrames: 0, pluginTotalMs: 0, pluginMaxMs: 0 }
let lastFlushAt = Date.now()
let activeReporter = null

export function recordClientPerf(name, durationMs) {
  if (!name) return
  const d = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0
  let entry = metricsMap.get(name)
  if (!entry) {
    entry = { name: String(name), calls: 0, totalMs: 0, maxMs: 0, slowCalls: 0 }
    metricsMap.set(name, entry)
  }
  entry.calls += 1
  entry.totalMs += d
  if (d > entry.maxMs) entry.maxMs = d
  if (d >= SLOW_CALL_THRESHOLD_MS) entry.slowCalls += 1
}

export function measureClientPerf(name, fn) {
  const t0 = nowMs()
  try {
    return fn()
  } finally {
    recordClientPerf(name, nowMs() - t0)
  }
}

function isPluginScriptUrl(url) {
  if (typeof url !== 'string' || !url) return false
  return url.includes('dsh-session-workbench') || url.includes('dsh-sessions-manager')
}

function sampleDomCounts() {
  if (typeof document === 'undefined') return null
  try {
    const totalNodes = document.getElementsByTagName('*').length
    const pluginNodes = document.querySelectorAll(
      '[class*="dsm-"], [class*="dsh-ws-"], [data-dsm-root], [data-dsh-ws-root], .dsm-sb-badge, .dsm-search-overlay',
    ).length
    return { totalNodes, pluginNodes }
  } catch {
    return null
  }
}

function sampleMemory() {
  if (typeof performance === 'undefined') return null
  const mem = performance.memory
  if (!mem || typeof mem.usedJSHeapSize !== 'number') return null
  return {
    jsHeapUsedBytes: mem.usedJSHeapSize,
    jsHeapTotalBytes: mem.totalJSHeapSize || 0,
  }
}

export function buildClientPerfSnapshot(now = Date.now()) {
  const intervalMs = Math.max(1, now - lastFlushAt)
  lastFlushAt = now

  const list = [...metricsMap.values()].sort((a, b) => b.totalMs - a.totalMs)
  metricsMap = new Map()

  let totalCalls = 0
  let totalMainThreadMs = 0
  let slowCalls = 0
  for (const m of list) {
    totalCalls += m.calls
    totalMainThreadMs += m.totalMs
    slowCalls += m.slowCalls
  }

  const loaf = { ...loafState }
  loafState = { totalFrames: 0, pluginFrames: 0, pluginTotalMs: 0, pluginMaxMs: 0 }

  const memory = sampleMemory()
  const dom = sampleDomCounts()

  return {
    clientId: CLIENT_ID,
    hidden: typeof document !== 'undefined' ? document.hidden === true : false,
    intervalMs,
    totalCalls,
    totalMainThreadMs: round2(totalMainThreadMs),
    slowCalls,
    metrics: list.slice(0, MAX_REPORTED_METRICS).map((m) => ({
      name: m.name,
      calls: m.calls,
      totalMs: round2(m.totalMs),
      maxMs: round2(m.maxMs),
      slowCalls: m.slowCalls,
    })),
    ...(loaf.totalFrames > 0 || loaf.pluginFrames > 0 ? { loaf } : {}),
    ...(memory ? { memory } : {}),
    ...(dom ? { dom } : {}),
  }
}

export async function flushClientPerfReport() {
  if (typeof activeReporter === 'function') return activeReporter()
  return null
}

export function applyPerfClient(ctx, options = {}) {
  const intervalMs = Number.isFinite(options.intervalMs) && options.intervalMs >= 5_000
    ? Math.floor(options.intervalMs)
    : DEFAULT_CLIENT_PERF_INTERVAL_MS
  const send = typeof options.send === 'function'
    ? options.send
    : async (payload) => {
        if (typeof fetch !== 'function') return
        await fetch('/archived-sessions/perf/report', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        }).catch(() => {})
      }

  const runReport = async () => {
    const snapshot = buildClientPerfSnapshot()
    try {
      await send(snapshot)
    } catch {
      // Never disturb the UI on perf telemetry errors.
    }
    return snapshot
  }

  const setup = () => {
    lastFlushAt = Date.now()
    activeReporter = runReport

    let loafObserver = null
    if (typeof PerformanceObserver === 'function') {
      try {
        const supported = PerformanceObserver.supportedEntryTypes
        if (Array.isArray(supported) && supported.includes('long-animation-frame')) {
          loafObserver = new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) {
              loafState.totalFrames += 1
              const scripts = Array.isArray(entry.scripts) ? entry.scripts : []
              let pluginMs = 0
              for (const s of scripts) {
                if (isPluginScriptUrl(s && s.sourceURL)) {
                  pluginMs += Number(s.duration) || 0
                }
              }
              if (pluginMs > 0) {
                loafState.pluginFrames += 1
                loafState.pluginTotalMs += pluginMs
                if (pluginMs > loafState.pluginMaxMs) loafState.pluginMaxMs = pluginMs
              }
            }
          })
          loafObserver.observe({ type: 'long-animation-frame', buffered: false })
        }
      } catch {
        loafObserver = null
      }
    }

    const timer = setInterval(() => {
      void runReport()
    }, intervalMs)

    return () => {
      clearInterval(timer)
      if (loafObserver) {
        try { loafObserver.disconnect() } catch {}
      }
      if (activeReporter === runReport) activeReporter = null
    }
  }

  if (ctx && typeof ctx.effect === 'function') {
    ctx.effect(setup, 'dsh-session-workbench: perf client')
    return
  }
  return setup()
}
