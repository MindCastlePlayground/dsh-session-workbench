import { createDiskIndex, MIN_INDEX_BYTES } from './disk-index.js'
import { ftsClauseWords, matchesTextForField, parseSearchQuery } from './query-syntax.js'
import { register } from '../tools.js'
import { normalizeWorkspacePath } from '../manager/client/logic.js'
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
  note: { note: true },
  tag: { tag: true },
}

const VALID_FIELDS = new Set(['session', 'question', 'paragraph', 'file', 'error', 'note', 'tag'])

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
  const search = (payload, started) => executeSearch(index, recent, filters, responseCache, readMetadata, payload, started)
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
      sendJson(res, 200, { ok: true, value: await index.status() })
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
    if (payload.action === 'options') {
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

/** Write one JSON envelope. */
async function executeSearch(index, recent, filters, responseCache, readMetadata, payload, started = Date.now()) {
  const query = typeof payload.query === 'string' ? payload.query : ''
  const scope = typeof payload.scope === 'string' && Object.hasOwn(SCOPES, payload.scope) ? payload.scope : 'all'
  const fields = normalizeFields(payload.fields)
  const spec = resolveScopeSpec(scope, fields)
  const active = normalizeFilters(payload.filters)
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
  // Existing Web clients only render title/body matches and a final empty state.
  const showMetadata = scope !== 'all' || payload.agent || payload.includeMetadata === true || parsed.hasSyntax
  const matches = showMetadata ? await metadataMatches(readMetadata, spec, parsed) : new Map()
  const snapshot = await index.snapshot({ partial: !payload.agent && payload.allowPartial === true })
  const { revision, buildMs } = snapshot
  const { progress, stages, coreReady, toolsEnabled, error: indexError } = await index.status()
  const partial = (progress.active && !coreReady) || indexError !== null
  /* An identical search inside the TTL reuses the folded result; the index version keys it. */
  const metadataKey = matches.size ? createHash('sha256').update(JSON.stringify([...matches])).digest('hex') : ''
  const cacheKey = JSON.stringify([revision, progress.active, progress.done, query, scope, fields, active, pageSize, metadataKey])
  let cached = responseCache.get(cacheKey)
  const fresh = cached === undefined || Date.now() - cached.at >= RESPONSE_TTL_MS
  if (fresh) {
    const metadataOnly = !spec.session && !spec.question && !spec.paragraph && !spec.file && !spec.error && (spec.note || spec.tag)
    const scanTerms = ftsClauseWords(parsed)
    const candidates = snapshot.scan(scanTerms, active.includeDeleted, undefined, [...matches.keys()], metadataOnly)
    cached = { at: Date.now(), snapshot, pending: searchCorpus(candidates, query, scope, spec, parsed, started, active, pageSize, matches) }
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
  let sessions = base.sessions
  if (offset > 0) {
    const pageIds = base.ids.slice(offset, offset + pageSize)
    const page = await searchCorpus(cached.snapshot.scan([], active.includeDeleted, pageIds), query, scope, spec, parsed, started, active, pageSize, matches)
    sessions = page.sessions
  }
  const value = {
    query,
    scope,
    ...(fields !== null ? { fields } : {}),
    highlightWords: parsed.highlightWords,
    sessions,
    totalMatches,
    nextOffset: offset + pageSize < totalMatches ? offset + pageSize : null,
    offset,
    pageSize,
    revision,
    coverage: {
      ...base.coverage, indexed: snapshot.indexed,
      total: Math.max(snapshot.indexed + snapshot.unreadable, progress.total),
      unreadable: snapshot.unreadable, partial, progress, stages, coreReady, toolsEnabled, ...(indexError ? { error: indexError } : {}),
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
const WORKSPACE_PATH = { anyOf: [{ type: 'string', minLength: 0, maxLength: 4096 }, { type: 'null' }] }

export function registerSearchTools(ctx, search) {
  register(ctx, 'session_search',
    'Search titles, notes, tags, user messages and assistant replies. Scope note or tag to search that field only. Set workspace_path to a path from workbench_project_list, or include_deleted to search retained snapshots.',
    { query: SEARCH_QUERY, scope: { type: 'string', minLength: 1, maxLength: 32 },
      since: DATE, until: DATE, last_turns: { type: 'integer', minimum: 0, maximum: 5000 },
      offset: { type: 'integer', minimum: 0 }, page_size: { type: 'integer', minimum: 1, maximum: 30 },
      include_deleted: { type: 'boolean' }, workspace_path: WORKSPACE_PATH, revision: { type: 'integer', minimum: 1 },
    }, ['query'], async (args, _caller, signal) => {
      if (!args.offset && !args.revision) {
        const status = await search.status()
        if (status.error?.code !== 'index-full') {
          try {
            await search.warm()
          } catch (error) {
            if (error.code !== 'index-full') throw error
          }
        }
      }
      signal.throwIfAborted()
      return search.search({
        agent: true, query: args.query, scope: args.scope, offset: args.offset,
        pageSize: args.page_size, revision: args.revision,
        filters: { since: args.since, until: args.until, turns: args.last_turns ?? 0, includeDeleted: args.include_deleted, workspacePath: args.workspace_path },
      })
    })
  register(ctx, 'search_preferences', 'Read the Web search history and saved filters. Supply filters to update the Web search defaults.',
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
  register(ctx, 'search_index_status', 'Read the index size, storage limit, and update progress without scanning sessions.', {}, [], () => search.status())
  register(ctx, 'search_index_update', 'Update the local search index from changed sessions and mark deleted snapshots. Set background to return immediately.', {
    background: { type: 'boolean' },
  }, [], async ({ background }) => {
    if (background) return search.start()
    await search.warm()
    return search.status()
  })
  register(ctx, 'search_index_capacity', 'Set the main search database storage limit in bytes. Pass null for unlimited. Existing snapshots are preserved.', {
    max_bytes: { anyOf: [{ type: 'integer', minimum: MIN_INDEX_BYTES }, { type: 'null' }] },
  }, ['max_bytes'], ({ max_bytes }) => search.setCapacity(max_bytes))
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
function normalizeFilters(input) {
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
  if (typeof input.rolling !== 'boolean' && savedOn === '') {
    const span = since !== '' && until !== '' ? daysBetween(since, until) + 1 : 0
    if (until !== '' && span === DEFAULT_FILTER_DAYS && until < localDate(new Date())) {
      rolling = true
      savedOn = until
    }
  }
  const workspacePath = input.workspacePath === null ? null
    : typeof input.workspacePath === 'string' && input.workspacePath.length <= 4096 ? input.workspacePath.trim() : ''
  return rollFilters({ since, until, turns: input.turns === 0 ? 0 : turnCount(input.turns), rolling, savedOn, includeDeleted: input.includeDeleted === true, ...(workspacePath !== '' ? { workspacePath } : {}) })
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
        loaded = normalizeFilters(JSON.parse(text))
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
  return createDiskIndex({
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
      const query = ctx.get('sessionQuery')
      const { header } = record
      const log = events ?? (await query.readSession(header.id)).events
      return parseSession(header.id, header, log)
    },
    async readStage(record, events, stage, baseEntry, cachedExtras) {
      const query = ctx.get('sessionQuery')
      const { header } = record
      if (stage === 'core') {
        const log = events ?? (await query.readSession(header.id)).events
        return parseSessionCoreAndExtras(header.id, header, log)
      }
      if (stage === 'extras') {
        if (baseEntry && cachedExtras) {
          return { entry: mergeExtrasIntoEntry(baseEntry, cachedExtras) }
        }
        const log = events ?? (await query.readSession(header.id)).events
        const { entry, extras } = parseSessionCoreAndExtras(header.id, header, log)
        return { entry: mergeExtrasIntoEntry(baseEntry ?? entry, extras) }
      }
      if (stage === 'tools') {
        const log = events ?? (await query.readSession(header.id)).events
        const toolRows = parseSessionTools(log)
        if (baseEntry) {
          return { entry: mergeToolsIntoEntry(baseEntry, toolRows) }
        }
        return { entry: parseSession(header.id, header, log) }
      }
      const log = events ?? (await query.readSession(header.id)).events
      return { entry: parseSession(header.id, header, log) }
    },
    reportError(id, error) {
      ctx.logger?.warn?.('conversation-search: session ' + id + ': ' + messageOf(error))
    },
  })
}

/**
 * Stage 1+2 single-pass parser:
 * - `entry` contains Stage 1 core data only: title, user input text, assistant output text.
 * - `extras` contains lightweight Stage 2 data: input attachments + error events.
 * Tool calls are deliberately skipped here (handled only in opt-in Stage 3).
 */
function parseSessionCoreAndExtras(id, header, events) {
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

    if (type === 'user/message') {
      const part = readQuestion(event)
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
        inputAttachments.push({ turn: question.turn, seq: part.seq, time: part.time, files: part.files })
      }
      if (part.text !== '') {
        chars += part.text.length
        question.parts.push({ seq: part.seq, time: part.time, text: part.text, files: [], paragraphs: [] })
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
        current.paragraphs.push({ seq, kind: 'text', text: paragraphs[position], files: [] })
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
      if (type === 'tool/result' && (!data || (data.isError !== true && (data.error === undefined || data.error === null)))) {
        continue
      }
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
      errorRows.push({ turn: targetTurn, seq, time, text: errText })
      continue
    }
  }

  const kept = questions.filter((question) => question.parts.length > 0 || question.paragraphs.length > 0)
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
      part = { seq: att.seq, time: att.time, text: '', files: [], paragraphs: [] }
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
      q.paragraphs.push({ seq: err.seq, kind: 'error', text: err.text, files: [] })
      entry.chars = (entry.chars || 0) + err.text.length
      added = true
    }
  }

  if (added) {
    entry.questions.sort((a, b) => a.turn - b.turn)
  }
  return entry
}

function parseSessionTools(events) {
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
      if (readQuestion(event) === null) continue
      if (!hasTurnBoundary || currentTurn === null) ordinal += 1
      if (typeof event.seq === 'number') currentSeq = event.seq
      if (typeof event.time === 'number') currentTime = event.time
      continue
    }
    if (type === 'assistant/message') {
      const data = event.data !== null && typeof event.data === 'object' ? event.data : undefined
      const message = data !== undefined ? data.message : undefined
      const content = message !== null && typeof message === 'object' ? message.content : undefined
      if (!Array.isArray(content)) continue
      const turn = data !== undefined && typeof data.turn === 'number' ? data.turn : null
      if (hasTurnBoundary && turn !== null) currentTurn = turn
      if ((!hasTurnBoundary || currentTurn === null) && ordinal === 0) ordinal = 1
      const targetTurn = hasTurnBoundary && currentTurn !== null ? currentTurn : ordinal
      const text = textOfBlocks(content)
      const { files, filePaths, edited, callIds } = outputFileRecordsOf(content, seenCallIds)
      for (const cid of callIds) seenCallIds.add(cid)
      if (files.length > 0 && (edited || !files.every((name) => text.includes(name)))) {
        rows.push({
          turn: targetTurn,
          seq: typeof event.seq === 'number' ? event.seq : currentSeq,
          time: typeof event.time === 'number' ? event.time : currentTime,
          files,
          filePaths,
          edited,
        })
      }
      continue
    }
    if (type === 'tool/call') {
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
        turn: targetTurn,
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
    const filesKey = row.files.join('\0')
    const exists = q.paragraphs.some(
      (p) => p.kind === 'file' && p.seq === row.seq && Array.isArray(p.files) && p.files.join('\0') === filesKey,
    )
    if (!exists) {
      q.paragraphs.push({
        seq: row.seq,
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
  const toolRows = parseSessionTools(events)
  return mergeToolsIntoEntry(withExtras, toolRows)
}

/** One human question, or null for injected context and non-text inputs. */
function readQuestion(event) {
  const data = event.data !== null && typeof event.data === 'object' ? event.data : undefined
  if (data === undefined) return null
  const source = data.source
  if (source !== null && source !== undefined && typeof source === 'object' && typeof source.kind === 'string') {
    if (source.kind !== 'user' && source.kind !== 'steering') return null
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

function extractEventErrorText(type, data) {
  if (data === undefined || data === null || typeof data !== 'object') return ''
  let raw = ''
  if (type === 'tool/result') {
    const isErr = data.isError === true || data.error !== undefined && data.error !== null
    if (!isErr) return ''
    raw = formatErrorPayload(data.error)
    if (raw === '' && data.message && typeof data.message === 'object' && Array.isArray(data.message.content)) {
      for (const block of data.message.content) {
        if (block && typeof block === 'object' && block.type === 'tool-result' && Array.isArray(block.content)) {
          const text = textOfBlocks(block.content)
          if (text) { raw = text; break }
        }
      }
    }
  } else if (type === 'turn/end') {
    raw = formatErrorPayload(data.error)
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

async function metadataMatches(readMetadata, spec, parsed) {
  const matches = new Map()
  if (!readMetadata || (!spec.note && !spec.tag) || !parsed || parsed.clauses.length === 0) return matches
  const { notes, tags, assignments } = await readMetadata()
  const words = parsed.highlightWords
  if (spec.note) {
    for (const [id, note] of Object.entries(notes ?? {})) {
      if (matchesTextForField(note, parsed, 'note')) matches.set(id, { noteMatch: snippetOf(note, words, SNIPPET_CHARS) })
    }
  }
  if (spec.tag) {
    const names = new Map(tags.filter(tag => matchesTextForField(tag.name, parsed, 'tag')).map(tag => [tag.id, tag.name]))
    if (names.size) {
      for (const [id, ids] of Object.entries(assignments)) {
        const tagMatches = ids.map(tag => names.get(tag)).filter(Boolean)
        if (tagMatches.length) matches.set(id, { ...matches.get(id), tagMatches })
      }
    }
  }
  return matches
}

/** The file names (or full paths) that satisfy the parsed query. */
function matchesFiles(files, parsed, filePaths = []) {
  const out = []
  if (Array.isArray(files)) {
    for (const name of files) {
      if (matchesTextForField(name, parsed, 'file')) pushUnique(out, name, MAX_FILES)
    }
  }
  if (Array.isArray(filePaths)) {
    for (const fullPath of filePaths) {
      if (matchesTextForField(fullPath, parsed, 'file')) {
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

/** A window of `text` around its earliest keyword. */
function snippetOf(text, words, budget) {
  const lower = text.toLowerCase()
  let anchor = -1
  for (const word of words) {
    const at = lower.indexOf(word)
    if (at >= 0 && (anchor < 0 || at < anchor)) anchor = at
  }
  if (anchor < 0) anchor = 0
  const start = Math.max(0, anchor - Math.floor(budget / 4))
  const end = Math.min(text.length, start + budget)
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
async function searchCorpus(corpus, query, scope, spec, parsed, started, filters, pageSize, metadata) {
  const matchStarted = Date.now()
  const words = parsed.highlightWords
  const effSince = parsed.since !== '' ? parsed.since : filters.since
  const effUntil = parsed.until !== '' ? parsed.until : filters.until
  const sinceMs = dayStartMs(effSince)
  const untilMs = dayEndMs(effUntil)
  const turnLimit = filters.turns > 0 ? filters.turns : 0
  const workspace = normalizeWorkspacePath(filters.workspacePath)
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
  const hasTurnScope = Boolean(spec.question || spec.paragraph || spec.file || spec.error)
  const filterOnlyQuery = parsed.clauses.length === 0 && (parsed.workspaceTerms.length > 0 || parsed.negWorkspaceTerms.length > 0 || parsed.since !== '' || parsed.until !== '')

  if (!parsed.empty) {
    for await (const entry of corpus) {
      if (!entry) { unreadable++; continue }
      if ((workspace || filters.workspacePath === null) && normalizeWorkspacePath(entry.cwd) !== workspace) continue
      if (!matchesWorkspaceTerms(entry.cwd, parsed)) continue
      indexed++
      if (entry.limited) limited++
      const titleMatched = Boolean(spec.session && (filterOnlyQuery ? true : matchesTextForField(entry.title, parsed, 'title')))
      const fieldsMatched = metadata.get(entry.id)
      const questions = []
      /* Only the last N Turns of each Session are candidates; the date window narrows further.
         The window is computed from Turn NUMBERS, exactly like the panel's maxTurn - N + 1, so a
         Turn gap (an aborted Turn yields no row) cannot shift the two windows apart. */
      const lastTurn = entry.questions.length === 0 ? -1 : entry.questions[entry.questions.length - 1].turn
      const minTurn = turnLimit > 0 && lastTurn >= 0 ? lastTurn - turnLimit + 1 : Number.NEGATIVE_INFINITY
      for (const question of (hasTurnScope && !filterOnlyQuery ? entry.questions : [])) {
        if (question.turn < minTurn) continue
        if (!inWindow(question.time, sinceMs, untilMs)) continue
        /* The Turn number DSH itself shows; the panel reads the same number off its Chat nodes. */
        const questionNumber = question.turn
        const parts = question.parts
        const partTextHit = spec.question
          ? parts.find((part) => part.text !== '' && matchesTextForField(part.text, parsed, 'question'))
          : undefined
        const partFileHit = (spec.question || spec.file)
          ? parts.find((part) => matchesFiles(part.files, parsed).length > 0)
          : undefined
        const matchedPart = partTextHit !== undefined ? partTextHit : partFileHit
        const questionMatched = matchedPart !== undefined
        /* Input files are display metadata: keep them for every scope, match them only for question/file scope. */
        const questionFiles = []
        for (const part of parts) {
          for (const name of part.files) pushUnique(questionFiles, name, MAX_FILES)
        }
        /* A jump targets the user message that actually matched, not simply the first one. */
        const anchorPart = matchedPart !== undefined ? matchedPart : parts[0]
        const anchorText = anchorPart === undefined ? '' : anchorPart.text
        const anchor = anchorText !== '' ? anchorText.slice(0, ANCHOR_CHARS) : anchorPart === undefined ? '' : anchorPart.files[0] || ''
        const questionSeq = anchorPart === undefined ? question.seq : anchorPart.seq
        const matchedFiles = matchedPart !== undefined && (spec.question || spec.file) ? matchesFiles(matchedPart.files, parsed) : []
        const paragraphs = []
        /* File and error rows are not numbered paragraphs, so "第 N 段" stays aligned with DSH chat. */
        let paragraphIndex = 0
        let paragraphTotal = 0
        for (let index = 0; index < question.paragraphs.length; index += 1) {
          const paragraph = question.paragraphs[index]
          const isFile = paragraph.kind === 'file'
          const isError = paragraph.kind === 'error'
          if (!isFile && !isError) {
            paragraphIndex += 1
            paragraphTotal += 1
          }
          const textMatched = spec.paragraph && !isFile && !isError && matchesTextForField(paragraph.text, parsed, 'paragraph')
          const errorMatched = spec.error && isError && matchesTextForField(paragraph.text, parsed, 'error')
          const fileHits = spec.file && isFile ? matchesFiles(paragraph.files, parsed, paragraph.filePaths) : []
          if (!textMatched && !errorMatched && fileHits.length === 0) continue
          paragraphCount += 1
          paragraphs.push({
            seq: paragraph.seq,
            index: isFile || isError ? 0 : paragraphIndex,
            turn: questionNumber,
            kind: isFile ? 'file' : isError ? 'error' : 'text',
            ...(isFile && paragraph.edited ? { edited: true } : {}),
            text: isFile ? '' : snippetOf(paragraph.text, words, SNIPPET_CHARS),
            anchor: isFile ? paragraph.files[0] || '' : paragraph.text.slice(0, ANCHOR_CHARS),
            hits: ((textMatched || errorMatched) ? countHits(paragraph.text, words) : 0) + fileHits.length,
            matched: true,
            textMatched: textMatched || errorMatched,
            outputFiles: paragraph.files,
            ...(Array.isArray(paragraph.filePaths) && paragraph.filePaths.length > 0 ? { outputFilePaths: paragraph.filePaths } : {}),
            matchedFiles: fileHits,
          })
        }
        if (!questionMatched && paragraphs.length === 0) continue
        if (paragraphs.length > MAX_RESULT_PARAGRAPHS) truncated = true
        questions.push({
          seq: questionSeq,
          number: questionNumber,
          anchor,
          text: anchorText === '' ? '' : snippetOf(anchorText, words, QUESTION_CHARS),
          matched: questionMatched,
          textMatched: partTextHit !== undefined,
          inputFiles: questionFiles,
          matchedFiles,
          paragraphTotal: paragraphTotal,
          paragraphs: paragraphs.slice(0, MAX_RESULT_PARAGRAPHS),
        })
        questionCount += 1
      }
      if (!titleMatched && !fieldsMatched && questions.length === 0) continue
      const hasContent = questions.length > 0
      const ids = hasContent ? contentIds : titleIds
      const page = hasContent ? contentPage : titlePage
      ids.push(entry.id)
      if (questions.length > MAX_RESULT_QUESTIONS) truncated = true
      if (page.length >= pageSize) continue
      page.push({
        id: entry.id,
        deleted: entry.deleted,
        title: entry.title,
        displayTitle: entry.displayTitle === '' ? entry.title : entry.displayTitle,
        cwd: entry.cwd,
        createdAt: entry.createdAt,
        matched: titleMatched,
        ...fieldsMatched,
        questionTotal: entry.questions.length,
        paragraphTotal: entry.questions.reduce((sum, question) => sum + question.paragraphs.length, 0),
        questions: questions.slice(0, MAX_RESULT_QUESTIONS),
      })
    }
  }

  const ids = [...contentIds, ...titleIds]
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
