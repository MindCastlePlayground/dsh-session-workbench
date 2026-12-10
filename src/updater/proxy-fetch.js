/**
 * Zero-dependency proxy-aware HTTP/HTTPS fetch for Node.js (>= 22).
 *
 * Node's built-in `globalThis.fetch` (undici) ignores `HTTP_PROXY` / `HTTPS_PROXY` /
 * `ALL_PROXY` / `NO_PROXY` by default and never reads Windows WinINET system proxy
 * settings. This module resolves proxy settings from environment variables first,
 * falling back to Windows Internet Settings registry on win32, and tunnels HTTPS
 * requests through an HTTP `CONNECT` tunnel using built-in `node:http`, `node:https`,
 * and `node:tls`.
 */
import { execFile } from 'node:child_process'
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import { UPDATER_ENV } from './constants.js'

const MAX_REDIRECTS = 10
const WIN_PROXY_CACHE_TTL_MS = 30_000
const WIN_REG_QUERY_TIMEOUT_MS = 1500
const WIN_INET_REG_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'

let cachedWinProxy = null
let cachedWinProxyAt = 0

function makeAbortError() {
  const err = new Error('The operation was aborted')
  err.name = 'AbortError'
  return err
}

function getEnvInsensitive(env, name) {
  if (!env || typeof env !== 'object') return ''
  const upper = env[name.toUpperCase()]
  if (typeof upper === 'string' && upper.trim()) return upper.trim()
  const lower = env[name.toLowerCase()]
  if (typeof lower === 'string' && lower.trim()) return lower.trim()
  return ''
}

function normalizeProxyUrlString(raw) {
  const s = String(raw || '').trim()
  if (!s) return null
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return s
  return `http://${s}`
}

function isSupportedHttpProxyUrl(raw) {
  const normalized = normalizeProxyUrlString(raw)
  if (!normalized) return null
  try {
    const parsed = new URL(normalized)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (!parsed.hostname) return null
    return parsed
  } catch {
    return null
  }
}

/**
 * Parse Windows WinINET `ProxyServer` value into protocol -> proxy URL map.
 * Supports both `"127.0.0.1:7890"` and `"http=127.0.0.1:7890;https=127.0.0.1:7890"`.
 */
export function parseWindowsProxyServer(raw, targetProtocol = 'https:') {
  const s = String(raw || '').trim()
  if (!s) return null
  if (!s.includes('=')) {
    return isSupportedHttpProxyUrl(s)
  }
  const map = new Map()
  for (const part of s.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const key = part.slice(0, idx).trim().toLowerCase()
    const val = part.slice(idx + 1).trim()
    if (key && val) map.set(key, val)
  }
  const want = targetProtocol === 'http:' ? ['http', 'https'] : ['https', 'http']
  for (const k of want) {
    if (map.has(k)) {
      const parsed = isSupportedHttpProxyUrl(map.get(k))
      if (parsed) return parsed
    }
  }
  return null
}

/**
 * Match a hostname (and optional port) against a comma/semicolon-separated
 * NO_PROXY / Windows ProxyOverride list.
 */
export function isHostBypassed(targetUrl, noProxyRaw) {
  if (!noProxyRaw || typeof noProxyRaw !== 'string') return false
  const hostname = String(targetUrl.hostname || '').toLowerCase().replace(/^\[|\]$/g, '')
  const port = targetUrl.port || (targetUrl.protocol === 'https:' ? '443' : '80')
  if (!hostname) return false

  const entries = noProxyRaw.split(/[,;\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean)
  for (const entry of entries) {
    if (entry === '*') return true
    if (entry === '<local>') {
      if (!hostname.includes('.')) return true
      continue
    }
    // Wildcard pattern like `127.*` or `*.local`
    if (entry.includes('*')) {
      const reStr = '^' + entry.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$'
      if (new RegExp(reStr, 'i').test(hostname)) return true
      continue
    }
    // Strip optional CIDR suffix (simple prefix match for private ranges like 127.0.0.0/8, 192.168.0.0/16)
    if (entry.includes('/')) {
      const [baseIp, bitsStr] = entry.split('/')
      const bits = Number(bitsStr)
      if (Number.isInteger(bits) && /^(\d+\.){3}\d+$/.test(baseIp) && /^(\d+\.){3}\d+$/.test(hostname)) {
        const toInt = (ip) => ip.split('.').reduce((acc, oct) => ((acc << 8) | (Number(oct) & 255)) >>> 0, 0)
        const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
        if (((toInt(baseIp) & mask) >>> 0) === ((toInt(hostname) & mask) >>> 0)) return true
      }
      continue
    }
    // Optional `:port` suffix
    let ruleHost = entry
    let rulePort = null
    const colonIdx = entry.lastIndexOf(':')
    if (colonIdx > 0 && !entry.includes(']')) {
      const maybePort = entry.slice(colonIdx + 1)
      if (/^\d+$/.test(maybePort)) {
        ruleHost = entry.slice(0, colonIdx)
        rulePort = maybePort
      }
    }
    if (rulePort && rulePort !== port) continue
    if (ruleHost.startsWith('.')) {
      const suffix = ruleHost.slice(1)
      if (hostname === suffix || hostname.endsWith(ruleHost)) return true
    } else if (hostname === ruleHost || hostname.endsWith(`.${ruleHost}`)) {
      return true
    }
  }
  return false
}

export function parseWindowsRegOutput(stdout) {
  const text = String(stdout || '')
  const enableMatch = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(text)
  const enabled = enableMatch ? parseInt(enableMatch[1], 16) !== 0 : false
  const serverMatch = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(text)
  const server = serverMatch ? serverMatch[1].trim() : ''
  const overrideMatch = /ProxyOverride\s+REG_SZ\s+([^\r\n]+)/i.exec(text)
  const override = overrideMatch ? overrideMatch[1].trim() : ''
  return { enabled, server, override }
}

function readWindowsSystemProxy(options = {}) {
  if (options.readWinProxy) return Promise.resolve(options.readWinProxy())
  const platform = options.platform || process.platform
  if (platform !== 'win32') return Promise.resolve(null)
  const now = Date.now()
  if (cachedWinProxy !== null && now - cachedWinProxyAt < WIN_PROXY_CACHE_TTL_MS) {
    return Promise.resolve(cachedWinProxy)
  }
  return new Promise((resolve) => {
    execFile(
      'reg',
      ['query', WIN_INET_REG_KEY],
      { timeout: WIN_REG_QUERY_TIMEOUT_MS, windowsHide: true },
      (err, stdout) => {
        if (err) {
          cachedWinProxy = { enabled: false, server: '', override: '' }
          cachedWinProxyAt = Date.now()
          resolve(cachedWinProxy)
          return
        }
        cachedWinProxy = parseWindowsRegOutput(stdout)
        cachedWinProxyAt = Date.now()
        resolve(cachedWinProxy)
      },
    )
  })
}

/**
 * Resolve the effective HTTP/HTTPS proxy URL for `targetUrl`, or `null` for direct.
 */
export async function resolveProxyForUrl(targetUrl, options = {}) {
  const url = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl))
  const env = options.env || process.env
  const noProxy = getEnvInsensitive(env, 'NO_PROXY')
  if (isHostBypassed(url, noProxy)) return null

  const explicit = getEnvInsensitive(env, UPDATER_ENV.PROXY)
  if (explicit) {
    return isSupportedHttpProxyUrl(explicit)
  }

  const candidates = url.protocol === 'https:'
    ? [
        getEnvInsensitive(env, 'HTTPS_PROXY'),
        getEnvInsensitive(env, 'ALL_PROXY'),
        getEnvInsensitive(env, 'HTTP_PROXY'),
      ]
    : [
        getEnvInsensitive(env, 'HTTP_PROXY'),
        getEnvInsensitive(env, 'ALL_PROXY'),
      ]

  for (const raw of candidates) {
    if (!raw) continue
    const parsed = isSupportedHttpProxyUrl(raw)
    if (parsed) return parsed
  }

  // Fallback to Windows system proxy (WinINET) when no proxy env vars are configured
  const winProxy = await readWindowsSystemProxy(options)
  if (winProxy && winProxy.enabled && winProxy.server) {
    if (isHostBypassed(url, winProxy.override)) return null
    return parseWindowsProxyServer(winProxy.server, url.protocol)
  }

  return null
}

function buildProxyAuthHeader(proxyUrl) {
  if (!proxyUrl || (!proxyUrl.username && !proxyUrl.password)) return null
  const user = decodeURIComponent(proxyUrl.username || '')
  const pass = decodeURIComponent(proxyUrl.password || '')
  return `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`
}

function openConnectTunnel(proxyUrl, targetUrl, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(makeAbortError())
      return
    }
    const targetPort = Number(targetUrl.port) || (targetUrl.protocol === 'https:' ? 443 : 80)
    const targetHost = targetUrl.hostname.includes(':') ? `[${targetUrl.hostname}]` : targetUrl.hostname
    const authority = `${targetHost}:${targetPort}`
    const proxyPort = Number(proxyUrl.port) || (proxyUrl.protocol === 'https:' ? 443 : 80)
    const headers = { Host: authority }
    const auth = buildProxyAuthHeader(proxyUrl)
    if (auth) headers['Proxy-Authorization'] = auth

    const transport = proxyUrl.protocol === 'https:' ? https : http
    const req = transport.request({
      host: proxyUrl.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: authority,
      headers,
      agent: false,
    })

    let settled = false
    const finish = (err, val) => {
      if (settled) return
      settled = true
      if (signal) signal.removeEventListener('abort', onAbort)
      if (err) reject(err)
      else resolve(val)
    }

    const onAbort = () => {
      try { req.destroy() } catch { /* ignore */ }
      finish(makeAbortError())
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })

    req.once('connect', (res, socket, head) => {
      if (res.statusCode !== 200) {
        try { socket.destroy() } catch { /* ignore */ }
        finish(new Error(`Proxy CONNECT failed with HTTP ${res.statusCode}`))
        return
      }
      if (head && head.length > 0) socket.unshift(head)
      finish(null, socket)
    })

    req.once('error', (err) => {
      finish(err)
    })

    req.end()
  })
}

function toHeadersObject(headersInit) {
  const out = {}
  if (!headersInit) return out
  if (headersInit instanceof Headers || typeof headersInit.forEach === 'function') {
    headersInit.forEach((v, k) => { out[k] = v })
    return out
  }
  if (Array.isArray(headersInit)) {
    for (const [k, v] of headersInit) out[k] = v
    return out
  }
  if (typeof headersInit === 'object') {
    for (const [k, v] of Object.entries(headersInit)) {
      if (v !== undefined && v !== null) out[k] = String(v)
    }
  }
  return out
}

function makeResponseWrapper(res, finalUrl, signal) {
  const headers = new Headers()
  for (const [k, v] of Object.entries(res.headers || {})) {
    if (Array.isArray(v)) {
      for (const item of v) headers.append(k, String(item))
    } else if (v !== undefined) {
      headers.set(k, String(v))
    }
  }

  const readBuffer = () => new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      try { res.destroy() } catch { /* ignore */ }
      reject(makeAbortError())
      return
    }
    const chunks = []
    const onAbort = () => {
      try { res.destroy() } catch { /* ignore */ }
      reject(makeAbortError())
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    res.once('error', (err) => {
      if (signal) signal.removeEventListener('abort', onAbort)
      reject(err)
    })
    res.once('end', () => {
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve(Buffer.concat(chunks))
    })
  })

  return {
    status: res.statusCode || 0,
    statusText: res.statusMessage || '',
    ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300,
    url: finalUrl,
    headers,
    body: res,
    async arrayBuffer() {
      const buf = await readBuffer()
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
    },
    async text() {
      const buf = await readBuffer()
      return buf.toString('utf8')
    },
    async json() {
      const txt = await this.text()
      return JSON.parse(txt)
    },
  }
}

async function singleProxiedRequest(targetUrl, proxyUrl, init) {
  const signal = init.signal
  if (signal && signal.aborted) throw makeAbortError()
  const method = String(init.method || 'GET').toUpperCase()
  const headers = toHeadersObject(init.headers)

  if (targetUrl.protocol === 'https:') {
    const rawSocket = await openConnectTunnel(proxyUrl, targetUrl, signal)
    const tlsSocket = tls.connect({
      socket: rawSocket,
      servername: targetUrl.hostname,
    })

    return new Promise((resolve, reject) => {
      let settled = false
      const finish = (err, val) => {
        if (settled) return
        settled = true
        if (signal) signal.removeEventListener('abort', onAbort)
        if (err) reject(err)
        else resolve(val)
      }

      const req = https.request({
        hostname: targetUrl.hostname,
        port: Number(targetUrl.port) || 443,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method,
        headers,
        agent: false,
        createConnection: () => tlsSocket,
      })

      const onAbort = () => {
        try { req.destroy() } catch { /* ignore */ }
        try { tlsSocket.destroy() } catch { /* ignore */ }
        finish(makeAbortError())
      }
      if (signal) signal.addEventListener('abort', onAbort, { once: true })

      req.once('response', (res) => {
        if (signal) {
          signal.addEventListener('abort', () => {
            try { res.destroy() } catch { /* ignore */ }
          }, { once: true })
        }
        finish(null, makeResponseWrapper(res, targetUrl.href, signal))
      })

      req.once('error', (err) => {
        try { tlsSocket.destroy() } catch { /* ignore */ }
        finish(err)
      })

      req.end()
    })
  }

  // Plain HTTP target via HTTP proxy
  const proxyPort = Number(proxyUrl.port) || (proxyUrl.protocol === 'https:' ? 443 : 80)
  const auth = buildProxyAuthHeader(proxyUrl)
  if (auth) headers['Proxy-Authorization'] = auth
  if (!headers.Host && !headers.host) headers.Host = targetUrl.host

  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (err, val) => {
      if (settled) return
      settled = true
      if (signal) signal.removeEventListener('abort', onAbort)
      if (err) reject(err)
      else resolve(val)
    }

    const transport = proxyUrl.protocol === 'https:' ? https : http
    const req = transport.request({
      host: proxyUrl.hostname,
      port: proxyPort,
      method,
      path: targetUrl.href,
      headers,
      agent: false,
    })

    const onAbort = () => {
      try { req.destroy() } catch { /* ignore */ }
      finish(makeAbortError())
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })

    req.once('response', (res) => {
      if (signal) {
        signal.addEventListener('abort', () => {
          try { res.destroy() } catch { /* ignore */ }
        }, { once: true })
      }
      finish(null, makeResponseWrapper(res, targetUrl.href, signal))
    })

    req.once('error', (err) => finish(err))
    req.end()
  })
}

/**
 * Create a proxy-aware `fetch`-compatible function.
 * Falls back to `globalThis.fetch` when no proxy applies to the target URL.
 */
export function createProxyFetch(proxyOptions = {}) {
  const directFetch = proxyOptions.directFetch || globalThis.fetch

  return async function proxyFetch(input, init = {}) {
    let currentUrl = new URL(typeof input === 'string' ? input : input.url)
    let currentHeaders = toHeadersObject(init.headers)
    const redirectMode = init.redirect || 'follow'
    let method = String(init.method || 'GET').toUpperCase()

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const proxyUrl = await resolveProxyForUrl(currentUrl, proxyOptions)
      if (!proxyUrl) {
        if (typeof directFetch !== 'function') {
          throw new Error('当前宿主不支持 fetch 请求')
        }
        return directFetch(currentUrl.href, {
          ...init,
          method,
          headers: currentHeaders,
          redirect: redirectMode,
        })
      }

      const res = await singleProxiedRequest(currentUrl, proxyUrl, {
        ...init,
        method,
        headers: currentHeaders,
      })

      const isRedirect = res.status === 301 || res.status === 302 || res.status === 303 || res.status === 307 || res.status === 308
      if (!isRedirect || redirectMode === 'manual') {
        return res
      }
      const location = res.headers.get('location')
      if (!location) return res

      // Drain/destroy redirect body before following next hop
      try { res.body?.resume?.() } catch { /* ignore */ }

      const nextUrl = new URL(location, currentUrl)
      // Strip Authorization header on cross-origin redirect (e.g. GitHub -> S3/Azure CDN)
      if (nextUrl.origin !== currentUrl.origin) {
        const stripped = {}
        for (const [k, v] of Object.entries(currentHeaders)) {
          if (k.toLowerCase() === 'authorization') continue
          stripped[k] = v
        }
        currentHeaders = stripped
      }
      if (res.status === 303 && method !== 'GET' && method !== 'HEAD') {
        method = 'GET'
      }
      currentUrl = nextUrl
    }

    throw new Error(`重定向次数超过上限（${MAX_REDIRECTS}）`)
  }
}

export const defaultProxyFetch = createProxyFetch()
