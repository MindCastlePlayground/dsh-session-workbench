/**
 * Host-side diagram rendering & asset service.
 *
 * Provides:
 * - POST /dswb-diagrams/plantuml
 *   Same-origin PlantUML rendering proxy with UTF-8 + deflate-raw encoding,
 *   SVG sanitization, and bounded in-memory LRU caching. Avoids browser CORS
 *   and canvas-tainting issues so diagrams can be copied/exported as PNG/JPG.
 * - GET /dswb-diagrams/vendor/mermaid.min.js
 *   Serves the locally installed `mermaid` browser bundle on demand so Mermaid
 *   renders 100% offline without bloating `lib/client.js`.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { encodePlantUml, sanitizeSvg } from './plantuml.js'

export const DIAGRAMS_API_BASE = '/dswb-diagrams'
export const diagramsServices = ['webServer']

const DEFAULT_PLANTUML_SERVER = 'https://www.plantuml.com/plantuml'
const MAX_BODY_BYTES = 256 * 1024
const MAX_SOURCE_CHARS = 64 * 1024
const FETCH_TIMEOUT_MS = 15_000
const CACHE_MAX_ENTRIES = 200
const CACHE_MAX_BYTES = 16 * 1024 * 1024

function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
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
        resolve(undefined)
      }
    })
    req.on('error', () => resolve(undefined))
  })
}

function writeJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(JSON.stringify(data))
}

function resolvePlantUmlServer(override) {
  const raw = typeof override === 'string' && override.trim()
    ? override.trim()
    : (typeof process !== 'undefined' && process.env && process.env.DSWB_PLANTUML_SERVER) || DEFAULT_PLANTUML_SERVER
  return raw.replace(/\/+$/, '')
}

function createLruCache(maxEntries, maxBytes) {
  const map = new Map()
  let totalBytes = 0

  function evictIfNeeded() {
    while ((map.size > maxEntries || totalBytes > maxBytes) && map.size > 0) {
      const oldestKey = map.keys().next().value
      const entry = map.get(oldestKey)
      map.delete(oldestKey)
      if (entry) totalBytes -= entry.bytes
    }
  }

  return {
    get(key) {
      if (!map.has(key)) return undefined
      const entry = map.get(key)
      map.delete(key)
      map.set(key, entry)
      return entry
    },
    set(key, value) {
      if (map.has(key)) {
        const prev = map.get(key)
        totalBytes -= prev.bytes
        map.delete(key)
      }
      const bytes = Buffer.isBuffer(value.body) ? value.body.length : Buffer.byteLength(String(value.body), 'utf8')
      if (bytes > maxBytes) return
      map.set(key, { ...value, bytes })
      totalBytes += bytes
      evictIfNeeded()
    },
    clear() {
      map.clear()
      totalBytes = 0
    },
  }
}

function defaultResolveMermaidPath() {
  try {
    const req = createRequire(import.meta.url)
    const spec = ['mermaid', 'dist', 'mermaid.min.js'].join('/')
    return req.resolve(spec)
  } catch {
    return null
  }
}

export function createDiagramsHandlers(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const serverBase = resolvePlantUmlServer(options.plantumlServer)
  const cache = createLruCache(CACHE_MAX_ENTRIES, CACHE_MAX_BYTES)
  const resolveMermaidPath = options.resolveMermaidPath || defaultResolveMermaidPath
  let cachedMermaidBundle = undefined

  async function onPlantUml(req, res) {
    if (req.method !== 'POST') {
      return writeJson(res, 405, { ok: false, error: 'method not allowed' })
    }
    const body = await readJsonBody(req)
    if (!body || typeof body.code !== 'string') {
      return writeJson(res, 400, { ok: false, error: 'missing PlantUML code' })
    }
    const code = body.code.trim()
    if (!code) {
      return writeJson(res, 400, { ok: false, error: 'empty PlantUML code' })
    }
    if (code.length > MAX_SOURCE_CHARS) {
      return writeJson(res, 413, { ok: false, error: 'PlantUML source too large' })
    }

    const format = body.format === 'png' ? 'png' : 'svg'
    const encoded = encodePlantUml(code)
    if (!encoded) {
      return writeJson(res, 400, { ok: false, error: 'could not encode PlantUML source' })
    }

    const cacheKey = `${format}:${createHash('sha256').update(encoded).digest('hex')}`
    const hit = cache.get(cacheKey)
    if (hit) {
      res.writeHead(200, {
        'Content-Type': hit.contentType,
        'Cache-Control': 'private, max-age=3600',
        'X-DSWB-Diagram-Cache': 'hit',
      })
      res.end(hit.body)
      return
    }

    if (typeof fetchImpl !== 'function') {
      return writeJson(res, 502, { ok: false, error: 'fetch unavailable on host' })
    }

    const upstreamUrl = `${serverBase}/${format}/${encoded}`
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), options.timeoutMs || FETCH_TIMEOUT_MS)
    try {
      const upstream = await fetchImpl(upstreamUrl, {
        method: 'GET',
        signal: ac.signal,
        headers: {
          Accept: format === 'svg' ? 'image/svg+xml, text/xml;q=0.9, */*;q=0.1' : 'image/png, */*;q=0.1',
        },
      })
      if (!upstream.ok) {
        // PlantUML returns 400 with an error SVG when syntax is invalid; pass SVG error diagram through if svg
        if (format === 'svg' && upstream.status === 400) {
          const errText = await upstream.text()
          if (errText && errText.includes('<svg')) {
            const safeErr = sanitizeSvg(errText)
            res.writeHead(200, {
              'Content-Type': 'image/svg+xml; charset=utf-8',
              'Cache-Control': 'no-store',
              'X-DSWB-PlantUML-Syntax-Error': '1',
            })
            res.end(safeErr)
            return
          }
        }
        return writeJson(res, 502, {
          ok: false,
          error: `PlantUML server responded with HTTP ${upstream.status}`,
        })
      }

      if (format === 'svg') {
        const rawSvg = await upstream.text()
        if (!rawSvg || !rawSvg.includes('<svg')) {
          return writeJson(res, 502, { ok: false, error: 'PlantUML server did not return valid SVG' })
        }
        const safeSvg = sanitizeSvg(rawSvg)
        const payload = { contentType: 'image/svg+xml; charset=utf-8', body: safeSvg }
        cache.set(cacheKey, payload)
        res.writeHead(200, {
          'Content-Type': payload.contentType,
          'Cache-Control': 'private, max-age=3600',
          'X-DSWB-Diagram-Cache': 'miss',
        })
        res.end(payload.body)
        return
      }

      const arr = await upstream.arrayBuffer()
      const buf = Buffer.from(arr)
      if (buf.length === 0) {
        return writeJson(res, 502, { ok: false, error: 'PlantUML server returned empty PNG' })
      }
      const payload = { contentType: 'image/png', body: buf }
      cache.set(cacheKey, payload)
      res.writeHead(200, {
        'Content-Type': payload.contentType,
        'Cache-Control': 'private, max-age=3600',
        'X-DSWB-Diagram-Cache': 'miss',
      })
      res.end(payload.body)
    } catch (error) {
      const msg = error && error.name === 'AbortError'
        ? 'PlantUML server request timed out'
        : String((error && error.message) || error)
      return writeJson(res, 502, { ok: false, error: msg })
    } finally {
      clearTimeout(timer)
    }
  }

  async function onMermaidVendor(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return writeJson(res, 405, { ok: false, error: 'method not allowed' })
    }
    if (cachedMermaidBundle === undefined) {
      const resolved = resolveMermaidPath()
      if (resolved) {
        try {
          cachedMermaidBundle = readFileSync(resolved)
        } catch {
          cachedMermaidBundle = null
        }
      } else {
        cachedMermaidBundle = null
      }
    }
    if (!cachedMermaidBundle) {
      return writeJson(res, 404, { ok: false, error: 'mermaid vendor bundle not installed locally' })
    }
    res.writeHead(200, {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Content-Length': String(cachedMermaidBundle.length),
      'Cache-Control': 'public, max-age=86400',
    })
    if (req.method === 'HEAD') {
      res.end()
    } else {
      res.end(cachedMermaidBundle)
    }
  }

  return { onPlantUml, onMermaidVendor, cache }
}

export function applyDiagrams(ctx, options = {}) {
  const webServer = ctx.webServer
  const { onPlantUml, onMermaidVendor, cache } = createDiagramsHandlers(options)

  const withErr = (fn) => async (req, res) => {
    try {
      await fn(req, res)
    } catch (error) {
      console.error('[dswb-diagrams]', error?.stack || String(error))
      try {
        writeJson(res, 500, { ok: false, error: String(error?.message || error).slice(0, 160) })
      } catch { /* response already ended */ }
    }
  }

  if (webServer && typeof webServer.register === 'function') {
    ctx.effect(() => webServer.register({
      kind: 'exact',
      path: `${DIAGRAMS_API_BASE}/plantuml`,
      handler: withErr(onPlantUml),
    }))
    ctx.effect(() => webServer.register({
      kind: 'exact',
      path: `${DIAGRAMS_API_BASE}/vendor/mermaid.min.js`,
      handler: withErr(onMermaidVendor),
    }))
  }

  ctx.effect(() => () => {
    cache.clear()
  })

  return { onPlantUml, onMermaidVendor, cache }
}
