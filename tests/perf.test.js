import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPerfCollector, sanitizeClientReport } from '../src/perf/host.js'
import { applyPerfClient, buildClientPerfSnapshot, flushClientPerfReport, measureClientPerf, recordClientPerf } from '../src/perf/client.js'

test('createPerfCollector samples host metrics, wraps routes, and writes JSONL summary', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-perf-test-'))
  try {
    let clock = 1_700_000_000_000
    let cpuStep = 0
    const collector = createPerfCollector({
      dir,
      intervalMs: 60_000,
      buildStamp: '1.12.1+test',
      now: () => clock,
      cpuUsage: (prev) => {
        if (!prev) return { user: 100_000, system: 50_000 }
        cpuStep += 1
        return { user: 20_000 * cpuStep, system: 10_000 * cpuStep }
      },
      memoryUsage: () => ({ rss: 80_000_000, heapUsed: 30_000_000, heapTotal: 50_000_000, external: 1_000_000 }),
      uptime: () => 123,
      getCaches: () => ({ metaCache: 12, activeClients: 2 }),
    })

    const wrapped = collector.wrapRouteHandler('/archived-sessions/sessions', async () => 'ok')
    assert.equal(await wrapped({}, {}), 'ok')
    collector.recordRoute('/archived-sessions/storage', 42.5)
    collector.recordMetric('timestamps.fold', 3.2)

    clock += 10_000
    const entry = await collector.sampleHost()
    assert.equal(entry.kind, 'host')
    assert.equal(entry.intervalMs, 10_000)
    assert.equal(entry.process.cpuPercent, 0.3)
    assert.equal(entry.process.rssBytes, 80_000_000)
    assert.equal(entry.plugin.routeCalls, 2)
    assert.equal(entry.plugin.topRoutes[0].path, '/archived-sessions/storage')
    assert.equal(entry.plugin.caches.metaCache, 12)

    // Subsequent sample resets per-interval route counters
    clock += 10_000
    const entry2 = await collector.sampleHost()
    assert.equal(entry2.plugin.routeCalls, 0)

    const summary = await collector.readSummary({ limit: 10 })
    assert.equal(summary.ok, true)
    assert.equal(summary.totalLines, 2)
    assert.equal(summary.entries.length, 2)
    assert.equal(summary.latestHost.ts, entry2.ts)
    assert.ok(summary.logBytes > 0)

    const raw = await collector.readRawLog()
    assert.equal(raw.trim().split('\n').length, 2)

    await collector.clear()
    const afterClear = await collector.readSummary()
    assert.equal(afterClear.totalLines, 0)
    assert.equal(afterClear.logBytes, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createPerfCollector rotates perf.jsonl to perf.1.jsonl when exceeding maxLogBytes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-perf-rot-'))
  try {
    const collector = createPerfCollector({
      dir,
      maxLogBytes: 1200,
    })
    for (let i = 0; i < 10; i++) {
      await collector.sampleHost()
    }
    const mainStat = await stat(collector.logPath)
    const backupStat = await stat(collector.backupPath)
    assert.ok(mainStat.size > 0)
    assert.ok(backupStat.size > 0)
    assert.ok(mainStat.size <= 1200)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('sanitizeClientReport and recordClientReport persist valid client snapshots', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-perf-cli-'))
  try {
    assert.equal(sanitizeClientReport(null), null)
    const collector = createPerfCollector({ dir })
    const saved = await collector.recordClientReport({
      clientId: 'c-abc123',
      hidden: false,
      intervalMs: 60_000,
      totalCalls: 15,
      totalMainThreadMs: 45.678,
      slowCalls: 1,
      metrics: [{ name: 'sidebar.paint', calls: 15, totalMs: 45.678, maxMs: 18.2, slowCalls: 1 }],
      loaf: { totalFrames: 3, pluginFrames: 1, pluginTotalMs: 62.5, pluginMaxMs: 62.5 },
      dom: { totalNodes: 1200, pluginNodes: 35 },
    })
    assert.equal(saved.kind, 'client')
    assert.equal(saved.plugin.mainThreadPercent, 0.08)
    assert.equal(saved.plugin.metrics[0].name, 'sidebar.paint')

    const summary = await collector.readSummary()
    assert.equal(summary.latestClient.clientId, 'c-abc123')
    assert.equal(summary.totalLines, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('client perf collector aggregates recordClientPerf and measureClientPerf into snapshots', () => {
  // Drain any previous state
  buildClientPerfSnapshot(Date.now())
  recordClientPerf('sidebar.paint', 5.5)
  recordClientPerf('sidebar.paint', 20.5)
  const ret = measureClientPerf('workspaceStatus.syncHosts', () => 42)
  assert.equal(ret, 42)

  const snap = buildClientPerfSnapshot(Date.now() + 1000)
  assert.equal(snap.totalCalls, 3)
  assert.equal(snap.slowCalls, 1)
  const paint = snap.metrics.find((m) => m.name === 'sidebar.paint')
  assert.ok(paint)
  assert.equal(paint.calls, 2)
  assert.equal(paint.maxMs, 20.5)
  assert.equal(paint.slowCalls, 1)

  // Next snapshot starts clean
  const snap2 = buildClientPerfSnapshot(Date.now() + 2000)
  assert.equal(snap2.totalCalls, 0)
})

test('readSummary treats null/empty limit as default 60 and sanitizeClientReport respects min=1', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-perf-limit-'))
  try {
    const collector = createPerfCollector({ dir })
    await collector.sampleHost()
    await collector.sampleHost()
    await collector.sampleHost()

    const withNull = await collector.readSummary({ limit: null })
    assert.equal(withNull.entries.length, 3)

    const withEmpty = await collector.readSummary({ limit: '' })
    assert.equal(withEmpty.entries.length, 3)

    const sanitized = sanitizeClientReport({ intervalMs: undefined, totalMainThreadMs: 10 })
    assert.equal(sanitized.intervalMs, 1)

    // Serialized clear + sampleHost does not race or lose state
    await Promise.all([collector.sampleHost(), collector.clear()])
    const after = await collector.readSummary()
    assert.equal(after.totalLines, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('applyPerfClient collects LoAF, DOM, memory, and flushes cleanly via ctx.effect', async () => {
  const origDoc = globalThis.document
  const origPerfObs = globalThis.PerformanceObserver
  const origPerf = globalThis.performance
  let loafCb = null
  let disconnected = false
  const sent = []
  let cleanup = null

  try {
    globalThis.document = {
      hidden: true,
      getElementsByTagName: () => new Array(120),
      querySelectorAll: () => new Array(7),
    }
    globalThis.PerformanceObserver = class FakePO {
      static supportedEntryTypes = ['long-animation-frame']
      constructor(cb) { loafCb = cb }
      observe() {}
      disconnect() { disconnected = true }
    }
    const fakePerf = Object.create(origPerf)
    Object.defineProperty(fakePerf, 'memory', {
      value: { usedJSHeapSize: 12_345_678, totalJSHeapSize: 20_000_000 },
      configurable: true,
    })
    Object.defineProperty(globalThis, 'performance', { value: fakePerf, configurable: true })

    const fakeCtx = {
      effect(fn) { cleanup = fn() },
    }
    applyPerfClient(fakeCtx, {
      intervalMs: 60_000,
      send: async (payload) => { sent.push(payload) },
    })

    assert.equal(typeof loafCb, 'function')
    loafCb({
      getEntries: () => [
        { scripts: [{ sourceURL: 'http://localhost/plugins/dsh-session-workbench/client.js', duration: 64 }] },
        { scripts: [{ sourceURL: 'http://localhost/other.js', duration: 50 }] },
      ],
    })
    recordClientPerf('sidebar.paint', 18)

    const snap = await flushClientPerfReport()
    assert.equal(sent.length, 1)
    assert.equal(snap.hidden, true)
    assert.equal(snap.loaf.totalFrames, 2)
    assert.equal(snap.loaf.pluginFrames, 1)
    assert.equal(snap.loaf.pluginTotalMs, 64)
    assert.deepEqual(snap.dom, { totalNodes: 120, pluginNodes: 7 })
    assert.deepEqual(snap.memory, { jsHeapUsedBytes: 12_345_678, jsHeapTotalBytes: 20_000_000 })
  } finally {
    if (typeof cleanup === 'function') cleanup()
    globalThis.document = origDoc
    globalThis.PerformanceObserver = origPerfObs
    Object.defineProperty(globalThis, 'performance', { value: origPerf, configurable: true })
  }
  assert.equal(disconnected, true)
  assert.equal(await flushClientPerfReport(), null)
})
