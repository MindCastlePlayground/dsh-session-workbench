/**
 * Convert a live DOM `Range` selection inside the DSH chat flow into
 * structured Markdown so `renderSessionExportHtml` preserves original styles
 * (fenced code blocks with language & syntax highlighting, inline code,
 * headings, bold/italic/strikethrough, links, lists, blockquotes, tables,
 * and Mermaid/PlantUML diagrams) across light/dark themes and export widths.
 */
import { detectDiagramByContent, normalizeDiagramLang } from '../diagrams/detect.js'

const SKIP_TAGS = new Set([
  'BUTTON', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'INPUT', 'SELECT',
])

const SKIP_ATTRS = [
  'data-code-block-banner',
  'data-dswb-diagram-mount',
  'data-dswb-turn-export',
  'data-dswb-sel-export',
  'data-dswb-diagram-ignore',
]

const GENERIC_BANNER_LABELS = new Set([
  'code', '代码', 'copy', 'copied', '复制', '已复制', 'plain', 'plaintext', 'text',
])

const BLOCK_TAGS = new Set([
  'P', 'DIV', 'SECTION', 'ARTICLE', 'MAIN', 'ASIDE', 'HEADER', 'FOOTER',
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'PRE', 'BLOCKQUOTE', 'UL', 'OL', 'LI', 'TABLE', 'THEAD', 'TBODY', 'TR', 'HR',
])

const CHAT_BOUNDARY_SELECTOR = '[data-slot="conversation.view"], [data-slot="conversation.chat.flow"], [data-turn-tail], main'

function getChildNodes(node) {
  if (!node) return []
  if (node.childNodes && node.childNodes.length !== undefined) return Array.from(node.childNodes)
  if (node.children && node.children.length !== undefined) return Array.from(node.children)
  return []
}

function getParentElement(node) {
  if (!node) return null
  if (node.parentElement) return node.parentElement
  if (node.parentNode && node.parentNode.nodeType === 1) return node.parentNode
  return null
}

function tagNameOf(node) {
  return node && typeof node.tagName === 'string' ? node.tagName.toUpperCase() : ''
}

function classListContains(el, cls) {
  if (!el) return false
  if (el.classList && typeof el.classList.contains === 'function') {
    return el.classList.contains(cls)
  }
  const raw = typeof el.className === 'string' ? el.className : ''
  return raw.split(/\s+/).includes(cls)
}

function hasAttribute(el, name) {
  if (!el) return false
  if (typeof el.hasAttribute === 'function') return el.hasAttribute(name)
  if (typeof el.getAttribute === 'function') return el.getAttribute(name) != null
  return false
}

function getAttribute(el, name) {
  if (!el || typeof el.getAttribute !== 'function') return null
  return el.getAttribute(name)
}

function shouldSkipElement(el) {
  const tag = tagNameOf(el)
  if (!tag) return false
  if (SKIP_TAGS.has(tag)) return true
  for (const attr of SKIP_ATTRS) {
    if (hasAttribute(el, attr)) return true
  }
  if (getAttribute(el, 'role') === 'toolbar') return true
  if (tag === 'SVG' && getAttribute(el, 'aria-hidden') === 'true') return true
  return false
}

function readCodeBlockFiberProps(el) {
  if (!el || typeof el !== 'object') return null
  let fiberKey = null
  try {
    for (const k of Object.keys(el)) {
      if (k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')) {
        fiberKey = k
        break
      }
    }
  } catch {
    return null
  }
  if (!fiberKey) return null

  let node = el[fiberKey]
  for (let depth = 0; node && depth < 10; depth++, node = node.return) {
    const props = node.memoizedProps || node.pendingProps
    if (props && typeof props === 'object' && ('lang' in props || 'code' in props)) {
      if (typeof props.lang === 'string' || typeof props.code === 'string') {
        return {
          lang: typeof props.lang === 'string' ? props.lang : null,
          code: typeof props.code === 'string' ? props.code : null,
        }
      }
    }
  }
  return null
}

function readLangFromClassName(el) {
  if (!el || typeof el.className !== 'string') return ''
  const match = /\blanguage-([a-z0-9_+#.-]+)/i.exec(el.className)
  return match ? match[1] : ''
}

function collectPlainText(node) {
  if (!node) return ''
  if (node.nodeType === 3) return String(node.nodeValue ?? node.textContent ?? '')
  const children = getChildNodes(node)
  if (children.length === 0) return String(node.textContent ?? '')
  return children.map(collectPlainText).join('')
}

function readBannerLangLabel(blockEl) {
  if (!blockEl || typeof blockEl.querySelector !== 'function') return ''
  const banner = blockEl.querySelector('[data-code-block-banner]')
  if (!banner) return ''
  const firstSpan = typeof banner.querySelector === 'function' ? banner.querySelector('span') : null
  const raw = collectPlainText(firstSpan || banner).trim()
  const firstToken = raw.split(/\s+/)[0] || ''
  if (!firstToken || GENERIC_BANNER_LABELS.has(firstToken.toLowerCase())) return ''
  return firstToken
}

/**
 * Extract language & diagram metadata from a live or cloned `.md-code-block` or `<pre>` element.
 */
export function detectCodeBlockMeta(blockEl) {
  if (!blockEl) return { lang: '', diagramKind: null, fiberCode: null }
  const fiber = readCodeBlockFiberProps(blockEl)
  const attrDiagramKind = normalizeDiagramLang(getAttribute(blockEl, 'data-dswb-diagram-kind') || '')
  const codeEl = typeof blockEl.querySelector === 'function' ? blockEl.querySelector('code') : null
  const domLang = readLangFromClassName(codeEl) || readLangFromClassName(blockEl) || readBannerLangLabel(blockEl)
  const rawLang = (fiber && typeof fiber.lang === 'string' && fiber.lang.trim()) || domLang || ''
  const lang = rawLang.trim()
  const diagramKind = attrDiagramKind || normalizeDiagramLang(lang) || null
  const fiberCode = fiber && typeof fiber.code === 'string' ? fiber.code : null
  return { lang, diagramKind, fiberCode }
}

/**
 * Extract raw code text from a code block node (handling Shiki `.line` spans and `<br>`),
 * skipping banners, buttons, and diagram toolbars.
 */
export function extractCodeText(node) {
  if (!node) return ''
  let root = node
  if (typeof node.querySelector === 'function') {
    const contentBox = node.querySelector('[data-code-block-content]')
    const preInContent = contentBox && typeof contentBox.querySelector === 'function'
      ? contentBox.querySelector('pre')
      : null
    root = preInContent || contentBox || node.querySelector('pre') || node
  }

  const walk = (cur) => {
    if (!cur) return ''
    if (cur.nodeType === 3) return String(cur.nodeValue ?? cur.textContent ?? '')
    if (cur !== root && cur.nodeType !== 1 && cur.nodeType !== 11) return ''
    if (cur.nodeType === 1) {
      if (shouldSkipElement(cur)) return ''
      if (tagNameOf(cur) === 'BR') return '\n'
    }
    const children = getChildNodes(cur)
    if (children.length === 0) return ''

    let out = ''
    let prevWasLineEl = false
    for (const child of children) {
      const isLineEl = child.nodeType === 1
        && (classListContains(child, 'line') || tagNameOf(child) === 'DIV' || tagNameOf(child) === 'P')
      if (isLineEl && prevWasLineEl && out && !out.endsWith('\n')) {
        out += '\n'
      }
      const chunk = walk(child)
      out += chunk
      if (isLineEl) {
        prevWasLineEl = true
      } else if (child.nodeType === 3 && String(child.nodeValue ?? child.textContent ?? '').includes('\n')) {
        prevWasLineEl = false
      }
    }
    return out
  }

  return walk(root).replace(/\r\n?/g, '\n').replace(/\u200B/g, '')
}

/**
 * Format code into a Markdown fenced code block with a backtick fence longer
 * than any backtick run inside the code itself.
 */
export function formatCodeFence(code, lang = '') {
  const body = String(code ?? '').replace(/\r\n?/g, '\n').replace(/\n+$/, '')
  const matches = body.match(/`+/g) || []
  const maxTicks = matches.reduce((m, s) => Math.max(m, s.length), 0)
  const fence = '`'.repeat(Math.max(3, maxTicks + 1))
  const cleanLang = String(lang || '').trim().replace(/\s+/g, '')
  return `${fence}${cleanLang}\n${body}\n${fence}`
}

function formatInlineCode(text) {
  const raw = String(text ?? '').replace(/\r\n?/g, '\n').replace(/\n+/g, ' ')
  if (!raw) return ''
  const matches = raw.match(/`+/g) || []
  const maxTicks = matches.reduce((m, s) => Math.max(m, s.length), 0)
  const fence = '`'.repeat(maxTicks + 1)
  const needsPad = raw.startsWith('`') || raw.endsWith('`')
  return needsPad ? `${fence} ${raw} ${fence}` : `${fence}${raw}${fence}`
}

function wrapInlineToken(inner, marker) {
  if (!inner || !inner.trim()) return inner || ''
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner)
  if (!m) return `${marker}${inner}${marker}`
  return `${m[1]}${marker}${m[2]}${marker}${m[3]}`
}

function isSafeLinkHref(href) {
  return typeof href === 'string' && /^(?:https?:\/\/|mailto:|file:\/\/)/i.test(href.trim())
}

function serializeTableElement(tableEl, fallbackHeaderCells = null) {
  const rows = []
  const collectRows = (node) => {
    if (!node) return
    for (const child of getChildNodes(node)) {
      if (child.nodeType !== 1) continue
      const tag = tagNameOf(child)
      if (tag === 'TR') {
        const cells = []
        let isHeaderRow = false
        for (const cell of getChildNodes(child)) {
          if (cell.nodeType !== 1) continue
          const cTag = tagNameOf(cell)
          if (cTag === 'TH' || cTag === 'TD') {
            if (cTag === 'TH') isHeaderRow = true
            const cellText = serializeChildrenInline(cell)
              .replace(/\s*\n+\s*/g, ' ')
              .replace(/\|/g, '\\|')
              .trim()
            cells.push(cellText)
          }
        }
        if (cells.length > 0) rows.push({ cells, isHeaderRow })
      } else if (tag === 'THEAD' || tag === 'TBODY' || tag === 'TFOOT') {
        collectRows(child)
      }
    }
  }
  if (tagNameOf(tableEl) === 'TR') {
    const wrap = { childNodes: [tableEl] }
    collectRows(wrap)
  } else {
    collectRows(tableEl)
  }
  if (rows.length === 0) return ''

  let headerCells
  let bodyRows
  if (rows[0].isHeaderRow) {
    headerCells = rows[0].cells
    bodyRows = rows.slice(1).map((r) => r.cells)
  } else if (Array.isArray(fallbackHeaderCells) && fallbackHeaderCells.length === rows[0].cells.length) {
    headerCells = fallbackHeaderCells
    bodyRows = rows.map((r) => r.cells)
  } else {
    headerCells = rows[0].cells
    bodyRows = rows.slice(1).map((r) => r.cells)
  }

  const colCount = Math.max(
    headerCells.length,
    ...bodyRows.map((r) => r.length),
  )
  const padRow = (cells) => {
    const padded = []
    for (let i = 0; i < colCount; i++) padded.push(cells[i] || '')
    return `| ${padded.join(' | ')} |`
  }
  const sep = `| ${Array(colCount).fill('---').join(' | ')} |`
  return [padRow(headerCells), sep, ...bodyRows.map(padRow)].join('\n')
}

function serializeChildrenInline(node) {
  if (!node) return ''
  let out = ''
  for (const child of getChildNodes(node)) {
    out += serializeInlineNode(child)
  }
  return out
}

function serializeInlineNode(node) {
  if (!node) return ''
  if (node.nodeType === 3) {
    return String(node.nodeValue ?? node.textContent ?? '').replace(/\u200B/g, '')
  }
  if (node.nodeType !== 1) return ''
  if (shouldSkipElement(node)) return ''

  const tag = tagNameOf(node)
  if (tag === 'BR') return '\n'
  if (tag === 'CODE') {
    const raw = collectPlainText(node).replace(/\u200B/g, '')
    return formatInlineCode(raw)
  }
  if (tag === 'STRONG' || tag === 'B') {
    return wrapInlineToken(serializeChildrenInline(node), '**')
  }
  if (tag === 'EM' || tag === 'I') {
    return wrapInlineToken(serializeChildrenInline(node), '*')
  }
  if (tag === 'DEL' || tag === 'S' || tag === 'STRIKE') {
    return wrapInlineToken(serializeChildrenInline(node), '~~')
  }
  if (tag === 'A') {
    const label = serializeChildrenInline(node).trim()
    const href = String(getAttribute(node, 'href') || '').trim()
    if (isSafeLinkHref(href)) {
      if (!label || label === href) return href
      return `[${label}](${href})`
    }
    return label
  }
  return serializeChildrenInline(node)
}

function hasBlockChild(node) {
  if (!node) return false
  for (const child of getChildNodes(node)) {
    if (child.nodeType !== 1) continue
    const tag = tagNameOf(child)
    if (BLOCK_TAGS.has(tag) || classListContains(child, 'md-code-block')) return true
    if (hasBlockChild(child)) return true
  }
  return false
}

function serializeNodeListToMarkdown(nodes, ctx) {
  const blocks = []
  let inlineBuf = ''

  const flushInline = () => {
    const cleaned = inlineBuf.replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').trim()
    inlineBuf = ''
    if (cleaned) blocks.push(cleaned)
  }

  for (const node of nodes) {
    if (!node) continue
    if (node.nodeType === 3) {
      const txt = String(node.nodeValue ?? node.textContent ?? '').replace(/\u200B/g, '')
      if (txt) inlineBuf += txt
      continue
    }
    if (node.nodeType !== 1) continue
    if (shouldSkipElement(node)) continue

    const tag = tagNameOf(node)
    const isCodeBlockCard = classListContains(node, 'md-code-block')

    if (isCodeBlockCard) {
      flushInline()
      const liveMeta = ctx.liveCodeBlockMetas && ctx.liveCodeBlockMetas.length > 0
        ? ctx.liveCodeBlockMetas.shift()
        : null
      const meta = liveMeta || detectCodeBlockMeta(node)
      const domCode = extractCodeText(node)
      const code = (meta.diagramKind && (!domCode.trim() && meta.fiberCode))
        ? meta.fiberCode
        : domCode
      if (code.trim()) {
        const lang = meta.lang || meta.diagramKind || detectDiagramByContent(code) || ''
        blocks.push(formatCodeFence(code, lang))
      }
      continue
    }

    if (tag === 'PRE') {
      flushInline()
      const meta = detectCodeBlockMeta(node)
      const code = extractCodeText(node)
      if (code.trim()) {
        const lang = meta.lang || meta.diagramKind || detectDiagramByContent(code) || ''
        blocks.push(formatCodeFence(code, lang))
      }
      continue
    }

    if (/^H[1-6]$/.test(tag)) {
      flushInline()
      const level = Number(tag.slice(1)) || 1
      const title = serializeChildrenInline(node).replace(/\s*\n+\s*/g, ' ').trim()
      if (title) blocks.push(`${'#'.repeat(level)} ${title}`)
      continue
    }

    if (tag === 'HR') {
      flushInline()
      blocks.push('---')
      continue
    }

    if (tag === 'BLOCKQUOTE') {
      flushInline()
      const inner = serializeNodeListToMarkdown(getChildNodes(node), ctx)
      if (inner.trim()) {
        blocks.push(inner.split('\n').map((l) => (l.trim() ? `> ${l}` : '>')).join('\n'))
      }
      continue
    }

    if (tag === 'UL' || tag === 'OL') {
      flushInline()
      const isOrdered = tag === 'OL'
      const liLines = []
      let idx = 0
      for (const child of getChildNodes(node)) {
        if (child.nodeType !== 1 || tagNameOf(child) !== 'LI') continue
        idx += 1
        const itemText = hasBlockChild(child)
          ? serializeNodeListToMarkdown(getChildNodes(child), ctx)
          : serializeChildrenInline(child).trim()
        if (!itemText) continue
        const prefix = isOrdered ? `${idx}. ` : '- '
        const lines = itemText.split('\n')
        liLines.push(prefix + lines[0])
        for (let k = 1; k < lines.length; k++) {
          liLines.push(lines[k])
        }
      }
      if (liLines.length > 0) blocks.push(liLines.join('\n'))
      continue
    }

    if (tag === 'TABLE' || tag === 'THEAD' || tag === 'TBODY' || tag === 'TR') {
      flushInline()
      const mdTable = serializeTableElement(node, ctx.liveTableHeaderCells)
      if (mdTable) blocks.push(mdTable)
      continue
    }

    if (tag === 'P') {
      flushInline()
      const pText = hasBlockChild(node)
        ? serializeNodeListToMarkdown(getChildNodes(node), ctx)
        : serializeChildrenInline(node).trim()
      if (pText) blocks.push(pText)
      continue
    }

    if (BLOCK_TAGS.has(tag)) {
      flushInline()
      const inner = serializeNodeListToMarkdown(getChildNodes(node), ctx)
      if (inner) blocks.push(inner)
      continue
    }

    // Inline element
    inlineBuf += serializeInlineNode(node)
  }

  flushInline()
  return blocks.join('\n\n')
}

/**
 * Serialize a cloned DOM DocumentFragment (or container Element) to Markdown.
 */
export function serializeDomFragmentToMarkdown(fragment, options = {}) {
  if (!fragment) return ''
  const ctx = {
    liveCodeBlockMetas: Array.isArray(options.liveCodeBlockMetas) ? [...options.liveCodeBlockMetas] : [],
    liveTableHeaderCells: Array.isArray(options.liveTableHeaderCells) ? options.liveTableHeaderCells : null,
  }
  const nodes = getChildNodes(fragment)
  return serializeNodeListToMarkdown(nodes, ctx).trim()
}

function findAncestorWithinChat(el, predicate) {
  let cur = el
  while (cur && cur.nodeType === 1) {
    if (predicate(cur)) return cur
    if (typeof cur.matches === 'function' && cur.matches(CHAT_BOUNDARY_SELECTOR)) break
    cur = getParentElement(cur)
  }
  return null
}

function readLiveTableHeaderCells(tableEl) {
  if (!tableEl || typeof tableEl.querySelector !== 'function') return null
  const thead = tableEl.querySelector('thead')
  if (!thead) return null
  const ths = typeof thead.querySelectorAll === 'function' ? Array.from(thead.querySelectorAll('th')) : []
  if (ths.length === 0) return null
  return ths.map((th) => serializeChildrenInline(th).replace(/\s*\n+\s*/g, ' ').replace(/\|/g, '\\|').trim())
}

/**
 * Convert a live DOM `Range` selection inside the chat view into Markdown that
 * preserves original formatting (code blocks, syntax language, inline code,
 * headings, lists, blockquotes, tables, links, and diagrams).
 */
export function serializeSelectionRangeToMarkdown(range, fallbackText = '') {
  const fallback = String(fallbackText || '').trim()
  if (!range || typeof range.cloneContents !== 'function') return fallback

  const container = range.commonAncestorContainer
  const anchorEl = container && container.nodeType === 1 ? container : getParentElement(container)
  if (!anchorEl || typeof anchorEl.closest !== 'function') return fallback

  // 1. Entire selection is inside a single code block (`.md-code-block` or `<pre>`)
  const enclosingCodeBlock = findAncestorWithinChat(
    anchorEl,
    (el) => classListContains(el, 'md-code-block') || tagNameOf(el) === 'PRE',
  )
  if (enclosingCodeBlock) {
    // If user only highlighted the language banner text, keep plain text
    const inBannerOnly = findAncestorWithinChat(anchorEl, (el) => hasAttribute(el, 'data-code-block-banner'))
    if (inBannerOnly) return fallback

    const meta = detectCodeBlockMeta(enclosingCodeBlock)
    const inDiagramOverlay = findAncestorWithinChat(anchorEl, (el) => hasAttribute(el, 'data-dswb-diagram-mount'))
    if (meta.diagramKind && inDiagramOverlay) {
      const src = (meta.fiberCode || extractCodeText(enclosingCodeBlock)).trim()
      if (src) return formatCodeFence(src, meta.diagramKind)
    }

    const fragment = range.cloneContents()
    const selectedCode = extractCodeText(fragment) || fallback
    if (!selectedCode.trim()) return fallback
    const lang = meta.lang || meta.diagramKind || detectDiagramByContent(selectedCode) || ''
    return formatCodeFence(selectedCode, lang)
  }

  // 2. Collect live `.md-code-block` metadata in document order before cloning
  const liveCodeBlockMetas = []
  if (typeof anchorEl.querySelectorAll === 'function') {
    const blocks = anchorEl.querySelectorAll('.md-code-block')
    for (const blk of blocks) {
      const intersects = typeof range.intersectsNode === 'function' ? range.intersectsNode(blk) : true
      if (intersects) liveCodeBlockMetas.push(detectCodeBlockMeta(blk))
    }
  }

  // If selection is inside a `<table>` (e.g. partial body rows), capture live `<thead>` headers
  const enclosingTable = findAncestorWithinChat(anchorEl, (el) => tagNameOf(el) === 'TABLE')
  const liveTableHeaderCells = enclosingTable ? readLiveTableHeaderCells(enclosingTable) : null

  const fragment = range.cloneContents()
  let md = serializeDomFragmentToMarkdown(fragment, { liveCodeBlockMetas, liveTableHeaderCells })
  if (!md) return fallback

  // 3. Preserve enclosing inline/block context when commonAncestorContainer is inside it
  const enclosingCode = findAncestorWithinChat(anchorEl, (el) => tagNameOf(el) === 'CODE')
  if (enclosingCode && !md.startsWith('`')) {
    md = formatInlineCode(md)
  }

  const enclosingLink = findAncestorWithinChat(anchorEl, (el) => tagNameOf(el) === 'A')
  if (enclosingLink) {
    const href = String(getAttribute(enclosingLink, 'href') || '').trim()
    if (isSafeLinkHref(href) && md !== href && !md.includes(`](${href})`)) {
      md = `[${md}](${href})`
    }
  }

  const enclosingStrong = findAncestorWithinChat(anchorEl, (el) => tagNameOf(el) === 'STRONG' || tagNameOf(el) === 'B')
  if (enclosingStrong && !md.startsWith('**')) {
    md = wrapInlineToken(md, '**')
  }

  const enclosingEm = findAncestorWithinChat(anchorEl, (el) => tagNameOf(el) === 'EM' || tagNameOf(el) === 'I')
  if (enclosingEm && !md.startsWith('*')) {
    md = wrapInlineToken(md, '*')
  }

  const enclosingDel = findAncestorWithinChat(anchorEl, (el) => {
    const t = tagNameOf(el)
    return t === 'DEL' || t === 'S' || t === 'STRIKE'
  })
  if (enclosingDel && !md.startsWith('~~')) {
    md = wrapInlineToken(md, '~~')
  }

  const enclosingHeading = findAncestorWithinChat(anchorEl, (el) => /^H[1-6]$/.test(tagNameOf(el)))
  if (enclosingHeading && !/^#{1,6}\s/.test(md)) {
    const level = Number(tagNameOf(enclosingHeading).slice(1)) || 1
    md = `${'#'.repeat(level)} ${md.replace(/\s*\n+\s*/g, ' ')}`
  }

  const enclosingQuote = findAncestorWithinChat(anchorEl, (el) => tagNameOf(el) === 'BLOCKQUOTE')
  if (enclosingQuote && !/^>\s?/.test(md)) {
    md = md.split('\n').map((l) => (l.trim() ? `> ${l}` : '>')).join('\n')
  }

  return md
}
