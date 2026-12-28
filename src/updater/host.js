/**
 * Host-side manual GitHub update service.
 *
 * Routes:
 * - GET  /dswb-updater/status
 * - POST /dswb-updater/check
 * - POST /dswb-updater/download  ({ force?: boolean, autoInstall?: boolean })
 * - POST /dswb-updater/install
 * - POST /dswb-updater/cancel
 */
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  GITHUB_DEFAULTS,
  UPDATER_ENV,
  UPDATER_ERROR_CODE,
  UPDATER_LIMITS,
  UPDATER_ROUTES,
  UPDATER_STATE,
} from './constants.js'
import {
  downloadReleaseAsset,
  fetchLatestRelease,
  hashFileSha256,
  inspectPartialDownload,
  resolveRepo,
  runNetworkDiagnostics,
  UpdaterError,
  verifyGzipFile,
} from './github.js'
import { collectProxyEnvironmentSnapshot } from './proxy-fetch.js'
import { detectProfileEnvironment, installDownloadedTarball } from './installer.js'
import { isNewerVersion, normalizeVersion } from './semver.js'

export const updaterServices = ['webServer']

const BUILD_STAMP = typeof __BUILD_STAMP__ !== 'undefined' ? __BUILD_STAMP__ : 'dev'
const PLUGIN_VERSION = typeof __PLUGIN_VERSION__ !== 'undefined' ? __PLUGIN_VERSION__ : null

function resolveCurrentVersion(override) {
  if (typeof override === 'string' && override.trim()) {
    return normalizeVersion(override) || override.trim()
  }
  if (PLUGIN_VERSION) {
    return normalizeVersion(PLUGIN_VERSION) || PLUGIN_VERSION
  }
  if (BUILD_STAMP && BUILD_STAMP !== 'dev') {
    const fromStamp = normalizeVersion(BUILD_STAMP.split('+')[0])
    if (fromStamp) return fromStamp
  }
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    const pkgPath = join(here, '..', '..', 'package.json')
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
    if (pkg && typeof pkg.version === 'string') {
      return normalizeVersion(pkg.version) || pkg.version
    }
  } catch { /* ignore */ }
  return '0.0.0'
}

function resolveUpdateDir(override) {
  if (typeof override === 'string' && override.trim()) return override.trim()
  if (process.env[UPDATER_ENV.UPDATE_DIR]) return process.env[UPDATER_ENV.UPDATE_DIR]
  const stateDir = process.env[UPDATER_ENV.STATE_DIR] || join(homedir(), '.dsh', 'sessions-manager')
  return join(stateDir, 'updates')
}

function writeJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(JSON.stringify(data))
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > UPDATER_LIMITS.MAX_BODY_BYTES) {
        req.destroy()
        resolve(undefined)
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim()
        resolve(raw ? JSON.parse(raw) : {})
      } catch {
        resolve({})
      }
    })
    req.on('error', () => resolve({}))
  })
}

async function findReusableDownload(release, updateDir) {
  if (!release || !release.assetName) return null
  const safeName = release.assetName.replace(/[\\/\0]/g, '')
  if (!safeName) return null
  const filePath = join(updateDir, safeName)
  if (!existsSync(filePath)) return null
  try {
    const info = await stat(filePath)
    if (!info.isFile() || info.size <= 0) return null
    if (release.assetSize && info.size !== release.assetSize) return null
    const validGzip = await verifyGzipFile(filePath)
    if (!validGzip) return null
    const sha256 = await hashFileSha256(filePath)
    if (release.expectedSha256 && sha256 !== release.expectedSha256) return null
    return {
      version: release.version,
      assetName: safeName,
      filePath,
      size: info.size,
      sha256,
    }
  } catch {
    return null
  }
}

// installBundle disposes the old routes and mounts the new ones before resolving.
const activeInstalls = globalThis[Symbol.for('dsh-session-workbench.installing')] ??= new Map()

export function createUpdaterController(ctx, options = {}) {
  let currentVersion = resolveCurrentVersion(options.currentVersion)
  let buildStamp = options.buildStamp || BUILD_STAMP
  const repo = resolveRepo(options.repo)
  const updateDir = resolveUpdateDir(options.updateDir)
  const profileEnv = options.profileEnv || detectProfileEnvironment(ctx, options)

  let state = UPDATER_STATE.IDLE
  let latestRelease = null
  let hasUpdate = false
  let downloaded = null
  let partial = null
  let progress = null
  let installedVersion = null
  let restartRequired = false
  let installLog = ''
  let debugLog = ''
  let checkedAt = null
  let lastError = null
  let activeAbort = null
  let activeTask = null

  const pending = activeInstalls.get(profileEnv.profileDir)
  if (pending) {
    state = UPDATER_STATE.INSTALLING
    latestRelease = pending.release
    checkedAt = pending.checkedAt
    pending.runtime = { currentVersion, buildStamp }
    pending.finish = result => {
      state = result.state
      installedVersion = result.installedVersion
      restartRequired = result.restartRequired
      installLog = result.installLog
      lastError = result.error
      hasUpdate = result.hasUpdate
    }
  }

  function createTraceRecorder(actionLabel) {
    const startedAt = Date.now()
    const lines = [`[${new Date(startedAt).toISOString()}] === ${actionLabel} ===`]
    const append = (msg) => {
      lines.push(`[+${Date.now() - startedAt}ms] ${msg}`)
      let joined = lines.join('\n')
      if (joined.length > UPDATER_LIMITS.MAX_LOG_BYTES) {
        joined = joined.slice(joined.length - UPDATER_LIMITS.MAX_LOG_BYTES)
      }
      debugLog = joined
    }
    return {
      trace: append,
      getText: () => lines.join('\n'),
    }
  }

  function snapshot() {
    return {
      ok: true,
      state,
      currentVersion,
      buildStamp,
      repo,
      releasesUrl: `${GITHUB_DEFAULTS.WEB_BASE}/${repo}/releases`,
      profileName: profileEnv.profileName,
      profileDir: profileEnv.profileDir,
      installSource: profileEnv.installSource,
      canInstall: profileEnv.canInstall,
      installBlockedReason: profileEnv.installBlockedReason,
      hasUpdate,
      latestRelease,
      downloaded,
      partial,
      progress,
      installedVersion,
      restartRequired,
      installLog,
      debugLog,
      checkedAt,
      error: lastError,
    }
  }

  function formatError(err) {
    if (err instanceof UpdaterError) {
      return { code: err.code, message: err.message }
    }
    return {
      code: UPDATER_ERROR_CODE.NETWORK_ERROR,
      message: String((err && err.message) || err || '未知错误'),
    }
  }

  function isBusy() {
    return state === UPDATER_STATE.CHECKING || state === UPDATER_STATE.DOWNLOADING ||
      state === UPDATER_STATE.INSTALLING || activeInstalls.has(profileEnv.profileDir)
  }

  async function check() {
    if (isBusy()) {
      throw new UpdaterError(UPDATER_ERROR_CODE.BUSY, '当前已有更新操作正在进行中')
    }
    state = UPDATER_STATE.CHECKING
    lastError = null
    progress = null
    const recorder = createTraceRecorder(`check ${repo}`)
    const ac = new AbortController()
    activeAbort = ac
    try {
      const envSnap = await collectProxyEnvironmentSnapshot({ env: options.env })
      recorder.trace(`runtime: node=${envSnap.nodeVersion} platform=${envSnap.platform} current=v${currentVersion}`)
      recorder.trace(`env: ${JSON.stringify(envSnap.env)}`)
      if (envSnap.wininet) recorder.trace(`wininet: ${JSON.stringify(envSnap.wininet)}`)

      const release = await fetchLatestRelease({
        repo,
        apiBase: options.apiBase,
        token: options.token,
        fetchImpl: options.fetchImpl,
        timeoutMs: options.checkTimeoutMs,
        signal: ac.signal,
        onTrace: recorder.trace,
      })
      recorder.trace(`resolved latest release: ${release.tagName} (v${release.version}) asset=${release.assetName || '(none)'}`)
      latestRelease = release
      checkedAt = new Date().toISOString()
      hasUpdate = isNewerVersion(release.version, currentVersion)

      if (restartRequired && release.version === installedVersion) {
        state = UPDATER_STATE.INSTALLED
        hasUpdate = false
        return snapshot()
      }

      if (!hasUpdate) {
        downloaded = null
        partial = null
        state = UPDATER_STATE.UP_TO_DATE
        return snapshot()
      }

      const cached = await findReusableDownload(release, updateDir)
      if (cached) {
        downloaded = cached
        partial = null
        state = UPDATER_STATE.DOWNLOADED
      } else {
        downloaded = null
        partial = await inspectPartialDownload(release, updateDir)
        state = UPDATER_STATE.AVAILABLE
      }
      return snapshot()
    } catch (err) {
      recorder.trace(`check failed: ${String((err && err.message) || err)}`)
      lastError = formatError(err)
      state = UPDATER_STATE.ERROR
      return snapshot()
    } finally {
      if (activeAbort === ac) activeAbort = null
    }
  }

  async function runInstallInternal() {
    if (!downloaded || !downloaded.filePath) {
      throw new UpdaterError(UPDATER_ERROR_CODE.INVALID_STATE, '尚未下载安装包，请先下载更新')
    }
    state = UPDATER_STATE.INSTALLING
    lastError = null
    installLog = ''
    const handoff = { release: latestRelease, checkedAt }
    activeInstalls.set(profileEnv.profileDir, handoff)
    try {
      const result = await installDownloadedTarball(downloaded.filePath, downloaded.version, profileEnv, {
        currentVersion,
        sha256: downloaded.sha256,
        runCommand: options.runCommand,
        timeoutMs: options.installTimeoutMs,
        skipVersionVerify: options.skipVersionVerify,
        platform: options.platform,
        env: options.env,
        pnpmCommand: options.pnpmCommand,
      })
      if (handoff.runtime) ({ currentVersion, buildStamp } = handoff.runtime)
      installedVersion = result.installedVersion
      restartRequired = result.restartRequired || currentVersion !== installedVersion
      hasUpdate = false
      installLog = result.output || ''
      state = UPDATER_STATE.INSTALLED
      return snapshot()
    } catch (err) {
      lastError = formatError(err)
      if (err && err.details && typeof err.details.output === 'string') {
        installLog = err.details.output
      }
      state = UPDATER_STATE.ERROR
      return snapshot()
    } finally {
      activeInstalls.delete(profileEnv.profileDir)
      handoff.finish?.(snapshot())
    }
  }

  function startDownload({ force = false, autoInstall = false } = {}) {
    if (isBusy()) {
      throw new UpdaterError(UPDATER_ERROR_CODE.BUSY, '当前已有更新操作正在进行中')
    }
    if (!latestRelease || !hasUpdate) {
      throw new UpdaterError(UPDATER_ERROR_CODE.INVALID_STATE, '请先检查更新')
    }
    if (!latestRelease.downloadUrl || !latestRelease.assetName) {
      throw new UpdaterError(UPDATER_ERROR_CODE.NO_ASSET, '该 Release 未提供 .tgz 安装包，请前往 GitHub Releases 查看')
    }

    state = UPDATER_STATE.DOWNLOADING
    lastError = null
    progress = { downloadedBytes: 0, totalBytes: latestRelease.assetSize || null, percent: 0 }
    const ac = new AbortController()
    activeAbort = ac

    const task = (async () => {
      try {
        if (!force) {
          const cached = await findReusableDownload(latestRelease, updateDir)
          if (cached) {
            downloaded = cached
            progress = { downloadedBytes: cached.size, totalBytes: cached.size, percent: 100 }
            state = UPDATER_STATE.DOWNLOADED
            if (autoInstall) return await runInstallInternal()
            return snapshot()
          }
        }
        const dlRecorder = createTraceRecorder(`download ${latestRelease.assetName}`)
        const file = await downloadReleaseAsset(latestRelease, updateDir, {
          fetchImpl: options.fetchImpl,
          token: options.token,
          timeoutMs: options.downloadTimeoutMs,
          maxBytes: options.maxDownloadBytes,
          force,
          signal: ac.signal,
          onTrace: dlRecorder.trace,
          onProgress: (p) => {
            progress = p
          },
        })
        dlRecorder.trace(`download complete: ${file.assetName} (${file.size} bytes, resumed=${Boolean(file.resumed)})`)
        downloaded = file
        partial = null
        progress = { downloadedBytes: file.size, totalBytes: file.size, percent: 100 }
        state = UPDATER_STATE.DOWNLOADED
        if (autoInstall) return await runInstallInternal()
        return snapshot()
      } catch (err) {
        partial = await inspectPartialDownload(latestRelease, updateDir)
        if (err instanceof UpdaterError && err.code === UPDATER_ERROR_CODE.CANCELLED) {
          progress = null
          lastError = null
          state = latestRelease && hasUpdate ? UPDATER_STATE.AVAILABLE : UPDATER_STATE.IDLE
          return snapshot()
        }
        lastError = formatError(err)
        progress = null
        state = UPDATER_STATE.ERROR
        return snapshot()
      } finally {
        if (activeAbort === ac) activeAbort = null
        if (activeTask === task) activeTask = null
      }
    })()

    activeTask = task
    return task
  }

  function startInstall() {
    if (isBusy()) {
      throw new UpdaterError(UPDATER_ERROR_CODE.BUSY, '当前已有更新操作正在进行中')
    }
    if (!downloaded || !downloaded.filePath) {
      throw new UpdaterError(UPDATER_ERROR_CODE.INVALID_STATE, '尚未下载安装包，请先下载更新')
    }
    if (!hasUpdate || latestRelease?.version !== downloaded.version) {
      throw new UpdaterError(UPDATER_ERROR_CODE.INVALID_STATE, '请重新检查可用更新')
    }
    if (!profileEnv.canInstall) {
      throw new UpdaterError(UPDATER_ERROR_CODE.PROFILE_NOT_FOUND, profileEnv.installBlockedReason || '当前环境不支持自动安装')
    }

    const task = (async () => {
      try {
        return await runInstallInternal()
      } finally {
        if (activeTask === task) activeTask = null
      }
    })()

    activeTask = task
    return task
  }

  function cancel() {
    if (activeAbort && (state === UPDATER_STATE.CHECKING || state === UPDATER_STATE.DOWNLOADING)) {
      activeAbort.abort()
      return { cancelled: true, ...snapshot() }
    }
    return { cancelled: false, ...snapshot() }
  }

  function dispose() {
    if (activeAbort && state !== UPDATER_STATE.INSTALLING) {
      try { activeAbort.abort() } catch { /* ignore */ }
      activeAbort = null
    }
  }

  async function diagnose() {
    const diag = await runNetworkDiagnostics({
      repo,
      apiBase: options.apiBase,
      token: options.token,
      fetchImpl: options.fetchImpl,
      env: options.env,
      timeoutMs: options.checkTimeoutMs,
    })
    debugLog = diag.log.length > UPDATER_LIMITS.MAX_LOG_BYTES
      ? diag.log.slice(diag.log.length - UPDATER_LIMITS.MAX_LOG_BYTES)
      : diag.log
    return {
      ...snapshot(),
      diagnostic: {
        ok: diag.ok,
        apiOk: diag.apiOk,
        webOk: diag.webOk,
        summary: diag.summary,
        checkedAt: diag.checkedAt,
      },
    }
  }

  function buildDiagnosticPrompt() {
    const snap = snapshot()
    const sections = [
      '请帮我分析以下「DSH 会话工作台」GitHub 更新失败的诊断日志，定位具体根因（代理配置、TLS/证书、DNS、防火墙/GFW、GitHub API 限流或安装环境等），并给出可直接执行的修复步骤：',
      '',
      `- 当前版本：v${snap.currentVersion} (${snap.buildStamp})`,
      `- 仓库：${snap.repo}`,
      `- 状态：${snap.state}`,
      `- Profile：${snap.profileName || '(unknown)'} (${snap.profileDir || 'n/a'})`,
      `- 错误信息：${snap.error ? `[${snap.error.code}] ${snap.error.message}` : '(无)'}`,
    ]
    if (snap.debugLog) {
      sections.push('', '### 网络与代理诊断日志', '```text', snap.debugLog, '```')
    }
    if (snap.installLog) {
      sections.push('', '### 安装输出日志', '```text', snap.installLog, '```')
    }
    return sections.join('\n')
  }

  async function analyzeWithDsh({ sessionId = null } = {}) {
    if (!debugLog) {
      await diagnose().catch(() => {})
    }
    const prompt = buildDiagnosticPrompt()
    const getSvc = (name) => {
      try {
        if (ctx && typeof ctx.get === 'function') return ctx.get(name) || null
        return (ctx && ctx[name]) || null
      } catch {
        return null
      }
    }
    const sessionController = getSvc('sessionController')
    const sessionsSvc = getSvc('sessions')
    const agentsSvc = getSvc('agents')
    const workspaceRegistry = getSvc('workspaceRegistry')

    const dispatchToSession = async (targetSid, mode) => {
      if (!targetSid) return null
      let agent = null
      if (sessionController && typeof sessionController.resolveAgent === 'function') {
        const found = await sessionController.resolveAgent(targetSid)
        if (found && !('error' in found) && found.agent) agent = found.agent
      }
      if (!agent && agentsSvc && typeof agentsSvc.get === 'function') {
        agent = agentsSvc.get(targetSid) || null
      }
      if (!agent || typeof agent.followup !== 'function') return null
      agent.followup({
        id: randomUUID(),
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: prompt }],
      })
      return { ok: true, dispatched: true, sessionId: String(targetSid), mode, prompt }
    }

    // 1. Prefer creating a fresh diagnostic session if host supports it
    try {
      const wsList = workspaceRegistry && typeof workspaceRegistry.list === 'function' ? workspaceRegistry.list() : []
      const defaultCwd = (Array.isArray(wsList) && wsList[0] && wsList[0].path) || profileEnv.profileDir || process.cwd()
      const createFn = (typeof sessionController?.create === 'function' && ((o) => sessionController.create(o)))
        || (sessionController && typeof sessionController.createSession === 'function' && ((o) => sessionController.createSession(o)))
        || (sessionsSvc && typeof sessionsSvc.create === 'function' && ((o) => sessionsSvc.create(o)))
        || null
      if (createFn) {
        const created = await createFn(wsList?.[0]?.defaultEnvironmentId && typeof sessionController?.create === 'function'
          ? { workspaceId: wsList[0].id } : { cwd: defaultCwd })
        const newSid = created?.sessionId || created?.id || created?.session?.id || created?.header?.id
        if (newSid) {
          const sent = await dispatchToSession(newSid, 'new-session')
          if (sent) return sent
        }
      }
    } catch { /* fall through to active session dispatch */ }

    // 2. Fallback: dispatch into caller's active session
    if (sessionId) {
      try {
        const sent = await dispatchToSession(sessionId, 'current-session')
        if (sent) return sent
      } catch { /* fall through */ }
    }

    return {
      ok: true,
      dispatched: false,
      sessionId: null,
      mode: 'prompt-only',
      prompt,
      reason: '当前宿主未暴露直接创建/发送会话接口，已返回完整诊断提示词',
    }
  }

  return {
    snapshot,
    check,
    diagnose,
    analyzeWithDsh,
    startDownload,
    startInstall,
    cancel,
    dispose,
    getActiveTask: () => activeTask,
  }
}

export function createUpdaterHandlers(ctx, options = {}) {
  const controller = createUpdaterController(ctx, options)

  async function onStatus(req, res) {
    if (req.method !== 'GET') {
      return writeJson(res, 405, { ok: false, error: 'method not allowed' })
    }
    return writeJson(res, 200, controller.snapshot())
  }

  async function onDiagnose(req, res) {
    if (req.method !== 'POST') {
      return writeJson(res, 405, { ok: false, error: 'method not allowed' })
    }
    try {
      const data = await controller.diagnose()
      return writeJson(res, 200, data)
    } catch (err) {
      return writeJson(res, 400, { ok: false, code: err.code || UPDATER_ERROR_CODE.NETWORK_ERROR, error: String(err.message || err) })
    }
  }

  async function onAnalyze(req, res) {
    if (req.method !== 'POST') {
      return writeJson(res, 405, { ok: false, error: 'method not allowed' })
    }
    const body = await readJsonBody(req)
    const sessionId = body && typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : null
    try {
      const result = await controller.analyzeWithDsh({ sessionId })
      return writeJson(res, 200, result)
    } catch (err) {
      return writeJson(res, 400, { ok: false, error: String(err.message || err) })
    }
  }

  async function onCheck(req, res) {
    if (req.method !== 'POST') {
      return writeJson(res, 405, { ok: false, error: 'method not allowed' })
    }
    try {
      const data = await controller.check()
      return writeJson(res, 200, data)
    } catch (err) {
      const status = err instanceof UpdaterError && err.code === UPDATER_ERROR_CODE.BUSY ? 409 : 400
      return writeJson(res, status, { ok: false, code: err.code || UPDATER_ERROR_CODE.NETWORK_ERROR, error: err.message })
    }
  }

  async function onDownload(req, res) {
    if (req.method !== 'POST') {
      return writeJson(res, 405, { ok: false, error: 'method not allowed' })
    }
    const body = await readJsonBody(req)
    const force = Boolean(body && body.force)
    const autoInstall = Boolean(body && body.autoInstall)
    const awaitCompletion = Boolean(body && body.await)
    try {
      const task = controller.startDownload({ force, autoInstall })
      if (awaitCompletion) {
        const result = await task
        return writeJson(res, 200, result)
      }
      return writeJson(res, 202, controller.snapshot())
    } catch (err) {
      const status = err instanceof UpdaterError && err.code === UPDATER_ERROR_CODE.BUSY ? 409 : 400
      return writeJson(res, status, { ok: false, code: err.code || UPDATER_ERROR_CODE.INVALID_STATE, error: err.message })
    }
  }

  async function onInstall(req, res) {
    if (req.method !== 'POST') {
      return writeJson(res, 405, { ok: false, error: 'method not allowed' })
    }
    const body = await readJsonBody(req)
    const awaitCompletion = Boolean(body && body.await)
    try {
      const task = controller.startInstall()
      if (awaitCompletion) {
        const result = await task
        return writeJson(res, 200, result)
      }
      return writeJson(res, 202, controller.snapshot())
    } catch (err) {
      const status = err instanceof UpdaterError && err.code === UPDATER_ERROR_CODE.BUSY ? 409 : 400
      return writeJson(res, status, { ok: false, code: err.code || UPDATER_ERROR_CODE.INVALID_STATE, error: err.message })
    }
  }

  async function onCancel(req, res) {
    if (req.method !== 'POST') {
      return writeJson(res, 405, { ok: false, error: 'method not allowed' })
    }
    return writeJson(res, 200, controller.cancel())
  }

  return { controller, onStatus, onCheck, onDownload, onInstall, onCancel, onDiagnose, onAnalyze }
}

export function applyUpdater(ctx, options = {}) {
  const webServer = ctx.webServer
  const handlers = createUpdaterHandlers(ctx, options)

  const withErr = (fn) => async (req, res) => {
    try {
      await fn(req, res)
    } catch (error) {
      console.error('[dswb-updater]', error?.stack || String(error))
      try {
        writeJson(res, 500, { ok: false, error: String(error?.message || error).slice(0, 200) })
      } catch { /* response already ended */ }
    }
  }

  if (webServer && typeof webServer.register === 'function') {
    const routes = [
      [UPDATER_ROUTES.STATUS, handlers.onStatus],
      [UPDATER_ROUTES.CHECK, handlers.onCheck],
      [UPDATER_ROUTES.DOWNLOAD, handlers.onDownload],
      [UPDATER_ROUTES.INSTALL, handlers.onInstall],
      [UPDATER_ROUTES.CANCEL, handlers.onCancel],
      [UPDATER_ROUTES.DIAGNOSE, handlers.onDiagnose],
      [UPDATER_ROUTES.ANALYZE, handlers.onAnalyze],
    ]
    for (const [path, handler] of routes) {
      ctx.effect(() => webServer.register({
        kind: 'exact',
        path,
        handler: withErr(handler),
      }))
    }
  }

  ctx.effect(() => () => {
    handlers.controller.dispose()
  })

  return handlers
}
