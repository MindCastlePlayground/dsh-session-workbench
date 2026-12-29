/**
 * Search query syntax parser and matcher shared between search host and client.
 *
 * Supported syntax:
 *   - Space-separated AND terms: `foo bar`
 *   - Quoted exact phrases: `"exact phrase"` / `'exact phrase'`
 *   - OR disjunction: `foo OR bar` / `foo | bar` (AND binds tighter than OR)
 *   - Negation / exclusion: `-bar` / `-"exact phrase"` / `-file:test`
 *   - Field qualifiers:
 *       title:/标题:          session title
 *       q:/question:/问题:/提问:  user question
 *       reply:/a:/p:/回复:/段落:  assistant reply paragraph
 *       file:/文件:           input/output/edited file paths
 *       error:/err:/报错:/错误:   turn-end & tool error messages
 *       summary:/摘要:         compaction summary text
 *       output:/工具输出:      tool result text (opt-in indexing)
 *       note:/备注:           session notes
 *       tag:/标签:            session tags
 *       in:/ws:/project:/工作区:  workspace path/name filter
 *       after:/since:         YYYY-MM-DD lower bound
 *       before:/until:        YYYY-MM-DD upper bound
 *       is:side               side conversations (negate with -is:side)
 */

const FIELD_ALIASES = new Map([
  ['title', 'title'],
  ['标题', 'title'],
  ['session', 'title'],
  ['会话', 'title'],
  ['q', 'question'],
  ['question', 'question'],
  ['问题', 'question'],
  ['提问', 'question'],
  ['reply', 'paragraph'],
  ['a', 'paragraph'],
  ['p', 'paragraph'],
  ['para', 'paragraph'],
  ['paragraph', 'paragraph'],
  ['回复', 'paragraph'],
  ['段落', 'paragraph'],
  ['file', 'file'],
  ['files', 'file'],
  ['文件', 'file'],
  ['summary', 'summary'],
  ['摘要', 'summary'],
  ['output', 'output'],
  ['工具输出', 'output'],
  ['error', 'error'],
  ['err', 'error'],
  ['报错', 'error'],
  ['错误', 'error'],
  ['note', 'note'],
  ['备注', 'note'],
  ['tag', 'tag'],
  ['标签', 'tag'],
  ['in', 'workspace'],
  ['ws', 'workspace'],
  ['workspace', 'workspace'],
  ['project', 'workspace'],
  ['工作区', 'workspace'],
  ['after', 'since'],
  ['since', 'since'],
  ['before', 'until'],
  ['until', 'until'],
  ['is', 'is'],
])

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const MAX_TERMS = 12
const QUOTES = new Map([['"', '"'], ["'", "'"], ['“', '”'], ['‘', '’'], ['「', '」'], ['『', '』']])
const PIPE = /[|｜]/

/**
 * Tokenize raw query string into raw tokens preserving quotes, `-` prefix,
 * field qualifiers (`field:value` / `field:"phrase"`), and `|` / `OR`.
 */
function tokenize(raw) {
  const input = String(raw ?? '')
  const tokens = []
  let i = 0
  const len = input.length
  let negateNext = false

  while (i < len) {
    while (i < len && /\s/.test(input[i])) i += 1
    if (i >= len) break

    if (PIPE.test(input[i])) {
      tokens.push({ type: 'or' })
      negateNext = false
      i += 1
      continue
    }

    let negated = negateNext
    negateNext = false
    if (input[i] === '-' && i + 1 < len && !/\s/.test(input[i + 1])) {
      negated = true
      i += 1
    }

    // Check for field qualifier: `identifier:` followed by value or quote
    let field = null
    if (!QUOTES.has(input[i])) {
      let j = i
      while (j < len && !/[\s:："'“”‘’「」『』|｜]/.test(input[j])) j += 1
      if (j > i && j < len && /[:：]/.test(input[j])) {
        const key = input.slice(i, j).toLowerCase()
        const mapped = FIELD_ALIASES.get(key)
        if (mapped) {
          let start = j + 1
          while (start < len && /\s/.test(input[start])) start += 1
          if (start < len && !PIPE.test(input[start])) {
            field = mapped
            i = start
          }
        }
      }
    }

    let phrase = false
    let value = ''
    if (i < len && QUOTES.has(input[i])) {
      const quote = input[i]
      const close = QUOTES.get(quote)
      phrase = true
      i += 1
      const start = i
      while (i < len && input[i] !== close) i += 1
      value = input.slice(start, i)
      if (i < len && input[i] === close) i += 1
    } else {
      const start = i
      while (i < len && !/[\s|｜]/.test(input[i])) i += 1
      value = input.slice(start, i)
    }

    // Bare `OR` (case-sensitive uppercase `OR`, unquoted, no field, not negated)
    if (!negated && !phrase && field === null && value === 'OR') {
      tokens.push({ type: 'or' })
      continue
    }
    if (!negated && !phrase && field === null && value === 'AND') {
      tokens.push({ type: 'and' })
      continue
    }
    if (!negated && !phrase && field === null && value === 'NOT') {
      negateNext = true
      continue
    }

    const normalized = value.trim().toLowerCase()
    if (normalized === '') {
      continue
    }
    tokens.push({ type: 'term', negated, field, text: normalized, phrase })
  }

  return tokens
}

/**
 * Parse a search query into OR-of-AND clauses plus global filter overrides.
 *
 * @param {string} rawQuery
 * @returns {{
 *   raw: string,
 *   clauses: Array<{ positives: Array<{field: string|null, text: string, phrase: boolean}>, negatives: Array<{field: string|null, text: string, phrase: boolean}> }>,
 *   workspaceTerms: string[],
 *   negWorkspaceTerms: string[],
 *   since: string,
 *   until: string,
 *   highlightWords: string[],
 *   hasSyntax: boolean,
 *   empty: boolean,
 * }}
 */
export function parseSearchQuery(rawQuery) {
  const raw = String(rawQuery ?? '').trim()
  if (raw === '') {
    return {
      raw: '',
      clauses: [],
      workspaceTerms: [],
      negWorkspaceTerms: [],
      since: '',
      until: '',
      side: null,
      highlightWords: [],
      hasSyntax: false,
      empty: true,
    }
  }

  const tokens = tokenize(raw)
  const workspaceTerms = []
  const negWorkspaceTerms = []
  let since = ''
  let until = ''
  let side = null
  let hasSyntax = false

  const clauses = []
  let current = { positives: [], negatives: [] }
  let termCount = 0

  for (const tok of tokens) {
    if (tok.type === 'and') {
      hasSyntax = true
      continue
    }
    if (tok.type === 'or') {
      hasSyntax = true
      if (current.positives.length > 0 || current.negatives.length > 0) {
        clauses.push(current)
        current = { positives: [], negatives: [] }
      }
      continue
    }

    if (tok.negated || tok.phrase || tok.field !== null) hasSyntax = true

    if (tok.field === 'workspace') {
      if (tok.negated) negWorkspaceTerms.push(tok.text)
      else workspaceTerms.push(tok.text)
      continue
    }
    if (tok.field === 'is' && tok.text === 'side') {
      side = !tok.negated
      continue
    }
    if (tok.field === 'is') {
      tok.field = null
      tok.text = 'is:' + tok.text
    }
    if (tok.field === 'since') {
      if (!tok.negated && DATE_RE.test(tok.text)) since = tok.text
      continue
    }
    if (tok.field === 'until') {
      if (!tok.negated && DATE_RE.test(tok.text)) until = tok.text
      continue
    }

    if (termCount >= MAX_TERMS) continue
    termCount += 1
    const item = { field: tok.field, text: tok.text, phrase: tok.phrase }
    if (tok.negated) current.negatives.push(item)
    else current.positives.push(item)
  }

  if (current.positives.length > 0 || current.negatives.length > 0) {
    clauses.push(current)
  }

  const highlightSet = new Set()
  for (const clause of clauses) {
    for (const term of clause.positives) {
      if (term.text) highlightSet.add(term.text)
    }
  }

  const hasFilters = workspaceTerms.length > 0 || negWorkspaceTerms.length > 0 || since !== '' || until !== '' || side !== null
  return {
    raw,
    clauses,
    workspaceTerms,
    negWorkspaceTerms,
    since,
    until,
    side,
    highlightWords: [...highlightSet].slice(0, MAX_TERMS),
    hasSyntax,
    empty: clauses.length === 0 && !hasFilters,
  }
}

/**
 * Extract positive highlight words from any query (syntax-aware).
 */
export function extractHighlightWords(rawQuery) {
  return parseSearchQuery(rawQuery).highlightWords
}

/**
 * Check whether a text string matches a parsed query for a specific field
 * (e.g. `'title'`, `'question'`, `'paragraph'`, `'file'`, `'error'`, `'summary'`, `'output'`, `'note'`, `'tag'`).
 *
 * A clause matches a field item when:
 *   - All positive terms applicable to this field (i.e. `term.field === null || term.field === field`)
 *     are present in `text`, AND there is at least one applicable positive term in the clause
 *     (or the clause has only negative terms, in which case non-empty text matches if none hit).
 *   - None of the clause's negative terms applicable to this field appear in `text`.
 */
export function matchesTextForField(text, parsed, field, { unqualifiedFields, partial = false } = {}) {
  if (!text || !parsed || parsed.clauses.length === 0) return false
  const lower = String(text).toLowerCase()
  const unqualified = !unqualifiedFields || unqualifiedFields.includes(field)
  for (const clause of parsed.clauses) {
    const applicablePos = clause.positives.filter((t) => (t.field === null && unqualified) || t.field === field)
    // If the clause has positive terms restricted to OTHER fields only, this field does not match them.
    if (clause.positives.length > 0 && applicablePos.length === 0) continue
    // A session can satisfy unqualified and explicitly qualified terms in
    // different rows. Show each contributing row after the session matched.
    const groups = partial
      ? [applicablePos.filter(t => t.field === null), applicablePos.filter(t => t.field === field)].filter(g => g.length)
      : [applicablePos]
    let ok = clause.positives.length === 0 || groups.some(group => group.every(term => lower.includes(term.text)))
    if (!ok) continue
    for (const neg of clause.negatives) {
      if (((neg.field === null && unqualified) || neg.field === field) && lower.indexOf(neg.text) >= 0) {
        ok = false
        break
      }
    }
    if (ok) return true
  }
  return false
}

// A clause can match several fields or different messages. Mark only groups
// that matched this value, even when another value contains the same word.
export function fieldMatchWords(field, text, clauses, unqualifiedFields) {
  if (!text) return []
  const lower = text.toLowerCase()
  const sources = unqualifiedFields.includes(field) ? [field, null] : [field]
  const hits = new Set()
  for (const { positives, negatives } of clauses) {
    if (negatives.some(term => sources.includes(term.field) && lower.includes(term.text))) continue
    for (const source of sources) {
      const terms = positives.filter(term => term.field === source)
      if (terms.every(term => lower.includes(term.text))) {
        for (const term of terms) hits.add(term.text)
      }
    }
  }
  return [...hits]
}

/**
 * Return the OR branches satisfied by a session's searchable fields.
 * Each field may contain one string or an array of individual message values.
 * Unqualified terms must occur together in one value. Explicit terms for the
 * same field also share a value, while different fields can match separately.
 */
export function matchingSearchClauses(fields, parsed, { unqualifiedFields, unqualifiedValues, localExclusions = false } = {}) {
  if (!parsed?.clauses?.length) return []
  const values = Object.entries(fields ?? {}).map(([field, value]) => [
    field,
    (Array.isArray(value) ? value : [value])
      .filter(value => typeof value === 'string' && value !== '')
      .map(value => value.toLowerCase()),
  ])
  const defaults = unqualifiedFields ? new Set(unqualifiedFields) : null
  const applies = (termField, name) => termField === null ? !defaults || defaults.has(name) : termField === name
  const textsFor = (termField, name, texts) => termField === null && Object.hasOwn(unqualifiedValues ?? {}, name)
    ? unqualifiedValues[name].map(text => text.toLowerCase()) : texts
  return parsed.clauses.filter(clause => {
    const groups = new Map()
    for (const term of clause.positives) {
      const field = term.field ?? null
      if (!groups.has(field)) groups.set(field, [])
      groups.get(field).push(term.text)
    }
    for (const [field, words] of groups) {
      if (!values.some(([name, texts]) =>
        applies(field, name) && textsFor(field, name, texts).some(text => words.every(word => text.includes(word))))) return false
    }
    for (const term of clause.negatives) {
      if (localExclusions && !term.field) continue
      if (values.some(([field, texts]) =>
        applies(term.field, field) && textsFor(term.field, field, texts).some(text => text.includes(term.text)))) return false
    }
    return true
  })
}

/**
 * Check whether a session-level text blob (concatenation of all searchable fields)
 * satisfies any OR clause's global negative terms (e.g., `-exclude` excludes the session
 * if the excluded term appears in the matching field/session).
 */
export function isExcludedByNegatives(text, clause, field) {
  if (!text || !clause || clause.negatives.length === 0) return false
  const lower = String(text).toLowerCase()
  for (const neg of clause.negatives) {
    if ((neg.field === null || neg.field === field) && lower.indexOf(neg.text) >= 0) return true
  }
  return false
}

/**
 * Determine the SQLite FTS pre-filter groups for `disk-index.scan()`.
 * Returns an array of AND-word-arrays (representing OR branches), or `null`
 * if a full scan is needed (e.g., negation-only or filter-only query).
 */
export function ftsClauseWords(parsed) {
  if (!parsed || parsed.clauses.length === 0) return null
  const groups = []
  for (const clause of parsed.clauses) {
    // Only include terms that search indexed body text (not note/tag-only terms).
    const bodyTerms = clause.positives
      .filter((t) => t.field !== 'note' && t.field !== 'tag')
      .map((t) => t.text)
    if (bodyTerms.length === 0) return null
    groups.push(bodyTerms)
  }
  return groups.length > 0 ? groups : null
}
