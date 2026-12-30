import { editsAt, eventVersions } from '../message-edit/targets.js'
import { sideOriginCut } from '../sidechat/fork.js'
import { createDiskIndex, MIN_INDEX_BYTES } from './disk-index.js'
import { fieldMatchWords, ftsClauseWords, matchingSearchClauses, matchesTextForField, parseSearchQuery } from './query-syntax.js'
import { firstHitOffset, sliceText } from './text-offsets.js'
import { actionGroup } from '../tools.js'
import { normalizeWorkspacePath } from '../manager/client/logic.js'
import { mainDirectory, workspaceLookup } from '../manager/compat/workspaces.js'
import { hasSideUsage } from '../sidechat/usage.js'
import { editTurnNumbers, extractSessionTurns } from '../manager/fork-family-tree.js'
import { createHash } from 'node:crypto'
import { promises as fsPromises } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** One POST route; the client resolves it relative to the page's own base. */
const ROUTE_PATH = '/conversation-search/api'
/** The request is a small JSON document; anything larger is a wiring mistake. */
const MAX_BODY_BYTES = 128 * 1024
/** Reuse ranked session IDs across pages for this long. */
const RESPONSE_TTL_MS = 60_000
const MAX_RESPONSE_CACHE = 16
/** Guard against one pathological log monopolizing a rebuild. */
/** Caps on one response, so a broad query stays readable and cheap to render. */
const MAX_RESULT_SESSIONS = 30
const DEFAULT_RESULT_SESSIONS = 20
const MAX_RESULT_QUESTIONS = 12
const MAX_RESULT_PARAGRAPHS = 8
const SNIPPET_CHARS = 150
const QUESTION_CHARS = 180
/** How many recent queries the page keeps, and where they survive a restart. */
const MAX_RECENT = 8
const RECENT_FILE = 'recent.json'
/** Filter defaults: the last two weeks and the last thirty turns of each Session. */
const FILTER_FILE = 'filters.json'
const DEFAULT_FILTER_DAYS = 14
const DEFAULT_FILTER_TURNS = 30
/** Anchor budget: enough text to identify the message in the client's loaded window. */
const ANCHOR_CHARS = 80

/** Which fields each scope matches. */
const SCOPES = {
  all: { session: true, question: true, paragraph: true, file: true, error: true, note: true, tag: true },
  'session-question': { session: true, question: true, paragraph: false, file: false, error: false },
  session: { session: true, question: false, paragraph: false, file: false, error: false },
  question: { session: false, question: true, paragraph: false, file: false, error: false },
  paragraph: { session: false, question: false, paragraph: true, file: true, error: true },
  file: { session: false, question: false, paragraph: false, file: true, error: false },
  error: { session: false, question: false, paragraph: false, file: false, error: true },
  summary: { summary: true },
  output: { output: true },
  note: { note: true },
  tag: { tag: true },
}

const VALID_FIELDS = new Set(['session', 'question', 'paragraph', 'file', 'error', 'note', 'tag', 'summary', 'output'])

function normalizeFields(rawFields) {
  if (!Array.isArray(rawFields)) return null
  const out = []
  for (const item of rawFields) {
    if (typeof item === 'string' && VALID_FIELDS.has(item) && !out.includes(item)) out.push(item)
  }
  out.sort()
  return out
}

function resolveScopeSpec(scope, fields) {
  if (fields !== null) {
    const set = new Set(fields)
    return {
      session: set.has('session'),
      question: set.has('question'),
      paragraph: set.has('paragraph'),
      file: set.has('file'),
      error: set.has('error'),
      summary: set.has('summary'),
      output: set.has('output'),
      note: set.has('note'),
      tag: set.has('tag'),
    }
  }
  return SCOPES[scope] || SCOPES.all
}

/** Tool-argument keys that name a file. `name` is deliberately absent: tools use it for labels. */
const PATH_KEYS = ['path', 'file_path', 'filePath', 'filepath', 'target', 'filename', 'target_file', 'TargetFile', 'AbsolutePath', 'destination', 'dest']
/** Display-name keys an attachment or a content block carries. */
const NAME_KEYS = ['title', 'name', 'filename', 'file_name', 'path']
/** Tool names that mutate files on disk. */
const EDIT_TOOL_RE = /(?:^|[_:/.-])(write|edit|patch|apply_patch|replace|str_replace|create|delete|remove|unlink|rename|move|append|multiedit|notebook_edit)/i
/** One message contributes at most this many file names. */
const MAX_FILES = 20
const MAX_ERROR_CHARS = 500

export const inject = ['webServer', 'sessionQuery']

/**
 * Register the one route and keep the index in this plugin's own effect scope.
 * @param ctx - Host plugin context carrying the webserver and the session query service.
 */
export function apply(ctx, { deletedSessionIds, readMetadata } = {}) {
  const directory = dataDir(ctx)
  const index = createIndex(ctx, directory, deletedSessionIds)
  const recent = createRecentStore(directory)
  const filters = createFilterStore(directory)
  /** Identical search results, keyed by query/scope/filters/index version. */
  const responseCache = new Map()
  const search = (payload, started) => executeSearch(index, recent, filters, responseCache, readMetadata, payload, started, ctx.get('workspaceRegistry'))
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'prefix',
        path: ROUTE_PATH,
        handler: (req, res) => handleRequest(ctx, index, recent, filters, search, req, res),
      }),
    'conversation-search: api route',
  )
  return {
    search,
    preferences: async (update) => {
      const current = await filters.read()
      return {
        filters: update === undefined ? current : await filters.write({ ...current, ...update }),
        recent: await recent.read(),
      }
    },
    warm: index.warm,
    start: () => index.start(),
    setCapacity: index.setCapacity,
    setIncludeTools: index.setIncludeTools,
    setIncludeOutputs: index.setIncludeOutputs,
    status: index.status,
  }
}


// #region HTTP plumbing -------------------------------------------------------

/**
 * Serve one search request.
 * @param ctx - Host plugin context.
 * @param index - the corpus index.
 * @param recent - the recent-query store.
 * @param filters - the saved filter store.
 * @param search - the shared query handler.
 * @param req - the request face (async-iterable body).
 * @param res - the response face.
 */
async function handleRequest(ctx, index, recent, filters, search, req, res) {
  const connection = ctx.get('connection')
  if (connection !== undefined && typeof connection.requestRejection === 'function') {
    let rejection
    try {
      rejection = connection.requestRejection({ headers: req.headers })
    } catch (error) {
      rejection = 403
    }
    if (rejection !== undefined && rejection !== null) {
      sendJson(res, rejection, { ok: false, error: { code: 'forbidden', message: 'request rejected' } })
      return
    }
  }
  if (req.method !== 'POST') {
    res.setHeader('allow', 'POST')
    sendJson(res, 405, { ok: false, error: { code: 'method', message: 'POST only' } })
    return
  }

  let payload
  try {
    payload = await readJsonBody(req)
  } catch (error) {
    sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: messageOf(error) } })
    return
  }

  const started = Date.now()
  try {
    if (payload.action === 'status') {
      const supportsSurfaces = typeof ctx.get('sessionQuery')?.listEvents === 'function'
      sendJson(res, 200, { ok: true, value: { ...await index.status(), supportsSurfaces } })
      return
    }
    if (payload.action === 'activity') {
      sendJson(res, 200, { ok: true, value: index.activity() })
      return
    }
    if (payload.action === 'start') {
      sendJson(res, 202, { ok: true, value: index.start() })
      return
    }
    if (payload.action === 'capacity') {
      sendJson(res, 200, { ok: true, value: await index.setCapacity(payload.maxBytes) })
      return
    }
    if (payload.action === 'sidebar') {
      const value = await sidebarSearch(ctx.get('sessionQuery'), index, payload.query, ctx.get('workspaceRegistry')?.archivedSessionIds)
      sendJson(res, 200, { ok: true, value })
      return
    }
    if (payload.action === 'trace') {
      const value = await eventTrace(ctx.get('sessionQuery'), payload.sessionId, payload.seq)
      sendJson(res, 200, { ok: true, value })
      return
    }
    if (payload.action === 'options') {
      if (typeof payload.includeOutputs === 'boolean') {
        sendJson(res, 200, { ok: true, value: await index.setIncludeOutputs(payload.includeOutputs) })
        return
      }
      const value = typeof payload.includeTools === 'boolean'
        ? await index.setIncludeTools(payload.includeTools)
        : await index.status()
      sendJson(res, 200, { ok: true, value })
      return
    }
    if (payload.action === 'warm') {
      await index.warm()
      sendJson(res, 200, { ok: true, value: await index.status() })
      return
    }
    if (payload.action === 'recent') {
      sendJson(res, 200, { ok: true, value: { recent: await recent.read() } })
      return
    }
    if (payload.action === 'filters') {
      const saved = payload.filters === undefined ? await filters.read() : await filters.write(payload.filters)
      sendJson(res, 200, { ok: true, value: { filters: saved } })
      return
    }
    const value = await search(payload, started)
    if (!res.destroyed) sendJson(res, 200, { ok: true, value })
  } catch (error) {
    if (error.code === 'index-busy' || error.code === 'index-capacity-below-size' || error.code === 'index-capacity-invalid') {
      sendJson(res, error.code === 'index-capacity-invalid' ? 400 : 409, {
        ok: false, error: { code: error.code, message: messageOf(error) },
      })
      return
    }
    ctx.logger?.warn?.(`conversation-search: ${messageOf(error)}`)
    sendJson(res, 500, { ok: false, error: { code: 'search-failed', message: messageOf(error) } })
  }
}

// This route is used only by the owner UI after the native session/search call.
// Intersect with the current host catalog, even for retained or stale DB rows.
async function sidebarSearch(query, index, raw, archivedSessionIds = []) {
  const input = typeof raw === 'string' ? raw.trim() : ''
  if (!input || input.length > 500) return { items: [], hasMore: false }
  const term = input.toLowerCase()
  const archived = new Set(archivedSessionIds ?? [])
  const visible = new Set((await query.listSessions())
    .filter(({ header }) => !archived.has(header.id) && header.origin !== 'subagent' && (header.cwd !== undefined || header.origin === 'side'))
    .map(({ header }) => header.id))
  await refreshIndex(index)
  const snapshot = await index.snapshot()
  const items = []
  for await (const entry of snapshot.scan([term], false)) {
    if (!entry || !visible.has(entry.id) || entry.deleted) continue
    if (editsAt(entry.sourceInactive, entry.sourceCut - 1)) continue
    if (entry.origin === 'side' && (entry.sideUsed !== true || !visible.has(entry.parentSession))) continue
    for (const question of entry.questions) {
      const match = [...question.parts, ...question.paragraphs].find(row =>
        !editsAt(entry.inactive, row.seq) && row.surface === 'current' && (!row.kind || row.kind === 'text') && row.text.toLowerCase().includes(term))
      if (!match) continue
      if (items.length === DEFAULT_RESULT_SESSIONS) return { items, hasMore: true }
      const isInput = question.parts.includes(match)
      const target = {
        seq: match.seq, turn: question.turn,
        ...(question.logicalTurn != null && { logicalTurn: question.logicalTurn }),
        kind: isInput ? 'question' : 'paragraph',
        anchor: sliceText(match.text, 0, ANCHOR_CHARS),
        ...(!isInput && { index: question.paragraphs.slice(0, question.paragraphs.indexOf(match) + 1).filter(p => p.kind === 'text').length }),
      }
      items.push({ sessionId: entry.id, ...(entry.origin === 'side' ? { origin: 'side', parentSession: entry.parentSession } : {}),
        deleted: entry.deleted, snippet: snippetOf(match.text, [term], SNIPPET_CHARS), target })
      break
    }
  }
  return { items, hasMore: false }
}

async function eventTrace(query, sessionId, seq) {
  if (typeof sessionId !== 'string' || !sessionId || !Number.isSafeInteger(seq) || seq < 0) throw new Error('Invalid event reference')
  if (typeof query?.traceEvent !== 'function') throw new Error('This host does not support event tracing')
  const { target, replacementChain, replacedEventSeqs, sourceEventSeqs, derivedEventSeqs } =
    await query.traceEvent({ sessionId, seq })
  return { type: target.type, surface: target.surface, seq, replacementChain, replacedEventSeqs, sourceEventSeqs, derivedEventSeqs }
}

async function refreshIndex(index) {
  const status = await index.status()
  if (status.error?.code === 'index-full') return
  try {
    await index.warm()
  } catch (error) {
    if (error.code !== 'index-full') throw error
  }
}

async function executeSearch(index, recent, filters, responseCache, readMetadata, payload, started = Date.now(), registry) {
  const query = typeof payload.query === 'string' ? payload.query : ''
  const scope = typeof payload.scope === 'string' && Object.hasOwn(SCOPES, payload.scope) ? payload.scope : 'all'
  const fields = normalizeFields(payload.fields)
  const spec = { session: false, question: false, paragraph: false, file: false, error: false,
    summary: false, output: false, note: false, tag: false, ...resolveScopeSpec(scope, fields) }
  const surface = ['current', 'shadowed', 'log-only'].includes(payload.surface) ? payload.surface : 'all'
  const order = payload.order === 'relevance' ? 'relevance' : 'time'
  if (surface !== 'all') Object.assign(spec, { session: false, tag: false, note: false })
  const active = normalizeFilters(payload.filters)
  if (payload.includeInactive === true) active.includeInactive = true
  if (query.trim() === '') {
    const value = emptyResult(query, scope, started)
    value.recent = await recent.read()
    value.filters = active
    return value
  }
  const offset = Number.isSafeInteger(payload.offset) && payload.offset > 0 ? payload.offset : 0
  const pageSize = Number.isSafeInteger(payload.pageSize) && payload.pageSize > 0
    ? Math.min(payload.pageSize, MAX_RESULT_SESSIONS)
    : DEFAULT_RESULT_SESSIONS
  const parsed = parseSearchQuery(query)
  const matchSources = payload.matchSources === true && !payload.agent
  const fieldName = field => field === 'session' ? 'title' : field
  const defaultFileSearch = spec.file
  const unqualifiedFields = Object.keys(spec).filter(field => spec[field]).map(fieldName)
  // Question scope also searches names of attachments on user messages.
  if (spec.question && !unqualifiedFields.includes('file')) unqualifiedFields.push('file')
  // Explicit fields override the default selection for their own terms only.
  for (const clause of parsed.clauses) {
    for (const term of [...clause.positives, ...clause.negatives]) {
      const field = term.field === 'title' ? 'session' : term.field
      if (field && Object.hasOwn(spec, field) && (surface === 'all' || !['session', 'note', 'tag'].includes(field))) spec[field] = true
    }
  }
  if (payload.refresh && !offset && !payload.agent) await refreshIndex(index)
  // Existing Web clients only render title/body matches and a final empty state.
  const showMetadata = scope !== 'all' || payload.agent || payload.includeMetadata === true || parsed.hasSyntax
  const metadata = showMetadata ? await searchMetadata(readMetadata, spec, parsed) : new Map()
  const snapshot = await index.snapshot({ partial: !payload.agent && payload.allowPartial === true })
  const { revision, buildMs } = snapshot
  const { progress, stages, coreReady, toolsEnabled, outputsEnabled, error: indexError } = await index.status()
  const outputDisabled = !!spec.output && !outputsEnabled
  if (outputDisabled) spec.output = false
  const partial = (progress.active && !coreReady) || indexError !== null || snapshot.unreadable > 0
  /* An identical search inside the TTL reuses the folded result; the index version keys it. */
  const metadataKey = metadata.size ? createHash('sha256').update(JSON.stringify([...metadata])).digest('hex') : ''
  // Resolve membership at query time. Moving a workspace does not invalidate
  // the indexed message content, even when its directory is shared.
  const scoped = active.workspaceId || active.workspacePath !== undefined || parsed.workspaceTerms.length || parsed.negWorkspaceTerms.length
  const workspaces = scoped && registry?.list ? registry.list() : []
  const owner = scoped && registry?.list ? workspaceLookup(registry) : undefined
  const workspaceKey = scoped ? createHash('sha256').update(JSON.stringify(workspaces.map(w => [
    w.id, mainDirectory(registry, w), w.sessionIds,
  ]))).digest('hex') : ''
  const membership = owner ? entry => {
    const w = owner(entry.id, entry.cwd)
    return { id: w?.id, path: mainDirectory(registry, w) ?? (registry.resolveBySession ? '' : entry.cwd) }
  } : undefined
  const cacheKey = JSON.stringify([revision, snapshot.cacheEpoch, workspaceKey, progress.active, progress.done, query, scope, fields, surface, order, outputsEnabled, active, pageSize, metadataKey, matchSources])
  let cached = responseCache.get(cacheKey)
  const fresh = cached === undefined || Date.now() - cached.at >= RESPONSE_TTL_MS
  if (fresh) {
    const scanTerms = ftsClauseWords(parsed)
    const metadataIds = [...metadata].filter(([, fields]) => metadataCouldMatch(fields, parsed)).map(([id]) => id)
    // Every OR branch must require a note or tag before we can skip the body
    // scan. For dense matches, per-ID lookups can cost more than scanning.
    const onlyMetadataFields = !spec.session && !spec.question && !spec.paragraph && !spec.file && !spec.error && !spec.summary && !spec.output
    const metadataOnly = (spec.note || spec.tag) && parsed.clauses.length > 0 && (onlyMetadataFields
      ? parsed.clauses.every(clause => clause.positives.length > 0)
      : metadataIds.length * 2 <= snapshot.indexed && parsed.clauses.every(clause =>
          clause.positives.some(term => term.field === 'note' || term.field === 'tag')))
    const candidates = snapshot.scan(scanTerms, active.includeDeleted, undefined, metadataIds, metadataOnly)
    cached = { at: Date.now(), snapshot, pending: searchCorpus(candidates, query, scope, spec, parsed, started, active, pageSize, metadata, surface, order, membership, unqualifiedFields, defaultFileSearch, matchSources) }
    responseCache.set(cacheKey, cached)
    if (responseCache.size > MAX_RESPONSE_CACHE) {
      responseCache.delete(responseCache.keys().next().value)
    }
  }
  let base
  try {
    base = await cached.pending
  } catch (error) {
    if (responseCache.get(cacheKey) === cached) responseCache.delete(cacheKey)
    throw error
  }
  const totalMatches = base.ids.length
  // A note edit can change the order without changing the index revision.
  // Share the ordered ID digest across pages of the same cached ranking.
  if (!payload.agent && totalMatches > pageSize) {
    cached.pageOrder ??= createHash('sha256').update(JSON.stringify(base.ids)).digest('base64url')
  }
  let sessions = base.sessions
  if (offset > 0 || order === 'relevance') {
    const pageIds = base.ids.slice(offset, offset + pageSize)
    const page = await searchCorpus(cached.snapshot.scan([], active.includeDeleted, pageIds), query, scope, spec, parsed, started, active, pageSize, metadata, surface, 'time', membership, unqualifiedFields, defaultFileSearch, matchSources)
    const rows = new Map(page.sessions.map(row => [row.id, row]))
    sessions = pageIds.map(id => rows.get(id)).filter(Boolean)
  }
  const value = {
    query,
    scope,
    surface, order,
    ...(fields !== null ? { fields } : {}),
    highlightWords: parsed.highlightWords,
    sessions,
    totalMatches,
    ...(!payload.agent && cached.pageOrder ? { pageOrder: cached.pageOrder } : {}),
    nextOffset: offset + pageSize < totalMatches ? offset + pageSize : null,
    offset,
    pageSize,
    revision,
    coverage: {
      ...base.coverage, indexed: snapshot.indexed,
      total: Math.max(snapshot.indexed + snapshot.unreadable - (snapshot.retained || 0), progress.total),
      ...(snapshot.retained ? { retained: snapshot.retained } : {}),
      unreadable: snapshot.unreadable, partial, progress, stages, coreReady, toolsEnabled, outputsEnabled, outputDisabled, ...(indexError ? { error: indexError } : {}),
    },
    stats: {
      ...base.stats,
      tookMs: Date.now() - started,
      cached: !fresh,
      /* Index timing travels with every reply, cached or not: that is the number to optimise. */
      buildMs,
      indexAgeMs: Date.now() - revision,
    },
  }
  /* Recorded only after the search succeeded, so a failed request never enters history. */
  if (!payload.agent) value.recent = offset === 0 ? await recent.remember(query) : await recent.read()
  value.filters = offset === 0 && !payload.agent ? await filters.write(active) : active
  return value
}

const SEARCH_QUERY = { type: 'string', minLength: 1, maxLength: 512 }
const DATE = { type: 'string', minLength: 1, maxLength: 10 }
const WORKSPACE_ID = { type: 'string', minLength: 1, maxLength: 256 }
const WORKSPACE_PATH = { anyOf: [{ type: 'string', minLength: 0, maxLength: 4096 }, { type: 'null' }] }

export function registerSearchTools(ctx, search) {
  const group = actionGroup(ctx, 'search', 'Full-text session search, Web search preferences and local index maintenance. Use workbench_project (action=list) for project IDs. Pass workspace_id to distinguish projects sharing a directory.')
  group.add('query',
    'Search titles, notes, tags and messages. Use scope note, tag, summary or output (opt-in). Surface filters affect events only. include_deleted searches retained snapshots.',
    { query: SEARCH_QUERY, scope: { type: 'string', minLength: 1, maxLength: 32 },
      surface: { type: 'string', enum: ['all', 'current', 'shadowed', 'log-only'] },
      order: { type: 'string', enum: ['time', 'relevance'] },
      since: DATE, until: DATE, last_turns: { type: 'integer', minimum: 0, maximum: 5000 },
      offset: { type: 'integer', minimum: 0 }, page_size: { type: 'integer', minimum: 1, maximum: 30 },
      include_deleted: { type: 'boolean' }, workspace_path: WORKSPACE_PATH, workspace_id: WORKSPACE_ID, revision: { type: 'integer', minimum: 1 },
    }, ['query'], async (args, _caller, signal) => {
      if (!args.offset && !args.revision) {
        await refreshIndex(search)
      }
      signal.throwIfAborted()
      return search.search({
        agent: true, query: args.query, scope: args.scope, offset: args.offset,
        pageSize: args.page_size, revision: args.revision, surface: args.surface, order: args.order,
        filters: { since: args.since, until: args.until, turns: args.last_turns ?? 0, includeDeleted: args.include_deleted, workspacePath: args.workspace_path, workspaceId: args.workspace_id },
      })
    })
  group.add('preferences', 'Read Web search history and filters. Supplied fields update defaults.',
    { since: { ...DATE, minLength: 0 }, until: { ...DATE, minLength: 0 },
      last_turns: { type: 'integer', minimum: 0, maximum: 5000 }, rolling: { type: 'boolean' },
      include_deleted: { type: 'boolean' }, workspace_path: WORKSPACE_PATH,
    }, [], (args) => {
      const update = {}
      if (args.since !== undefined) update.since = args.since
      if (args.until !== undefined) update.until = args.until
      if (args.last_turns !== undefined) update.turns = args.last_turns
      if (args.rolling !== undefined) update.rolling = args.rolling
      if (args.include_deleted !== undefined) update.includeDeleted = args.include_deleted
      if (args.workspace_path !== undefined) update.workspacePath = args.workspace_path
      return search.preferences(Object.keys(update).length ? update : undefined)
    })
  group.add('index_status', 'Read size, limit and progress without a scan.', {}, [], () => search.status())
  group.add('index_update', 'Index changes. Set background to return immediately.', {
    background: { type: 'boolean' },
  }, [], async ({ background }) => {
    if (background) return search.start()
    await search.warm()
    return search.status()
  })
  group.add('index_capacity', 'Set the database limit in bytes or null for unlimited. Keeps snapshots.', {
    max_bytes: { anyOf: [{ type: 'integer', minimum: MIN_INDEX_BYTES }, { type: 'null' }] },
  }, ['max_bytes'], ({ max_bytes }) => search.setCapacity(max_bytes))
  group.install()
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(text)
}

/** Read the bounded JSON request body. */
async function readJsonBody(req) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    const buffer = Buffer.from(chunk)
    total += buffer.length
    if (total > MAX_BODY_BYTES) throw new Error('request body too large')
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') return {}
  try {
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch (error) {
    throw new Error('request body is not valid JSON')
  }
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

// #endregion

// #region Recent queries ------------------------------------------------------

/** The directory this plugin keeps its small state files in. */
function dataDir(ctx) {
  const profile = ctx.get('profileContext')?.dir ?? process.env.DSH_PROFILE_DIR
  if (typeof profile === 'string' && profile !== '') return path.join(profile, 'plugin-data', 'conversation-search')
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'conversation-search')
}

/**
 * One lazily loaded, write-through list of recent queries.
 *
 * The file is a cache of what the reader typed: an unreadable or read-only location degrades
 * to in-memory history instead of failing a search.
 */
function createRecentStore(directory) {
  const filename = path.join(directory, RECENT_FILE)
  let loaded = null
  let loading = null
  let writing = Promise.resolve()

  async function read() {
    if (loaded !== null) return loaded
    if (loading !== null) return loading
    loading = (async () => {
      try {
        const text = await fsPromises.readFile(filename, 'utf8')
        const parsed = JSON.parse(text)
        loaded = Array.isArray(parsed)
          ? parsed.filter((item) => typeof item === 'string' && item.trim() !== '').slice(0, MAX_RECENT)
          : []
      } catch (error) {
        loaded = []
      }
      loading = null
      return loaded
    })()
    return loading
  }

  async function remember(query) {
    const trimmed = query.trim()
    if (trimmed === '') return read()
    await read()
    const next = [trimmed, ...loaded.filter((item) => item !== trimmed)].slice(0, MAX_RECENT)
    loaded = next
    const target = filename
    writing = writing.then(async () => {
      try {
        await fsPromises.mkdir(path.dirname(target), { recursive: true })
        const temporary = `${target}.${process.pid}.tmp`
        await fsPromises.writeFile(temporary, JSON.stringify(next, null, 2), 'utf8')
        await fsPromises.rename(temporary, target)
      } catch (error) {
        /* History is a convenience: a read-only home must not fail a search. */
      }
    })
    /* The response is the promise that the history is on disk, so wait for this write. */
    await writing
    return next
  }

  return { read, remember }
}

// #endregion

// #region Filters -------------------------------------------------------------

/** One local calendar date as `YYYY-MM-DD`. */
function localDate(date) {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/**
 * The default window: the last two weeks, the last thirty turns of each Session.
 *
 * `rolling` marks a window that was never customised: it follows "today" instead of freezing the
 * day it was saved, so opening the plugin tomorrow still includes tomorrow's sessions.
 */
function defaultFilters() {
  const now = new Date()
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (DEFAULT_FILTER_DAYS - 1))
  return { since: localDate(start), until: localDate(now), turns: DEFAULT_FILTER_TURNS, rolling: true, savedOn: localDate(now) }
}

function parseDay(value) {
  const parts = dateString(value).split('-').map(Number)
  if (parts.length !== 3 || parts.some((part) => !Number.isFinite(part))) return null
  const date = new Date(parts[0], parts[1] - 1, parts[2])
  return Number.isNaN(date.getTime()) ? null : date
}

function daysBetween(from, to) {
  const start = parseDay(from)
  const end = parseDay(to)
  if (start === null || end === null) return 0
  return Math.round((end.getTime() - start.getTime()) / 86_400_000)
}

function shiftDay(value, days) {
  const date = parseDay(value)
  if (date === null) return value
  return localDate(new Date(date.getFullYear(), date.getMonth(), date.getDate() + days))
}

/**
 * Move an untouched default window up to today.
 *
 * Only windows still marked `rolling` move: a range the reader picked by hand stays exactly where
 * it was put, which is what makes "last 14 days" usable without silently rewriting custom filters.
 */
function rollFilters(filters) {
  if (filters.rolling !== true) return filters
  const today = localDate(new Date())
  if (filters.savedOn === '' || filters.savedOn >= today) return { ...filters, savedOn: filters.savedOn === '' ? today : filters.savedOn }
  const delta = daysBetween(filters.savedOn, today)
  if (delta <= 0) return { ...filters, savedOn: today }
  return {
    ...filters,
    since: filters.since === '' ? '' : shiftDay(filters.since, delta),
    until: filters.until === '' ? '' : shiftDay(filters.until, delta),
    turns: filters.turns,
    rolling: true,
    savedOn: today,
  }
}

function dateString(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : ''
}

/** Zero means "no turn limit"; anything else is a positive, bounded count. */
function turnCount(value) {
  const count = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(count) || count <= 0) return 0
  return Math.min(Math.floor(count), 5000)
}

/**
 * Clamp one filter request from the client.
 *
 * Missing filters mean "use the defaults"; an explicit object means exactly what it says, so a
 * reader can clear both bounds and get the whole corpus back.
 */
function normalizeFilters(input, { fromFile = false } = {}) {
  if (input === undefined || input === null || typeof input !== 'object') return defaultFilters()
  let since = dateString(input.since)
  let until = dateString(input.until)
  if (since !== '' && until !== '' && since > until) {
    const swap = since
    since = until
    until = swap
  }
  let rolling = input.rolling === true
  let savedOn = dateString(input.savedOn)
  /* Legacy file (pre-1.2.4): a default-shaped window that ends in the past was the rolling
     default, so keep it following today instead of freezing on the day it was written. */
  if (fromFile && typeof input.rolling !== 'boolean' && savedOn === '') {
    const span = since !== '' && until !== '' ? daysBetween(since, until) + 1 : 0
    if (until !== '' && span === DEFAULT_FILTER_DAYS && until < localDate(new Date())) {
      rolling = true
      savedOn = until
    }
  }
  const workspaceId = typeof input.workspaceId === 'string' ? input.workspaceId.trim() : ''
  const workspacePath = input.workspacePath === null ? null
    : typeof input.workspacePath === 'string' && input.workspacePath.length <= 4096 ? input.workspacePath.trim() : ''
  return rollFilters({ since, until, turns: input.turns === 0 ? 0 : turnCount(input.turns), rolling, savedOn, includeDeleted: input.includeDeleted === true, ...(workspacePath !== '' ? { workspacePath } : {}), ...(workspaceId ? { workspaceId } : {}) })
}

function dayStartMs(value) {
  if (value === '') return null
  const [year, month, day] = value.split('-').map(Number)
  const date = new Date(year, month - 1, day, 0, 0, 0, 0)
  return Number.isNaN(date.getTime()) ? null : date.getTime()
}

function dayEndMs(value) {
  if (value === '') return null
  const [year, month, day] = value.split('-').map(Number)
  const date = new Date(year, month - 1, day, 23, 59, 59, 999)
  return Number.isNaN(date.getTime()) ? null : date.getTime()
}

/** Whether one Turn's time falls inside the filter's date window. */
function inWindow(time, since, until) {
  if (since === null && until === null) return true
  if (typeof time !== 'number' || time <= 0) return false
  if (since !== null && time < since) return false
  if (until !== null && time > until) return false
  return true
}

/** The saved filter window, written through so the next launch starts from it. */
function createFilterStore(directory) {
  let loaded = null
  let loading = null
  let writing = Promise.resolve()
  let lastWritten = ''

  async function read() {
    if (loaded !== null) return loaded
    if (loading !== null) return loading
    loading = (async () => {
      try {
        const text = await fsPromises.readFile(path.join(directory, FILTER_FILE), 'utf8')
        loaded = normalizeFilters(JSON.parse(text), { fromFile: true })
      } catch (error) {
        loaded = defaultFilters()
      }
      loading = null
      return loaded
    })()
    return loading
  }

  async function write(input) {
    const next = normalizeFilters(input)
    const key = JSON.stringify(next)
    loaded = next
    if (key === lastWritten) return next
    lastWritten = key
    const target = path.join(directory, FILTER_FILE)
    writing = writing.then(async () => {
      try {
        await fsPromises.mkdir(path.dirname(target), { recursive: true })
        const temporary = `${target}.${process.pid}.tmp`
        await fsPromises.writeFile(temporary, JSON.stringify(next, null, 2), 'utf8')
        await fsPromises.rename(temporary, target)
      } catch (error) {
        /* Filters are a preference: a read-only home must not fail a search. */
      }
    })
    await writing
    return next
  }

  return { read, write }
}

// #endregion

// #region Corpus index --------------------------------------------------------

function createIndex(ctx, directory, deletedSessionIds) {
  async function readLog(header, liveEvents) {
    if (liveEvents !== undefined) {
      const session = ctx.get('sessions')?.get?.(header.id)
      return { events: liveEvents, inheritedEventCount: session?.inheritedEventCount }
    }
    return ctx.get('sessionQuery').readSession(header.id)
  }

  function ownedEvents(header, log) {
    if (header.origin !== 'side') return log.events
    const boundary = log.inheritedEventCount
    return Number.isSafeInteger(boundary) && boundary >= 0 && boundary <= log.events.length
      ? log.events.slice(boundary) : []
  }

  function markSideUsage(entry, header, log) {
    if (header.origin !== 'side') {
      const ranges = eventVersions(log.events)
      if (ranges.length) entry.inactive = ranges
      return entry
    }
    const boundary = log.inheritedEventCount
    if (Number.isSafeInteger(boundary)) entry.sourceCut = sideOriginCut(log.events, boundary)
    entry.sideUsed = Number.isSafeInteger(boundary) && boundary >= 0 && boundary <= log.events.length
      && hasSideUsage(log.events, boundary)
    return entry
  }

  return createDiskIndex({
    // Previous payloads lack ownership for inactive edit segments.
    contentVersion: 5,
    filename: path.join(directory, 'sessions-v1.sqlite'),
    async catalog() {
      const persistence = ctx.get('sessionPersistence')
      const query = ctx.get('sessionQuery')
      const stored = persistence?.list ? await persistence.list() : await query.listSessions()
      const deleted = new Set(await deletedSessionIds?.() ?? [])
      const records = new Map()
      for (const record of stored) {
        if (!record.header?.id) continue
        records.set(record.header.id, { ...record, deleted: deleted.has(record.header.id) })
      }
      for (const session of ctx.get('sessions')?.list?.() ?? []) {
        if (!records.has(session.id) && session.header && !deleted.has(session.id)) {
          records.set(session.id, { header: session.header })
        }
      }
      return [...records.values()]
    },
    readLive(id) {
      return ctx.get('sessions')?.get?.(id)?.snapshotEvents?.()
    },
    async read(record, events) {
      const { header } = record
      const log = await readLog(header, events)
      return markSideUsage(parseSession(header.id, header, ownedEvents(header, log)), header, log)
    },
    async readStage(record, events, stage, baseEntry, cachedExtras, options) {
      const query = ctx.get('sessionQuery')
      const { header } = record
      if (stage === 'extras' && baseEntry && cachedExtras) {
        return { entry: mergeExtrasIntoEntry(baseEntry, cachedExtras) }
      }
      const log = await readLog(header, events)
      const own = ownedEvents(header, log)
      if (stage === 'core') {
        const result = parseSessionCoreAndExtras(header.id, header, own, await surfaceMap(query, header.id, log.events))
        markSideUsage(result.entry, header, log)
        return result
      }
      if (stage === 'extras') {
        const { entry, extras } = parseSessionCoreAndExtras(header.id, header, own, await surfaceMap(query, header.id, log.events))
        return { entry: mergeExtrasIntoEntry(baseEntry ?? entry, extras) }
      }
      if (stage === 'tools') {
        const surfaces = await surfaceMap(query, header.id, log.events)
        const toolRows = parseSessionTools(own, surfaces, options, header.origin)
        if (baseEntry) {
          return { entry: mergeToolsIntoEntry(baseEntry, toolRows) }
        }
        const core = parseSessionCoreAndExtras(header.id, header, own, surfaces)
        return { entry: mergeToolsIntoEntry(mergeExtrasIntoEntry(core.entry, core.extras), toolRows) }
      }
      return { entry: markSideUsage(parseSession(header.id, header, own), header, log) }
    },
    reportError(id, error) {
      ctx.logger?.warn?.('conversation-search: session ' + id + ': ' + messageOf(error))
    },
  })
}

// Project the exact snapshot being indexed. Some plugin layouts expose the
// service but do not make the host's package resolvable from the bundle.
let projection
async function surfaceMap(query, id, log) {
  if (typeof query?.listEvents !== 'function') return new Map()
  projection ??= import('@deepseek-ai/dsh-session-query').then(mod => mod.buildSessionEventRecords, error => {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error
    return undefined
  })
  const project = await projection
  const records = project ? project(id, log) : await query.listEvents(id)
  return new Map(records.map(({ seq, surface }) => [seq, surface]))
}

/**
 * Stage 1+2 single-pass parser:
 * - `entry` contains Stage 1 core data only: title, user input text, assistant output text.
 * - `extras` contains lightweight Stage 2 data: input attachments + error events.
 * Tool calls are deliberately skipped here (handled only in opt-in Stage 3).
 */
function parseSessionCoreAndExtras(id, header, events, surfaces = new Map()) {
  let title = ''
  let chars = 0
  const questions = []
  const byTurn = new Map()
  const hasTurnBoundary = events.some(
    (event) => event !== null && typeof event === 'object' && event.type === 'turn/start',
  )
  let currentTurn = null
  let current = null
  let ordinal = 0
  const inputAttachments = []
  const errorRows = []
  const checkpoints = new Set(events.filter(e => e?.type === 'user/message' && e.data?.source?.kind === 'compact-checkpoint')
    .map(e => e.data.source.compactionId).filter(Boolean))

  const questionFor = (turn) => {
    const known = byTurn.get(turn)
    if (known !== undefined) return known
    const question = { turn, seq: 0, time: 0, parts: [], paragraphs: [] }
    byTurn.set(turn, question)
    questions.push(question)
    return question
  }

  const stamp = (question, event) => {
    if (question.seq === 0 && typeof event.seq === 'number') question.seq = event.seq
    if (question.time === 0 && typeof event.time === 'number') question.time = event.time
  }

  for (const event of events) {
    if (event === null || typeof event !== 'object') continue
    const type = event.type

    if (type === 'session/title') {
      const value = event.data !== null && typeof event.data === 'object' ? event.data.title : undefined
      if (typeof value === 'string' && value !== '') title = value
      continue
    }

    if (type === 'turn/start') {
      const data = event.data !== null && typeof event.data === 'object' ? event.data : undefined
      const turn = data !== undefined && typeof data.turn === 'number' ? data.turn : null
      if (turn !== null) {
        currentTurn = turn
        current = questionFor(turn)
        stamp(current, event)
      }
      continue
    }

    const surface = surfaces.get(event.seq)
    const checkpoint = type === 'user/message' && event.data?.source?.kind === 'compact-checkpoint'
    if (checkpoint || (type === 'compaction/summary' && !checkpoints.has(event.data?.compactionId))) {
      const value = checkpoint ? event.data.content : event.data?.summary
      const text = typeof value === 'string' ? value.trim() : textOfBlocks(Array.isArray(value) ? value : [])
      if (!text) continue
      const target = current ?? questionFor(++ordinal)
      stamp(target, event)
      target.paragraphs.push({ seq: event.seq, surface, kind: 'summary', text, files: [] })
      chars += text.length
      continue
    }

    if (type === 'user/message') {
      const part = readQuestion(event, header.origin)
      if (part === null) continue
      let question
      if (hasTurnBoundary && currentTurn !== null) {
        question = questionFor(currentTurn)
      } else {
        ordinal += 1
        question = questionFor(ordinal)
      }
      stamp(question, event)
      if (part.files.length > 0) {
        inputAttachments.push({ surface, turn: question.turn, seq: part.seq, time: part.time, files: part.files })
      }
      if (part.text !== '') {
        chars += part.text.length
        question.parts.push({ surface, seq: part.seq, time: part.time, text: part.text, files: [], paragraphs: [] })
      }
      current = question
      continue
    }

    if (type === 'assistant/message') {
      const data = event.data !== null && typeof event.data === 'object' ? event.data : undefined
      const message = data !== undefined ? data.message : undefined
      const content = message !== null && typeof message === 'object' ? message.content : undefined
      if (!Array.isArray(content)) continue
      const turn = data !== undefined && typeof data.turn === 'number' ? data.turn : null
      if (hasTurnBoundary && turn !== null) {
        currentTurn = turn
        current = questionFor(turn)
      }
      if (current === null) {
        ordinal += 1
        current = questionFor(hasTurnBoundary && turn !== null ? turn : ordinal)
      }
      stamp(current, event)
      const text = textOfBlocks(content)
      if (text === '') continue
      const seq = typeof event.seq === 'number' ? event.seq : current.seq
      const paragraphs = splitParagraphs(text)
      for (let position = 0; position < paragraphs.length; position += 1) {
        current.paragraphs.push({ seq, surface, kind: 'text', text: paragraphs[position], files: [] })
        chars += paragraphs[position].length
      }
      continue
    }

    if (
      type === 'turn/end'
      || type === 'turn/error'
      || type === 'session/error'
      || type === 'agent/error'
      || type === 'error'
      || type === 'tool/result'
    ) {
      const data = event.data !== null && typeof event.data === 'object' ? event.data : undefined
      const errText = extractEventErrorText(type, data)
      if (errText === '') continue
      const turn = data !== undefined && typeof data.turn === 'number' ? data.turn : null
      let targetTurn
      if (hasTurnBoundary && turn !== null) {
        currentTurn = turn
        current = questionFor(turn)
        targetTurn = turn
      } else if (current !== null) {
        targetTurn = current.turn
      } else {
        ordinal += 1
        current = questionFor(ordinal)
        targetTurn = current.turn
      }
      stamp(current, event)
      const seq = typeof event.seq === 'number' ? event.seq : current.seq
      const time = typeof event.time === 'number' ? event.time : current.time
      errorRows.push({ surface, turn: targetTurn, seq, time, text: errText })
      continue
    }
  }

  const kept = questions.filter((question) => question.parts.length > 0 || question.paragraphs.length > 0)
  // Keep the host turn for landing. Display the same local numbering as
  // the tree, including automatic continuations grouped with their input.
  if (hasTurnBoundary && header.origin !== 'side' && events.some(event =>
    event?.type === 'hook/invoked' && event.data?.source === 'dswb.msg-edit')) {
    const numbers = editTurnNumbers(events)
    for (const q of kept) if (numbers?.[q.turn]) q.logicalTurn = numbers[q.turn]
  } else if (hasTurnBoundary && header.origin === 'side') {
    const turns = extractSessionTurns(events)
    let index = 0
    for (const q of kept) {
      while (index < turns.length && turns[index].endSeq < q.seq) index++
      const turn = turns[index]
      if (turn && q.seq >= turn.startSeq) q.logicalTurn = turn.turn
    }
  }
  let displayTitle = title
  if (displayTitle === '') {
    for (const question of kept) {
      const first = question.parts.find((part) => part.text !== '')
      if (first !== undefined) {
        displayTitle = previewTitle(first.text)
        break
      }
    }
  }

  return {
    entry: {
      id,
      ...(header?.origin === 'side' ? { origin: 'side', parentSession: header.parentSession } : {}),
      cwd: header !== null && header !== undefined && typeof header.cwd === 'string' ? header.cwd : '',
      createdAt: header !== null && header !== undefined && typeof header.createdAt === 'number' ? header.createdAt : 0,
      title,
      displayTitle,
      limited: false,
      chars,
      questions: kept,
    },
    extras: { inputAttachments, errorRows },
  }
}

function ensureQuestionInEntry(entry, byTurn, turn, seq, time) {
  let q = byTurn.get(turn)
  if (q !== undefined) return q
  q = { turn, seq: seq || 0, time: time || 0, parts: [], paragraphs: [] }
  byTurn.set(turn, q)
  entry.questions.push(q)
  return q
}

function mergeExtrasIntoEntry(baseEntry, extras) {
  if (!extras || (extras.inputAttachments.length === 0 && extras.errorRows.length === 0)) {
    return baseEntry
  }
  const questions = baseEntry.questions.map((q) => ({
    ...q,
    parts: q.parts.map((p) => ({ ...p, files: Array.isArray(p.files) ? p.files.slice() : [] })),
    paragraphs: q.paragraphs.slice(),
  }))
  const entry = { ...baseEntry, questions }
  const byTurn = new Map(questions.map((q) => [q.turn, q]))
  let added = false

  for (const att of extras.inputAttachments) {
    const q = ensureQuestionInEntry(entry, byTurn, att.turn, att.seq, att.time)
    let part = q.parts.find((p) => p.seq === att.seq)
    if (!part) {
      part = { surface: att.surface, seq: att.seq, time: att.time, text: '', files: [], paragraphs: [] }
      q.parts.push(part)
      added = true
    }
    for (const name of att.files) {
      if (!part.files.includes(name)) {
        part.files.push(name)
        added = true
      }
    }
  }

  for (const err of extras.errorRows) {
    const q = ensureQuestionInEntry(entry, byTurn, err.turn, err.seq, err.time)
    const exists = q.paragraphs.some((p) => p.kind === 'error' && p.seq === err.seq && p.text === err.text)
    if (!exists) {
      q.paragraphs.push({ surface: err.surface, seq: err.seq, kind: 'error', text: err.text, files: [] })
      entry.chars = (entry.chars || 0) + err.text.length
      added = true
    }
  }

  if (added) {
    entry.questions.sort((a, b) => a.turn - b.turn)
  }
  return entry
}

function parseSessionTools(events, surfaces = new Map(), { includeTools = true, includeOutputs = false } = {}, origin) {
  const rows = []
  const hasTurnBoundary = events.some(
    (event) => event !== null && typeof event === 'object' && event.type === 'turn/start',
  )
  let currentTurn = null
  let ordinal = 0
  let currentSeq = 0
  let currentTime = 0
  const seenCallIds = new Set()

  for (const event of events) {
    if (event === null || typeof event !== 'object') continue
    const type = event.type
    if (type === 'turn/start') {
      const turn = event.data && typeof event.data === 'object' && typeof event.data.turn === 'number' ? event.data.turn : null
      if (turn !== null) {
        currentTurn = turn
        currentSeq = typeof event.seq === 'number' ? event.seq : 0
        currentTime = typeof event.time === 'number' ? event.time : 0
      }
      continue
    }
    if (type === 'user/message') {
      if (readQuestion(event, origin) === null) continue
      if (!hasTurnBoundary || currentTurn === null) ordinal += 1
      if (typeof event.seq === 'number') currentSeq = event.seq
      if (typeof event.time === 'number') currentTime = event.time
      continue
    }
    const surface = surfaces.get(event.seq)
    if (type === 'tool/result' && includeOutputs) {
      const text = toolResultText(event.data)
      if (text) rows.push({
        turn: event.data?.turn ?? currentTurn ?? (ordinal || 1), seq: event.seq, time: event.time,
        surface, kind: 'output', text,
      })
      continue
    }
    if (type === 'assistant/message') {
      const data = event.data !== null && typeof event.data === 'object' ? event.data : undefined
      const message = data !== undefined ? data.message : undefined
      const content = message !== null && typeof message === 'object' ? message.content : undefined
      if (!Array.isArray(content)) continue
      const turn = data !== undefined && typeof data.turn === 'number' ? data.turn : null
      if (hasTurnBoundary && turn !== null) currentTurn = turn
      if (!includeTools) continue
      if ((!hasTurnBoundary || currentTurn === null) && ordinal === 0) ordinal = 1
      const targetTurn = hasTurnBoundary && currentTurn !== null ? currentTurn : ordinal
      const text = textOfBlocks(content)
      const { files, filePaths, edited, callIds } = outputFileRecordsOf(content, seenCallIds)
      for (const cid of callIds) seenCallIds.add(cid)
      if (files.length > 0 && (edited || !files.every((name) => text.includes(name)))) {
        rows.push({
          surface, turn: targetTurn,
          seq: typeof event.seq === 'number' ? event.seq : currentSeq,
          time: typeof event.time === 'number' ? event.time : currentTime,
          files,
          filePaths,
          edited,
        })
      }
      continue
    }
    if (includeTools && type === 'tool/call') {
      const data = event.data !== null && typeof event.data === 'object' ? event.data : undefined
      if (data === undefined) continue
      const callId = typeof data.callId === 'string' ? data.callId : (typeof data.id === 'string' ? data.id : '')
      if (callId !== '' && seenCallIds.has(callId)) continue
      const { files, filePaths, edited } = fileRecordsOfToolCall(data.name, data.arguments)
      if (files.length === 0) continue
      if (callId !== '') seenCallIds.add(callId)
      const turn = typeof data.turn === 'number' ? data.turn : null
      if (hasTurnBoundary && turn !== null) currentTurn = turn
      if ((!hasTurnBoundary || currentTurn === null) && ordinal === 0) ordinal = 1
      const targetTurn = hasTurnBoundary && currentTurn !== null ? currentTurn : ordinal
      rows.push({
        surface, turn: targetTurn,
        seq: typeof event.seq === 'number' ? event.seq : currentSeq,
        time: typeof event.time === 'number' ? event.time : currentTime,
        files,
        filePaths,
        edited,
      })
    }
  }
  return rows
}

function mergeToolsIntoEntry(baseEntry, toolRows) {
  if (!Array.isArray(toolRows) || toolRows.length === 0) return baseEntry
  const questions = baseEntry.questions.map((q) => ({ ...q, paragraphs: q.paragraphs.slice() }))
  const entry = { ...baseEntry, questions }
  const byTurn = new Map(questions.map((q) => [q.turn, q]))
  let added = false

  for (const row of toolRows) {
    const q = ensureQuestionInEntry(entry, byTurn, row.turn, row.seq, row.time)
    if (row.kind === 'output') {
      if (!q.paragraphs.some(p => p.kind === 'output' && p.seq === row.seq)) {
        q.paragraphs.push({ seq: row.seq, surface: row.surface, kind: 'output', text: row.text, files: [] })
        entry.chars += row.text.length
        added = true
      }
      continue
    }
    const filesKey = row.files.join('\0')
    const exists = q.paragraphs.some(
      (p) => p.kind === 'file' && p.seq === row.seq && Array.isArray(p.files) && p.files.join('\0') === filesKey,
    )
    if (!exists) {
      q.paragraphs.push({
        seq: row.seq,
        surface: row.surface,
        kind: 'file',
        text: '',
        files: row.files,
        ...(row.filePaths.length > 0 ? { filePaths: row.filePaths } : {}),
        ...(row.edited ? { edited: true } : {}),
      })
      entry.chars = (entry.chars || 0) + row.files.join(' ').length
      added = true
    }
  }
  if (added) {
    entry.questions.sort((a, b) => a.turn - b.turn)
  }
  return entry
}

/**
 * Fold one Session log into the tree the page renders (all stages combined).
 */
function parseSession(id, header, events) {
  const { entry, extras } = parseSessionCoreAndExtras(id, header, events)
  const withExtras = mergeExtrasIntoEntry(entry, extras)
  const toolRows = parseSessionTools(events, undefined, undefined, header.origin)
  return mergeToolsIntoEntry(withExtras, toolRows)
}

/** One human question, or null for injected context and non-text inputs. */
function readQuestion(event, origin) {
  const data = event.data !== null && typeof event.data === 'object' ? event.data : undefined
  if (data === undefined) return null
  const source = data.source
  if (source !== null && source !== undefined && typeof source === 'object' && typeof source.kind === 'string') {
    if (source.kind !== 'user' && source.kind !== 'steering' && !(origin === 'side' && source.kind === 'agent-message')) return null
  }
  if (!Array.isArray(data.content)) return null
  const text = textOfBlocks(data.content)
  const files = inputFilesOf(data.content)
  if (text === '' && files.length === 0) return null
  return {
    seq: typeof event.seq === 'number' ? event.seq : 0,
    time: typeof event.time === 'number' ? event.time : 0,
    text,
    files,
    paragraphs: [],
  }
}

/** Join the text blocks of one message, blank-line separated so each block is a paragraph. */
function textOfBlocks(content) {
  let out = ''
  for (const block of content) {
    if (block === null || typeof block !== 'object' || block.type !== 'text') continue
    if (typeof block.text !== 'string') continue
    const text = block.text.trim()
    if (text === '') continue
    out = out === '' ? text : `${out}\n\n${text}`
  }
  return out
}

/** Paragraphs of one message: blank lines separate, runs of whitespace collapse. */
function splitParagraphs(text) {
  const out = []
  for (const part of text.split(/\n\s*\n/)) {
    const normalized = part.replace(/\s+/g, ' ').trim()
    if (normalized !== '') out.push(normalized)
  }
  return out
}

/** Flatten a question into a one-line display title. */
function previewTitle(text) {
  const normalized = String(text).replace(/\s+/g, ' ').trim()
  return normalized.length <= 40 ? normalized : `${normalized.slice(0, 39).trimEnd()}…`
}

/** Attachment titles a question carried. */
function inputFilesOf(content) {
  const out = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' || block.type === 'reasoning') continue
    const name = nameOf(block)
    if (name !== undefined) pushUnique(out, name, 4)
  }
  return out
}

/** File names and relative/full paths a single tool call touched. */
function fileRecordsOfToolCall(toolName, rawArgs) {
  const files = []
  const filePaths = []
  const args = parseArguments(rawArgs)
  if (args === undefined) return { files, filePaths, edited: false }
  const patchPaths = rawPatchPaths(args)
  const rawPaths = [...rawPathsIn(args), ...patchPaths]
  for (const rawPath of rawPaths) {
    const clean = normalizeDisplayPath(rawPath)
    const base = basename(clean)
    if (base !== '') pushUnique(files, base, MAX_FILES)
    if (clean !== '' && clean !== base) pushUnique(filePaths, clean, MAX_FILES)
  }
  const isAcpEdit = toolName === 'acp_bridge_display' && (
    ['edit', 'write', 'delete', 'move'].includes(String(args.kind || '').toLowerCase())
    || (typeof args.description === 'string' && EDIT_TOOL_RE.test(args.description))
  )
  const edited = files.length > 0 && (
    (typeof toolName === 'string' && EDIT_TOOL_RE.test(toolName))
    || isAcpEdit
    || patchPaths.length > 0
  )
  return { files, filePaths, edited }
}

/** File names and paths a reply's Tools named: writes, patches, reads and presentations alike. */
function outputFileRecordsOf(content, seenCallIds) {
  const files = []
  const filePaths = []
  const callIds = []
  let edited = false
  for (const block of content) {
    if (block === null || typeof block !== 'object' || block.type !== 'tool-call') continue
    const cid = typeof block.id === 'string' ? block.id : (typeof block.callId === 'string' ? block.callId : '')
    if (cid !== '' && seenCallIds && seenCallIds.has(cid)) continue
    const rec = fileRecordsOfToolCall(block.name || block.toolName, block.arguments)
    for (const f of rec.files) pushUnique(files, f, MAX_FILES)
    for (const p of rec.filePaths) pushUnique(filePaths, p, MAX_FILES)
    if (rec.edited) edited = true
    if (cid !== '' && rec.files.length > 0) callIds.push(cid)
  }
  return { files, filePaths, edited, callIds }
}

function normalizeDisplayPath(value) {
  const text = String(value ?? '').trim().replace(/\\/g, '/')
  if (text === '' || text.length > 160 || /[\r\n]/.test(text)) return ''
  return text
}

/** Extract a concise error message from turn/end, error, or failed tool/result events. */
function formatErrorPayload(err) {
  if (typeof err === 'string') return err.trim()
  if (err === null || typeof err !== 'object') return ''
  const parts = []
  if (typeof err.code === 'string' && err.code.trim()) parts.push(err.code.trim())
  if (typeof err.message === 'string' && err.message.trim()) parts.push(err.message.trim())
  else if (typeof err.reason === 'string' && err.reason.trim()) parts.push(err.reason.trim())
  else if (typeof err.detail === 'string' && err.detail.trim()) parts.push(err.detail.trim())
  return parts.join(': ')
}

function toolResultText(data) {
  const blocks = data?.message?.content
  if (!Array.isArray(blocks)) return ''
  return textOfBlocks(blocks.flatMap(block =>
    block?.type === 'tool-result' && Array.isArray(block.content) ? block.content : [block]))
}

function extractEventErrorText(type, data) {
  if (data === undefined || data === null || typeof data !== 'object') return ''
  let raw = ''
  if (type === 'tool/result') {
    if (data.isError !== true && data.message?.isError !== true && data.error == null) return ''
    raw = [...new Set([formatErrorPayload(data.error), toolResultText(data)].filter(Boolean))].join(' ')
  } else if (type === 'turn/end') {
    raw = formatErrorPayload(data.reason?.kind === 'error' ? data.reason.error : null) || formatErrorPayload(data.error)
    if (raw === '' && typeof data.errorMessage === 'string') raw = data.errorMessage.trim()
    const failed = data.failed === true
      || data.status === 'error'
      || data.status === 'failed'
      || data.outcome === 'error'
      || data.outcome === 'failed'
      || data.stopReason === 'error'
    if (raw === '' && failed) {
      if (typeof data.reason === 'string' && data.reason.trim()) raw = data.reason.trim()
      else if (typeof data.message === 'string' && data.message.trim()) raw = data.message.trim()
    }
  } else {
    raw = formatErrorPayload(data.error)
    if (raw === '' && typeof data.message === 'string') raw = data.message.trim()
    if (raw === '' && typeof data.reason === 'string') raw = data.reason.trim()
  }
  const normalized = raw.replace(/\s+/g, ' ').trim()
  if (normalized === '') return ''
  return normalized.length <= MAX_ERROR_CHARS ? normalized : `${normalized.slice(0, MAX_ERROR_CHARS - 1).trimEnd()}…`
}

/** Parse a Tool call's raw arguments; a non-object or malformed value names nothing. */
function parseArguments(raw) {
  if (raw !== null && typeof raw === 'object') return raw
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  try {
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined
  } catch (error) {
    return undefined
  }
}

/** Every plausible file path one arguments object carries. */
function rawPathsIn(args) {
  const out = []
  for (const key of PATH_KEYS) {
    const value = args[key]
    if (typeof value === 'string' && value !== '') out.push(value)
  }
  for (const key of ['files', 'paths']) {
    const value = args[key]
    if (!Array.isArray(value)) continue
    for (const item of value) {
      if (typeof item === 'string') out.push(item)
      else if (item !== null && typeof item === 'object') {
        for (const pathKey of PATH_KEYS) {
          if (typeof item[pathKey] === 'string' && item[pathKey] !== '') out.push(item[pathKey])
        }
      }
    }
  }
  return out.filter(looksLikePath)
}

/** Whether one Tool argument really names a file rather than a label or a command. */
function looksLikePath(value) {
  const text = String(value).trim()
  if (text === '' || text.length > 160) return false
  if (/[\r\n]/.test(text)) return false
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return false
  if (/\s/.test(text)) return false
  return text.includes('/') || text.includes('\\') || /\.[A-Za-z0-9]{1,8}$/.test(text)
}

/** Paths an `apply_patch` body adds, updates, or deletes. */
function rawPatchPaths(args) {
  const out = []
  for (const key of ['patch', 'input', 'diff', 'text']) {
    const value = args[key]
    if (typeof value !== 'string' || !value.includes('*** ')) continue
    for (const line of value.split('\n')) {
      const match = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/.exec(line.trim())
      if (match !== null) out.push(match[1].trim())
    }
  }
  return out.filter(looksLikePath)
}

function basename(value) {
  const text = String(value).replace(/\\/g, '/')
  const name = text.slice(text.lastIndexOf('/') + 1).trim()
  if (name === '' || name.length > 120 || /[\r\n]/.test(name)) return ''
  return name
}

/** The display name a content block or its attachment carries. */
function nameOf(block) {
  for (const key of NAME_KEYS) {
    const value = block[key]
    if (typeof value === 'string' && value.trim() !== '') return basename(value) || value.trim()
  }
  const attachment = block.attachment
  if (attachment !== null && typeof attachment === 'object') {
    for (const key of NAME_KEYS) {
      const value = attachment[key]
      if (typeof value === 'string' && value.trim() !== '') return basename(value) || value.trim()
    }
  }
  return undefined
}

function pushUnique(list, value, cap) {
  if (list.length >= cap || list.includes(value)) return
  list.push(value)
}

// #endregion

// #region Matching ------------------------------------------------------------

function normalizeWords(query) {
  return String(query)
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word !== '')
    .slice(0, 6)
}

function containsAll(text, words) {
  if (text === '') return false
  const lower = text.toLowerCase()
  for (const word of words) {
    if (lower.indexOf(word) < 0) return false
  }
  return true
}

async function searchMetadata(readMetadata, spec, parsed) {
  const matches = new Map()
  if (!readMetadata || (!spec.note && !spec.tag) || !parsed || parsed.clauses.length === 0) return matches
  const { notes, tags, assignments } = await readMetadata()
  if (spec.note) {
    for (const [id, note] of Object.entries(notes ?? {})) {
      if (typeof note === 'string' && note) matches.set(id, { note })
    }
  }
  if (spec.tag) {
    const names = new Map((tags ?? []).map(tag => [tag.id, tag.name]))
    for (const [id, ids] of Object.entries(assignments ?? {})) {
      const tag = ids.map(tag => names.get(tag)).filter(Boolean)
      if (tag.length) matches.set(id, { ...matches.get(id), tag })
    }
  }
  return matches
}

// Metadata is outside the body index. Include any possible positive hit so a
// branch combining a note or tag with a body field cannot disappear.
function metadataCouldMatch(fields, parsed) {
  return parsed.clauses.some(clause => clause.positives.some(term =>
    Object.entries(fields).some(([field, value]) => (term.field === null || term.field === field) &&
      (Array.isArray(value) ? value : [value]).some(text => text.toLowerCase().includes(term.text)))))
}

/** The file names (or full paths) that satisfy the parsed query. */
function matchesFiles(files, parsed, filePaths = [], options = {}) {
  const out = []
  if (Array.isArray(files)) {
    for (const name of files) {
      if (matchesTextForField(name, parsed, 'file', options)) pushUnique(out, name, MAX_FILES)
    }
  }
  if (Array.isArray(filePaths)) {
    for (const fullPath of filePaths) {
      if (matchesTextForField(fullPath, parsed, 'file', options)) {
        const base = basename(fullPath) || fullPath
        pushUnique(out, base, MAX_FILES)
      }
    }
  }
  return out
}

function matchesWorkspaceTerms(cwd, parsed) {
  const lower = String(cwd ?? '').toLowerCase()
  for (const term of parsed.workspaceTerms) {
    if (!lower.includes(term)) return false
  }
  for (const term of parsed.negWorkspaceTerms) {
    if (lower.includes(term)) return false
  }
  return true
}

function countHits(text, words) {
  const lower = text.toLowerCase()
  let total = 0
  for (const word of words) {
    let from = 0
    while (total < 60) {
      const at = lower.indexOf(word, from)
      if (at < 0) break
      total += 1
      from = at + word.length
    }
  }
  return total
}

function fileMatchWords(files, paths, clauses, unqualifiedFields) {
  return files.map(name => {
    const hits = new Set(fieldMatchWords('file', name, clauses, unqualifiedFields))
    for (const path of paths ?? []) {
      if (basename(path) !== name) continue
      for (const word of fieldMatchWords('file', path, clauses, unqualifiedFields)) hits.add(word)
    }
    return [...hits]
  })
}

function sessionMatchSources(title, note, tags, clauses, unqualifiedFields) {
  const wordsFor = (field, text) => fieldMatchWords(field, text, clauses, unqualifiedFields)
  const fieldWords = { title: wordsFor('title', title) }
  const result = { matched: fieldWords.title.length > 0, fieldWords }
  const noteWords = wordsFor('note', note)
  if (noteWords.length) {
    fieldWords.note = noteWords
    result.noteMatch = snippetOf(note, noteWords, SNIPPET_CHARS, 12)
  }
  const tagWords = new Set()
  for (const tag of tags ?? []) {
    const words = wordsFor('tag', tag)
    if (!words.length) continue
    for (const word of words) tagWords.add(word)
    result.tagMatches ??= []
    result.tagMatches.push(tag)
  }
  if (tagWords.size) fieldWords.tag = [...tagWords]
  return result
}

/** A window of `text` around its earliest keyword. */
function snippetOf(text, words, budget, lead = Math.floor(budget / 4)) {
  const anchor = Math.max(0, firstHitOffset(text, words))
  // Offsets are UTF-16 units. Keep both slice boundaries between characters.
  let start = Math.max(0, anchor - lead)
  if (text.codePointAt(start - 1) > 0xffff) start--
  let end = Math.min(text.length, start + budget)
  if (text.codePointAt(end - 1) > 0xffff) end--
  const sliced = text.slice(start, end)
  return `${start > 0 ? '…' : ''}${sliced}${end < text.length ? '…' : ''}`
}

function emptyResult(query, scope, started) {
  return {
    query,
    scope,
    sessions: [],
    stats: {
      sessions: 0,
      questions: 0,
      paragraphs: 0,
      indexed: 0,
      truncated: false,
      matchMs: 0,
      tookMs: Date.now() - started,
    },
  }
}

/**
 * Match the corpus and shape the three-layer response.
 *
 * Every returned Session keeps only the questions and paragraphs that matched (plus the
 * containers needed to place them), each flagged with which layer actually hit the keywords.
 */
async function searchCorpus(corpus, query, scope, spec, originalParsed, started, filters, pageSize, metadata, surface, order, membership, unqualifiedFields, defaultFileSearch, matchSources) {
  const matchStarted = Date.now()
  const effSince = originalParsed.since !== '' ? originalParsed.since : filters.since
  const effUntil = originalParsed.until !== '' ? originalParsed.until : filters.until
  const sinceMs = dayStartMs(effSince)
  const untilMs = dayEndMs(effUntil)
  const turnLimit = filters.turns > 0 ? filters.turns : 0
  const workspace = normalizeWorkspacePath(filters.workspacePath)
  const scores = new Map()
  const contentPage = []
  const titlePage = []
  const contentIds = []
  const titleIds = []
  let questionCount = 0
  let paragraphCount = 0
  let indexed = 0
  let unreadable = 0
  let limited = 0
  let truncated = false
  const hasTurnScope = Boolean(spec.question || spec.paragraph || spec.file || spec.error || spec.summary || spec.output)
  const filterOnlyQuery = originalParsed.clauses.length === 0 && !originalParsed.empty

  if (!originalParsed.empty) {
    for await (const entry of corpus) {
      if (!entry) { unreadable++; continue }
      // Older retained snapshots have no verified usage marker. Hide them until
      // rebuilt, including during a partial or capacity-limited update.
      if (entry.origin === 'side' && entry.sideUsed !== true) continue
      const sourceEdits = editsAt(entry.sourceInactive, entry.sourceCut - 1)
      if (sourceEdits && !filters.includeInactive) continue
      const accepts = row => (surface === 'all' || row.surface === surface) &&
        (filters.includeInactive || !editsAt(entry.inactive, row.seq))
      const project = membership?.(entry)
      if (filters.workspaceId && project?.id !== filters.workspaceId) continue
      const directory = project?.path ?? entry.cwd
      if ((workspace || filters.workspacePath === null) && normalizeWorkspacePath(directory) !== workspace) continue
      if (!matchesWorkspaceTerms(directory, originalParsed)) continue
      if (originalParsed.side !== null && (entry.origin === 'side') !== originalParsed.side) continue
      indexed++
      if (entry.limited) limited++
      /* Only the last N Turns of each Session are candidates; the date window narrows further.
         The window is computed from Turn NUMBERS, exactly like the panel's maxTurn - N + 1, so a
         Turn gap (an aborted Turn yields no row) cannot shift the two windows apart. */
      const searchable = entry.inactive && !filters.includeInactive
        ? entry.questions.filter(q => q.parts.some(accepts) || q.paragraphs.some(accepts)) : entry.questions
      const lastTurn = searchable.at(-1)?.turn ?? -1
      const minTurn = turnLimit > 0 && lastTurn >= 0 ? lastTurn - turnLimit + 1 : Number.NEGATIVE_INFINITY
      const eligibleQuestions = searchable.filter(q => q.turn >= minTurn && inWindow(q.time, sinceMs, untilMs))
      const values = { ...metadata.get(entry.id) }
      const inputFiles = []
      if (spec.session) values.title = entry.title
      const add = (field, ...texts) => {
        if (!values[field]) values[field] = []
        values[field].push(...texts.filter(text => typeof text === 'string' && text !== ''))
      }
      for (const question of eligibleQuestions) {
        for (const part of question.parts.filter(accepts)) {
          if (spec.question) add('question', part.text)
          if (spec.question || spec.file) add('file', ...part.files)
          inputFiles.push(...part.files)
        }
        for (const row of question.paragraphs.filter(accepts)) {
          if (row.kind === 'file') {
            if (spec.file) add('file', ...row.files, ...(row.filePaths ?? []))
          } else {
            const field = row.kind === 'text' ? 'paragraph' : row.kind
            if (spec[field]) add(field, row.text)
          }
        }
      }
      const unqualifiedValues = defaultFileSearch ? undefined : { file: inputFiles }
      const clauses = matchingSearchClauses(values, originalParsed, { unqualifiedFields, unqualifiedValues })
      if (!filterOnlyQuery && clauses.length === 0) continue
      const words = [...new Set(clauses.flatMap(c => c.positives.map(t => t.text)))]
      const parsed = { ...originalParsed, clauses, highlightWords: words }
      const rowOptions = { unqualifiedFields, partial: true }
      const titleMatched = Boolean(spec.session && (filterOnlyQuery ? true : matchesTextForField(entry.title, parsed, 'title', rowOptions)))
      const meta = metadata.get(entry.id)
      const noteMatched = meta?.note && matchesTextForField(meta.note, parsed, 'note', rowOptions)
      const tagMatches = meta?.tag?.filter(tag => matchesTextForField(tag, parsed, 'tag', rowOptions))
      const hasMetadataMatch = Boolean(noteMatched || tagMatches?.length)
      // The relevance pass uses the existing score. Only the display pass
      // needs to attribute each keyword to its own excerpt.
      const showRowSources = matchSources && order === 'time' && contentPage.length < pageSize
      const splitWords = showRowSources && (clauses.length > 1 ||
        (words.length > 1 && clauses[0].positives.some(term => term.field !== null)))
      const questions = []
      let omittedHits = 0
      for (const question of (hasTurnScope && !filterOnlyQuery ? searchable : [])) {
        if (question.turn < minTurn) continue
        if (!inWindow(question.time, sinceMs, untilMs)) continue
        /* The Turn number DSH itself shows; the panel reads the same number off its Chat nodes. */
        const questionNumber = question.turn
        const parts = question.parts.filter(accepts)
        const partTextHit = spec.question
          ? parts.find((part) => part.text !== '' && matchesTextForField(part.text, parsed, 'question', rowOptions))
          : undefined
        const partFileHit = (spec.question || spec.file)
          ? parts.find((part) => matchesFiles(part.files, parsed, [], rowOptions).length > 0)
          : undefined
        const matchedPart = partTextHit !== undefined ? partTextHit : partFileHit
        const questionMatched = matchedPart !== undefined
        const omittedTurn = questions.length >= MAX_RESULT_QUESTIONS
        if (showRowSources && omittedTurn && questionMatched) omittedHits++
        /* Input files are display metadata: keep them for every scope, match them only for question/file scope. */
        const questionFiles = []
        for (const part of parts) {
          for (const name of part.files) pushUnique(questionFiles, name, MAX_FILES)
        }
        /* A jump targets the user message that actually matched, not simply the first one. */
        const anchorPart = matchedPart !== undefined ? matchedPart : parts[0]
        const anchorText = anchorPart === undefined ? '' : anchorPart.text
        const anchor = anchorText !== '' ? sliceText(anchorText, 0, ANCHOR_CHARS) : anchorPart === undefined ? '' : anchorPart.files[0] || ''
        const questionSeq = anchorPart === undefined ? question.seq : anchorPart.seq
        const matchedFiles = matchedPart !== undefined && (spec.question || spec.file) ? matchesFiles(matchedPart.files, parsed, [], rowOptions) : []
        const paragraphs = []
        /* File and error rows are not numbered paragraphs, so "第 N 段" stays aligned with DSH chat. */
        let paragraphIndex = 0
        let paragraphTotal = 0
        for (let index = 0; index < question.paragraphs.length; index += 1) {
          const paragraph = question.paragraphs[index]
          const isFile = paragraph.kind === 'file'
          const isText = paragraph.kind === 'text'
          if (isText) {
            paragraphIndex += 1
            paragraphTotal += 1
          }
          if (!accepts(paragraph)) continue
          const field = isText ? 'paragraph' : paragraph.kind
          const textMatched = !isFile && spec[field] && matchesTextForField(paragraph.text, parsed, field, rowOptions)
          const fileOptions = defaultFileSearch ? rowOptions : { ...rowOptions, unqualifiedFields: unqualifiedFields.filter(f => f !== 'file') }
          const fileHits = spec.file && isFile ? matchesFiles(paragraph.files, parsed, paragraph.filePaths, fileOptions) : []
          if (!textMatched && fileHits.length === 0) continue
          paragraphCount += 1
          const paragraphWords = splitWords && textMatched
            ? fieldMatchWords(field, paragraph.text, clauses, unqualifiedFields) : words
          const hits = (textMatched ? countHits(paragraph.text, paragraphWords) : 0) + fileHits.length
          if (showRowSources && (omittedTurn || paragraphs.length >= MAX_RESULT_PARAGRAPHS)) omittedHits += hits || 1
          paragraphs.push({
            seq: paragraph.seq,
            ...(entry.inactive && { edits: editsAt(entry.inactive, paragraph.seq) }),
            index: isText ? paragraphIndex : 0,
            surface: paragraph.surface,
            turn: questionNumber,
            kind: paragraph.kind,
            ...(isFile && paragraph.edited ? { edited: true } : {}),
            text: isFile ? '' : snippetOf(paragraph.text, paragraphWords, SNIPPET_CHARS),
            ...(paragraphWords !== words ? { highlightWords: paragraphWords } : {}),
            ...(showRowSources && isFile
              ? { fileWords: fileMatchWords(paragraph.files, paragraph.filePaths, clauses, fileOptions.unqualifiedFields) } : {}),
            anchor: isFile ? paragraph.files[0] || '' : sliceText(paragraph.text, 0, ANCHOR_CHARS),
            hits,
            matched: true,
            textMatched: !!textMatched,
            outputFiles: paragraph.files,
            ...(Array.isArray(paragraph.filePaths) && paragraph.filePaths.length > 0 ? { outputFilePaths: paragraph.filePaths } : {}),
            matchedFiles: fileHits,
          })
        }
        if (!questionMatched && paragraphs.length === 0) continue
        if (paragraphs.length > MAX_RESULT_PARAGRAPHS) truncated = true
        const questionWords = !showRowSources ? words : !partTextHit ? []
          : splitWords ? fieldMatchWords('question', anchorText, clauses, unqualifiedFields) : words
        questions.push({
          seq: questionSeq,
          ...(entry.inactive && { edits: editsAt(entry.inactive, questionSeq) }),
          surface: anchorPart?.surface,
          number: questionNumber,
          ...(question.logicalTurn != null && { logicalTurn: question.logicalTurn }),
          anchor,
          text: anchorText === '' ? '' : snippetOf(anchorText, questionWords, QUESTION_CHARS),
          ...(questionWords !== words ? { highlightWords: questionWords } : {}),
          ...(showRowSources && questionFiles.length
            ? { fileWords: fileMatchWords(questionFiles, [], clauses, unqualifiedFields) } : {}),
          matched: questionMatched,
          textMatched: partTextHit !== undefined,
          inputFiles: questionFiles,
          matchedFiles,
          paragraphTotal: paragraphTotal,
          ...(matchSources && paragraphs.length > MAX_RESULT_PARAGRAPHS
            ? { omittedMatches: paragraphs.length - MAX_RESULT_PARAGRAPHS } : {}),
          paragraphs: paragraphs.slice(0, MAX_RESULT_PARAGRAPHS),
        })
        questionCount += 1
      }
      const exclusionOnlyMatch = clauses.some(clause => clause.positives.length === 0)
      if (!titleMatched && !hasMetadataMatch && questions.length === 0 && !filterOnlyQuery && !exclusionOnlyMatch) continue
      const hasContent = questions.length > 0
      const ids = hasContent ? contentIds : titleIds
      const page = hasContent ? contentPage : titlePage
      ids.push(entry.id)
      if (questions.length > MAX_RESULT_QUESTIONS) truncated = true
      if (order === 'relevance') {
        // Keep scores, not unbounded result payloads. Ties retain the normal order.
        let score = (titleMatched ? 6 : 0) + (hasMetadataMatch ? 3 : 0)
        for (const q of questions) {
          if (q.matched) score += 3
          for (const p of q.paragraphs) score += Math.min(5, p.hits || 1)
        }
        scores.set(entry.id, score)
        continue
      }
      if (page.length >= pageSize) continue
      page.push({
        id: entry.id,
        highlightWords: words,
        deleted: entry.deleted,
        ...(entry.origin === 'side' ? { origin: 'side', parentSession: entry.parentSession } : {}),
        title: entry.title,
        displayTitle: entry.displayTitle === '' ? entry.title : entry.displayTitle,
        cwd: entry.cwd,
        ...(project?.id ? { workspaceId: project.id } : {}),
        createdAt: entry.createdAt,
        ...(matchSources
          ? sessionMatchSources(titleMatched && entry.title, noteMatched && meta.note, tagMatches, clauses, unqualifiedFields)
          : {
              matched: titleMatched,
              ...(noteMatched ? { noteMatch: snippetOf(meta.note, words, SNIPPET_CHARS) } : {}),
              ...(tagMatches?.length ? { tagMatches } : {}),
            }),
        ...(sourceEdits && { sourceEdits }),
        questionTotal: searchable.length,
        ...(omittedHits ? { omittedHits } : {}),
        paragraphTotal: searchable.reduce((sum, question) => sum + question.paragraphs.filter(accepts).length, 0),
        questions: questions.slice(0, MAX_RESULT_QUESTIONS),
      })
    }
  }

  const ids = [...contentIds, ...titleIds]
  if (order === 'relevance') ids.sort((a, b) => scores.get(b) - scores.get(a))
  return {
    query,
    scope,
    ids,
    sessions: [...contentPage, ...titlePage.slice(0, pageSize - contentPage.length)],
    coverage: { indexed, total: indexed + unreadable, unreadable, limited },
    stats: {
      sessions: ids.length,
      questions: questionCount,
      paragraphs: paragraphCount,
      indexed,
      truncated,
      /* matchMs is the pure matching cost; tookMs also carries index build and response shaping. */
      matchMs: Date.now() - matchStarted,
      tookMs: Date.now() - started,
    },
  }
}

// #endregion
