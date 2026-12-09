/**
 * Pure HTML renderer & Canvas rasterizer for Session-to-Image export.
 *
 * Generates self-contained, inline-styled HTML (so SVG `<foreignObject>`
 * rasterization produces identical output across browsers with zero external
 * stylesheets and zero CORS tainting), including inline-rendered Mermaid and
 * PlantUML diagrams.
 */
import { detectDiagramByContent, normalizeDiagramLang } from '../diagrams/detect.js'
import { ensureSvgXmlns } from '../diagrams/image-utils.js'

const MAX_CANVAS_DIM = 14000

const THEMES = {
  light: {
    pageBg: '#f4f6fb',
    cardBg: '#ffffff',
    cardBorder: '#e2e8f0',
    headerBg: 'linear-gradient(135deg, #f8faff 0%, #eef2ff 100%)',
    text: '#1e293b',
    textSecondary: '#64748b',
    textMuted: '#94a3b8',
    userBg: '#eef2ff',
    userBorder: '#c7d2fe',
    userBadgeBg: '#4f46e5',
    userBadgeText: '#ffffff',
    assistantBg: '#ffffff',
    assistantBorder: '#e2e8f0',
    assistantBadgeBg: '#0f172a',
    assistantBadgeText: '#ffffff',
    reasoningBg: '#f8fafc',
    reasoningBorder: '#cbd5e1',
    toolBg: '#f8fafc',
    toolBorder: '#e2e8f0',
    codeBg: '#0f172a',
    codeHeaderBg: '#1e293b',
    codeText: '#e2e8f0',
    inlineCodeBg: '#f1f5f9',
    inlineCodeText: '#0f172a',
    blockquoteBorder: '#94a3b8',
    blockquoteBg: '#f8fafc',
    tableBorder: '#cbd5e1',
    tableHeaderBg: '#f1f5f9',
    diagramBg: '#ffffff',
    divider: '#e2e8f0',
  },
  dark: {
    pageBg: '#0f1117',
    cardBg: '#161922',
    cardBorder: '#262b38',
    headerBg: 'linear-gradient(135deg, #181c28 0%, #1c2235 100%)',
    text: '#e6ebf5',
    textSecondary: '#9aa4b8',
    textMuted: '#6b758a',
    userBg: '#1d2540',
    userBorder: '#324272',
    userBadgeBg: '#5b7cfa',
    userBadgeText: '#ffffff',
    assistantBg: '#161922',
    assistantBorder: '#262b38',
    assistantBadgeBg: '#334155',
    assistantBadgeText: '#f1f5f9',
    reasoningBg: '#12151e',
    reasoningBorder: '#2d3446',
    toolBg: '#131722',
    toolBorder: '#262b38',
    codeBg: '#0b0d12',
    codeHeaderBg: '#181c26',
    codeText: '#e2e8f0',
    inlineCodeBg: '#222736',
    inlineCodeText: '#f1f5f9',
    blockquoteBorder: '#475569',
    blockquoteBg: '#12151e',
    tableBorder: '#2e3547',
    tableHeaderBg: '#1c2130',
    diagramBg: '#181b22',
    divider: '#242938',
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

/**
 * Extract all Mermaid and PlantUML diagram blocks present in a session's items
 * so the caller can pre-render them to SVG before generating the final HTML.
 */
export function extractSessionDiagrams(items) {
  const found = []
  const seen = new Set()
  const list = Array.isArray(items) ? items : []
  const fenceRe = /```([^\n`]*)\n([\s\S]*?)```/g

  for (const item of list) {
    if (!item || typeof item.text !== 'string' || !item.text) continue
    fenceRe.lastIndex = 0
    let m
    while ((m = fenceRe.exec(item.text)) !== null) {
      const rawLang = (m[1] || '').trim().split(/\s+/)[0] || ''
      const code = (m[2] || '').replace(/\r\n?/g, '\n').trim()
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
  let out = escapeHtml(text)
  // Inline code: `...`
  out = out.replace(/`([^`\n]+)`/g, (_, code) => (
    `<code style="font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:0.9em;padding:1px 5px;border-radius:4px;background:${theme.inlineCodeBg};color:${theme.inlineCodeText};">${code}</code>`
  ))
  // Bold: **...**
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
  // Italic: *...*
  out = out.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
  // Links: [label](url)
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_, label, url) => (
    `<span style="color:#4f6ef7;text-decoration:underline;">${label}</span>`
  ))
  return out
}

function renderMarkdownBlocks(markdown, theme, diagramSvgs) {
  const src = String(markdown ?? '').replace(/\r\n?/g, '\n')
  if (!src.trim()) return ''

  // Split around fenced code blocks first so code is never touched by inline rules.
  const segments = []
  const fenceRe = /```([^\n`]*)\n([\s\S]*?)```/g
  let lastIdx = 0
  let match
  while ((match = fenceRe.exec(src)) !== null) {
    if (match.index > lastIdx) {
      segments.push({ type: 'md', text: src.slice(lastIdx, match.index) })
    }
    segments.push({
      type: 'code',
      lang: (match[1] || '').trim().split(/\s+/)[0] || '',
      code: (match[2] || '').replace(/\n$/, ''),
    })
    lastIdx = fenceRe.lastIndex
  }
  if (lastIdx < src.length) {
    segments.push({ type: 'md', text: src.slice(lastIdx) })
  }

  const htmlParts = []
  for (const seg of segments) {
    if (seg.type === 'code') {
      const trimmed = seg.code.trim()
      const kind = normalizeDiagramLang(seg.lang) || (!seg.lang ? detectDiagramByContent(trimmed) : null)
      const diagKey = kind ? `${kind}:${trimmed}` : null
      const renderedSvg = diagKey && diagramSvgs && diagramSvgs.get(diagKey)
      if (renderedSvg) {
        const bg = kind === 'plantuml' ? '#ffffff' : theme.diagramBg
        const badge = kind === 'mermaid' ? 'Mermaid' : 'PlantUML'
        htmlParts.push(
          `<div style="margin:10px 0;border:1px solid ${theme.cardBorder};border-radius:8px;overflow:hidden;background:${bg};">`
          + `<div style="padding:5px 10px;font-size:11px;font-weight:600;color:${theme.textSecondary};background:${theme.tableHeaderBg};border-bottom:1px solid ${theme.cardBorder};">${badge}</div>`
          + `<div style="padding:14px;display:flex;justify-content:center;align-items:center;overflow:hidden;">${ensureSvgXmlns(renderedSvg)}</div>`
          + `</div>`,
        )
      } else {
        const langLabel = seg.lang ? escapeHtml(seg.lang) : 'code'
        htmlParts.push(
          `<div style="margin:10px 0;border-radius:8px;overflow:hidden;background:${theme.codeBg};border:1px solid ${theme.cardBorder};">`
          + `<div style="padding:4px 10px;font-size:11px;color:#94a3b8;background:${theme.codeHeaderBg};font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;">${langLabel}</div>`
          + `<pre style="margin:0;padding:10px 12px;overflow-x:auto;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;line-height:1.55;color:${theme.codeText};white-space:pre-wrap;word-break:break-word;"><code>${escapeHtml(seg.code)}</code></pre>`
          + `</div>`,
        )
      }
      continue
    }

    // Parse plain markdown lines: headings, lists, blockquotes, tables, paragraphs.
    const lines = seg.text.split('\n')
    let i = 0
    while (i < lines.length) {
      const line = lines[i]
      const trimmed = line.trim()
      if (!trimmed) {
        i++
        continue
      }
      // Horizontal rule
      if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
        htmlParts.push(`<hr style="border:none;border-top:1px solid ${theme.divider};margin:12px 0;" />`)
        i++
        continue
      }
      // Heading
      const hMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed)
      if (hMatch) {
        const level = hMatch[1].length
        const sizes = { 1: '18px', 2: '16px', 3: '14.5px', 4: '13.5px' }
        htmlParts.push(
          `<div style="font-size:${sizes[level]};font-weight:700;margin:12px 0 6px;line-height:1.35;color:${theme.text};">${renderInlineMarkdown(hMatch[2], theme)}</div>`,
        )
        i++
        continue
      }
      // Blockquote
      if (trimmed.startsWith('>')) {
        const qLines = []
        while (i < lines.length && lines[i].trim().startsWith('>')) {
          qLines.push(lines[i].trim().replace(/^>\s?/, ''))
          i++
        }
        htmlParts.push(
          `<div style="margin:8px 0;padding:8px 12px;border-left:3px solid ${theme.blockquoteBorder};background:${theme.blockquoteBg};border-radius:0 6px 6px 0;color:${theme.textSecondary};font-size:13px;line-height:1.6;">${qLines.map((l) => renderInlineMarkdown(l, theme)).join('<br/>')}</div>`,
        )
        continue
      }
      // Markdown table
      if (trimmed.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
        const parseRow = (row) => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim())
        const headers = parseRow(line)
        i += 2
        const rows = []
        while (i < lines.length && lines[i].trim().includes('|') && lines[i].trim() !== '') {
          rows.push(parseRow(lines[i]))
          i++
        }
        const ths = headers.map((h) => `<th style="text-align:left;padding:6px 10px;border:1px solid ${theme.tableBorder};background:${theme.tableHeaderBg};font-weight:600;font-size:12px;">${renderInlineMarkdown(h, theme)}</th>`).join('')
        const trs = rows.map((r) => (
          `<tr>${headers.map((_, ci) => `<td style="padding:6px 10px;border:1px solid ${theme.tableBorder};font-size:12px;">${renderInlineMarkdown(r[ci] || '', theme)}</td>`).join('')}</tr>`
        )).join('')
        htmlParts.push(
          `<table style="border-collapse:collapse;width:100%;margin:10px 0;"><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>`,
        )
        continue
      }
      // Unordered list
      if (/^[-*+]\s+/.test(trimmed)) {
        const listItems = []
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          listItems.push(lines[i].replace(/^\s*[-*+]\s+/, ''))
          i++
        }
        htmlParts.push(
          `<ul style="margin:6px 0;padding-left:20px;line-height:1.65;">${listItems.map((li) => `<li style="margin:2px 0;">${renderInlineMarkdown(li, theme)}</li>`).join('')}</ul>`,
        )
        continue
      }
      // Ordered list
      if (/^\d+\.\s+/.test(trimmed)) {
        const listItems = []
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          listItems.push(lines[i].replace(/^\s*\d+\.\s+/, ''))
          i++
        }
        htmlParts.push(
          `<ol style="margin:6px 0;padding-left:20px;line-height:1.65;">${listItems.map((li) => `<li style="margin:2px 0;">${renderInlineMarkdown(li, theme)}</li>`).join('')}</ol>`,
        )
        continue
      }
      // Paragraph
      const pLines = []
      while (
        i < lines.length
        && lines[i].trim() !== ''
        && !/^(?:#{1,4}\s+|>|[-*+]\s+|\d+\.\s+|(?:-{3,}|\*{3,}|_{3,})$)/.test(lines[i].trim())
      ) {
        pLines.push(lines[i])
        i++
      }
      htmlParts.push(
        `<p style="margin:6px 0;line-height:1.65;word-break:break-word;">${pLines.map((l) => renderInlineMarkdown(l, theme)).join('<br/>')}</p>`,
      )
    }
  }
  return htmlParts.join('')
}

function formatDateTime(ts) {
  if (!ts || !Number.isFinite(ts)) return ''
  try {
    const d = new Date(ts)
    const pad = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  } catch {
    return ''
  }
}

/**
 * Render structured session export data into self-contained, inline-styled HTML.
 */
export function renderSessionExportHtml(data, options = {}) {
  const themeName = options.theme === 'dark' ? 'dark' : 'light'
  const theme = THEMES[themeName]
  const width = Number.isFinite(options.width) && options.width >= 360 ? Math.round(options.width) : 800
  const includeReasoning = options.includeReasoning === true
  const includeTools = options.includeTools !== false
  const diagramSvgs = options.diagramSvgs instanceof Map ? options.diagramSvgs : new Map()

  const meta = (data && data.meta) || {}
  const items = Array.isArray(data && data.items) ? data.items : []
  const title = meta.title || '未命名会话'
  const shortId = meta.id ? meta.id.slice(0, 12) : ''
  const createdStr = formatDateTime(meta.createdAt)
  const exportedStr = formatDateTime(meta.exportedAt || Date.now())

  const metaBits = []
  if (shortId) metaBits.push(`ID: ${escapeHtml(shortId)}`)
  if (meta.turnCount) metaBits.push(`${meta.turnCount} 轮对话`)
  if (createdStr) metaBits.push(`创建于 ${escapeHtml(createdStr)}`)
  if (meta.cwd) metaBits.push(`目录: ${escapeHtml(meta.cwd)}`)

  const bodyCards = []
  for (const item of items) {
    if (!item) continue
    if (item.kind === 'user') {
      const imgNote = item.imageCount > 0
        ? `<div style="margin-top:6px;font-size:12px;color:${theme.textSecondary};">[附带 ${item.imageCount} 张图片]</div>`
        : ''
      bodyCards.push(
        `<div style="margin:14px 0;padding:14px 16px;border-radius:12px;background:${theme.userBg};border:1px solid ${theme.userBorder};">`
        + `<div style="display:flex;align-items:center;gap:8px;margin-bottom:8px;">`
        + `<span style="display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;background:${theme.userBadgeBg};color:${theme.userBadgeText};">用户</span>`
        + (item.turn ? `<span style="font-size:11px;color:${theme.textMuted};">#${item.turn}</span>` : '')
        + `</div>`
        + `<div style="font-size:14px;color:${theme.text};">${renderMarkdownBlocks(item.text, theme, diagramSvgs)}${imgNote}</div>`
        + `</div>`,
      )
      continue
    }

    if (item.kind === 'assistant') {
      const reasoningHtml = includeReasoning && item.reasoning
        ? `<div style="margin:0 0 10px;padding:10px 12px;border-radius:8px;background:${theme.reasoningBg};border:1px solid ${theme.reasoningBorder};font-size:12.5px;color:${theme.textSecondary};line-height:1.55;">`
          + `<div style="font-size:11px;font-weight:600;margin-bottom:4px;color:${theme.textMuted};">思考过程</div>`
          + `${escapeHtml(item.reasoning).replace(/\n/g, '<br/>')}`
          + `</div>`
        : ''
      const textHtml = item.text ? renderMarkdownBlocks(item.text, theme, diagramSvgs) : ''
      if (!reasoningHtml && !textHtml) continue
      bodyCards.push(
        `<div style="margin:14px 0;padding:14px 16px;border-radius:12px;background:${theme.assistantBg};border:1px solid ${theme.assistantBorder};">`
        + `<div style="display:flex;align-items:center;gap:8px;margin-bottom:8px;">`
        + `<span style="display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;background:${theme.assistantBadgeBg};color:${theme.assistantBadgeText};">助手</span>`
        + `</div>`
        + reasoningHtml
        + `<div style="font-size:14px;color:${theme.text};">${textHtml}</div>`
        + `</div>`,
      )
      continue
    }

    if (item.kind === 'tool' && includeTools) {
      const summary = item.summary ? escapeHtml(item.summary) : ''
      bodyCards.push(
        `<div style="margin:8px 0;padding:8px 12px;border-radius:8px;background:${theme.toolBg};border:1px solid ${theme.toolBorder};font-size:12px;color:${theme.textSecondary};display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;">`
        + `<span style="font-weight:600;color:${theme.text};font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;">⚙ ${escapeHtml(item.name || 'tool')}</span>`
        + (summary ? `<span style="font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;word-break:break-all;">${summary}</span>` : '')
        + `</div>`,
      )
    }
  }

  if (bodyCards.length === 0) {
    bodyCards.push(
      `<div style="padding:32px 16px;text-align:center;color:${theme.textMuted};font-size:13px;">该会话暂无可导出的对话内容</div>`,
    )
  }

  return (
    `<div style="box-sizing:border-box;width:${width}px;padding:24px;background:${theme.pageBg};color:${theme.text};font-family:system-ui,-apple-system,'Segoe UI',Roboto,'PingFang SC','Microsoft YaHei',sans-serif;">`
    + `<div style="border-radius:16px;overflow:hidden;border:1px solid ${theme.cardBorder};background:${theme.cardBg};box-shadow:0 8px 28px rgba(15,23,42,0.08);">`
    + `<div style="padding:20px 24px;background:${theme.headerBg};border-bottom:1px solid ${theme.cardBorder};">`
    + `<div style="font-size:20px;font-weight:700;line-height:1.35;color:${theme.text};word-break:break-word;">${escapeHtml(title)}</div>`
    + (metaBits.length > 0
      ? `<div style="margin-top:8px;display:flex;flex-wrap:wrap;gap:12px;font-size:12px;color:${theme.textSecondary};">${metaBits.map((b) => `<span>${b}</span>`).join('')}</div>`
      : '')
    + `</div>`
    + `<div style="padding:12px 24px 20px;">${bodyCards.join('')}</div>`
    + `<div style="padding:12px 24px;border-top:1px solid ${theme.divider};display:flex;justify-content:space-between;align-items:center;font-size:11.5px;color:${theme.textMuted};">`
    + `<span>DSH Session Workbench</span>`
    + `<span>导出时间：${escapeHtml(exportedStr)}</span>`
    + `</div>`
    + `</div>`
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
  const background = options.background || (options.theme === 'dark' ? '#0f1117' : '#f4f6fb')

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
