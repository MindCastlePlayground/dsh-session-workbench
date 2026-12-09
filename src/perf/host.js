import { appendFile, mkdir, readFile, rename, stat, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'

export const DEFAULT_PERF_INTERVAL_MS = 60_000
export const DEFAULT_MAX_LOG_BYTES = 2 * 1024 * 1024
const DEFAULT_SUMMARY_LIMIT = 60
const MAX_SUMMARY_LIMIT = 300
const MAX_TOP_ROUTES = 12
const MAX_CLIENT_METRICS = 32

function round2(n) {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0
}

function defaultPerfDir() {
  return process.env.DSH_WORKBENCH_PERF_DIR
    || process.env.DSH_SESSIONS_MANAGER_STAR_DIR
    || join(homedir(), '.dsh', 'sessions-manager')
}

function resolveEnvIntervalMs() {
  const raw = Number(process.env.DSH_WORKBENCH_PERF_INTERVAL_MS)
  if (Number.isFinite(raw) && raw >= 5_000 && raw <= 3_600_000) return Math.floor(raw)
  return DEFAULT_PERF_INTERVAL_MS
}

function sanitizeNumber(v, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const n = Number(v)
  if (!Number.isFinite(n)) return min
  return Math.min(max, Math.max(min, n))
}

function sanitizeShortString(v, maxLen = 96) {
  if (typeof v !== 'string') return ''
  return v.replace(/[\r\n\0]/g, ' ').trim().slice(0, maxLen)
}

export function sanitizeClientReport(raw, nowMs = Date.now()) {
  if (!raw || typeof raw !== 'object') return null
  const intervalMs = Math.round(sanitizeNumber(raw.intervalMs, 1, 3_600_000))
  const metrics = []
  if (Array.isArray(raw.metrics)) {
    for (const item of raw.metrics.slice(0, MAX_CLIENT_METRICS)) {
      if (!item || typeof item !== 'object') continue
      const name = sanitizeShortString(item.name, 64)
      if (!name) continue
      metrics.push({
        name,
        calls: Math.round(sanitizeNumber(item.calls, 0, 1e8)),
        totalMs: round2(sanitizeNumber(item.totalMs, 0, 3_600_000)),
        maxMs: round2(sanitizeNumber(item.maxMs, 0, 3_600_000)),
        slowCalls: Math.round(sanitizeNumber(item.slowCalls, 0, 1e8)),
      })
    }
  }
  const totalMainThreadMs = round2(sanitizeNumber(raw.totalMainThreadMs, 0, 3_600_000))
  const mainThreadPercent = intervalMs > 0 ? round2((totalMainThreadMs / intervalMs) * 100) : 0
  const loaf = raw.loaf && typeof raw.loaf === 'object'
    ? {
        totalFrames: Math.round(sanitizeNumber(raw.loaf.totalFrames, 0, 1e6)),
        pluginFrames: Math.round(sanitizeNumber(raw.loaf.pluginFrames, 0, 1e6)),
        pluginTotalMs: round2(sanitizeNumber(raw.loaf.pluginTotalMs, 0, 3_600_000)),
        pluginMaxMs: round2(sanitizeNumber(raw.loaf.pluginMaxMs, 0, 3_600_000)),
      }
    : null
  const memory = raw.memory && typeof raw.memory === 'object'
    ? {
        jsHeapUsedBytes: Math.round(sanitizeNumber(raw.memory.jsHeapUsedBytes, 0)),
        jsHeapTotalBytes: Math.round(sanitizeNumber(raw.memory.jsHeapTotalBytes, 0)),
      }
    : null
  const dom = raw.dom && typeof raw.dom === 'object'
    ? {
        totalNodes: Math.round(sanitizeNumber(raw.dom.totalNodes, 0, 1e7)),
        pluginNodes: Math.round(sanitizeNumber(raw.dom.pluginNodes, 0, 1e7)),
      }
    : null
  return {
    ts: new Date(nowMs).toISOString(),
    kind: 'client',
    clientId: sanitizeShortString(raw.clientId, 64) || 'default',
    hidden: raw.hidden === true,
    intervalMs,
    plugin: {
      totalCalls: Math.round(sanitizeNumber(raw.totalCalls, 0, 1e8)),
      totalMainThreadMs,
      mainThreadPercent,
      slowCalls: Math.round(sanitizeNumber(raw.slowCalls, 0, 1e8)),
      metrics,
    },
    ...(loaf ? { loaf } : {}),
    ...(memory ? { memory } : {}),
    ...(dom ? { dom } : {}),
  }
}

export function createPerfCollector(options = {}) {
  const dir = options.dir || defaultPerfDir()
  const logPath = join(dir, 'perf.jsonl')
  const backupPath = join(dir, 'perf.1.jsonl')
  const intervalMs = Number.isFinite(options.intervalMs) && options.intervalMs > 0
    ? Math.floor(options.intervalMs)
    : resolveEnvIntervalMs()
  const maxLogBytes = Number.isFinite(options.maxLogBytes) && options.maxLogBytes > 1024
    ? Math.floor(options.maxLogBytes)
    : DEFAULT_MAX_LOG_BYTES
  const buildStamp = typeof options.buildStamp === 'string' ? options.buildStamp : 'dev'
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const cpuUsage = typeof options.cpuUsage === 'function' ? options.cpuUsage : (prev) => process.cpuUsage(prev)
  const memoryUsage = typeof options.memoryUsage === 'function' ? options.memoryUsage : () => process.memoryUsage()
  const uptime = typeof options.uptime === 'function' ? options.uptime : () => process.uptime()
  const getCaches = typeof options.getCaches === 'function' ? options.getCaches : null

  const startedAt = new Date(now()).toISOString()
  let lastCpu = cpuUsage()
  let lastSampleAt = now()
  let timer = null
  let writeChain = Promise.resolve()
  let latestHost = null
  let latestClient = null

  // Per-interval buckets (reset on each host sample)
  let routeMap = new Map()
  let metricMap = new Map()

  function addBucket(map, key, durationMs) {
    const d = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0
    let entry = map.get(key)
    if (!entry) {
      entry = { name: key, calls: 0, totalMs: 0, maxMs: 0 }
      map.set(key, entry)
    }
    entry.calls += 1
    entry.totalMs += d
    if (d > entry.maxMs) entry.maxMs = d
  }

  function recordRoute(path, durationMs) {
    if (!path) return
    addBucket(routeMap, String(path), durationMs)
  }

  function recordMetric(name, durationMs) {
    if (!name) return
    addBucket(metricMap, String(name), durationMs)
  }

  function wrapRouteHandler(path, handler) {
    if (typeof handler !== 'function') return handler
    return async function perfWrappedRoute(req, res, ...rest) {
      const t0 = performance.now()
      try {
        return await handler(req, res, ...rest)
      } finally {
        recordRoute(path, performance.now() - t0)
      }
    }
  }

  function enqueueWrite(record) {
    const line = JSON.stringify(record) + '\n'
    writeChain = writeChain.then(async () => {
      await mkdir(dir, { recursive: true })
      try {
        const st = await stat(logPath)
        if (st.size + Buffer.byteLength(line) > maxLogBytes) {
          await rename(logPath, backupPath).catch(() => {})
        }
      } catch {
        // file does not exist yet
      }
      await appendFile(logPath, line, { encoding: 'utf8', mode: 0o600 })
    }).catch(() => {
      // Never let perf logging crash or block the host.
    })
    return writeChain
  }

  function buildHostSnapshot() {
    const tsMs = now()
    const elapsedMs = Math.max(1, tsMs - lastSampleAt)
    const diffCpu = cpuUsage(lastCpu)
    lastCpu = cpuUsage()
    lastSampleAt = tsMs

    const cpuMs = (diffCpu.user + diffCpu.system) / 1000
    const cpuPercent = round2((cpuMs / elapsedMs) * 100)
    const mem = memoryUsage()

    const routesSnapshot = [...routeMap.values()]
      .sort((a, b) => b.totalMs - a.totalMs)
    routeMap = new Map()

    let routeCalls = 0
    let routeTotalMs = 0
    let routeMaxMs = 0
    for (const r of routesSnapshot) {
      routeCalls += r.calls
      routeTotalMs += r.totalMs
      if (r.maxMs > routeMaxMs) routeMaxMs = r.maxMs
    }

    const metricsSnapshot = [...metricMap.values()]
      .sort((a, b) => b.totalMs - a.totalMs)
      .slice(0, MAX_TOP_ROUTES)
      .map((m) => ({
        name: m.name,
        calls: m.calls,
        totalMs: round2(m.totalMs),
        maxMs: round2(m.maxMs),
      }))
    metricMap = new Map()

    let caches = null
    if (getCaches) {
      try {
        const rawCaches = getCaches()
        if (rawCaches && typeof rawCaches === 'object') caches = rawCaches
      } catch {
        caches = null
      }
    }

    return {
      ts: new Date(tsMs).toISOString(),
      kind: 'host',
      buildStamp,
      intervalMs: Math.round(elapsedMs),
      process: {
        pid: process.pid,
        cpuPercent,
        cpuMs: round2(cpuMs),
        rssBytes: mem.rss || 0,
        heapUsedBytes: mem.heapUsed || 0,
        heapTotalBytes: mem.heapTotal || 0,
        externalBytes: mem.external || 0,
        uptimeSec: Math.round(uptime() || 0),
      },
      plugin: {
        routeCalls,
        routeTotalMs: round2(routeTotalMs),
        routeMaxMs: round2(routeMaxMs),
        topRoutes: routesSnapshot.slice(0, MAX_TOP_ROUTES).map((r) => ({
          path: r.name,
          calls: r.calls,
          totalMs: round2(r.totalMs),
          maxMs: round2(r.maxMs),
        })),
        ...(metricsSnapshot.length ? { metrics: metricsSnapshot } : {}),
        ...(caches ? { caches } : {}),
      },
    }
  }

  async function sampleHost() {
    const entry = buildHostSnapshot()
    latestHost = entry
    await enqueueWrite(entry)
    return entry
  }

  async function recordClientReport(raw) {
    const entry = sanitizeClientReport(raw, now())
    if (!entry) return null
    latestClient = entry
    await enqueueWrite(entry)
    return entry
  }

  async function readRawLog() {
    await writeChain
    try {
      return await readFile(logPath, 'utf8')
    } catch {
      return ''
    }
  }

  async function readSummary(opts = {}) {
    await writeChain
    const rawLimit = opts && opts.limit
    const hasLimit = rawLimit !== undefined && rawLimit !== null && String(rawLimit).trim() !== ''
    const parsedLimit = hasLimit ? Number(rawLimit) : NaN
    const limit = Math.min(
      MAX_SUMMARY_LIMIT,
      Math.max(1, Number.isFinite(parsedLimit) ? Math.floor(parsedLimit) : DEFAULT_SUMMARY_LIMIT),
    )
    let logBytes = 0
    let backupBytes = 0
    try { logBytes = (await stat(logPath)).size } catch {}
    try { backupBytes = (await stat(backupPath)).size } catch {}

    const raw = await readRawLog()
    const lines = raw ? raw.split('\n').filter(Boolean) : []
    const parsed = []
    for (let i = lines.length - 1; i >= 0 && parsed.length < limit; i--) {
      try {
        const obj = JSON.parse(lines[i])
        if (obj && typeof obj === 'object') parsed.push(obj)
      } catch {
        // skip corrupted line
      }
    }

    const hostEntry = latestHost || parsed.find((e) => e.kind === 'host') || null
    const clientEntry = latestClient || parsed.find((e) => e.kind === 'client') || null

    return {
      ok: true,
      logPath,
      backupPath,
      logBytes,
      backupBytes,
      totalLines: lines.length,
      intervalMs,
      startedAt,
      latestHost: hostEntry,
      latestClient: clientEntry,
      entries: parsed,
    }
  }

  async function clear() {
    writeChain = writeChain.then(async () => {
      latestHost = null
      latestClient = null
      await unlink(logPath).catch(() => {})
      await unlink(backupPath).catch(() => {})
    }).catch(() => {})
    await writeChain
    return { ok: true, logPath }
  }

  function start() {
    if (timer) return
    timer = setInterval(() => {
      void sampleHost()
    }, intervalMs)
    if (typeof timer.unref === 'function') timer.unref()
  }

  function stop() {
    if (!timer) return
    clearInterval(timer)
    timer = null
  }

  return {
    logPath,
    backupPath,
    intervalMs,
    recordRoute,
    recordMetric,
    wrapRouteHandler,
    sampleHost,
    recordClientReport,
    readRawLog,
    readSummary,
    clear,
    start,
    stop,
  }
}
