/**
 * Pure detection helpers for Mermaid and PlantUML code blocks in DSH DOM.
 *
 * Official DSH (`dsh-web-frontend`) renders fenced code blocks as:
 *   <div class="... md-code-block ...">
 *     <div data-code-block-banner="true">...</div>
 *     <div data-code-block-content="true"><pre><code>...</code></pre></div>
 *   </div>
 *
 * Because `mermaid` and `plantuml`/`puml` are not in DSH's Shiki highlight
 * language map (`Cb(lang)`), the visible banner span falls back to a generic
 * "Code"/"代码" label. We therefore read the original `lang` and `streaming`
 * props from the React Fiber first, and fall back to DOM labels + syntax
 * heuristics when Fiber metadata is absent (e.g. in static HTML or tests).
 */

const MERMAID_LANGS = new Set(['mermaid', 'mmd'])
const PLANTUML_LANGS = new Set(['plantuml', 'puml', 'uml'])

const PLANTUML_START_RE = /^\s*@start(?:uml|mindmap|gantt|wbs|json|yaml|ditaa|salt|nwdiag|chronology|regex|ebnf|dot|math|latex|board|hcl|chen)\b/i

const MERMAID_HEADER_RE = /^(?:(?:flowchart|graph)(?:\s+(?:TB|TD|BT|RL|LR))?|sequenceDiagram|classDiagram(?:-v2)?|stateDiagram(?:-v2)?|erDiagram|gantt|pie(?:\s+showData)?|gitGraph|journey|mindmap|timeline|quadrantChart|requirementDiagram|C4(?:Context|Container|Component|Dynamic|Deployment)|sankey-beta|xychart-beta|block-beta|packet-beta|kanban|architecture-beta|radar-beta|zenuml)\b/

export function normalizeDiagramLang(rawLang) {
  if (typeof rawLang !== 'string') return null
  const clean = rawLang.trim().toLowerCase().replace(/^language-/, '')
  if (!clean) return null
  if (MERMAID_LANGS.has(clean)) return 'mermaid'
  if (PLANTUML_LANGS.has(clean)) return 'plantuml'
  return null
}

/**
 * Strip leading Mermaid YAML frontmatter (`--- ... ---`), `%%` comments,
 * and `%%{init: ...}%%` directives to inspect the first diagram declaration line.
 */
function firstMeaningfulMermaidLine(source) {
  const lines = String(source ?? '').replace(/\r\n?/g, '\n').split('\n')
  let i = 0
  while (i < lines.length && !lines[i].trim()) i++
  if (i < lines.length && lines[i].trim() === '---') {
    i++
    while (i < lines.length && lines[i].trim() !== '---') i++
    if (i < lines.length) i++
  }
  while (i < lines.length) {
    const line = lines[i].trim()
    if (!line || line.startsWith('%%')) {
      i++
      continue
    }
    return line
  }
  return ''
}

export function detectDiagramByContent(source) {
  const raw = String(source ?? '').trim()
  if (!raw) return null
  if (PLANTUML_START_RE.test(raw)) return 'plantuml'
  const firstLine = firstMeaningfulMermaidLine(raw)
  if (firstLine && MERMAID_HEADER_RE.test(firstLine)) return 'mermaid'
  return null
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
          streaming: props.streaming === true,
        }
      }
    }
  }
  return null
}

function readDomLangHint(blockEl) {
  if (!blockEl || typeof blockEl.querySelector !== 'function') return null
  const codeEl = blockEl.querySelector('code')
  if (codeEl && typeof codeEl.className === 'string') {
    const match = /\blanguage-([a-z0-9_-]+)/i.exec(codeEl.className)
    if (match) {
      const kind = normalizeDiagramLang(match[1])
      if (kind) return { kind, lang: match[1] }
    }
  }
  const banner = blockEl.querySelector('[data-code-block-banner]')
  if (banner) {
    const firstSpan = banner.querySelector('span')
    const raw = (firstSpan ? firstSpan.textContent : banner.textContent) || ''
    const firstToken = raw.trim().split(/\s+/)[0] || ''
    const kind = normalizeDiagramLang(firstToken)
    if (kind) return { kind, lang: firstToken }
  }
  return null
}

function readDomCodeText(blockEl) {
  if (!blockEl || typeof blockEl.querySelector !== 'function') return ''
  const pre = blockEl.querySelector('[data-code-block-content] pre') || blockEl.querySelector('pre')
  if (!pre) return ''
  return String(pre.textContent || '').replace(/\r\n?/g, '\n').trim()
}

/**
 * Inspect a `.md-code-block` element and determine whether it is a Mermaid
 * or PlantUML diagram block.
 */
export function inspectCodeBlockElement(blockEl) {
  if (!blockEl) return null
  const fiber = readCodeBlockFiberProps(blockEl)
  const domCode = readDomCodeText(blockEl)
  const code = (fiber && typeof fiber.code === 'string' ? fiber.code : domCode).replace(/\r\n?/g, '\n').trim()
  if (!code) return null

  if (fiber && fiber.lang) {
    const byFiberLang = normalizeDiagramLang(fiber.lang)
    if (byFiberLang) {
      return {
        kind: byFiberLang,
        lang: fiber.lang.trim().toLowerCase(),
        code,
        streaming: fiber.streaming === true,
      }
    }
    // If Fiber explicitly says it's a known non-diagram language (e.g. "javascript", "python", "markdown"),
    // do NOT misclassify code examples that happen to contain "@startuml" or "graph TD" strings.
    const explicitLang = fiber.lang.trim().toLowerCase()
    if (explicitLang && explicitLang !== 'text' && explicitLang !== 'txt' && explicitLang !== 'plain' && explicitLang !== 'plaintext') {
      return null
    }
  }

  const domHint = readDomLangHint(blockEl)
  if (domHint) {
    return {
      kind: domHint.kind,
      lang: domHint.lang.toLowerCase(),
      code,
      streaming: fiber ? fiber.streaming === true : false,
    }
  }

  const byContent = detectDiagramByContent(code)
  if (byContent) {
    return {
      kind: byContent,
      lang: byContent === 'mermaid' ? 'mermaid' : 'plantuml',
      code,
      streaming: fiber ? fiber.streaming === true : false,
    }
  }

  return null
}
