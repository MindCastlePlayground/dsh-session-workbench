/**
 * Browser-side diagram rendering (Mermaid & PlantUML), SVG-to-PNG/JPG
 * rasterization, clipboard image/text copy, and file download utilities.
 *
 * Shared between inline code block diagram rendering (`src/diagrams/client.jsx`)
 * and full-session image export (`src/session-export/render.js`).
 */

const DIAGRAMS_API_BASE = '/dswb-diagrams'
const MERMAID_LOCAL_URL = `${DIAGRAMS_API_BASE}/vendor/mermaid.min.js`
const MERMAID_CDN_URL = 'https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js'
const MAX_CANVAS_DIM = 14000

let mermaidLoadPromise = null
let mermaidRenderSeq = 0
let lastMermaidTheme = null
const plantUmlSvgCache = new Map()
const PLANTUML_CLIENT_CACHE_MAX = 80

export function isDarkThemeActive() {
  if (typeof document === 'undefined') return false
  try {
    const root = document.documentElement
    const body = document.body
    const themeAttr = (root && (root.getAttribute('data-theme') || root.getAttribute('data-color-scheme')))
      || (body && (body.getAttribute('data-theme') || body.getAttribute('data-color-scheme')))
      || ''
    if (/dark/i.test(themeAttr)) return true
    if (/light/i.test(themeAttr)) return false
    if ((root && root.classList && root.classList.contains('dark')) || (body && body.classList && body.classList.contains('dark'))) {
      return true
    }
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function' && body) {
      const bg = window.getComputedStyle(body).backgroundColor || ''
      const m = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(bg)
      if (m) {
        const lum = (0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3])) / 255
        return lum < 0.45
      }
    }
  } catch { /* ignore */ }
  return false
}

export async function copyTextToClipboard(text) {
  const str = String(text ?? '')
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(str)
      return true
    }
  } catch { /* fall through to textarea copy */ }
  try {
    if (typeof document === 'undefined' || !document.body) return false
    const ta = document.createElement('textarea')
    ta.value = str
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    ta.style.pointerEvents = 'none'
    document.body.appendChild(ta)
    ta.focus()
    ta.select()
    const ok = typeof document.execCommand === 'function' && document.execCommand('copy')
    ta.remove()
    return Boolean(ok)
  } catch {
    return false
  }
}

export function downloadBlob(blob, filename) {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return false
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.style.display = 'none'
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => {
    try { URL.revokeObjectURL(url) } catch { /* ignore */ }
  }, 1500)
  return true
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    if (typeof document === 'undefined') {
      reject(new Error('document unavailable'))
      return
    }
    const existing = document.querySelector(`script[data-dswb-mermaid-src="${src}"]`)
    if (existing) {
      if (window.mermaid) {
        resolve(window.mermaid)
        return
      }
      existing.addEventListener('load', () => resolve(window.mermaid), { once: true })
      existing.addEventListener('error', () => reject(new Error(`Failed to load ${src}`)), { once: true })
      return
    }
    const script = document.createElement('script')
    script.src = src
    script.async = true
    script.setAttribute('data-dswb-mermaid-src', src)
    script.onload = () => {
      if (window.mermaid) resolve(window.mermaid)
      else reject(new Error('Mermaid script loaded without window.mermaid'))
    }
    script.onerror = () => {
      script.remove()
      reject(new Error(`Failed to load ${src}`))
    }
    ;(document.head || document.documentElement).appendChild(script)
  })
}

export async function ensureMermaidLoaded() {
  if (typeof window !== 'undefined' && window.mermaid) return window.mermaid
  if (!mermaidLoadPromise) {
    mermaidLoadPromise = (async () => {
      try {
        return await loadScript(MERMAID_LOCAL_URL)
      } catch {
        return await loadScript(MERMAID_CDN_URL)
      }
    })().catch((err) => {
      mermaidLoadPromise = null
      throw err
    })
  }
  return mermaidLoadPromise
}

export async function renderMermaidSvg(code, { isDark = false } = {}) {
  const mermaid = await ensureMermaidLoaded()
  const theme = isDark ? 'dark' : 'default'
  if (lastMermaidTheme !== theme) {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme,
      flowchart: { htmlLabels: false, useMaxWidth: true },
      fontFamily: 'system-ui, -apple-system, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif',
    })
    lastMermaidTheme = theme
  }
  const id = `dswb-mmd-${Date.now().toString(36)}-${++mermaidRenderSeq}`
  const rendered = await mermaid.render(id, String(code || ''))
  return typeof rendered === 'string' ? rendered : rendered.svg
}

export async function fetchPlantUmlSvg(code, { fetchImpl } = {}) {
  const source = String(code || '').trim()
  if (!source) throw new Error('Empty PlantUML code')
  if (plantUmlSvgCache.has(source)) {
    const cached = plantUmlSvgCache.get(source)
    plantUmlSvgCache.delete(source)
    plantUmlSvgCache.set(source, cached)
    return cached
  }
  const doFetch = fetchImpl || globalThis.fetch
  const res = await doFetch(`${DIAGRAMS_API_BASE}/plantuml`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: source, format: 'svg' }),
  })
  if (!res.ok) {
    let msg = `HTTP ${res.status}`
    try {
      const errJson = await res.json()
      if (errJson && errJson.error) msg = errJson.error
    } catch { /* ignore */ }
    throw new Error(msg)
  }
  const svg = await res.text()
  if (!svg || !svg.includes('<svg')) {
    throw new Error('PlantUML 返回了无效的 SVG')
  }
  if (plantUmlSvgCache.size >= PLANTUML_CLIENT_CACHE_MAX) {
    const oldest = plantUmlSvgCache.keys().next().value
    plantUmlSvgCache.delete(oldest)
  }
  plantUmlSvgCache.set(source, svg)
  return svg
}

export function ensureSvgXmlns(svgString) {
  let out = String(svgString || '').trim()
  if (!out) return ''
  // Strip any XML prolog / DOCTYPE so data-URI and inline insertion stay clean
  out = out.replace(/^<\?xml[\s\S]*?\?>\s*/i, '').replace(/^<!DOCTYPE[\s\S]*?>\s*/i, '')
  if (!/\bxmlns\s*=/i.test(out)) {
    out = out.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"')
  }
  if (out.includes('xlink:') && !/\bxmlns:xlink\s*=/i.test(out)) {
    out = out.replace(/<svg\b/i, '<svg xmlns:xlink="http://www.w3.org/1999/xlink"')
  }
  return out
}

export function parseSvgDimensions(svgString) {
  const raw = String(svgString || '')
  const openTagMatch = /<svg\b([^>]*)>/i.exec(raw)
  const attrs = openTagMatch ? openTagMatch[1] : ''

  let width = 0
  let height = 0

  const vbMatch = /\bviewBox\s*=\s*["']\s*([-\d.]+)[,\s]+([-\d.]+)[,\s]+([-\d.]+)[,\s]+([-\d.]+)\s*["']/i.exec(attrs)
  if (vbMatch) {
    width = parseFloat(vbMatch[3]) || 0
    height = parseFloat(vbMatch[4]) || 0
  }

  const wMatch = /\bwidth\s*=\s*["']\s*([\d.]+)(px|pt)?\s*["']/i.exec(attrs)
  const hMatch = /\bheight\s*=\s*["']\s*([\d.]+)(px|pt)?\s*["']/i.exec(attrs)
  if ((!width || !height) && wMatch && hMatch) {
    const wVal = parseFloat(wMatch[1]) || 0
    const hVal = parseFloat(hMatch[1]) || 0
    const wMult = wMatch[2] === 'pt' ? 1.3333 : 1
    const hMult = hMatch[2] === 'pt' ? 1.3333 : 1
    if (wVal > 0 && hVal > 0) {
      width = width || wVal * wMult
      height = height || hVal * hMult
    }
  }

  if (width <= 0 || height <= 0) {
    width = 800
    height = 500
  }
  return { width: Math.ceil(width), height: Math.ceil(height) }
}

export function svgToDataUrl(svgString) {
  const prepared = ensureSvgXmlns(svgString)
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(prepared)}`
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.decoding = 'async'
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('图片光栅化失败'))
    img.src = src
  })
}

function canvasToBlob(canvas, mime, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob)
      else reject(new Error(`无法生成 ${mime} 图片`))
    }, mime, quality)
  })
}

/**
 * Rasterize an SVG string into a PNG or JPG Blob using an offscreen Canvas.
 * Ensures explicit width/height on the SVG root and fills an opaque background
 * for JPG (or whenever `background` is supplied).
 */
export async function rasterizeSvgToBlob(svgString, options = {}) {
  const format = options.format === 'jpg' || options.format === 'jpeg' ? 'jpg' : 'png'
  const padding = Number.isFinite(options.padding) ? Math.max(0, options.padding) : 16
  const requestedScale = Number.isFinite(options.scale) && options.scale > 0 ? options.scale : 2
  const quality = Number.isFinite(options.quality) ? options.quality : 0.94
  const background = options.background !== undefined
    ? options.background
    : (format === 'jpg' ? '#ffffff' : null)

  let prepared = ensureSvgXmlns(svgString)
  const dims = parseSvgDimensions(prepared)

  // Guarantee explicit pixel width/height on root <svg> so Image decodes at full size
  prepared = prepared.replace(/<svg\b([^>]*)>/i, (full, attrs) => {
    let nextAttrs = attrs
      .replace(/\bwidth\s*=\s*["'][^"']*["']/gi, '')
      .replace(/\bheight\s*=\s*["'][^"']*["']/gi, '')
    return `<svg${nextAttrs} width="${dims.width}" height="${dims.height}">`
  })

  const img = await loadImage(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(prepared)}`)
  const natW = Math.max(dims.width, img.naturalWidth || 0)
  const natH = Math.max(dims.height, img.naturalHeight || 0)

  const totalW = natW + padding * 2
  const totalH = natH + padding * 2
  const maxDim = Math.max(totalW, totalH)
  const scale = maxDim * requestedScale > MAX_CANVAS_DIM
    ? Math.max(0.5, Math.floor((MAX_CANVAS_DIM / maxDim) * 100) / 100)
    : requestedScale

  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(totalW * scale))
  canvas.height = Math.max(1, Math.round(totalH * scale))
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Canvas 2D 上下文不可用')

  ctx.scale(scale, scale)
  if (background) {
    ctx.fillStyle = background
    ctx.fillRect(0, 0, totalW, totalH)
  }
  ctx.drawImage(img, padding, padding, natW, natH)

  const mime = format === 'jpg' ? 'image/jpeg' : 'image/png'
  const blob = await canvasToBlob(canvas, mime, quality)

  // Also return a PNG clone when format is JPG in case the browser's Clipboard API
  // rejects `image/jpeg` (Chromium currently only allows `image/png` in ClipboardItem).
  let clipboardPngBlob = null
  if (format === 'jpg' && options.includeClipboardPngFallback) {
    clipboardPngBlob = await canvasToBlob(canvas, 'image/png')
  }

  return { blob, clipboardPngBlob, width: canvas.width, height: canvas.height }
}

/**
 * Copy an image Blob (PNG or JPG) to the system clipboard.
 *
 * - Attempts `navigator.clipboard.write` with the exact MIME type first.
 * - For JPG in Chromium/Electron where `ClipboardItem({'image/jpeg'})` is rejected,
 *   writes the opaque-background `clipboardPngBlob` to clipboard so paste works
 *   immediately in chat/docs, and reports `mode: 'clipboard-jpg-compat'`.
 * - If clipboard image write is unavailable altogether, falls back to downloading
 *   the file directly so the user still gets the image.
 */
export async function copyImageBlobToClipboard(blob, options = {}) {
  const format = options.format === 'jpg' || options.format === 'jpeg' ? 'jpg' : 'png'
  const filename = options.filename || `diagram.${format}`
  const clipboardPngBlob = options.clipboardPngBlob || null

  const canWrite = typeof navigator !== 'undefined'
    && navigator.clipboard
    && typeof navigator.clipboard.write === 'function'
    && typeof ClipboardItem !== 'undefined'

  if (canWrite) {
    try {
      await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })])
      return { ok: true, mode: 'clipboard' }
    } catch {
      if (format === 'jpg' && clipboardPngBlob) {
        try {
          await navigator.clipboard.write([new ClipboardItem({ 'image/png': clipboardPngBlob })])
          return { ok: true, mode: 'clipboard-jpg-compat' }
        } catch { /* fall through to download */ }
      }
    }
  }

  const downloaded = downloadBlob(blob, filename)
  return { ok: downloaded, mode: downloaded ? 'download-fallback' : 'failed' }
}

export async function copyDiagramSvgAsImage(svgString, options = {}) {
  const format = options.format === 'jpg' || options.format === 'jpeg' ? 'jpg' : 'png'
  const isDark = options.isDark === true
  const background = options.background !== undefined
    ? options.background
    : (format === 'jpg' ? (isDark ? '#181b22' : '#ffffff') : (options.transparent ? null : (isDark ? '#181b22' : '#ffffff')))
  const { blob, clipboardPngBlob } = await rasterizeSvgToBlob(svgString, {
    format,
    scale: options.scale || 2,
    padding: options.padding ?? 20,
    background,
    includeClipboardPngFallback: format === 'jpg',
  })
  return copyImageBlobToClipboard(blob, {
    format,
    filename: options.filename || `diagram.${format}`,
    clipboardPngBlob,
  })
}

export async function downloadDiagramSvgAsImage(svgString, options = {}) {
  const format = options.format === 'jpg' || options.format === 'jpeg' ? 'jpg' : 'png'
  const isDark = options.isDark === true
  const background = options.background !== undefined
    ? options.background
    : (format === 'jpg' ? (isDark ? '#181b22' : '#ffffff') : (options.transparent ? null : (isDark ? '#181b22' : '#ffffff')))
  const { blob } = await rasterizeSvgToBlob(svgString, {
    format,
    scale: options.scale || 2,
    padding: options.padding ?? 20,
    background,
  })
  const ok = downloadBlob(blob, options.filename || `diagram.${format}`)
  return { ok, blob }
}
