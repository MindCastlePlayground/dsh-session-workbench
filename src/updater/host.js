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
  UpdaterError,
  verifyGzipFile,
} from './github.js'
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

export function createUpdaterController(ctx, options = {}) {
  const currentVersion = resolveCurrentVersion(options.currentVersion)
  const buildStamp = options.buildStamp || BUILD_STAMP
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
  let checkedAt = null
  let lastError = null
  let activeAbort = null
  let activeTask = null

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
    return state === UPDATER_STATE.CHECKING || state === UPDATER_STATE.DOWNLOADING || state === UPDATER_STATE.INSTALLING
  }

  async function check() {
    if (isBusy()) {
      throw new UpdaterError(UPDATER_ERROR_CODE.BUSY, '当前已有更新操作正在进行中')
    }
    state = UPDATER_STATE.CHECKING
    lastError = null
    progress = null
    const ac = new AbortController()
    activeAbort = ac
    try {
      const release = await fetchLatestRelease({
        repo,
        apiBase: options.apiBase,
        token: options.token,
        fetchImpl: options.fetchImpl,
        timeoutMs: options.checkTimeoutMs,
        signal: ac.signal,
      })
      latestRelease = release
      checkedAt = new Date().toISOString()
      hasUpdate = isNewerVersion(release.version, currentVersion)

      if (installedVersion && release.version === installedVersion) {
        state = UPDATER_STATE.INSTALLED
        restartRequired = true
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
    try {
      const result = await installDownloadedTarball(downloaded.filePath, downloaded.version, profileEnv, {
        runCommand: options.runCommand,
        timeoutMs: options.installTimeoutMs,
        skipVersionVerify: options.skipVersionVerify,
        platform: options.platform,
        env: options.env,
        pnpmCommand: options.pnpmCommand,
      })
      installedVersion = result.installedVersion
      restartRequired = Boolean(result.restartRequired)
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
    }
  }

  function startDownload({ force = false, autoInstall = false } = {}) {
    if (isBusy()) {
      throw new UpdaterError(UPDATER_ERROR_CODE.BUSY, '当前已有更新操作正在进行中')
    }
    if (!latestRelease) {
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
        const file = await downloadReleaseAsset(latestRelease, updateDir, {
          fetchImpl: options.fetchImpl,
          token: options.token,
          timeoutMs: options.downloadTimeoutMs,
          maxBytes: options.maxDownloadBytes,
          force,
          signal: ac.signal,
          onProgress: (p) => {
            progress = p
          },
        })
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
    if (activeAbort) {
      try { activeAbort.abort() } catch { /* ignore */ }
      activeAbort = null
    }
  }

  return {
    snapshot,
    check,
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

  return { controller, onStatus, onCheck, onDownload, onInstall, onCancel }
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
