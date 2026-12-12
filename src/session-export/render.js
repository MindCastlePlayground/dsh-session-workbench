/**
 * Native-DSH-styled HTML renderer & Canvas rasterizer for Turn / Selection / Session-to-Image export.
 *
 * Generates self-contained, inline-styled HTML aligned with DSH's native
 * `design-platform.css` light & dark tokens (including syntax-highlighted code
 * blocks, clickable-styled links, tables, blockquotes, and inline Mermaid /
 * PlantUML SVGs) so SVG `<foreignObject>` rasterization matches the live DSH
 * conversation window.
 */
import { detectDiagramByContent, normalizeDiagramLang } from '../diagrams/detect.js'
import { ensureSvgXmlns } from '../diagrams/image-utils.js'

const MAX_CANVAS_DIM = 14000

const THEMES = {
  light: {
    pageBg: '#ffffff',
    surfaceBg: '#ffffff',
    text: '#0f1115',
    textSecondary: '#61666b',
    textTertiary: '#81858c',
    border: 'rgba(0, 0, 0, 0.10)',
    borderSubtle: 'rgba(0, 0, 0, 0.06)',
    userBubbleBg: '#f1f3f5',
    userBubbleBorder: 'rgba(0, 0, 0, 0.06)',
    reasoningBg: '#f9fafb',
    reasoningBorder: 'rgba(0, 0, 0, 0.09)',
    toolBg: '#f5f7fa',
    toolBorder: 'rgba(0, 0, 0, 0.08)',
    codeBg: '#f5f7fa',
    codeHeaderBg: '#edf0f4',
    codeBorder: 'rgba(0, 0, 0, 0.08)',
    codeText: '#1e293b',
    inlineCodeBg: '#f1f3f5',
    inlineCodeText: '#0f1115',
    link: '#4176e6',
    blockquoteBorder: '#cfd3d6',
    blockquoteBg: '#f9fafb',
    tableBorder: 'rgba(0, 0, 0, 0.12)',
    tableHeaderBg: '#f5f6f7',
    diagramBg: '#ffffff',
    divider: 'rgba(0, 0, 0, 0.08)',
    hl: {
      comment: '#6a737d',
      keyword: '#cf222e',
      string: '#0a3069',
      number: '#0550ae',
      fn: '#8250df',
      type: '#953800',
      attr: '#116329',
    },
  },
  dark: {
    pageBg: '#151517',
    surfaceBg: '#151517',
    text: '#f9fafb',
    textSecondary: '#cfd3d6',
    textTertiary: '#adb2b8',
    border: 'rgba(255, 255, 255, 0.12)',
    borderSubtle: 'rgba(255, 255, 255, 0.07)',
    userBubbleBg: '#2c2c2e',
    userBubbleBorder: 'rgba(255, 255, 255, 0.08)',
    reasoningBg: '#1b1b1c',
    reasoningBorder: 'rgba(255, 255, 255, 0.10)',
    toolBg: '#1b1b1c',
    toolBorder: 'rgba(255, 255, 255, 0.10)',
    codeBg: '#1b1b1c',
    codeHeaderBg: '#232324',
    codeBorder: 'rgba(255, 255, 255, 0.10)',
    codeText: '#e6ebf5',
    inlineCodeBg: '#2c2c2e',
    inlineCodeText: '#f9fafb',
    link: '#7aaaff',
    blockquoteBorder: '#43454a',
    blockquoteBg: '#1b1b1c',
    tableBorder: 'rgba(255, 255, 255, 0.14)',
    tableHeaderBg: '#232324',
    diagramBg: '#1b1b1c',
    divider: 'rgba(255, 255, 255, 0.10)',
    hl: {
      comment: '#8b949e',
      keyword: '#ff7b72',
      string: '#a5d6ff',
      number: '#79c0ff',
      fn: '#d2a8ff',
      type: '#ffa657',
      attr: '#7ee787',
    },
  },
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

const HL_KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
  'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally',
  'for', 'from', 'function', 'if', 'implements', 'import', 'in', 'instanceof', 'interface',
  'let', 'new', 'null', 'of', 'package', 'private', 'protected', 'public', 'return',
  'static', 'super', 'switch', 'this', 'throw', 'true', 'try', 'type', 'typeof', 'undefined',
  'var', 'void', 'while', 'with', 'yield',
  // Python / Go / Rust / SQL / Bash
  'def', 'elif', 'except', 'lambda', 'None', 'True', 'False', 'pass', 'raise', 'as', 'assert', 'global', 'nonlocal', 'not', 'and', 'or', 'is',
  'func', 'go', 'defer', 'chan', 'struct', 'map', 'range', 'select', 'fn', 'let', 'mut', 'pub', 'impl', 'trait', 'match', 'use', 'mod', 'crate', 'where',
  'SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'CREATE', 'TABLE', 'INDEX', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'ON', 'GROUP', 'ORDER', 'BY', 'LIMIT', 'AS', 'AND', 'OR', 'NOT', 'NULL',
  'fi', 'then', 'elif', 'esac', 'done', 'local', 'echo', 'exit',
])

/**
 * Lightweight deterministic syntax highlighter with inline colors matching DSH's
 * Shiki light & dark themes. Safe for `<foreignObject>` SVG rasterization.
 */
export function highlightCodeToHtml(code, lang, theme) {
  const src = String(code ?? '')
  const hl = (theme && theme.hl) || THEMES.light.hl
  const normLang = String(lang || '').trim().toLowerCase()
  const isHashComment = ['py', 'python', 'sh', 'bash', 'zsh', 'shell', 'yaml', 'yml', 'toml', 'rb', 'ruby', 'r', 'dockerfile', 'makefile'].includes(normLang)
  const isSqlComment = normLang === 'sql'
  const isDiff = normLang === 'diff'

  if (isDiff) {
    return src.split('\n').map((line) => {
      const esc = escapeHtml(line)
      if (line.startsWith('+') && !line.startsWith('+++')) {
        return `<span style="color:${hl.attr};background:rgba(34,197,94,0.12);display:inline-block;width:100%;">${esc}</span>`
      }
      if (line.startsWith('-') && !line.startsWith('---')) {
        return `<span style="color:${hl.keyword};background:rgba(239,68,68,0.12);display:inline-block;width:100%;">${esc}</span>`
      }
      if (line.startsWith('@@')) {
        return `<span style="color:${hl.fn};">${esc}</span>`
      }
      return esc
    }).join('\n')
  }

  // Tokenize line by line for predictable performance and clean comments/strings
  const tokenRe = new RegExp(
    [
      isSqlComment ? '(--[^\\n]*)' : '(\\/\\/[^\\n]*)',
      '(\\/\\*[\\s\\S]*?\\*\\/)',
      isHashComment ? '(#[^\\n]*)' : '(?!)()',
      '("(?:\\\\.|[^"\\\\\\n])*"|\'(?:\\\\.|[^\'\\\\\\n])*\'|`(?:\\\\.|[^`\\\\])*`)',
      '(\\b(?:0x[0-9a-fA-F]+|\\d+(?:\\.\\d+)?)\\b)',
      '(\\b[A-Za-z_$][A-Za-z0-9_$]*\\b)(?=\\s*\\()',
      '(\\b[A-Z][A-Za-z0-9_$]*\\b)',
      '(\\b[A-Za-z_$][A-Za-z0-9_$]*\\b)',
    ].join('|'),
    'g',
  )

  let out = ''
  let last = 0
  let m
  while ((m = tokenRe.exec(src)) !== null) {
    if (m.index > last) out += escapeHtml(src.slice(last, m.index))
    const raw = m[0]
    const esc = escapeHtml(raw)
    if (m[1] || m[2] || m[3]) {
      out += `<span style="color:${hl.comment};font-style:italic;">${esc}</span>`
    } else if (m[4]) {
      // JSON property keys: "key":
      if (normLang === 'json' && src.slice(tokenRe.lastIndex).match(/^\s*:/)) {
        out += `<span style="color:${hl.attr};">${esc}</span>`
      } else {
        out += `<span style="color:${hl.string};">${esc}</span>`
      }
    } else if (m[5]) {
      out += `<span style="color:${hl.number};">${esc}</span>`
    } else if (m[6]) {
      if (HL_KEYWORDS.has(raw)) {
        out += `<span style="color:${hl.keyword};">${esc}</span>`
      } else {
        out += `<span style="color:${hl.fn};">${esc}</span>`
      }
    } else if (m[7]) {
      if (HL_KEYWORDS.has(raw)) {
        out += `<span style="color:${hl.keyword};">${esc}</span>`
      } else {
        out += `<span style="color:${hl.type};">${esc}</span>`
      }
    } else if (m[8]) {
      if (HL_KEYWORDS.has(raw)) {
        out += `<span style="color:${hl.keyword};">${esc}</span>`
      } else {
        out += esc
      }
    } else {
      out += esc
    }
    last = tokenRe.lastIndex
  }
  if (last < src.length) out += escapeHtml(src.slice(last))
  return out
}

/**
 * Extract all Mermaid and PlantUML diagram blocks present in a session's items
 * so the caller can pre-render them to SVG before generating the final HTML.
 */
export function extractSessionDiagrams(items) {
  const found = []
  const seen = new Set()
  const list = Array.isArray(items) ? items : []

  for (const item of list) {
    if (!item || typeof item.text !== 'string' || !item.text) continue
    const lines = item.text.replace(/\r\n?/g, '\n').split('\n')
    let i = 0
    while (i < lines.length) {
      const fenceMatch = lines[i].match(/^(`{3,})([^\n`]*)$/)
      if (!fenceMatch) {
        i++
        continue
      }
      const fenceLen = fenceMatch[1].length
      const rawLang = (fenceMatch[2] || '').trim().split(/\s+/)[0] || ''
      const closeRe = new RegExp(`^\`{${fenceLen},}\\s*$`)
      const codeLines = []
      i++
      while (i < lines.length && !closeRe.test(lines[i])) {
        codeLines.push(lines[i])
        i++
      }
      if (i < lines.length) i++
      const code = codeLines.join('\n').trim()
      if (!code) continue
      const kind = normalizeDiagramLang(rawLang) || (!rawLang ? detectDiagramByContent(code) : null)
      if (!kind) continue
      const key = `${kind}:${code}`
      if (!seen.has(key)) {
        seen.add(key)
        found.push({ key, kind, code })
      }
    }
  }
  return found
}

function renderInlineMarkdown(text, theme) {
  // Protect inline code spans first (supports single & multi-backtick spans)
  const codeSpans = []
  let s = String(text ?? '').replace(/(`+)([^\n]+?)\1/g, (_, _ticks, rawCode) => {
    const code = rawCode.length >= 2 && rawCode.startsWith(' ') && rawCode.endsWith(' ')
      ? rawCode.slice(1, -1)
      : rawCode
    const idx = codeSpans.length
    codeSpans.push(
      `<code style="font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:0.88em;padding:1.5px 5px;border-radius:4px;background:${theme.inlineCodeBg};color:${theme.inlineCodeText};">${escapeHtml(code)}</code>`,
    )
    return `\u0000CODE${idx}\u0000`
  })

  // Protect Markdown links [label](url)
  const linkSpans = []
  s = s.replace(/\[([^\]]+)\]\(((?:https?:\/\/|mailto:|file:\/\/)[^)\s]+)\)/g, (_, label, url) => {
    const idx = linkSpans.length
    linkSpans.push(
      `<a href="${escapeHtml(url)}" style="color:${theme.link};text-decoration:underline;text-underline-offset:2px;word-break:break-all;">${escapeHtml(label)}</a>`,
    )
    return `\u0000LINK${idx}\u0000`
  })

  s = escapeHtml(s)

  // Bare URLs: https://...
  s = s.replace(/(https?:\/\/[^\s<>"')]+)/g, (url) => (
    `<a href="${url}" style="color:${theme.link};text-decoration:underline;text-underline-offset:2px;word-break:break-all;">${url}</a>`
  ))

  // Bold: **...**
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong style="font-weight:600;">$1</strong>')
  // Strikethrough: ~~...~~
  s = s.replace(/~~([^~\n]+)~~/g, '<del style="opacity:0.75;">$1</del>')
  // Italic: *...*
  s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')

  // Restore protected links & inline code
  s = s.replace(/\u0000LINK(\d+)\u0000/g, (_, i) => linkSpans[Number(i)] || '')
  s = s.replace(/\u0000CODE(\d+)\u0000/g, (_, i) => codeSpans[Number(i)] || '')
  return s
}

// The SVG used for rasterization is a separate document. Resolve the host
// font tokens here so that both it and the HTML preview use the same metrics.
function markdownFonts() {
  const style = typeof document !== 'undefined' && document.body && typeof getComputedStyle === 'function'
    ? getComputedStyle(document.body) : null
  const family = "system-ui,-apple-system,'Segoe UI',Roboto,'PingFang SC','Microsoft YaHei',sans-serif"
  const font = (name, fallback) => escapeHtml(style?.getPropertyValue?.('--dsw-font-markdown-' + name)?.trim() || fallback + ' ' + family)
  return {
    base: font('base', '14px/24px'),
    headings: [font('h1', '700 21px/30px'), font('h2', '700 19px/28px'), font('h3', '700 18px/26px'), font('h4', '600 14px/24px')],
    table: font('table', '13px/22px'),
    tableHead: font('table-head', '600 13px/22px'),
  }
}

function renderMarkdownBlocks(markdown, theme, diagramSvgs, renderMermaid, fonts) {
  const src = String(markdown ?? '').replace(/\r\n?/g, '\n')
  if (!src.trim()) return ''

  const lines = src.split('\n')
  const htmlParts = []
  let previous = ''
  const addBlock = (html, kind = 'body') => {
    const gap = !previous ? 0
      : previous === 'rule' || kind === 'rule' || kind === 'section' ? 32
        : previous === 'minor' && kind === 'list' ? 8 : 16
    htmlParts.push(`<div style="padding-top:${gap}px;">${html}</div>`)
    previous = kind
  }
  let i = 0

  while (i < lines.length) {
    const line = lines[i]

    // Fenced code block (supports 3+ backticks so nested ``` inside code blocks render cleanly)
    const fenceMatch = line.match(/^(`{3,})([^\n`]*)$/)
    if (fenceMatch) {
      const fenceLen = fenceMatch[1].length
      const rawLang = (fenceMatch[2] || '').trim().split(/\s+/)[0] || ''
      const closeRe = new RegExp(`^\`{${fenceLen},}\\s*$`)
      const codeLines = []
      i++
      while (i < lines.length && !closeRe.test(lines[i])) {
        codeLines.push(lines[i])
        i++
      }
      if (i < lines.length) i++
      const code = codeLines.join('\n')
      const trimmedCode = code.trim()
      const diagramKind = renderMermaid
        ? (normalizeDiagramLang(rawLang) || (!rawLang ? detectDiagramByContent(trimmedCode) : null))
        : null
      const diagramKey = diagramKind ? `${diagramKind}:${trimmedCode}` : null
      const renderedSvg = diagramKey && diagramSvgs && diagramSvgs.get(diagramKey)

      if (renderedSvg) {
        const cleanSvg = ensureSvgXmlns(renderedSvg)
        addBlock(
          `<div style="margin:0;padding:14px;border-radius:10px;background:${theme.diagramBg};border:1px solid ${theme.codeBorder};text-align:center;overflow:hidden;">`
          + `<div style="display:inline-block;max-width:100%;">${cleanSvg}</div>`
          + `</div>`,
        )
      } else {
        const langLabel = escapeHtml(rawLang || 'code')
        const highlighted = highlightCodeToHtml(code, rawLang, theme)
        addBlock(
          `<div style="margin:0;border-radius:10px;overflow:hidden;border:1px solid ${theme.codeBorder};background:${theme.codeBg};">`
          + `<div style="padding:6px 12px;background:${theme.codeHeaderBg};border-bottom:1px solid ${theme.codeBorder};font-size:11.5px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:${theme.textSecondary};display:flex;align-items:center;justify-content:space-between;"><span>${langLabel}</span></div>`
          + `<pre style="margin:0;padding:12px 14px;overflow-x:auto;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px;line-height:1.58;color:${theme.codeText};white-space:pre-wrap;word-break:break-word;"><code>${highlighted}</code></pre>`
          + `</div>`,
        )
      }
      continue
    }

    // Blank line
    if (!line.trim()) {
      i++
      continue
    }

    // Horizontal rule
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      addBlock(`<hr style="border:none;border-top:1px solid ${theme.divider};margin:0;" />`, 'rule')
      i++
      continue
    }

    // Heading
    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/)
    if (headingMatch) {
      const level = headingMatch[1].length
      const font = fonts.headings[Math.min(level, 4) - 1]
      addBlock(
        `<div style="font:${font};color:${theme.text};">${renderInlineMarkdown(headingMatch[2], theme)}</div>`,
        level <= 3 ? 'section' : 'minor',
      )
      i++
      continue
    }

    // Blockquote
    if (/^>\s?/.test(line)) {
      const qLines = []
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        qLines.push(lines[i].replace(/^>\s?/, ''))
        i++
      }
      addBlock(
        `<blockquote style="margin:0;padding:0 0 0 14px;border-left:2px solid ${theme.blockquoteBorder};background:${theme.blockquoteBg};border-radius:0 8px 8px 0;color:${theme.textSecondary};font:inherit;">${qLines.map((l) => renderInlineMarkdown(l, theme)).join('<br/>')}</blockquote>`,
      )
      continue
    }

    // Table
    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      const splitRow = (r) => r.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim())
      const headers = splitRow(line)
      i += 2
      const rows = []
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        rows.push(splitRow(lines[i]))
        i++
      }
      const thHtml = headers.map((h) => `<th style="padding:10px 16px;border:1px solid ${theme.tableBorder};background:${theme.tableHeaderBg};text-align:left;font:${fonts.tableHead};color:${theme.text};">${renderInlineMarkdown(h, theme)}</th>`).join('')
      const trHtml = rows.map((row) => (
        `<tr>${headers.map((_, idx) => `<td style="padding:10px 16px;border:1px solid ${theme.tableBorder};color:${theme.text};">${renderInlineMarkdown(row[idx] || '', theme)}</td>`).join('')}</tr>`
      )).join('')
      addBlock(
        `<div style="margin:0;overflow-x:auto;"><table style="border-collapse:collapse;width:100%;font:${fonts.table};table-layout:fixed;"><thead><tr>${thHtml}</tr></thead><tbody>${trHtml}</tbody></table></div>`,
      )
      continue
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items = []
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*+]\s+/, ''))
        i++
      }
      addBlock(
        `<ul style="margin:0;padding-left:18px;">${items.map((it, index) => `<li style="margin:${index ? 6 : 0}px 0 0;">${renderInlineMarkdown(it, theme)}</li>`).join('')}</ul>`, 'list',
      )
      continue
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = []
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ''))
        i++
      }
      addBlock(
        `<ol style="margin:0;padding-left:18px;">${items.map((it, index) => `<li style="margin:${index ? 6 : 0}px 0 0;">${renderInlineMarkdown(it, theme)}</li>`).join('')}</ol>`, 'list',
      )
      continue
    }

    // Paragraph
    const pLines = []
    while (
      i < lines.length
      && lines[i].trim()
      && !/^```/.test(lines[i])
      && !/^#{1,6}\s+/.test(lines[i])
      && !/^>\s?/.test(lines[i])
      && !/^\s*[-*+]\s+/.test(lines[i])
      && !/^\s*\d+\.\s+/.test(lines[i])
      && !/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(lines[i])
    ) {
      pLines.push(lines[i])
      i++
    }
    // A malformed heading or code fence may fail its parser above.
    if (!pLines.length) {
      addBlock(`<p style="margin:0;">${escapeHtml(lines[i++])}</p>`)
      continue
    }
    addBlock(
      `<p style="margin:0;line-height:inherit;word-break:break-word;">${pLines.map((line, index) => {
        const hardBreak = index < pLines.length - 1 && /(?: {2,}|\\)$/.test(line)
        return renderInlineMarkdown(hardBreak ? line.replace(/(?: {2,}|\\)$/, '') : line, theme) + (hardBreak ? '<br/>' : '')
      }).join('\n')}</p>`,
    )
  }
  return htmlParts.join('')
}

function formatDurationMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  const sec = ms / 1000
  if (sec < 60) return `${sec.toFixed(1)}s`
  const m = Math.floor(sec / 60)
  const rem = Math.round(sec % 60)
  return `${m}m ${rem}s`
}

/**
 * Filter session items to a specific turn number (if requested).
 */
export function filterItemsForTurn(items, turnNumber) {
  const list = Array.isArray(items) ? items : []
  if (turnNumber == null || !Number.isFinite(Number(turnNumber))) return list
  const target = Number(turnNumber)
  return list.filter((it) => it && Number(it.turn) === target)
}

/**
 * Render structured session / turn / selection export data into self-contained,
 * native-DSH-styled inline HTML.
 *
 * Defaults (matching user specification):
 * - includeUserInput: false
 * - includeTools: false
 * - includeDuration: false
 * - renderMermaid: true
 * - includeReasoning: false
 */
export function renderSessionExportHtml(data, options = {}) {
  const themeName = options.theme === 'dark' ? 'dark' : 'light'
  const theme = THEMES[themeName]
  const fonts = markdownFonts()
  const width = Number.isFinite(options.width) && options.width >= 360 ? Math.round(options.width) : 800
  const includeUserInput = options.includeUserInput === true
  const includeTools = options.includeTools === true
  const includeDuration = options.includeDuration === true
  const renderMermaid = options.renderMermaid !== false
  const includeReasoning = options.includeReasoning === true
  const diagramSvgs = options.diagramSvgs instanceof Map ? options.diagramSvgs : new Map()
  const turnNumber = options.turnNumber != null && Number.isFinite(Number(options.turnNumber))
    ? Number(options.turnNumber)
    : null
  const selectionText = typeof options.selectionText === 'string' && options.selectionText.trim()
    ? options.selectionText
    : null
  const selectionHtml = typeof options.selectionHtml === 'string' && options.selectionHtml.trim()
    ? options.selectionHtml
    : null

  const meta = (data && data.meta) || {}
  const turnDurations = (meta && meta.turnDurations && typeof meta.turnDurations === 'object') ? meta.turnDurations : {}
  const bodyBlocks = []

  if (selectionHtml || selectionText) {
    const inner = selectionHtml
      ? `<div style="font:inherit;color:${theme.text};word-break:break-word;">${selectionHtml}</div>`
      : `<div style="font:inherit;color:${theme.text};">${renderMarkdownBlocks(selectionText, theme, diagramSvgs, renderMermaid, fonts)}</div>`
    bodyBlocks.push(inner)
  } else {
    const allItems = Array.isArray(data && data.items) ? data.items : []
    const scopedItems = filterItemsForTurn(allItems, turnNumber)

    for (const item of scopedItems) {
      if (!item) continue
      if (item.kind === 'user') {
        if (!includeUserInput) continue
        const imgNote = item.imageCount > 0
          ? `<div style="margin-top:6px;font-size:12px;color:${theme.textSecondary};">[附带 ${item.imageCount} 张图片]</div>`
          : ''
        bodyBlocks.push(
          `<div style="display:flex;justify-content:flex-end;margin:14px 0 18px;">`
          + `<div style="max-width:85%;padding:10px 16px;border-radius:16px;background:${theme.userBubbleBg};border:1px solid ${theme.userBubbleBorder};font:inherit;color:${theme.text};word-break:break-word;">`
          + `<div style="white-space:pre-wrap;">${escapeHtml(item.text || '')}</div>${imgNote}`
          + `</div>`
          + `</div>`,
        )
        continue
      }

      if (item.kind === 'assistant') {
        const reasoningHtml = includeReasoning && item.reasoning
          ? `<div style="margin:0 0 12px;padding:10px 14px;border-radius:10px;background:${theme.reasoningBg};border:1px solid ${theme.reasoningBorder};font-size:12.5px;color:${theme.textSecondary};line-height:1.6;">`
            + `<div style="font-size:11.5px;font-weight:600;margin-bottom:5px;color:${theme.textTertiary};">思考过程</div>`
            + `${escapeHtml(item.reasoning).replace(/\n/g, '<br/>')}`
            + `</div>`
          : ''
        const textHtml = item.text ? renderMarkdownBlocks(item.text, theme, diagramSvgs, renderMermaid, fonts) : ''
        if (!reasoningHtml && !textHtml) continue
        bodyBlocks.push(
          `<div style="margin:10px 0 16px;font:inherit;color:${theme.text};">`
          + reasoningHtml
          + textHtml
          + `</div>`,
        )
        continue
      }

      if (item.kind === 'tool' && includeTools) {
        const summary = item.summary ? escapeHtml(item.summary) : ''
        bodyBlocks.push(
          `<div style="margin:6px 0;padding:7px 11px;border-radius:8px;background:${theme.toolBg};border:1px solid ${theme.toolBorder};font-size:12px;color:${theme.textSecondary};display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;">`
          + `<span style="font-weight:600;color:${theme.text};font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;">⚙ ${escapeHtml(item.name || 'tool')}</span>`
          + (summary ? `<span style="font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;word-break:break-all;">${summary}</span>` : '')
          + `</div>`,
        )
      }
    }

    if (includeDuration) {
      const durMs = turnNumber != null
        ? turnDurations[turnNumber]
        : Object.values(turnDurations).reduce((a, b) => a + (Number(b) || 0), 0)
      const durText = formatDurationMs(durMs)
      if (durText) {
        bodyBlocks.push(
          `<div style="margin-top:8px;font-size:11.5px;color:${theme.textTertiary};font-variant-numeric:tabular-nums;">耗时 ${escapeHtml(durText)}</div>`,
        )
      }
    }
  }

  if (bodyBlocks.length === 0) {
    bodyBlocks.push(
      `<div style="padding:28px 16px;text-align:center;color:${theme.textTertiary};font-size:13px;">当前范围暂无可导出的内容</div>`,
    )
  }

  return (
    `<div style="box-sizing:border-box;width:${width}px;padding:24px 28px;background:${theme.pageBg};color:${theme.text};font:${fonts.base};overflow-wrap:anywhere;-webkit-font-smoothing:antialiased;">`
    + bodyBlocks.join('')
    + `</div>`
  )
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.decoding = 'async'
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('会话图片光栅化失败'))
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
 * Rasterize a rendered DOM container (built by `renderSessionExportHtml`)
 * into a PNG or JPG Blob using SVG `<foreignObject>` + `<canvas>`.
 */
export async function rasterizeElementToImageBlob(element, options = {}) {
  if (!element) throw new Error('缺少待导出的渲染节点')
  const format = options.format === 'jpg' || options.format === 'jpeg' ? 'jpg' : 'png'
  const quality = Number.isFinite(options.quality) ? options.quality : 0.92
  const requestedScale = Number.isFinite(options.scale) && options.scale > 0 ? options.scale : 2
  const background = options.background || (options.theme === 'dark' ? '#151517' : '#ffffff')

  if (element.ownerDocument?.fonts) await element.ownerDocument.fonts.ready
  const rect = element.getBoundingClientRect ? element.getBoundingClientRect() : { width: 800, height: 600 }
  const width = Math.max(1, Math.ceil(element.scrollWidth || rect.width || 800))
  const height = Math.max(1, Math.ceil(element.scrollHeight || rect.height || 600))

  const maxDim = Math.max(width, height)
  const scale = maxDim * requestedScale > MAX_CANVAS_DIM
    ? Math.max(0.5, Math.floor((MAX_CANVAS_DIM / maxDim) * 100) / 100)
    : requestedScale

  const clone = element.cloneNode(true)
  clone.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml')
  const xhtml = new XMLSerializer().serializeToString(clone)

  const svgStr = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`
    + `<foreignObject x="0" y="0" width="100%" height="100%">${xhtml}</foreignObject>`
    + `</svg>`

  const img = await loadImage(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgStr)}`)
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(width * scale))
  canvas.height = Math.max(1, Math.round(height * scale))
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Canvas 2D 上下文不可用')

  ctx.scale(scale, scale)
  ctx.fillStyle = background
  ctx.fillRect(0, 0, width, height)
  ctx.drawImage(img, 0, 0, width, height)

  const mime = format === 'jpg' ? 'image/jpeg' : 'image/png'
  const blob = await canvasToBlob(canvas, mime, quality)
  let clipboardPngBlob = null
  if (format === 'jpg' && options.includeClipboardPngFallback) {
    clipboardPngBlob = await canvasToBlob(canvas, 'image/png')
  }

  return { blob, clipboardPngBlob, width: canvas.width, height: canvas.height, scale }
}
