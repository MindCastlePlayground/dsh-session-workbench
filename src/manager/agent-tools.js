import { actionGroup, failure } from '../tools.js'
import { INACTIVE_DAY_OPTIONS } from './auto-archive.js'
import { MAX_SESSION_NOTE } from './tag-index.js'

const ID = { type: 'string', minLength: 1, maxLength: 200 }
const SESSION_IDS = { type: 'array', items: ID, minItems: 1, maxItems: 500 }
const NAME = { type: 'string', minLength: 1, maxLength: 80 }
const ONE = { sessionId: ID }
const MANY = { sessionIds: SESSION_IDS }

// Routes and approval rules are fixed here. The caller only supplies an action
// and its fields, never a URL, HTTP method or permission flag.
const GROUPS = {
  inspect: {
    description: 'Inspect the session library, including archived sessions, branches and subagents.',
    actions: [
      { name: 'sessions', route: 'sessions', method: 'GET', description: 'List sessions with metadata.' },
      { name: 'archived_list', route: 'list', method: 'GET' },
      { name: 'storage', route: 'storage' },
      { name: 'sidebar_state', route: 'sidebar-state', method: 'GET' },
      { name: 'lineage_tree', route: 'lineage-tree', properties: ONE },
      { name: 'branch_points', route: 'branch-points', properties: ONE },
      { name: 'details', route: 'details', properties: ONE },
      { name: 'export_markdown', route: 'export-md', method: 'GET', properties: ONE },
    ],
  },
  manage: {
    description: 'Archive, unarchive, recycle or move sessions. Deleting sends sessions to the recycle bin. Use workbench_project (action=session_move) to move the current session.',
    actions: [
      { name: 'pending_moves', route: 'pending-moves', method: 'GET', description: 'Historical moves only.' },
      { name: 'pending_cancel', route: 'pending-moves/cancel', properties: MANY },
      { name: 'pending_retry', route: 'pending-moves/retry', properties: ONE, approval: true, excludeCaller: true },
      { name: 'move_many', route: 'move-many', properties: { ...MANY, targetPath: { type: 'string', minLength: 1, maxLength: 4096 }, stopRunning: { type: 'boolean' } }, required: ['sessionIds', 'targetPath'], approval: true, excludeCaller: true },
      { name: 'archive', route: 'archive', properties: ONE, approval: true },
      { name: 'archive_many', route: 'archive-many', properties: MANY, approval: true },
      { name: 'restore', route: 'restore', properties: ONE, approval: true, description: 'Unarchive.' },
      { name: 'restore_many', route: 'restore-many', properties: MANY, approval: true },
      { name: 'delete', route: 'delete', properties: { ...ONE, cascadeSubagents: { type: 'boolean' } }, required: ['sessionId'], approval: true },
      { name: 'delete_many', route: 'delete-many', properties: { ...MANY, cascadeSubagents: { type: 'boolean' } }, required: ['sessionIds'], approval: true },
      { name: 'auto_archive_settings', route: 'auto-archive/settings', properties: { inactiveDays: { type: 'integer', enum: INACTIVE_DAY_OPTIONS }, skipStarred: { type: 'boolean' } }, required: [], approval: true, description: 'Read or change the policy. Zero days disables it.' },
      { name: 'auto_archive_run', route: 'auto-archive/run', approval: true },
    ],
  },
  organize: {
    description: 'Organize sessions with stars, tags, notes and saved manager filters.',
    actions: [
      { name: 'tags_list', route: 'tags/list', method: 'GET' },
      { name: 'filters_list', route: 'filters/list', method: 'GET' },
      { name: 'star_set', route: 'star/set', properties: { ...MANY, starred: { type: 'boolean' } } },
      { name: 'tag_create', route: 'tags/create', properties: { name: NAME } },
      { name: 'tag_rename', route: 'tags/rename', properties: { id: ID, name: NAME } },
      { name: 'tag_merge', route: 'tags/merge', properties: { fromId: ID, toId: ID } },
      { name: 'tag_delete', route: 'tags/delete', properties: { id: ID } },
      { name: 'tag_set', route: 'tags/set', properties: { ...ONE, tagIds: { type: 'array', items: ID, maxItems: 200 } }, description: 'Replace tags. [] clears them.' },
      { name: 'note_get', route: 'note', method: 'GET', properties: ONE },
      { name: 'note_set', route: 'note', properties: { ...ONE, note: { type: 'string', maxLength: MAX_SESSION_NOTE } }, description: 'An empty string clears the note.' },
      { name: 'filter_save', route: 'filters/save', properties: { name: NAME, filters: { type: 'object', description: 'Manager view, workspace, sort and tag.' } } },
      { name: 'filter_delete', route: 'filters/delete', properties: { ids: { type: 'array', items: ID, minItems: 1, maxItems: 100 } } },
    ],
  },
  trash: {
    description: 'Inspect and restore recycled sessions. Purging permanently deletes the logs.',
    actions: [
      { name: 'trash_list', route: 'trash/list', method: 'GET' },
      { name: 'trash_verify', route: 'trash/verify', description: 'Check log availability for every recycled session.' },
      { name: 'trash_settings', route: 'trash/settings', properties: { retentionDays: { type: 'integer', enum: [0, 7, 30, 90] } }, required: [], approval: 'mutating', description: 'Omit retentionDays to read. Zero disables automatic removal.' },
      { name: 'trash_restore', route: 'trash/restore', properties: ONE, approval: true },
      { name: 'trash_purge', route: 'trash/purge', properties: ONE, approval: true },
      { name: 'trash_purge_many', route: 'trash/purge-many', properties: MANY, approval: true },
    ],
  },
}

export const managerAgentActionNames = Object.freeze(Object.values(GROUPS).flatMap(group => group.actions.map(action => action.name)))

export function registerManagerAgentTools(ctx, routes, { approve } = {}) {
  const disposers = []
  for (const [name, { description, actions }] of Object.entries(GROUPS)) {
    const group = actionGroup(ctx, name, description)
    for (const action of actions) {
      const route = '/archived-sessions/' + action.route
      const handler = routes instanceof Map ? routes.get(route) : routes?.[route]
      if (typeof handler !== 'function') continue
      const id = action.name.replace(/^trash_/, '')
      const properties = action.properties ?? {}
      group.add(id, action.description, properties, action.required ?? Object.keys(properties), async (args, caller, signal, { agent, callId }) => {
        if (action.excludeCaller && (args.sessionId === caller.id || args.sessionIds?.includes(caller.id))) {
          throw failure('USE_SESSION_MOVE', 'Use workbench_project with action=session_move to move the current session.')
        }
        const needsApproval = action.approval === true || (action.approval === 'mutating' && Object.keys(args).length > 0)
        if (needsApproval) {
          if (typeof approve !== 'function') throw failure('APPROVAL_UNAVAILABLE', 'Native DSH approval is required for this action.')
          const permitted = await approve(agent, {
            kind: 'manager-route', callId, toolName: `workbench_${name}`, action: action.name, route,
            sessionIds: args.sessionIds || (args.sessionId ? [args.sessionId] : []),
            request: { ...args },
          }, signal)
          if (permitted !== true) throw failure('APPROVAL_DENIED', 'The action was not approved.')
        }
        signal?.throwIfAborted()
        return invoke(handler, { method: action.method ?? 'POST', route }, args, signal)
      })
    }
    const dispose = group.install()
    if (typeof dispose === 'function') disposers.push(dispose)
  }
  return () => { for (const dispose of disposers.splice(0).reverse()) dispose() }
}

async function invoke(handler, { method, route }, body, signal) {
  const headers = new Map()
  const listeners = new Map()
  let status = 200
  let payload
  const req = method === 'GET' ? emptyRequest() : jsonRequest(body)
  req.method = method
  req.url = method === 'GET' ? route + '?' + new URLSearchParams(body) : route
  const emit = (event, ...args) => {
    const list = listeners.get(event)
    if (!list) return
    for (const fn of [...list]) fn(...args)
  }
  const res = {
    writableEnded: false,
    setHeader(key, value) { headers.set(key.toLowerCase(), value) },
    writeHead(code, values = {}) { status = code; for (const [key, value] of Object.entries(values)) headers.set(key.toLowerCase(), value) },
    end(text = '') {
      payload = text
      this.writableEnded = true
      emit('finish')
      emit('close')
    },
    on(event, fn) {
      if (typeof fn !== 'function') return this
      let set = listeners.get(event)
      if (!set) { set = new Set(); listeners.set(event, set) }
      set.add(fn)
      return this
    },
    once(event, fn) {
      if (typeof fn !== 'function') return this
      const wrapped = (...args) => { this.off(event, wrapped); fn(...args) }
      return this.on(event, wrapped)
    },
    off(event, fn) {
      listeners.get(event)?.delete(fn)
      return this
    },
    removeListener(event, fn) {
      return this.off(event, fn)
    },
  }
  const onAbort = () => { if (!res.writableEnded) emit('close') }
  signal?.addEventListener?.('abort', onAbort, { once: true })
  try {
    signal?.throwIfAborted()
    await handler(req, res)
    signal?.throwIfAborted()
  } finally {
    signal?.removeEventListener?.('abort', onAbort)
  }
  const contentType = String(headers.get('content-type') || '').toLowerCase()
  if (status >= 200 && status < 300 && contentType.startsWith('text/')) {
    const text = typeof payload === 'string' ? payload : String(payload ?? '')
    return {
      status,
      data: contentType.includes('markdown')
        ? { markdown: text, contentType }
        : { text, contentType },
    }
  }
  let data
  try { data = JSON.parse(payload || 'null') } catch { throw failure('MANAGER_RESPONSE_INVALID', 'The manager route returned invalid JSON.') }
  if (status < 200 || status >= 300) {
    const error = failure(data?.code || 'MANAGER_ROUTE_FAILED', data?.error || `Manager route failed with status ${status}.`)
    error.status = status
    error.response = data
    throw error
  }
  return { status, data }
}

function emptyRequest() { return ReadableBody([]) }
function jsonRequest(value) { return ReadableBody([Buffer.from(JSON.stringify(value))]) }
function ReadableBody(chunks) {
  return { async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk } }
}
