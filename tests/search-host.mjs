/**
 * Headless test for the Host half of dsh-chat-search: the corpus fold, the scope
 * semantics, the filter window, and the route envelope.
 *
 * Run: node test/host.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply, inject, registerSearchTools } from '../src/search/host.js'

/* History lives under the profile; point the plugin at a throwaway one for this run. */
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-recent-'))
process.env.DSH_PROFILE_DIR = path.join(profileDir, 'wrong-profile')

const failures = []
const check = (label, condition, detail) => {
  if (!condition) failures.push(label + (detail === undefined ? '' : ' — ' + detail))
}

/** Every fixture Turn lands "just now" unless it asks for an older timestamp. */
const NOW = Date.now()
const MINUTE = 60 * 1000
const DAY = 24 * 60 * MINUTE

/** One session log: title, then human questions and assistant replies. */
function makeSession(id, title, cwd, turns) {
  const events = []
  let seq = 0
  const push = (type, data, time) => {
    events.push({ type, seq: seq++, time: typeof time === 'number' ? time : NOW - MINUTE, data })
  }
  for (const turn of turns) {
    const at = typeof turn.at === 'number' ? turn.at : NOW - MINUTE
    if (turn.user !== undefined) {
      push(
        'user/message',
        {
          content: [
            { type: 'text', text: turn.user },
            ...(turn.files || []).map((name) => ({ type: 'file', attachment: { kind: 'file', name } })),
          ],
          source: { kind: 'user', rpcId: 'rpc-' + seq },
        },
        at,
      )
    }
    for (const reply of turn.replies || []) {
      const content = [{ type: 'reasoning', text: 'internal thinking' }]
      if (typeof reply.text === 'string') content.push({ type: 'text', text: reply.text })
      for (const path of reply.files || []) {
        content.push({ type: 'tool-call', id: 'call-' + seq, name: 'write', arguments: JSON.stringify({ path }) })
      }
      for (const call of reply.calls || []) {
        content.push({ type: 'tool-call', id: 'call-' + seq, name: call.name, arguments: JSON.stringify(call.args) })
      }
      push('assistant/message', { message: { content } }, at)
    }
  }
  if (title !== null) push('session/title', { title }, NOW)
  return { id, header: { id, createdAt: 1000, cwd }, events }
}

/**
 * One Session log written by a release that records Turn boundaries: `turn/start` carries the
 * Turn number the conversation UI shows, and each reply repeats it.
 */
function makeTurnSession(id, title, turns) {
  const events = []
  let seq = 0
  let clock = NOW - MINUTE
  const push = (type, data, at) => {
    events.push({ type, seq: seq++, time: typeof at === 'number' ? at : clock, data })
  }
  for (const turn of turns) {
    push('turn/start', { turn: turn.number }, turn.at)
    for (const user of turn.users || []) {
      push('user/message', { content: [{ type: 'text', text: user }], source: { kind: 'user', rpcId: 'rpc-' + seq } }, turn.at)
    }
    for (const reply of turn.replies || []) {
      push('assistant/message', { turn: turn.number, step: 1, message: { content: [{ type: 'text', text: reply }] } }, turn.at)
    }
    push('turn/end', { turn: turn.number }, turn.at)
  }
  if (title !== null) push('session/title', { title }, NOW)
  return { id, header: { id, createdAt: 1000, cwd: 'C:/work/turns' }, events }
}

const logs = [
  makeSession('s1', '侧边栏宽度调整', 'C:/work/demo', [
    {
      user: '帮我把右侧边栏的宽度调整一下，并让文件树默认展开。',
      replies: [{ text: '我已经调整了侧边栏宽度。\n\n具体做法是修改 sb-width 变量，并缓存用户偏好。', files: ['src/sb.css'] }],
    },
    {
      user: '再加一个侧边栏折叠按钮，宽度要记住。',
      replies: [
        { text: '侧边栏折叠按钮已添加，宽度会持久化。' },
        { calls: [{ name: 'read', args: { file_path: 'docs/guide.md' } }] },
        { calls: [{ name: 'apply_patch', args: { patch: '*** Begin Patch\n*** Update File: src/panel.ts\n@@\n-old\n+new\n*** End Patch' } }] },
      ],
    },
  ]),
  makeSession('s2', '文件树默认展开', 'C:/work/other', [
    {
      user: '文件树能不能默认展开？',
      files: ['notes.md'],
      replies: [{ text: '文件树现在默认展开，展开状态会保存。' }],
    },
  ]),
  makeSession('s3', null, 'C:/work/third', [
    { user: '帮我写一个排序函数。', replies: [{ text: '这是快速排序的实现。' }] },
  ]),
  /* One old Turn and one recent Turn: the filter tests below need both. */
  makeSession('s4', '筛选验证', 'C:/work/filter', [
    { at: NOW - 40 * DAY, user: '远古记录的锚点词语', replies: [{ text: '这条回复里有远古记录的锚点词语。' }] },
    { at: NOW - 2 * DAY, user: '近期记录的独特标记', replies: [{ text: '这条回复里有近期记录的独特标记。' }] },
  ]),
  /* Turn-aware log: two questions in Turn 2, and a Turn without any user message. */
  makeTurnSession('s5', '轮次一致验证', [
    {
      number: 1,
      users: ['第一问的锚点'],
      replies: ['甲段内容在这里。\n\n乙段内容在这里。'],
    },
    {
      number: 2,
      users: ['第二问的锚点', '补充提问的锚点'],
      replies: ['丙段内容在这里。'],
    },
    {
      number: 3,
      replies: ['无提问轮的段落锚点。'],
    },
  ]),
  /* Turn numbers with gaps: an aborted Turn leaves no row, but the numbers stay real. */
  makeTurnSession('s6', '轮次间隙验证', [
    { number: 1, users: ['间隙一的提问'], replies: ['丁段回复。'] },
    { number: 4, users: ['间隙四的提问'], replies: ['戊段回复。'] },
    { number: 9, users: ['间隙九的提问'], replies: ['己段回复。'] },
  ]),
]

let workspaceRegistry
const registered = []
const ctx = {
  effect(fn) {
    const dispose = fn()
    return typeof dispose === 'function' ? dispose : () => {}
  },
  get(name) {
    if (name === 'workspaceRegistry') return workspaceRegistry
    if (name === 'profileContext') return { dir: profileDir }
    if (name === 'sessionQuery') {
      return {
        async listSessions() {
          return logs.map((log) => ({ header: log.header, live: false, persisted: true }))
        },
        async readSession(id) {
          const log = logs.find((entry) => entry.id === id)
          if (log === undefined) throw new Error('missing ' + id)
          return { header: log.header, inheritedEventCount: 0, events: log.events }
        },
      }
    }
    if (name === 'sessions') return { get: () => undefined, list: () => [] }
    return undefined
  },
  webServer: {
    register(route) {
      registered.push(route)
      return () => {}
    },
  },
  logger: { warn() {} },
}

check('inject lists the required Host services', Array.isArray(inject) && inject.includes('sessionQuery') && inject.includes('webServer'))
const metadata = {
  notes: { s1: 'note-only metadata beacon', s2: 'other private annotation' },
  tags: [{ id: 'tag-one', name: 'tag-only metadata beacon' }],
  assignments: { s2: ['tag-one'] },
}
const searchApi = apply(ctx, { readMetadata: async () => metadata })
check('one route registered', registered.length === 1, String(registered.length))
check('route path', registered[0] && registered[0].path === '/conversation-search/api', registered[0] && registered[0].path)
check('route kind', registered[0] && registered[0].kind === 'prefix')

/** One POST to the registered handler. */
async function post(body) {
  const text = JSON.stringify(body)
  const req = {
    method: 'POST',
    url: '/conversation-search/api',
    headers: {},
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(text)
    },
  }
  let status = 0
  let payload = ''
  const res = {
    statusCode: 0,
    headers: {},
    setHeader(name, value) {
      this.headers[name] = value
    },
    end(chunk) {
      status = this.statusCode
      payload = String(chunk || '')
    },
  }
  await registered[0].handler(req, res)
  return { status, body: JSON.parse(payload || 'null') }
}

// #region scope semantics ------------------------------------------------------

const noIndex = await post({ action: 'status' })
check('fresh index reports zero size and unlimited capacity', noIndex.body.value.dbBytes === 0 && noIndex.body.value.maxBytes === null)
const invalidCapacity = await post({ action: 'capacity', maxBytes: 42 })
check('sub-MiB capacity rejected', invalidCapacity.status === 400 && invalidCapacity.body.error.code === 'index-capacity-invalid')
const configured = await post({ action: 'capacity', maxBytes: 1024 * 1024 })
check('capacity saved', configured.status === 200 && configured.body.value.maxBytes === 1024 * 1024)
const startedIndex = await post({ action: 'start' })
check('start acknowledges a background build', startedIndex.status === 202 && startedIndex.body.value.progress.active)
const activity = await post({ action: 'activity' })
check('activity carries only in-memory build state', activity.status === 200 && !Object.hasOwn(activity.body.value, 'dbBytes'))

const all = await post({ action: 'search', query: '侧边栏', scope: 'all' })
check('all: 200', all.status === 200, String(all.status))
check('all: ok envelope', all.body.ok === true)
const allValue = all.body.value
check('all: only s1 returned', allValue.sessions.length === 1, JSON.stringify(allValue.sessions.map((s) => s.id)))
check('all: session title matched', allValue.sessions[0].matched === true)
check('all: two question groups', allValue.sessions[0].questions.length === 2, String(allValue.sessions[0].questions.length))
check('all: question text matched', allValue.sessions[0].questions[0].matched === true)
check('all: first reply paragraph kept', allValue.sessions[0].questions[0].paragraphs.length >= 1)
check(
  'all: paragraph skips the non-matching one',
  allValue.sessions[0].questions[0].paragraphs.every((p) => p.text.includes('侧边栏')),
  JSON.stringify(allValue.sessions[0].questions[0].paragraphs.map((p) => p.text)),
)
check(
  'all: text rows carry no file payload',
  allValue.sessions[0].questions[0].paragraphs.every((p) => p.kind !== 'text' || p.outputFiles.length === 0),
  JSON.stringify(allValue.sessions[0].questions[0].paragraphs.map((p) => [p.kind, p.outputFiles])),
)
check('all: stats counted', allValue.stats.sessions === 1 && allValue.stats.questions === 2, JSON.stringify(allValue.stats))

const indexTools = new Map()
registerSearchTools({ tools: { register: tool => indexTools.set(tool.name, tool) } }, searchApi)
const agentRuntime = { agent: { session: { header: { id: 's1' } } }, signal: new AbortController().signal }
const unlimited = await indexTools.get('workbench_search').execute({ action: 'index_capacity', max_bytes: null }, agentRuntime)
check('Agent can remove the capacity limit', unlimited.maxBytes === null)

const sessionOnly = await post({ action: 'search', query: '侧边栏', scope: 'session' })
check('session scope: only the title hit', sessionOnly.body.value.sessions.length === 1)
check(
  'session scope: no question or paragraph rows',
  sessionOnly.body.value.sessions[0].questions.length === 0,
  JSON.stringify(sessionOnly.body.value.sessions[0].questions),
)
check('session scope: keeps the totals for context', sessionOnly.body.value.sessions[0].questionTotal === 2)

const questionOnly = await post({ action: 'search', query: '折叠', scope: 'question' })
check('question scope: one session', questionOnly.body.value.sessions.length === 1)
check('question scope: one question', questionOnly.body.value.sessions[0].questions.length === 1)
check('question scope: question flagged', questionOnly.body.value.sessions[0].questions[0].matched === true)
check('question scope: no paragraphs', questionOnly.body.value.sessions[0].questions[0].paragraphs.length === 0)

const paragraphOnly = await post({ action: 'search', query: 'sb-width', scope: 'paragraph' })
check('paragraph scope: one paragraph', paragraphOnly.body.value.stats.paragraphs === 1, JSON.stringify(paragraphOnly.body.value.stats))
check('paragraph scope: parent question is not a hit', paragraphOnly.body.value.sessions[0].questions[0].matched === false)
check('paragraph scope: snippet window', paragraphOnly.body.value.sessions[0].questions[0].paragraphs[0].text.includes('sb-width'))

const andQuery = await post({ action: 'search', query: '侧边栏 折叠', scope: 'all' })
check('AND: only the second question survives', andQuery.body.value.stats.questions === 1, JSON.stringify(andQuery.body.value.stats))
check('AND: title no longer matches alone', andQuery.body.value.sessions[0].matched === false)

const inputFile = await post({ action: 'search', query: '文件树', scope: 'all' })
check('input files: s2 found', inputFile.body.value.sessions.some((s) => s.id === 's2'))
check(
  'input files: attachment title carried',
  JSON.stringify(inputFile.body.value.sessions.find((s) => s.id === 's2').questions[0].inputFiles).includes('notes.md'),
  JSON.stringify(inputFile.body.value.sessions.find((s) => s.id === 's2').questions[0].inputFiles),
)

const miss = await post({ action: 'search', query: '绝对不存在的词', scope: 'all' })
check('miss: empty list', miss.body.value.sessions.length === 0)

const noteHit = (await post({ action: 'search', query: 'note-only', scope: 'note' })).body.value
check('note scope returns a metadata-only session', noteHit.sessions.length === 1 && noteHit.sessions[0].id === 's1')
check('note scope carries the matching note without message rows', noteHit.sessions[0]?.noteMatch?.includes('note-only') && noteHit.sessions[0]?.questions.length === 0)
const tagHit = (await post({ action: 'search', query: 'tag-only', scope: 'tag' })).body.value
check('tag scope resolves assignments to matching tag names', tagHit.sessions.length === 1 && tagHit.sessions[0].id === 's2' && tagHit.sessions[0].tagMatches?.includes('tag-only metadata beacon'))
check('tag scope has no message rows', tagHit.sessions[0]?.questions.length === 0)
{
  const withDefaults = async (query, extra = {}) => (await post({
    action: 'search', fields: ['session','question','paragraph','file','error'], query, matchSources: true, ...extra,
  })).body.value
  const note = await withDefaults('note:beacon')
  check('a required note visits only its candidates with the Web default fields', note.stats.indexed === 1 &&
    note.coverage.indexed === logs.length && note.totalMatches === 1 && note.sessions[0].id === 's1')
  const both = await withDefaults('note:beacon OR tag:beacon', { order: 'relevance', pageSize: 1 })
  const next = await withDefaults('note:beacon OR tag:beacon', { order: 'relevance', pageSize: 1, offset: both.nextOffset })
  check('all branches require metadata, including when paging by relevance', both.stats.indexed === 2 &&
    both.totalMatches === 2 && both.nextOffset === 1 && next.nextOffset === null &&
    [both.sessions[0].id, next.sessions[0].id].sort().join() === 's1,s2')
  const rejected = await withDefaults('note:beacon -q:侧边栏')
  check('a positive note does not override an input exclusion', rejected.stats.indexed === 1 && rejected.totalMatches === 0)
  const body = await withDefaults('note:beacon OR title:筛选验证')
  check('a title-only alternative still admits sessions without notes',
    body.sessions.map(s => s.id).sort().join() === 's1,s4')
  const negative = await withDefaults('note:beacon OR -title:侧边栏')
  check('exclusion-only alternatives must include unannotated sessions', negative.totalMatches === logs.length)
}
const noteAsTag = await post({ action: 'search', query: 'note-only', scope: 'tag' })
check('tag scope excludes note-only hits', noteAsTag.body.value.sessions.length === 0)
const metadataAll = (await post({ action: 'search', query: 'metadata beacon', scope: 'all', includeMetadata: true })).body.value
check('all scope includes note and tag hits absent from session text', metadataAll.sessions.length === 2 && metadataAll.sessions.some(row => row.id === 's1') && metadataAll.sessions.some(row => row.id === 's2'))
const legacyWeb = (await post({ action: 'search', query: 'metadata beacon', scope: 'all' })).body.value
check('clients without metadata rendering can keep the original all scope', legacyWeb.sessions.length === 0)
{
  const search = async (query, matchSources, fields = ['session']) =>
    (await post({ action: 'search', query, fields, matchSources })).body.value
  metadata.notes.s1 = '侧边栏' + '项目记录'.repeat(50) + '完成复核'
  const mixed = 'title:侧边栏 note:复核'
  const legacy = await search(mixed, false)
  const visible = await search(mixed, true)
  const row = visible.sessions[0]
  check('title and note use their own words, even when the title appears first in a long note',
    row?.fieldWords?.title.join() === '侧边栏' && row?.fieldWords?.note.join() === '复核' &&
    row?.noteMatch?.includes('完成复核') && !row.noteMatch.includes('侧边栏'))
  const again = await search(mixed, false)
  check('display fields and cached legacy rows stay separate with the same session order',
    !!row && !again.sessions[0]?.fieldWords && JSON.stringify(again.sessions) === JSON.stringify(legacy.sessions) &&
    row.id === legacy.sessions[0]?.id && again.totalMatches === visible.totalMatches)
  metadata.notes.s1 = '侧边栏🌟' + '前'.repeat(11) + '复核' + '后'.repeat(134) + '🌙结尾'
  const clipped = (await search('note:复核', true)).sessions[0]?.noteMatch
  check('neither edge of the note preview splits a surrogate pair',
    clipped?.isWellFormed() && clipped.startsWith('…🌟') && clipped.endsWith('后…') && clipped.includes('复核'))
  const overlap = await search('title:侧边栏 OR note:侧边栏 -title:侧边栏 OR -note:删除', true)
  check('a failed branch cannot supply a note through a shared word or a negative-only branch',
    overlap.sessions.some(s => s.id === 's1' && s.matched) && overlap.sessions.every(s => !s.noteMatch))
  const tagged = await search('tag:beacon OR -note:删除', true)
  check('only the positive tag supplies a display match', tagged.sessions.every(s => !s.matched && !s.noteMatch) &&
    tagged.sessions.some(s => s.id === 's2' && s.fieldWords?.tag?.join() === 'beacon' && s.tagMatches?.length === 1))
  const filtered = await search('in:demo', true)
  check('pure filters do not produce title witnesses', filtered.sessions.length > 0 &&
    filtered.sessions.every(s => !s.matched && s.fieldWords?.title.length === 0))
}
metadata.notes.s1 = 'updated annotation'
const changedNote = await post({ action: 'search', query: 'note-only', scope: 'note' })
check('metadata edits invalidate cached note hits without rebuilding', changedNote.body.value.sessions.length === 0)

const projectHit = (await post({ action: 'search', query: '文件树', scope: 'all', filters: { turns: 0, workspacePath: 'c:\\work\\demo\\' } })).body.value
check('workspace filter normalizes Windows case and separators', projectHit.sessions.length === 1 && projectHit.sessions[0].id === 's1')
const outsideProject = await post({ action: 'search', query: 'tag-only', scope: 'tag', filters: { turns: 0, workspacePath: 'C:/work/demo' } })
check('workspace filter also scopes metadata-only matches', outsideProject.body.value.sessions.length === 0)
const allProjects = await post({ action: 'search', query: '文件树', scope: 'all', filters: { turns: 0 } })
check('clearing the workspace filter restores other project matches', allProjects.body.value.sessions.some(row => row.id === 's2'))

const workspaces = [{ id: 'first', defaultEnvironmentId: 'a', sessionIds: ['s1'] }, { id: 'second', defaultEnvironmentId: 'b', sessionIds: ['s2'] }]
workspaceRegistry = {
  list: () => workspaces, environments: { mainDirectory: () => '/shared' },
  resolveBySession: id => workspaces.find(w => w.sessionIds.includes(id)),
}
const scopedSearch = async filters => (await post({ action: 'search', query: '文件树', scope: 'all', filters: { turns: 0, ...filters } })).body.value.sessions
check('shared path uses current environment, not header cwd', (await scopedSearch({ workspacePath: '/shared' })).length === 2)
check('ID isolates a project sharing its directory', (await scopedSearch({ workspaceId: 'second' })).map(s => s.id).join() === 's2')
workspaces[1].sessionIds = []
check('membership changes invalidate cached results without log changes', (await scopedSearch({ workspaceId: 'second' })).length === 0)
check('an unbound session with a cwd stays ungrouped', (await scopedSearch({ workspacePath: null })).some(s => s.id === 's2'))
workspaceRegistry = undefined

const blank = await post({ action: 'search', query: '   ', scope: 'all' })
check('blank: empty result', blank.body.value.sessions.length === 0 && blank.body.value.stats.indexed === 0)

const badScope = await post({ action: 'search', query: '侧边栏', scope: 'nonsense' })
check('unknown scope falls back to all', badScope.body.value.scope === 'all', badScope.body.value.scope)

const method = await post({ action: 'search' })
check('empty action body still answers', method.status === 200)

// #region file names ----------------------------------------------------------

const toolOffBefore = await post({ action: 'search', query: 'sb.css', scope: 'paragraph' })
check('tool-call files are off by default before enabling tool-call indexing', toolOffBefore.body.value.sessions.length === 0)

const enableToolsRes = await post({ action: 'options', includeTools: true })
check('options action enables tool-call indexing', enableToolsRes.status === 200 && enableToolsRes.body.value.toolsEnabled === true)
await post({ action: 'warm' })

const fileParagraphHit = await post({ action: 'search', query: 'sb.css', scope: 'paragraph' })
const fileRow = fileParagraphHit.body.value.sessions[0].questions[0].paragraphs.find((p) => p.kind === 'file')
check('paragraph scope matches a file name', fileRow !== undefined, JSON.stringify(fileParagraphHit.body.value.stats))
check('file row names the match', fileRow !== undefined && fileRow.matchedFiles[0] === 'sb.css', JSON.stringify(fileRow && fileRow.matchedFiles))
check('file row is not a text match', fileRow !== undefined && fileRow.textMatched === false)
check('file row carries the file for display', fileRow !== undefined && fileRow.outputFiles.includes('sb.css'))

const attachmentHit = await post({ action: 'search', query: 'notes.md', scope: 'question' })
check('question scope matches an attachment name', attachmentHit.body.value.sessions.length === 1, JSON.stringify(attachmentHit.body.value.stats))
check(
  'attachment hit reports the name',
  JSON.stringify(attachmentHit.body.value.sessions[0].questions[0].matchedFiles).includes('notes.md'),
)
check('attachment hit is not a text match', attachmentHit.body.value.sessions[0].questions[0].textMatched === false)

const sessionScopeFile = await post({ action: 'search', query: 'sb.css', scope: 'session' })
check('session scope ignores file names', sessionScopeFile.body.value.sessions.length === 0, JSON.stringify(sessionScopeFile.body.value.stats))

const readPath = await post({ action: 'search', query: 'guide.md', scope: 'all' })
check('read-tool paths are indexed', readPath.body.value.sessions.length === 1, JSON.stringify(readPath.body.value.stats))
/* The performance baseline lives in the reply: index build, pure match, and total. */
check(
  'stats carry the timing baseline',
  typeof readPath.body.value.stats.buildMs === 'number' &&
    typeof readPath.body.value.stats.matchMs === 'number' &&
    typeof readPath.body.value.stats.tookMs === 'number',
  JSON.stringify(readPath.body.value.stats),
)

const patched = await post({ action: 'search', query: 'panel.ts', scope: 'paragraph' })
check('apply_patch paths are indexed', patched.body.value.stats.paragraphs >= 1, JSON.stringify(patched.body.value.stats))

const untitled = await post({ action: 'search', query: '排序', scope: 'all' })
const untitledSession = untitled.body.value.sessions[0]
check(
  'untitled session falls back to its first question',
  untitledSession !== undefined && String(untitledSession.displayTitle).startsWith('帮我写一个排序函数'),
  JSON.stringify(untitledSession && untitledSession.displayTitle),
)

const refreshed = await post({ action: 'search', query: '侧边栏', scope: 'all', refresh: true })
check('refresh rebuilds and answers', refreshed.status === 200 && refreshed.body.ok === true)

/* The page polls status while the first build runs; it must report session counts. */
const statusNow = await post({ action: 'status' })
const statusValue = statusNow.body.value
check(
  'status reports build progress',
  statusValue.progress !== undefined && typeof statusValue.progress.total === 'number' && statusValue.progress.total >= 0,
  JSON.stringify(statusValue.progress),
)
check('status stays non-blocking', statusNow.status === 200, String(statusNow.status))

// #endregion

// #region turn numbering ------------------------------------------------------

const turnOne = await post({ action: 'search', query: '乙段', scope: 'paragraph' })
const turnOneSession = turnOne.body.value.sessions[0]
check(
  'turns: only the turn-aware Session matched',
  turnOne.body.value.sessions.length === 1 && turnOneSession.id === 's5',
  JSON.stringify(turnOne.body.value.sessions.map((s) => s.id)),
)
check('turns: the paragraph carries DSH Turn 1', turnOneSession.questions[0].number === 1, JSON.stringify(turnOneSession.questions[0].number))
check(
  'turns: paragraphs continue across one reply message',
  turnOneSession.questions[0].paragraphs[0].index === 2,
  JSON.stringify(turnOneSession.questions[0].paragraphs[0].index),
)

/* A file row names files; it must not take a paragraph number (the panel skips it the same way). */
const fileOnlyHit = await post({ action: 'search', query: 'sb.css', scope: 'paragraph' })
const fileOnlyParagraph = fileOnlyHit.body.value.sessions[0].questions[0].paragraphs[0]
check(
  'turns: a file row is not numbered',
  fileOnlyParagraph.kind === 'file' && fileOnlyParagraph.index === 0,
  JSON.stringify({ kind: fileOnlyParagraph.kind, index: fileOnlyParagraph.index }),
)
const afterFileHit = await post({ action: 'search', query: '具体做法', scope: 'paragraph' })
check(
  'turns: a text paragraph after a file row keeps its own number',
  afterFileHit.body.value.sessions[0].questions[0].paragraphs[0].index === 2,
  JSON.stringify(afterFileHit.body.value.sessions[0].questions[0].paragraphs[0].index),
)

const steering = await post({ action: 'search', query: '补充提问的锚点', scope: 'question' })
const steeringSession = steering.body.value.sessions[0]
check('turns: a second user message does not add a question row', steeringSession.questionTotal === 3, String(steeringSession.questionTotal))
check('turns: that message keeps Turn 2', steeringSession.questions[0].number === 2, String(steeringSession.questions[0].number))
check(
  'turns: the jump anchor is the message that matched',
  String(steeringSession.questions[0].anchor).includes('补充提问'),
  String(steeringSession.questions[0].anchor),
)

const emptyTurn = await post({ action: 'search', query: '无提问轮的段落锚点', scope: 'paragraph' })
const emptyQuestion = emptyTurn.body.value.sessions[0].questions[0]
check(
  'turns: a Turn without a user message stays searchable',
  emptyQuestion.number === 3 && emptyQuestion.paragraphs.length === 1,
  JSON.stringify([emptyQuestion.number, emptyQuestion.paragraphs.length]),
)
check('turns: it has no question text or question hit', emptyQuestion.matched === false && emptyQuestion.text === '')

/* A turn limit is counted in Turn numbers (maxTurn - N + 1), not in surviving rows. */
const gapWindow = await post({
  action: 'search',
  query: '己段回复',
  scope: 'paragraph',
  filters: { since: '', until: '', turns: 2 },
})
const gapQuestion = gapWindow.body.value.sessions[0] === undefined ? null : gapWindow.body.value.sessions[0].questions[0]
check(
  'turns: a 2-Turn window keeps the real Turn 9',
  gapQuestion !== null && gapQuestion.number === 9,
  JSON.stringify(gapQuestion && gapQuestion.number),
)
const gapDropped = await post({
  action: 'search',
  query: '戊段回复',
  scope: 'paragraph',
  filters: { since: '', until: '', turns: 2 },
})
check(
  'turns: the same window drops Turn 4',
  gapDropped.body.value.sessions.length === 0,
  JSON.stringify(gapDropped.body.value.sessions.map((s) => s.id)),
)

// #endregion

// #region recent queries ------------------------------------------------------

check('file row carries its turn', fileRow !== undefined && fileRow.turn === 1, JSON.stringify(fileRow && fileRow.turn))
check('file row carries its anchor', fileRow !== undefined && fileRow.anchor === 'sb.css', JSON.stringify(fileRow && fileRow.anchor))

const firstRecent = await post({ action: 'search', query: '侧边栏', scope: 'all' })
check(
  'search response carries history',
  Array.isArray(firstRecent.body.value.recent) && firstRecent.body.value.recent[0] === '侧边栏',
  JSON.stringify(firstRecent.body.value.recent),
)

const secondRecent = await post({ action: 'search', query: 'sb.css', scope: 'all' })
check('history keeps the newest first', secondRecent.body.value.recent[0] === 'sb.css', JSON.stringify(secondRecent.body.value.recent))
check('history keeps earlier entries', secondRecent.body.value.recent.includes('侧边栏'))

const listed = await post({ action: 'recent' })
check(
  'recent action returns the same list',
  JSON.stringify(listed.body.value.recent) === JSON.stringify(secondRecent.body.value.recent),
  JSON.stringify(listed.body.value.recent),
)

const historyFile = path.join(profileDir, 'plugin-data', 'conversation-search', 'recent.json')
check('history file written', fs.existsSync(historyFile), historyFile)

/* A fresh plugin instance reads the same file back: this is exactly what survives a restart. */
const routes2 = []
const ctx2 = {
  ...ctx,
  webServer: {
    register(definition) {
      routes2.push(definition)
      return () => {}
    },
  },
}
apply(ctx2)
let reloaded = ''
await routes2[0].handler(
  {
    method: 'POST',
    url: '/conversation-search/api',
    headers: {},
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify({ action: 'recent' }))
    },
  },
  { statusCode: 0, setHeader() {}, end(chunk) { reloaded = String(chunk || '') } },
)
check('a fresh instance reads the persisted history', JSON.parse(reloaded).value.recent[0] === 'sb.css', reloaded.slice(0, 200))

// #endregion

// #region warm-up and response cache -------------------------------------------

const warm = await post({ action: 'warm' })
check('warm returns the corpus size', typeof warm.body.value.sessions === 'number' && warm.body.value.sessions >= 4, JSON.stringify(warm.body.value))
check('warm reports a build time', typeof warm.body.value.buildMs === 'number', JSON.stringify(warm.body.value))

const firstCached = await post({ action: 'search', query: '侧边栏 折叠', scope: 'all' })
const secondCached = await post({ action: 'search', query: '侧边栏 折叠', scope: 'all' })
check('a first search is computed', firstCached.body.value.stats.cached !== true, JSON.stringify(firstCached.body.value.stats))
check('an identical search is served from the cache', secondCached.body.value.stats.cached === true, JSON.stringify(secondCached.body.value.stats))
check(
  'the cached response keeps the same hits',
  JSON.stringify(secondCached.body.value.sessions) === JSON.stringify(firstCached.body.value.sessions),
  'sessions differ',
)

// #endregion

// #region filter window -------------------------------------------------------

/** One local calendar date, `daysAgo` days before now. */
function dayString(daysAgo) {
  const date = new Date(NOW - daysAgo * DAY)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

const defaultWindow = await post({ action: 'search', query: '远古记录的锚点词语', scope: 'all' })
check('the default window drops a 40-day-old Turn', defaultWindow.body.value.sessions.length === 0, JSON.stringify(defaultWindow.body.value.stats))
check(
  'the response echoes the default window',
  defaultWindow.body.value.filters !== undefined && defaultWindow.body.value.filters.turns === 30,
  JSON.stringify(defaultWindow.body.value.filters),
)

const everything = await post({
  action: 'search',
  query: '远古记录的锚点词语',
  scope: 'all',
  filters: { since: '', until: '', turns: 0 },
})
check('cleared filters include the old Turn', everything.body.value.sessions.length === 1, JSON.stringify(everything.body.value.stats))

const lastTurnOnly = await post({
  action: 'search',
  query: '记录的',
  scope: 'all',
  filters: { since: '', until: '', turns: 1 },
})
check('the turn limit keeps only the newest Turn', lastTurnOnly.body.value.stats.questions === 1, JSON.stringify(lastTurnOnly.body.value.stats))
check(
  'a filtered Turn keeps its session ordinal',
  String(lastTurnOnly.body.value.sessions[0].questions[0].number) === '2',
  JSON.stringify(lastTurnOnly.body.value.sessions[0].questions[0].number),
)

const recentDates = await post({
  action: 'search',
  query: '记录的',
  scope: 'all',
  filters: { since: dayString(7), until: dayString(0), turns: 0 },
})
check('the date window keeps only the recent Turn', recentDates.body.value.stats.questions === 1, JSON.stringify(recentDates.body.value.stats))

const storedFilters = await post({ action: 'filters' })
check(
  'filters are persisted',
  storedFilters.body.value.filters !== undefined && storedFilters.body.value.filters.turns === 0,
  JSON.stringify(storedFilters.body.value.filters),
)

/* A window that was never customised follows today; a hand-picked range stays where it was put. */
const yesterday = dayString(1)
const rollingWindow = await post({
  action: 'search',
  query: '记录的',
  scope: 'all',
  filters: { since: dayString(14), until: dayString(1), turns: 0, rolling: true, savedOn: dayString(1) },
})
const rolledFilters = rollingWindow.body.value.filters
check(
  'a rolling window moves up to today',
  rolledFilters.until === dayString(0) && rolledFilters.since === dayString(13),
  JSON.stringify(rolledFilters),
)
const fixedWindow = await post({
  action: 'search',
  query: '记录的',
  scope: 'all',
  filters: { since: dayString(14), until: dayString(1), turns: 0, rolling: false, savedOn: '' },
})
const keptFilters = fixedWindow.body.value.filters
check(
  'a hand-picked window stays put',
  keptFilters.until === dayString(1) && keptFilters.since === dayString(14),
  JSON.stringify(keptFilters),
)
check('yesterday is before today', yesterday !== dayString(0), yesterday)

/* A two-week interval in a request is explicit. Only old saved defaults were unmarked. */
const past = { since: dayString(47), until: dayString(34) }
const historic = await indexTools.get('workbench_search').execute({
  action: 'query', query: '远古记录的锚点词语', scope: 'question', ...past,
}, agentRuntime)
check('an explicit 14-day tool query finds the old Turn',
  historic.totalMatches === 1 && historic.sessions[0].id === 's4' &&
  historic.filters.since === past.since && historic.filters.until === past.until,
  JSON.stringify(historic.filters))
const manual = (await post({
  action: 'search', query: '近期记录的独特标记', scope: 'question', filters: past,
})).body.value
check('a 14-day API query cannot silently include recent Turns',
  manual.totalMatches === 0 && manual.filters.rolling === false, JSON.stringify(manual.filters))

const legacyProfile = path.join(profileDir, 'legacy')
const legacyDirectory = path.join(legacyProfile, 'plugin-data', 'conversation-search')
fs.mkdirSync(legacyDirectory, { recursive: true })
fs.writeFileSync(path.join(legacyDirectory, 'filters.json'), JSON.stringify({ ...past, turns: 30 }))
const legacyApi = apply({ ...ctx, get: name => name === 'profileContext' ? { dir: legacyProfile } : ctx.get(name) })
const restoredDefault = (await legacyApi.preferences()).filters
check('an unmarked default in an old filter file still follows today',
  restoredDefault.rolling && restoredDefault.since === dayString(13) && restoredDefault.until === dayString(0),
  JSON.stringify(restoredDefault))

/* A fresh plugin instance reads the saved window back. */
const routes3 = []
apply({
  ...ctx,
  webServer: {
    register(definition) {
      routes3.push(definition)
      return () => {}
    },
  },
})
let savedWindow = ''
await routes3[0].handler(
  {
    method: 'POST',
    url: '/conversation-search/api',
    headers: {},
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify({ action: 'filters' }))
    },
  },
  { statusCode: 0, setHeader() {}, end(chunk) { savedWindow = String(chunk || '') } },
)
check('a fresh instance reads the saved window', JSON.parse(savedWindow).value.filters.turns === 0, savedWindow.slice(0, 200))

const stored = logs.find((entry) => entry.id === 's1')
const added = makeSession('s1', null, stored.header.cwd, [{ user: 'stored refresh marker' }]).events[0]
stored.events.push({ ...added, seq: stored.events.at(-1).seq + 1 })
await post({ action: 'warm' })
const storedRefresh = await post({ action: 'search', query: 'stored refresh marker' })
check('opening search re-reads a changed stored log', storedRefresh.body.value?.sessions.some((session) => session.id === 's1'))

await Promise.all([
  post({ action: 'search', query: 'concurrent marker one' }),
  post({ action: 'search', query: 'concurrent marker two' }),
])
const concurrentRecent = await post({ action: 'recent' })
const recentOnDisk = JSON.parse(fs.readFileSync(path.join(profileDir, 'plugin-data', 'conversation-search', 'recent.json'), 'utf8'))
for (const marker of ['concurrent marker one', 'concurrent marker two']) {
  check('concurrent searches keep ' + marker, concurrentRecent.body.value.recent.includes(marker) && recentOnDisk.includes(marker))
}

const unknownScope = await post({ action: 'search', query: '侧边栏', scope: 'constructor' })
check('unrecognized search scope uses all', unknownScope.body.value?.scope === 'all')


{
  const answer = Array.from({ length: 12 }, (_, i) => i % 6 ? '极轴复查' : '观测笔记').join('\n\n')
  logs.push(makeSession('reply-limits', '星图测试', '/search-limits', [
    { user: '赤道仪校准', replies: [{ text: answer }] },
    { user: '附件匹配', replies: [{ text: Array(8).fill('校核项').join('\n\n'), files: ['校核项.md'] }] },
  ]))
  logs.push(makeSession('row-sources', '按行显示', '/search-limits', [
    { user: '星图如何指向北斗？', files: ['北斗.txt', '星图.csv'], replies: [{ text: '星图里有北斗。', files: ['北斗.txt', '星图.csv'] }] },
    { user: '如何确定月面方位？', replies: [{ text: '月面方位，' + '记录角度。'.repeat(90) + '校对视野。' }] },
    { user: '光谱复核', replies: [{ text: Array(10).fill('光谱复核，分析色带。').join('\n\n') }] },
    { user: '计划', replies: [{ text: '木星土星。\n\n土星火星。' }] },
  ]))
  logs.push(makeTurnSession('turn-limits', '多轮测试', Array.from({ length: 13 }, (_, i) => ({
    number: i + 1, users: ['月相轨迹'], replies: ['月相轨迹、月相轨迹'],
  }))))
  await post({ action: 'warm' })
  const first = async (query, matchSources = true, order = 'time') =>
    (await post({ action: 'search', query, matchSources, order, filters: { turns: 0 } })).body.value.sessions[0].questions[0]
  for (const [query, shown, omitted] of [['赤道仪校准', 0, 0], ['观测笔记', 2, 0], ['极轴复查', 8, 2]]) {
    const row = await first(query)
    check('omitted results count only unseen matches for ' + query, row.paragraphTotal === 12 &&
      row.paragraphs.length === shown && (row.omittedMatches ?? 0) === omitted)
  }
  const mixed = await first('校核项', true, 'relevance')
  check('file hits also use the row limit', mixed.paragraphTotal === 8 && mixed.paragraphs.length === 8 && mixed.omittedMatches === 1)
  const old = await first('极轴复查', false)
  check('requests without Web display details keep the original totals and fields', old.paragraphTotal === 12 &&
    old.paragraphs.length === 8 && !('omittedMatches' in old))
  const turns = async matchSources =>
    (await post({ action: 'search', query: '月相轨迹', matchSources, filters: { turns: 0 } })).body.value.sessions[0]
  const clipped = await turns(true)
  check('the thirteenth turn contributes one question and two reply occurrences to the Web header',
    clipped.questions.length === 12 && clipped.omittedHits === 3)
  check('omitted hit totals are Web-only', !('omittedHits' in await turns(false)))
  const pair = 'q:北斗 p:星图'
  for (const order of ['time', 'relevance']) {
    const hit = await first(pair, true, order)
    check(order + ': only the matched part of each question and reply contributes highlights and counts',
      hit.highlightWords?.join() === '北斗' && hit.paragraphs[0].highlightWords?.join() === '星图' &&
      hit.paragraphs[0].hits === 1 && hit.fileWords?.every(words => !words.length))
    const legacy = await first(pair, false, order)
    check(order + ': callers without Web details keep legacy hits and payload',
      legacy.paragraphs[0].hits === 2 && !('highlightWords' in legacy) && !('fileWords' in legacy) &&
      !('highlightWords' in legacy.paragraphs[0]))
  }
  const later = await first('q:月面方位 p:校对视野')
  check('the reply excerpt starts near its own positive term', later.paragraphs[0].text.includes('校对视野'))
  const replyOnly = await first('p:北斗')
  check('the context question stays navigable without a keyword mark',
    replyOnly.anchor.includes('北斗') && replyOnly.highlightWords?.length === 0)
  const byFile = await first('q:北斗 file:星图')
  check('file words exclude question-only terms on both sides',
    JSON.stringify(byFile.fileWords) === '[[],["星图"]]' &&
    JSON.stringify(byFile.paragraphs[0].fileWords) === '[[],["星图"]]')
  const groups = await first('p:木星 OR p:土星 p:火星')
  check('a partial match to a different reply group is not highlighted',
    groups.paragraphs[0].highlightWords?.join() === '木星' && groups.paragraphs[0].hits === 1 &&
    groups.paragraphs[1].highlightWords?.join() === '土星,火星')
  const hidden = (await post({ action: 'search', query: 'q:光谱复核 p:色带', matchSources: true })).body.value.sessions[0]
  check('hidden replies also exclude question-only terms', hidden.omittedHits === 2 &&
    hidden.questions[0].paragraphs.every(row => row.hits === 1))
}

for (let index = 0; index < 425; index += 1) {
  const log = makeSession('scale-' + String(index).padStart(3, '0'), 'Other thread', '/search-scale', [
    { user: 'Some question', replies: [{ text: 'archive-wide reply marker' + (index === 424 ? ' unique overflow hit' : '') }] },
  ])
  log.header.createdAt = 999 - index
  logs.push(log)
}
const scaleRequest = { action: 'search', query: 'archive-wide reply marker', pageSize: 30, filters: { turns: 0 } }
await post({ action: 'warm' })
const scaleFirst = (await post(scaleRequest)).body.value
const scaleSecond = (await post({ ...scaleRequest, offset: scaleFirst.nextOffset, revision: scaleFirst.revision })).body.value
const scaleLast = (await post({ ...scaleRequest, offset: 420, revision: scaleFirst.revision })).body.value
const cold = (await post({ ...scaleRequest, query: 'unique overflow hit' })).body.value
check('pagination reports all 425 body hits', scaleFirst.totalMatches === 425 && scaleFirst.nextOffset === 30)
check('all pages share one order key and single-page results need none', typeof scaleFirst.pageOrder === 'string' &&
  scaleFirst.pageOrder === scaleSecond.pageOrder && scaleFirst.pageOrder === scaleLast.pageOrder && cold.pageOrder === undefined)
const ordered = { ...scaleRequest, query: 'title:"Other thread" OR note:priority', order: 'relevance' }
const beforeNote = (await post(ordered)).body.value
metadata.notes['scale-424'] = 'unrelated'
const unchanged = (await post(ordered)).body.value
metadata.notes['scale-424'] = 'priority'
const promoted = (await post(ordered)).body.value
check('a note can reorder matches without changing their number or the index', beforeNote.totalMatches === 425 &&
  beforeNote.totalMatches === promoted.totalMatches && beforeNote.revision === promoted.revision &&
  beforeNote.sessions[0].id === 'scale-000' && promoted.sessions[0].id === 'scale-424' &&
  beforeNote.pageOrder === unchanged.pageOrder && promoted.pageOrder !== beforeNote.pageOrder)
check('the second page has 30 distinct results', scaleSecond.sessions.length === 30 && !scaleSecond.sessions.some(row => scaleFirst.sessions.some(first => first.id === row.id)))
check('the last page includes cold sessions and terminates', scaleLast.sessions.length === 5 && scaleLast.nextOffset === null && scaleLast.sessions.at(-1)?.id === 'scale-424')
check('assistant content outside the hot cache remains searchable', cold.sessions[0]?.id === 'scale-424' && cold.totalMatches === 1 && cold.coverage.indexed > 400)

fs.rmSync(profileDir, { recursive: true, force: true })

// #endregion

if (failures.length > 0) {
  console.error('FAILURES:\n - ' + failures.join('\n - '))
  process.exit(1)
}
console.log('PASS: host corpus fold, scope semantics, files, and envelope')
