/**
 * GitHub Releases client and streaming .tgz asset downloader.
 */
import { createHash } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { createWriteStream } from 'node:fs'
import { mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { GITHUB_DEFAULTS, UPDATER_ENV, UPDATER_ERROR_CODE, UPDATER_LIMITS } from './constants.js'
import {
  collectProxyEnvironmentSnapshot,
  defaultProxyFetch,
  formatDetailedError,
  probeTcpReachability,
  resolveProxyCandidatesForUrl,
  sanitizeProxyUrl,
} from './proxy-fetch.js'
import { normalizeVersion } from './semver.js'

function formatNetworkErrorMessage(error) {
  return formatDetailedError(error)
}

export class UpdaterError extends Error {
  constructor(code, message, details = undefined) {
    super(message)
    this.name = 'UpdaterError'
    this.code = code
    if (details !== undefined) this.details = details
  }
}

export function resolveRepo(override) {
  const raw = (typeof override === 'string' && override.trim())
    || (typeof process !== 'undefined' && process.env && process.env[UPDATER_ENV.REPO])
    || GITHUB_DEFAULTS.REPO
  return raw.trim().replace(/^\/+|\/+$/g, '')
}

export function resolveApiBase(override) {
  const raw = (typeof override === 'string' && override.trim())
    || (typeof process !== 'undefined' && process.env && process.env[UPDATER_ENV.API_BASE])
    || GITHUB_DEFAULTS.API_BASE
  return raw.trim().replace(/\/+$/, '')
}

export function buildGitHubHeaders(token, accept = 'application/vnd.github+json') {
  const headers = {
    Accept: accept,
    'User-Agent': GITHUB_DEFAULTS.USER_AGENT,
    'X-GitHub-Api-Version': '2022-11-28',
  }
  const authToken = (typeof token === 'string' && token.trim())
    || (typeof process !== 'undefined' && process.env && process.env[UPDATER_ENV.GITHUB_TOKEN])
    || ''
  if (authToken) {
    headers.Authorization = `Bearer ${authToken.trim()}`
  }
  return headers
}

export function selectReleaseAsset(assets, version) {
  if (!Array.isArray(assets) || assets.length === 0) return null
  const exactName = version ? `${GITHUB_DEFAULTS.ASSET_PREFIX}${version}${GITHUB_DEFAULTS.ASSET_SUFFIX}` : null
  const exact = exactName
    ? assets.find((a) => a && typeof a.name === 'string' && a.name === exactName && typeof a.browser_download_url === 'string')
    : null
  if (exact) return exact

  const prefixed = assets.find((a) =>
    a && typeof a.name === 'string'
    && a.name.startsWith(GITHUB_DEFAULTS.ASSET_PREFIX)
    && a.name.endsWith(GITHUB_DEFAULTS.ASSET_SUFFIX)
    && typeof a.browser_download_url === 'string'
  )
  if (prefixed) return prefixed

  return assets.find((a) =>
    a && typeof a.name === 'string'
    && a.name.endsWith(GITHUB_DEFAULTS.ASSET_SUFFIX)
    && typeof a.browser_download_url === 'string'
  ) || null
}

export function parseSha256Digest(digest) {
  if (typeof digest !== 'string') return null
  const m = /^sha256:([0-9a-f]{64})$/i.exec(digest.trim())
  return m ? m[1].toLowerCase() : null
}

export function normalizeReleasePayload(payload, repo) {
  if (!payload || typeof payload !== 'object') {
    throw new UpdaterError(UPDATER_ERROR_CODE.INVALID_RELEASE, 'GitHub 返回的 Release 数据格式无效')
  }
  const tagName = typeof payload.tag_name === 'string' ? payload.tag_name.trim() : ''
  const version = normalizeVersion(tagName) || normalizeVersion(payload.name)
  if (!version) {
    throw new UpdaterError(UPDATER_ERROR_CODE.INVALID_RELEASE, `无法从 Release 标签解析版本号：${tagName || '(empty)'}`)
  }
  const asset = selectReleaseAsset(payload.assets, version)
  return {
    tagName: tagName || `v${version}`,
    version,
    name: typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim() : `v${version}`,
    body: typeof payload.body === 'string' ? payload.body : '',
    htmlUrl: typeof payload.html_url === 'string' && payload.html_url
      ? payload.html_url
      : `${GITHUB_DEFAULTS.WEB_BASE}/${repo}/releases/tag/${encodeURIComponent(tagName || `v${version}`)}`,
    publishedAt: typeof payload.published_at === 'string' ? payload.published_at : null,
    prerelease: Boolean(payload.prerelease),
    assetName: asset ? asset.name : null,
    assetSize: asset && Number.isFinite(Number(asset.size)) ? Number(asset.size) : null,
    downloadUrl: asset ? asset.browser_download_url : null,
    expectedSha256: asset ? parseSha256Digest(asset.digest) : null,
  }
}

async function fetchLatestReleaseViaRedirect(repo, options, signal) {
  const fetchImpl = options.fetchImpl || defaultProxyFetch
  const onTrace = typeof options.onTrace === 'function' ? options.onTrace : undefined
  const webBase = (options.webBase || GITHUB_DEFAULTS.WEB_BASE).replace(/\/+$/, '')
  const latestUrl = `${webBase}/${repo}/releases/latest`
  const res = await fetchImpl(latestUrl, {
    method: 'GET',
    redirect: 'manual',
    signal,
    onTrace,
    headers: { 'User-Agent': GITHUB_DEFAULTS.USER_AGENT },
  })
  const location = res.headers && typeof res.headers.get === 'function' ? res.headers.get('location') : null
  if (!location) return null
  const m = /\/releases\/tag\/([^/?#]+)/.exec(location)
  if (!m) return null
  const tagName = decodeURIComponent(m[1])
  const version = normalizeVersion(tagName)
  if (!version) return null
  const assetName = `${GITHUB_DEFAULTS.ASSET_PREFIX}${version}${GITHUB_DEFAULTS.ASSET_SUFFIX}`
  const downloadUrl = `${webBase}/${repo}/releases/download/${encodeURIComponent(tagName)}/${encodeURIComponent(assetName)}`
  let assetSize = null
  try {
    const head = await fetchImpl(downloadUrl, {
      method: 'HEAD',
      redirect: 'follow',
      signal,
      onTrace,
      headers: { 'User-Agent': GITHUB_DEFAULTS.USER_AGENT },
    })
    if (head.ok && head.headers && typeof head.headers.get === 'function') {
      const len = Number(head.headers.get('content-length'))
      if (Number.isFinite(len) && len > 0) assetSize = len
    }
  } catch { /* size is optional */ }
  return {
    tagName,
    version,
    name: `v${version}`,
    body: '',
    htmlUrl: location.startsWith('http') ? location : `${webBase}${location}`,
    publishedAt: null,
    prerelease: false,
    assetName,
    assetSize,
    downloadUrl,
    expectedSha256: null,
  }
}

export async function fetchLatestRelease(options = {}) {
  const fetchImpl = options.fetchImpl || defaultProxyFetch
  const onTrace = typeof options.onTrace === 'function' ? options.onTrace : undefined
  const trace = (msg) => { if (onTrace) { try { onTrace(msg) } catch { /* ignore */ } } }
  if (typeof fetchImpl !== 'function') {
    throw new UpdaterError(UPDATER_ERROR_CODE.NETWORK_ERROR, '当前宿主不支持 fetch 请求')
  }
  const repo = resolveRepo(options.repo)
  const apiBase = resolveApiBase(options.apiBase)
  const url = `${apiBase}/repos/${repo}/releases/latest`
  const timeoutMs = options.timeoutMs || UPDATER_LIMITS.CHECK_TIMEOUT_MS
  const allowWebFallback = options.allowWebFallback !== false
  const ac = new AbortController()
  const onParentAbort = () => ac.abort()
  if (options.signal) {
    if (options.signal.aborted) ac.abort()
    else options.signal.addEventListener('abort', onParentAbort, { once: true })
  }
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  try {
    trace(`check latest release: ${url}`)
    const res = await fetchImpl(url, {
      method: 'GET',
      signal: ac.signal,
      onTrace,
      headers: buildGitHubHeaders(options.token),
    })
    if (res.status === 403 || res.status === 429) {
      const remaining = res.headers && typeof res.headers.get === 'function' ? res.headers.get('x-ratelimit-remaining') : null
      const reset = res.headers && typeof res.headers.get === 'function' ? res.headers.get('x-ratelimit-reset') : null
      const resetHint = reset && Number.isFinite(Number(reset))
        ? `（预计 ${new Date(Number(reset) * 1000).toLocaleTimeString()} 恢复）`
        : ''
      trace(`GitHub API HTTP ${res.status} (ratelimit-remaining=${remaining ?? 'n/a'})`)
      if (res.status === 429 || remaining === '0') {
        if (allowWebFallback) {
          trace('trying web redirect fallback after rate-limit...')
          const fallback = await fetchLatestReleaseViaRedirect(repo, options, ac.signal).catch((e) => {
            trace(`web redirect fallback failed: ${formatNetworkErrorMessage(e)}`)
            return null
          })
          if (fallback) return fallback
        }
        throw new UpdaterError(UPDATER_ERROR_CODE.GITHUB_RATE_LIMIT, `GitHub API 请求频率受限${resetHint}，请稍后再试或配置 GITHUB_TOKEN`)
      }
      throw new UpdaterError(UPDATER_ERROR_CODE.NETWORK_ERROR, `GitHub API 拒绝访问 (HTTP ${res.status})`)
    }
    if (res.status === 404) {
      throw new UpdaterError(UPDATER_ERROR_CODE.GITHUB_NOT_FOUND, `未找到仓库 ${repo} 的正式 Release`)
    }
    if (!res.ok) {
      throw new UpdaterError(UPDATER_ERROR_CODE.NETWORK_ERROR, `GitHub API 返回 HTTP ${res.status}`)
    }
    const payload = await res.json()
    return normalizeReleasePayload(payload, repo)
  } catch (error) {
    if (error instanceof UpdaterError) throw error
    if (error && error.name === 'AbortError') {
      if (options.signal && options.signal.aborted) {
        throw new UpdaterError(UPDATER_ERROR_CODE.CANCELLED, '已取消检查更新')
      }
      throw new UpdaterError(UPDATER_ERROR_CODE.TIMEOUT, `连接 GitHub 超时（${Math.round(timeoutMs / 1000)}s），请检查网络或代理`)
    }
    trace(`GitHub API request failed: ${formatNetworkErrorMessage(error)}`)
    if (allowWebFallback && !ac.signal.aborted) {
      trace('trying web redirect fallback after API network error...')
      const fallback = await fetchLatestReleaseViaRedirect(repo, options, ac.signal).catch((e) => {
        trace(`web redirect fallback failed: ${formatNetworkErrorMessage(e)}`)
        return null
      })
      if (fallback) {
        trace(`web redirect fallback succeeded: ${fallback.tagName}`)
        return fallback
      }
    }
    throw new UpdaterError(UPDATER_ERROR_CODE.NETWORK_ERROR, `请求 GitHub 失败：${formatNetworkErrorMessage(error)}`)
  } finally {
    clearTimeout(timer)
    if (options.signal) options.signal.removeEventListener('abort', onParentAbort)
  }
}

/**
 * Run a structured network & proxy diagnostic suite for GitHub updater troubleshooting.
 */
export async function runNetworkDiagnostics(options = {}) {
  const startedAt = Date.now()
  const lines = []
  const log = (msg) => {
    lines.push(`[+${Date.now() - startedAt}ms] ${msg}`)
  }

  const repo = resolveRepo(options.repo)
  const apiBase = resolveApiBase(options.apiBase)
  const webBase = (options.webBase || GITHUB_DEFAULTS.WEB_BASE).replace(/\/+$/, '')
  const apiUrl = `${apiBase}/repos/${repo}/releases/latest`
  const webUrl = `${webBase}/${repo}/releases/latest`
  const fetchImpl = options.fetchImpl || defaultProxyFetch

  log(`=== Updater Network Diagnostics (${new Date().toISOString()}) ===`)
  log(`repo=${repo} apiBase=${apiBase}`)

  const envSnap = await collectProxyEnvironmentSnapshot(options)
  log(`runtime: node=${envSnap.nodeVersion} platform=${envSnap.platform}`)
  log(`env: ${JSON.stringify(envSnap.env)}`)
  if (envSnap.wininet) {
    log(`wininet: ${JSON.stringify(envSnap.wininet)}`)
  }

  // 1. Proxy candidate resolution + TCP reachability
  const { candidates, skipped, bypassedBy } = await resolveProxyCandidatesForUrl(apiUrl, options)
  if (bypassedBy) log(`proxy: bypassed by ${bypassedBy}`)
  for (const s of skipped) {
    log(`proxy skipped: ${s.source}=${s.raw} (${s.reason})`)
  }
  if (candidates.length === 0) {
    log('proxy candidates: none (direct connection)')
  } else {
    for (const c of candidates) {
      const port = Number(c.url.port) || (c.url.protocol === 'https:' ? 443 : 80)
      const tcp = await probeTcpReachability(c.url.hostname, port, 2500)
      log(`proxy tcp probe ${c.source} (${sanitizeProxyUrl(c.url)}): ${tcp.ok ? `OK (${tcp.elapsedMs}ms)` : `FAIL (${tcp.elapsedMs}ms) ${tcp.error}`}`)
    }
  }

  // 2. DNS lookup for api.github.com & github.com
  const hosts = [...new Set([new URL(apiUrl).hostname, new URL(webUrl).hostname])]
  for (const host of hosts) {
    const t0 = Date.now()
    try {
      const addrs = await dnsLookup(host, { all: true })
      log(`dns ${host}: ${addrs.map((a) => `${a.address}(v${a.family})`).join(', ')} (${Date.now() - t0}ms)`)
    } catch (err) {
      log(`dns ${host}: FAIL (${Date.now() - t0}ms) ${formatNetworkErrorMessage(err)}`)
    }
  }

  // 3. Probe GitHub API endpoint
  let apiOk = false
  let webOk = false
  const probeTimeoutMs = options.timeoutMs || 10_000
  const ac1 = new AbortController()
  const t1 = setTimeout(() => ac1.abort(), probeTimeoutMs)
  try {
    const res = await fetchImpl(apiUrl, {
      method: 'GET',
      signal: ac1.signal,
      onTrace: log,
      headers: buildGitHubHeaders(options.token),
    })
    apiOk = res.ok
    const rl = res.headers?.get?.('x-ratelimit-remaining')
    log(`api probe result: HTTP ${res.status} ok=${res.ok} ratelimit-remaining=${rl ?? 'n/a'}`)
  } catch (err) {
    log(`api probe error: ${formatNetworkErrorMessage(err)}`)
  } finally {
    clearTimeout(t1)
  }

  // 4. Probe GitHub Web redirect endpoint
  const ac2 = new AbortController()
  const t2 = setTimeout(() => ac2.abort(), probeTimeoutMs)
  try {
    const res = await fetchImpl(webUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: ac2.signal,
      onTrace: log,
      headers: { 'User-Agent': GITHUB_DEFAULTS.USER_AGENT },
    })
    const loc = res.headers?.get?.('location') || ''
    webOk = res.status >= 200 && res.status < 400 && (loc.includes('/releases/tag/') || res.ok)
    log(`web probe result: HTTP ${res.status} location=${loc || '(none)'}`)
  } catch (err) {
    log(`web probe error: ${formatNetworkErrorMessage(err)}`)
  } finally {
    clearTimeout(t2)
  }

  const ok = apiOk || webOk
  const summary = ok
    ? (apiOk ? 'GitHub API 连接正常' : 'GitHub API 不可达，但 Web 跳转通道可用')
    : 'GitHub API 与 Web 通道均不可达，请查看诊断日志或调用 DSH 分析'
  log(`=== Summary: ${summary} (total ${Date.now() - startedAt}ms) ===`)

  return {
    ok,
    apiOk,
    webOk,
    summary,
    log: lines.join('\n'),
    checkedAt: new Date().toISOString(),
  }
}

export async function verifyGzipFile(filePath) {
  const handle = await open(filePath, 'r')
  try {
    const header = Buffer.alloc(2)
    const { bytesRead } = await handle.read(header, 0, 2, 0)
    return bytesRead === 2 && header[0] === UPDATER_LIMITS.GZIP_MAGIC_0 && header[1] === UPDATER_LIMITS.GZIP_MAGIC_1
  } finally {
    await handle.close()
  }
}

export async function hashFileSha256(filePath) {
  const { createReadStream } = await import('node:fs')
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

export function partialPathFor(destDir, assetName) {
  const safeName = String(assetName || '').replace(/[\\/\0]/g, '')
  return safeName ? join(destDir, `${safeName}.part`) : null
}

export async function inspectPartialDownload(release, destDir) {
  if (!release || !release.assetName) return null
  const partPath = partialPathFor(destDir, release.assetName)
  if (!partPath) return null
  try {
    const info = await stat(partPath)
    if (!info.isFile() || info.size <= 0) return null
    const totalBytes = Number.isFinite(release.assetSize) && release.assetSize > 0 ? release.assetSize : null
    if (totalBytes !== null && info.size > totalBytes) return null
    return {
      assetName: release.assetName.replace(/[\\/\0]/g, ''),
      filePath: partPath,
      downloadedBytes: info.size,
      totalBytes,
      percent: totalBytes ? Math.min(100, Math.round((info.size / totalBytes) * 100)) : null,
    }
  } catch {
    return null
  }
}

export async function cleanupStalePartials(destDir, keepPartFilename = null) {
  let entries
  try {
    entries = await readdir(destDir)
  } catch {
    return 0
  }
  let removed = 0
  for (const name of entries) {
    if (!name.endsWith('.part') && !name.includes('.part-')) continue
    if (keepPartFilename && name === keepPartFilename) continue
    await rm(join(destDir, name), { force: true }).catch(() => {})
    removed++
  }
  return removed
}

function parseContentRange(header) {
  if (typeof header !== 'string') return null
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(header.trim())
  if (!m) return null
  const start = Number(m[1])
  const end = Number(m[2])
  const total = m[3] === '*' ? null : Number(m[3])
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null
  return { start, end, total: total !== null && Number.isSafeInteger(total) ? total : null }
}

export async function downloadReleaseAsset(release, destDir, options = {}) {
  const fetchImpl = options.fetchImpl || defaultProxyFetch
  if (typeof fetchImpl !== 'function') {
    throw new UpdaterError(UPDATER_ERROR_CODE.NETWORK_ERROR, '当前宿主不支持 fetch 请求')
  }
  if (!release || !release.downloadUrl || !release.assetName) {
    throw new UpdaterError(UPDATER_ERROR_CODE.NO_ASSET, '该 Release 未包含可下载的 .tgz 安装包')
  }

  const safeName = release.assetName.replace(/[\\/\0]/g, '')
  if (!safeName || !safeName.endsWith(GITHUB_DEFAULTS.ASSET_SUFFIX)) {
    throw new UpdaterError(UPDATER_ERROR_CODE.NO_ASSET, `无效的安装包文件名：${release.assetName}`)
  }

  await mkdir(destDir, { recursive: true })
  const finalPath = join(destDir, safeName)
  const partName = `${safeName}.part`
  const partPath = join(destDir, partName)
  const maxBytes = options.maxBytes || UPDATER_LIMITS.MAX_DOWNLOAD_BYTES
  const timeoutMs = options.timeoutMs || UPDATER_LIMITS.DOWNLOAD_TIMEOUT_MS
  const forceFresh = Boolean(options.force)

  // Clean up any stale .part files from other versions (or this version if force=true) BEFORE downloading.
  await cleanupStalePartials(destDir, forceFresh ? null : partName)

  let existingBytes = 0
  if (!forceFresh) {
    try {
      const info = await stat(partPath)
      if (info.isFile() && info.size > 0) {
        if ((release.assetSize && info.size > release.assetSize) || info.size > maxBytes) {
          await rm(partPath, { force: true }).catch(() => {})
        } else {
          existingBytes = info.size
        }
      }
    } catch { /* no existing partial */ }
  }

  const ac = new AbortController()
  const onParentAbort = () => ac.abort()
  if (options.signal) {
    if (options.signal.aborted) ac.abort()
    else options.signal.addEventListener('abort', onParentAbort, { once: true })
  }
  const timer = setTimeout(() => ac.abort(), timeoutMs)

  let ws = null
  const finalizePartial = async () => {
    const sha256 = await hashFileSha256(partPath)
    if (release.expectedSha256 && sha256 !== release.expectedSha256) {
      await rm(partPath, { force: true }).catch(() => {})
      throw new UpdaterError(UPDATER_ERROR_CODE.CHECKSUM_MISMATCH, '下载文件的 SHA-256 校验不匹配，已中止安装')
    }
    const validGzip = await verifyGzipFile(partPath)
    if (!validGzip) {
      await rm(partPath, { force: true }).catch(() => {})
      throw new UpdaterError(UPDATER_ERROR_CODE.INVALID_TARBALL, '下载的文件不是有效的 .tgz 压缩包')
    }
    await rename(partPath, finalPath)
    const info = await stat(finalPath)
    return {
      version: release.version,
      assetName: safeName,
      filePath: finalPath,
      size: info.size,
      sha256,
    }
  }

  const onTrace = typeof options.onTrace === 'function' ? options.onTrace : undefined
  const requestAsset = (resumeFrom) => {
    const headers = buildGitHubHeaders(options.token, 'application/octet-stream')
    if (resumeFrom > 0) {
      headers.Range = `bytes=${resumeFrom}-`
    }
    return fetchImpl(release.downloadUrl, {
      method: 'GET',
      redirect: 'follow',
      signal: ac.signal,
      onTrace,
      headers,
    })
  }

  try {
    let res = await requestAsset(existingBytes)
    let resumed = false

    if (res.status === 416 && existingBytes > 0) {
      // Partial file may already be complete, or stale against remote size.
      const sizeMatches = !release.assetSize || existingBytes === release.assetSize
      if (sizeMatches) {
        try {
          const promoted = await finalizePartial()
          if (typeof options.onProgress === 'function') {
            options.onProgress({ downloadedBytes: promoted.size, totalBytes: promoted.size, percent: 100, resumed: true })
          }
          return { ...promoted, resumed: true }
        } catch {
          // finalizePartial already removed invalid partPath; fall through to fresh download
        }
      } else {
        await rm(partPath, { force: true }).catch(() => {})
      }
      existingBytes = 0
      res = await requestAsset(0)
    }

    if (res.status === 206 && existingBytes > 0) {
      const rangeHeader = res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-range') : null
      const parsedRange = parseContentRange(rangeHeader)
      if (parsedRange && parsedRange.start !== existingBytes) {
        // Server returned an unexpected range start; restart cleanly from 0.
        await rm(partPath, { force: true }).catch(() => {})
        existingBytes = 0
        res = await requestAsset(0)
      } else {
        resumed = true
      }
    } else if (res.status === 200) {
      // Server ignored Range and sent full body; overwrite from byte 0.
      existingBytes = 0
      resumed = false
    }

    if (!res.ok) {
      throw new UpdaterError(UPDATER_ERROR_CODE.NETWORK_ERROR, `下载安装包失败：HTTP ${res.status}`)
    }

    const headerLen = res.headers && typeof res.headers.get === 'function' ? Number(res.headers.get('content-length')) : NaN
    const rangeInfo = resumed && res.headers && typeof res.headers.get === 'function'
      ? parseContentRange(res.headers.get('content-range'))
      : null
    let totalBytes = null
    if (rangeInfo && rangeInfo.total) {
      totalBytes = rangeInfo.total
    } else if (Number.isFinite(headerLen) && headerLen > 0) {
      totalBytes = resumed ? existingBytes + headerLen : headerLen
    } else if (Number.isFinite(release.assetSize) && release.assetSize > 0) {
      totalBytes = release.assetSize
    }

    if (totalBytes !== null && totalBytes > maxBytes) {
      throw new UpdaterError(UPDATER_ERROR_CODE.DOWNLOAD_TOO_LARGE, `安装包体积超过上限（${Math.round(maxBytes / 1024 / 1024)} MB）`)
    }

    await mkdir(dirname(partPath), { recursive: true })
    ws = createWriteStream(partPath, { flags: resumed ? 'a' : 'w' })
    let downloadedBytes = resumed ? existingBytes : 0

    if (resumed && typeof options.onProgress === 'function') {
      const percent = totalBytes ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)) : null
      options.onProgress({ downloadedBytes, totalBytes, percent, resumed: true })
    }

    const writeChunk = async (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      downloadedBytes += buf.length
      if (downloadedBytes > maxBytes) {
        await rm(partPath, { force: true }).catch(() => {})
        throw new UpdaterError(UPDATER_ERROR_CODE.DOWNLOAD_TOO_LARGE, `下载内容超过上限（${Math.round(maxBytes / 1024 / 1024)} MB）`)
      }
      if (!ws.write(buf)) {
        await new Promise((resolve, reject) => {
          ws.once('drain', resolve)
          ws.once('error', reject)
        })
      }
      if (typeof options.onProgress === 'function') {
        const percent = totalBytes ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)) : null
        options.onProgress({ downloadedBytes, totalBytes, percent, resumed })
      }
    }

    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader()
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (value && value.length > 0) await writeChunk(value)
        }
      } finally {
        reader.releaseLock()
      }
    } else if (res.body && Symbol.asyncIterator in res.body) {
      for await (const chunk of res.body) {
        if (chunk && chunk.length > 0) await writeChunk(chunk)
      }
    } else {
      const arr = await res.arrayBuffer()
      if (arr.byteLength > 0) await writeChunk(Buffer.from(arr))
    }

    await new Promise((resolve, reject) => {
      ws.end((err) => (err ? reject(err) : resolve()))
    })
    ws = null

    const finalized = await finalizePartial()
    return { ...finalized, resumed }
  } catch (error) {
    if (ws) {
      // Flush/close cleanly without deleting partPath so same-version downloads can resume later.
      await new Promise((resolve) => {
        try {
          ws.end(() => resolve())
        } catch {
          try { ws.destroy() } catch { /* ignore */ }
          resolve()
        }
      })
      ws = null
    }
    if (error instanceof UpdaterError) throw error
    if (error && error.name === 'AbortError') {
      if (options.signal && options.signal.aborted) {
        throw new UpdaterError(UPDATER_ERROR_CODE.CANCELLED, '已取消下载')
      }
      throw new UpdaterError(UPDATER_ERROR_CODE.TIMEOUT, `下载超时（${Math.round(timeoutMs / 1000)}s），请重试`)
    }
    throw new UpdaterError(UPDATER_ERROR_CODE.NETWORK_ERROR, `下载失败：${formatNetworkErrorMessage(error)}`)
  } finally {
    clearTimeout(timer)
    if (options.signal) options.signal.removeEventListener('abort', onParentAbort)
  }
}
