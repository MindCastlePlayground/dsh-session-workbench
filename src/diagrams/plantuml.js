/**
 * PlantUML text encoding & SVG sanitization utilities.
 *
 * Implements the standard PlantUML encoding pipeline:
 *   UTF-8 text -> raw DEFLATE -> PlantUML custom 64-char alphabet
 *   (`0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_`).
 */
import { deflateRawSync } from 'node:zlib'

const PLANTUML_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_'

const START_DIRECTIVE_RE = /^\s*@start(?:uml|mindmap|gantt|wbs|json|yaml|ditaa|salt|nwdiag|chronology|regex|ebnf|dot|math|latex|board|hcl|chen)\b/i

export function encode6bit(b) {
  const idx = b & 0x3f
  return PLANTUML_ALPHABET[idx] || '?'
}

export function append3bytes(b1, b2, b3) {
  const c1 = b1 >> 2
  const c2 = ((b1 & 0x3) << 4) | (b2 >> 4)
  const c3 = ((b2 & 0xf) << 2) | (b3 >> 6)
  const c4 = b3 & 0x3f
  return encode6bit(c1) + encode6bit(c2) + encode6bit(c3) + encode6bit(c4)
}

export function encodePlantUmlBytes(bytes) {
  if (!bytes || bytes.length === 0) return ''
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    if (i + 2 === bytes.length) {
      out += append3bytes(bytes[i], bytes[i + 1], 0)
    } else if (i + 1 === bytes.length) {
      out += append3bytes(bytes[i], 0, 0)
    } else {
      out += append3bytes(bytes[i], bytes[i + 1], bytes[i + 2])
    }
  }
  return out
}

/**
 * Ensure a PlantUML snippet has a valid `@start...` / `@end...` envelope
 * if the caller provided raw statements inside a `plantuml` / `puml` fence.
 */
export function normalizePlantUmlSource(source) {
  const raw = String(source ?? '').replace(/\r\n?/g, '\n').trim()
  if (!raw) return ''
  if (START_DIRECTIVE_RE.test(raw)) return raw
  return `@startuml\n${raw}\n@enduml`
}

/**
 * Encode PlantUML source text into the URL path token expected by PlantUML servers.
 */
export function encodePlantUml(source) {
  const normalized = normalizePlantUmlSource(source)
  if (!normalized) return ''
  const deflated = deflateRawSync(Buffer.from(normalized, 'utf8'), { level: 9 })
  return encodePlantUmlBytes(deflated)
}

/**
 * Strip active script content and inline event handlers from untrusted SVG markup
 * while preserving all vector geometry, styles, and text.
 */
export function sanitizeSvg(svgText) {
  if (typeof svgText !== 'string') return ''
  let out = svgText
  // Remove <script>...</script> and self-closing <script/>
  out = out.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
  out = out.replace(/<script\b[^>]*\/>/gi, '')
  // Remove inline event handlers (onload=, onclick=, onerror=, etc.)
  out = out.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
  // Neutralize javascript: URLs in href / xlink:href
  out = out.replace(/((?:xlink:)?href\s*=\s*["'])\s*javascript:[^"']*(["'])/gi, '$1#$2')
  return out.trim()
}
