import { createSearchClient } from '../src/search/client.js'
/**
 * Headless smoke test for the dsh-chat-search client module.
 *
 * Loads client.js with a minimal React hook runtime and a fake Cordis context, then
 * exercises the real components: the sidebar panel (registration, search, grouping) and the
 * global page (registrations, scope chips, result tree, click-through).
 *
 * Run: node test/client.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const file = path.join(here, '..', 'src', 'search', 'client.js')
const code = fs.readFileSync(file, 'utf8')

globalThis.window = {}

// #region minimal DOM ----------------------------------------------------------

globalThis.document = {
  baseURI: 'http://dsh.test/',
  head: { appendChild() {} },
  body: {},
  documentElement: {},
  createElement: () => ({ dataset: {}, textContent: '', remove() {} }),
  createRange: () => ({ setStart() {}, setEnd() {}, getBoundingClientRect: () => ({ top: 0, height: 0 }) }),
  createTreeWalker: () => ({ nextNode: () => null }),
  querySelectorAll: () => [],
}
globalThis.NodeFilter = { SHOW_TEXT: 4 }

// #endregion

// #region minimal React runtime ------------------------------------------------

const states = new Map()
const refs = new Map()
const memos = new Map()
const effectDeps = new Map()
const cleanups = new Map()
let hooks = []
let hookIndex = 0
let dirty = false
let instance = 'default'

const shallowEqual = (a, b) =>
  Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))

const React = {
  createElement(type, props, ...children) {
    const merged = { ...(props || {}) }
    if (children.length > 0) merged.children = children
    return { type, props: merged, key: merged.key === undefined ? null : merged.key }
  },
  useState(initial) {
    const key = instance + '#' + hookIndex++
    if (!states.has(key)) states.set(key, typeof initial === 'function' ? initial() : initial)
    return [
      states.get(key),
      (value) => {
        const next = typeof value === 'function' ? value(states.get(key)) : value
        if (!Object.is(next, states.get(key))) {
          states.set(key, next)
          dirty = true
        }
      },
    ]
  },
  useRef(value) {
    const key = instance + '#' + hookIndex++
    if (!refs.has(key)) refs.set(key, { current: value })
    return refs.get(key)
  },
  useMemo(factory, deps) {
    const key = instance + '#' + hookIndex++
    const previous = memos.get(key)
    if (previous === undefined || !shallowEqual(previous.deps, deps)) {
      const value = factory()
      memos.set(key, { deps, value })
      return value
    }
    return previous.value
  },
  useCallback(fn, deps) {
    return React.useMemo(() => fn, deps)
  },
  useEffect(fn, deps) {
    hooks.push({ key: instance + '#' + hookIndex++, fn, deps })
  },
}

function renderComponent(name, Component, props) {
  instance = name
  hooks = []
  hookIndex = 0
  const tree = Component(props)
  for (const hook of hooks) {
    const previous = effectDeps.get(hook.key)
    if (previous !== undefined && shallowEqual(previous, hook.deps)) continue
    const cleanup = cleanups.get(hook.key)
    if (typeof cleanup === 'function') cleanup()
    const result = hook.fn()
    cleanups.set(hook.key, typeof result === 'function' ? result : undefined)
    effectDeps.set(hook.key, hook.deps)
  }
  return tree
}

/** Render, flush timers, and re-render until no state changed. */
async function settle(name, Component, props) {
  let tree = null
  for (let round = 0; round < 12; round += 1) {
    tree = renderComponent(name, Component, props)
    const changed = dirty
    dirty = false
    await new Promise((resolve) => setTimeout(resolve, 200))
    if (!changed && !dirty) {
      tree = renderComponent(name, Component, props)
      break
    }
  }
  dirty = false
  return tree
}

// #endregion

// #region fixtures -------------------------------------------------------------

const NOW = Date.now()
const DAY = 24 * 60 * 60 * 1000

const userNode = (key, turn, text, files, at) => ({
  key,
  kind: 'user',
  anchorSeq: 1,
  location: { kind: 'turn', turn: { turn, status: 'closed', start: { time: typeof at === 'number' ? at : NOW } } },
  data: {
    content: [
      { type: 'text', text },
      ...(files || []).map((name) => ({ type: 'file', attachment: { kind: 'file', name } })),
    ],
  },
})

const assistantNode = (key, turn, blocks, at) => ({
  key,
  kind: 'assistant-step',
  anchorSeq: 2,
  location: { kind: 'step', turn: { turn, status: 'closed', start: { time: typeof at === 'number' ? at : NOW } }, step: 1 },
  data: { step: 1, blocks },
})

const nodes = new Map()
const order = []
function add(node) {
  order.push(node.key)
  nodes.set(node.key, node)
}

add(userNode('n1', 1, '帮我把右侧边栏的宽度调整一下，并让文件树默认展开。', ['notes.md']))
add(
  assistantNode('n2', 1, [
    { kind: 'reasoning', text: '先看宽度变量，再看文件树的展开状态。' },
    { kind: 'text', text: '我已经调整了侧边栏宽度。\n\n具体做法是修改 sb-width 变量，并缓存用户偏好。\n\n另外文件树会默认展开。' },
    { kind: 'tool-call', name: 'write', callId: 'c1', argsRaw: '{"file_path":"src/sb.css"}' },
  ]),
)
/* A second reply message inside Turn 1: paragraph numbers must continue, not restart. */
add(assistantNode('n2b', 1, [{ kind: 'text', text: '补记一句话：那次改动之后没有回退。' }]))
add(userNode('n3', 2, '再来一次侧边栏宽度的调整，这次要记住上次的值。'))
add(
  assistantNode('n4', 2, [
    { kind: 'text', text: '侧边栏宽度现在会持久化了。' },
    { kind: 'text', text: '这一段落与搜索词无关。' },
  ]),
)
/* An old Turn: the default window must leave it out. */
const OLD = NOW - 40 * DAY
add(userNode('n5', 3, '这是远古标记的那一轮提问。', undefined, OLD))
add(assistantNode('n6', 3, [{ kind: 'text', text: '远古标记的回复内容在这里。' }], OLD))

// The DSH projection exposes lookup, not a complete Map.
const chatSnapshot = { order, nodes: { get: key => nodes.get(key) } }
const sessionSnapshot = { running: false, hasMore: false, loadingOlder: false }
/* Same Session, but with older history still unloaded: typing must not page it in. */
const sessionSnapshotOlder = { running: false, hasMore: true, loadingOlder: false }
const useChat = (selector) => selector(chatSnapshot)
const useSession = (selector) => selector(sessionSnapshot)
const useSessionOlder = (selector) => selector(sessionSnapshotOlder)

// #endregion

// #region fake Cordis context --------------------------------------------------

const zh = {
  'action.open': '检索当前对话',
  'tab.title': '对话检索',
  'placeholder': '输入关键词',
  'hint.title': '检索当前对话',
  'hint.body': '说明',
  'empty.title': '没有匹配的内容',
  'empty.body': '换个关键词',
  'group.turn': '第 {turn} 轮',
  'group.noQuestion': '（无提问文本）',
  'role.user': '提问',
  'role.assistant': '回复',
  'para.index': '第 {index} 段',
  'summary': '{turns} 组 · {matches} 条结果',
  'truncated': '仅显示前 {count} 条',
  'history.missing': '更早的历史尚未加载',
  'history.target': '正在加载到该段落 · 第 {pages} 页',
  'shortcut.conflict': '「全局搜索」的默认快捷键 {keys} 已被其它命令占用（{ids}）；可在 设置 → 通用设置 → 快捷键 里为它重新绑定',
  'shortcut.fallback': '「全局搜索」的默认快捷键被占用，已临时改用 {keys}；可在 设置 → 通用设置 → 快捷键 里改键',
  'history.load': '加载全部',
  'history.loading': '加载中…',
  'history.failed': '无法加载',
  'jump.missing': '尚未加载',
  'clear': '清空',
  'global.title': '全局搜索',
  'global.placeholder': '支持模糊搜索，多个关键词用空格分隔',
  'global.subtitle': '支持检索全部会话的标题、问题、段落与文件；结果按“会话 → 问题 → 段落”展开，点击即可打开会话并定位到对应位置。',
  'global.building': '正在建立索引…',
  'global.ready': '索引已就绪 · 共 {count} 个会话',
  'global.scope.label': '检索范围',
  'global.scope.all': '会话 + 问题 + 段落',
  'global.scope.sessionQuestion': '会话 + 问题',
  'global.scope.session': '仅会话',
  'global.scope.question': '仅问题',
  'global.scope.paragraph': '仅段落',
  'global.field.session': '会话标题',
  'global.field.question': '问题',
  'global.field.paragraph': '回复段落',
  'global.field.file': '改动文件',
  'global.field.error': '报错信息',
  'global.fieldTip.session': '匹配会话标题',
  'global.fieldTip.question': '匹配提问',
  'global.fieldTip.paragraph': '匹配回复段落',
  'global.fieldTip.file': '匹配改动文件',
  'global.fieldTip.error': '匹配报错信息',
  'global.syntax.btn': '语法',
  'global.syntax.tip': '查看与快捷插入搜索语法',
  'global.syntax.title': '搜索语法速查',
  'scope.selectAll': '全选',
  'scope.selectAllTip': '勾选全部检索范围',
  'scope.invert': '反选',
  'scope.invertTip': '反转当前勾选状态',
  'scope.noneHint': '请至少勾选一个检索范围',
  'panel.scopeTip.question': '匹配当前会话提问',
  'panel.scopeTip.paragraph': '匹配当前会话回复段落',
  'file.edited': '改动文件',
  'error.only': '报错',
  'global.scopeHint.all': '任一命中',
  'global.scopeHint.session': '只匹配会话标题',
  'global.search': '搜索',
  'global.idle': '输入关键词开始全局检索',
  'global.loading': '检索中…',
  'global.empty': '没有匹配的内容',
  'global.emptyBody': '换个关键词',
  'global.error': '检索失败',
  'global.retry': '重试',
  'global.pageRestarted': '搜索结果已更新，已返回第一页',
  'global.outputOff': '工具输出未纳入索引',
  'global.outputSettings': '查看索引设置',
  'global.stats': '{sessions} 个会话 · {questions} 个问题 · {paragraphs} 个段落 · {ms}ms',
  'global.indexed': '已索引 {count} 个会话',
  'global.truncated': '仅显示前 {count} 个会话',
  'global.untitled': '（无标题会话）',
  'global.session.matched': '标题命中',
  'global.session.counts': '{questions} 问 · {paragraphs} 段',
  'global.session.open': '打开会话',
  'filters.label': '筛选',
  'filters.since': '开始',
  'filters.until': '结束',
  'filters.turns': '最近轮次',
  'filters.unlimited': '不限',
  'filters.reset': '重置',
  'filters.modified': '已自定义',
  'filters.summary.range': '{since} ~ {until}',
  'filters.summary.turns': '最近 {count} 轮',
  'filters.summary.all': '全部范围',
  'panel.scope.label': '检索范围',
  'panel.scope.all': '全部',
  'panel.scope.question': '仅问题',
  'panel.scope.paragraph': '仅段落',
  'jump.title': '正在跳到第 {turn} 轮…',
  'jump.hint': '正在定位并高亮命中内容',
  'jump.label': '跳转',
  'jump.paraHint': '跳到这一段并高亮命中内容',
  'global.legend': '▾ 展开 / 收起 　 ↗ 点击跳到该段落并高亮',
  'global.refreshing': '正在重建索引…',
  'expand': '展开',
  'collapse': '收起',
  'global.question.label': '第 {number} 轮',
  'global.question.matched': '问题命中',
  'global.question.empty': '（无提问文本）',
  'global.paragraph.label': '第 {index} 段',
  'global.paragraph.hits': '{count} 处',
  'global.paragraph.more': '还有 {count} 条匹配未显示',
  'global.file.input': '输入',
  'global.file.output': '输出',
  'global.jumpFailed': '未能定位这条原文，请返回搜索结果重试。',
  'global.resultCount': '{count} 处命中',
  'global.question.jump': '跳到该问题',
  'open': '打开',
  'expandAll': '全部展开',
  'collapseAll': '全部收起',
  'panel.enter': '回车跳到第一条',
  'opening.title': '正在打开会话…',
  'opening.tip': '历史较长时需要一点时间',
  'file.only': '文件',
  'global.includeDeleted': '包含已删除会话',
  'global.refresh': '刷新索引',
  'global.widen': '补全默认检索范围',
  'global.widenField': '也搜索{field}',
  'global.useDefaults': '使用默认检索范围',
  'global.recent': '最近搜索',
  'global.firstIndex': '首次检索需要建立索引',
}
const t = (key, params) => {
  const text = zh[key] === undefined ? key : zh[key]
  return text.replace(/\{(\w+)\}/g, (_, name) => String(params && params[name] !== undefined ? params[name] : ''))
}

const registrations = []
let tabDefinition = null
const openedSessions = []
const openedTabs = []
const shortcutDefinitions = []
const services = {
  sidebarRightTabs: {
    register: (definition) => {
      tabDefinition = definition
      return () => {}
    },
    get: (kind) => (tabDefinition !== null && tabDefinition.kind === kind ? tabDefinition : undefined),
  },
  sidebarRight: {
    openTabIn(kind) {
      openedTabs.push(kind)
    },
    openTab(kind) {
      openedTabs.push(kind)
    },
  },
  sessions: { binding: () => ({ session: { loadOlder() {} } }) },
  uiWorkspace: {
    openSession(id) {
      openedSessions.push(id)
    },
  },
  layout: { selectPanel() {} },
  shortcuts: {
    /* Simulates another command already owning Ctrl+Shift+F. The plugin must not silently move away:
       it registers the command unbound and reports the key as taken. */
    platform: 'windows',
    register(definition) {
      const binding = definition.defaults === undefined ? null : definition.defaults['desktop:windows']
      if (binding !== null && binding !== undefined && binding.code === 'KeyF' && Array.isArray(binding.modifiers) && binding.modifiers.includes('shift')) {
        throw new Error('overlapping default binding')
      }
      shortcutDefinitions.push(definition)
      return () => {}
    },
    describeBinding(binding) {
      if (binding !== null && binding !== undefined && binding.code === 'KeyF' && Array.isArray(binding.modifiers) && binding.modifiers.includes('shift')) {
        return { keys: 'Ctrl+Shift+F', conflicts: ['another-plugin.split-session'], issue: undefined }
      }
      return { keys: 'Ctrl+F', conflicts: [], issue: undefined }
    },
  },
}

const ctx = {
  effect(fn) {
    const dispose = fn()
    return typeof dispose === 'function' ? dispose : () => {}
  },
  inject(deps, callback) {
    callback({ get: (name) => services[name], effect: ctx.effect })
    return { dispose() {} }
  },
  get: (name) => services[name],
  slots: {
    inject(name, callback) {
      const dispose = callback()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    register(options, Component) {
      registrations.push({ name: options.name, options, Component })
      return () => {}
    },
  },
  locale: { register: () => () => {}, bind: () => t },
}

// #endregion

// #region canned Host response ------------------------------------------------

const opened = []
let lastSearchBody = null
const pageOffsets = []
let rejectOutputChange
let outputQueries = 0
globalThis.fetch = async (url, init) => {
  const body = init === undefined || init.body === undefined ? {} : JSON.parse(init.body)
  if (String(url).includes('/dswb-msg-edit/state')) {
    return { ok: true, json: async () => ({ ok: true, inactive: [] }) }
  }
  if (String(url).includes('/archived-sessions/storage')) {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        totalBytes: 2 * 1024 * 1024,
        sessionCount: 3,
        sizedSessions: 3,
        unknownSessions: 0,
        workspaces: [{ key: 'C:/work/demo', path: 'C:/work/demo', title: 'demo', bytes: 2 * 1024 * 1024, sessions: 3, share: 1 }],
        top: [],
      }),
    }
  }
  if (body.action === 'search') lastSearchBody = body
  if (body.action === 'options' && body.includeOutputs) {
    return new Promise(resolve => {
      rejectOutputChange = () => resolve({
        ok: true, status: 200, json: async () => ({ ok: false, error: { message: '本次设置未保存' } }),
      })
    })
  }
  if (['status', 'start', 'activity'].includes(body.action)) {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        value: {
          ...(body.action === 'status' ? { sessions: 3, builtAt: 1000, buildMs: 12, dbBytes: 4096, maxBytes: null } : {}),
          progress: { active: false, done: 3, total: 3 }, error: null,
        },
      }),
    }
  }
  const query = typeof body.query === 'string' ? body.query : ''
  const value = {
    query,
    scope: body.scope || 'all',
    sessions: [
      {
        id: 's1',
        title: '侧边栏宽度调整',
        cwd: 'C:/work/demo',
        createdAt: 1000,
        matched: true,
        questionTotal: 2,
        paragraphTotal: 2,
        questions: [
          {
            seq: 1,
            number: 1,
            anchor: '帮我把右侧边栏的宽度调整一下',
            text: '帮我把右侧边栏的宽度调整一下',
            matched: true,
            inputFiles: ['notes.md'],
            paragraphTotal: 2,
            paragraphs: [
              {
                seq: 2,
                index: 1,
                turn: 1,
                kind: 'text',
                anchor: '我已经调整了侧边栏宽度。',
                text: '我已经调整了侧边栏宽度。',
                hits: 2,
                matched: true,
                textMatched: true,
                outputFiles: [],
                matchedFiles: [],
              },
              {
                seq: 2,
                index: 2,
                turn: 1,
                kind: 'file',
                anchor: 'sb.css',
                text: '',
                hits: 1,
                matched: true,
                textMatched: false,
                outputFiles: ['sb.css'],
                matchedFiles: ['sb.css'],
              },
            ],
          },
        ],
      },
    ],
    stats: { sessions: 1, questions: 1, paragraphs: 1, indexed: 3, truncated: false, tookMs: 7 },
    recent: body.action === 'recent' ? ['侧边栏'] : query === '' ? [] : [query],
  }
  if (query === '限量复核' || query === '仅两段') {
    const row = value.sessions[0]
    row.questions[0].paragraphTotal = 12
    if (query === '限量复核') {
      row.questions[0].omittedMatches = 2
      row.omittedHits = 5
    }
  }
  if (['note:侧边栏', 'title:侧边栏 OR -note:排除', 'note:复核 OR -tag:隐藏', 'in:demo'].includes(query)) {
    const row = value.sessions[0]
    row.questions = []
    row.matched = query !== 'note:侧边栏'
    row.highlightWords = query === 'in:demo' ? [] : [query.startsWith('note:复核') ? '复核' : '侧边栏']
    if (query !== 'in:demo') row.noteMatch = '侧边栏复核'
    if (query.includes('-tag:')) row.tagMatches = ['内部标签']
    if (body.matchSources) {
      row.fieldWords = { title: query.startsWith('title:') ? ['侧边栏'] : [] }
      if (query.startsWith('note:')) row.fieldWords.note = row.highlightWords
    }
    value.stats.questions = value.stats.paragraphs = 0
  }
  if (query === '翻页重排' || query === '旧版末页') {
    pageOffsets.push(body.offset)
    value.offset = body.offset
    value.pageSize = 1
    value.totalMatches = 2
    value.nextOffset = body.offset === 0 ? 1 : null
    if (query === '翻页重排') value.pageOrder = body.offset === 0 ? 'first' : 'changed'
    else if (pageOffsets.length > 1) {
      if (body.offset > 0) value.sessions = []
      value.totalMatches = 1
      value.nextOffset = null
    }
  }
  if (query === 'output:观测') {
    outputQueries++
    value.sessions = []
    value.stats.sessions = 0
    value.coverage = { indexed: 3, total: 3, outputDisabled: true }
  }
  if (query === '仅标题命中' && !body.fields?.includes('session')) {
    value.sessions = []
    value.stats.sessions = 0
  }
  return { ok: true, status: 200, json: async () => ({ ok: true, value }) }
}

// #endregion

// #region helpers --------------------------------------------------------------

const failures = []
const check = (label, condition, detail) => {
  if (!condition) failures.push(label + (detail === undefined ? '' : ' — ' + detail))
}

/** Depth-first search for an element with one class name, arrays included. */
function findNode(node, className) {
  if (node === null || node === undefined || node === false) return null
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findNode(child, className)
      if (found !== null) return found
    }
    return null
  }
  if (typeof node !== 'object') return null
  if (node.props && node.props.className === className) return node
  if (node.props && node.props.children !== undefined) return findNode(node.props.children, className)
  return null
}

/** Every node with exactly this className, in tree order. */
function findAll(node, className, out = []) {
  if (node === null || node === undefined || node === false) return out
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, className, out)
    return out
  }
  if (typeof node !== 'object') return out
  if (node.props && node.props.className === className) out.push(node)
  if (node.props && node.props.children !== undefined) findAll(node.props.children, className, out)
  return out
}

/** Every node whose className list contains this class (stateful variants add a second class). */
function findAllInClass(node, className, out = []) {
  if (node === null || node === undefined || node === false) return out
  if (Array.isArray(node)) {
    for (const child of node) findAllInClass(child, className, out)
    return out
  }
  if (typeof node !== 'object') return out
  if (node.props && typeof node.props.className === 'string' && node.props.className.split(/\s+/).includes(className)) {
    out.push(node)
  }
  if (node.props && node.props.children !== undefined) findAllInClass(node.props.children, className, out)
  return out
}

const flatten = (node, out = []) => {
  if (node === null || node === undefined || node === false) return out
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node))
    return out
  }
  if (Array.isArray(node)) {
    for (const child of node) flatten(child, out)
    return out
  }
  if (node.props && node.props.children !== undefined) flatten(node.props.children, out)
  return out
}

// #endregion

// #region run ------------------------------------------------------------------

const plugin = createSearchClient(React)

/* The CSS selector and the registry key must agree, or the native highlight silently paints nothing. */
const highlightRule = code.match(/::highlight\(([^)]+)\)/)
if (highlightRule === null || highlightRule[1] !== plugin.highlight) {
  console.error('FAIL: ::highlight() selector', highlightRule && highlightRule[1], '!= highlight name', plugin.highlight)
  process.exit(1)
}

/* Keyword marks and the arrival marker share one amber, distinct from every row background. */
if (!/::highlight\(dsh-chat-search\)\{[^}]*rgba\(255,\s*199,\s*0/.test(code)) {
  console.error('FAIL: the native highlight is not amber')
  process.exit(1)
}
if (!/\.dsh-cg-page mark\{[^}]*rgba\(255,\s*199,\s*0/.test(code)) {
  console.error('FAIL: page keyword marks are not amber')
  process.exit(1)
}
/* The landing marker is the left rail now; the old tinted block is gone on purpose. */
if (!/\.dsh-csearch-rail\{[^}]*rgba\(74,\s*144,\s*255/.test(code)) {
  console.error('FAIL: the landing rail is not blue')
  process.exit(1)
}
if (/data-dsh-csearch-selected/.test(code)) {
  console.error('FAIL: the removed paragraph-tint path is still in the source')
  process.exit(1)
}
/* Both lists mark "the row you opened last" with the same class. */
if (!/\.dsh-cg-para--picked\{[^}]*rgba\(74,\s*144,\s*255/.test(code)) {
  console.error('FAIL: the page does not mark the picked row')
  process.exit(1)
}
if (!/\.dsh-csearch-item--picked\{[^}]*rgba\(74,\s*144,\s*255/.test(code)) {
  console.error('FAIL: the panel does not mark the picked row')
  process.exit(1)
}

plugin.apply(ctx)

const byName = (name) => registrations.filter((entry) => entry.name === name)

check('header button registered', byName('conversation.session.header.utilities').length >= 2)
check(
  'jump runner registered',
  byName('conversation.session.header.utilities').some((entry) => entry.options.id === 'dsh-chat-search/tab:jump'),
)
check('left rail icon registered', byName('sidebar.panellist').some((entry) => entry.options.id === 'global-search'))
check('global page registered', byName('main').some((entry) => entry.options.key === 'global-search'))
check('tab type registered', tabDefinition !== null)
/* The start-page guide lists registered types that contribute a capsule; picking it opens the tab. */
const guide = tabDefinition === null ? undefined : tabDefinition.guide
check(
  'tab type contributes a guide capsule',
  Array.isArray(guide) && guide.length === 1 && guide[0].id === tabDefinition.id && guide[0].order > 0,
  JSON.stringify(guide),
)
check(
  'guide capsule has localized copy',
  Array.isArray(guide) && guide.length === 1 && typeof guide[0].title() === 'string' && typeof guide[0].description() === 'string',
  Array.isArray(guide) && guide.length === 1 ? JSON.stringify([guide[0].title(), guide[0].description()]) : 'no guide',
)
check(
  'guide capsule carries the search glyph',
  Array.isArray(guide) && guide.length === 1 && typeof guide[0].icon === 'function',
  Array.isArray(guide) && guide.length === 1 ? typeof guide[0].icon : 'no guide',
)
check('body registered under the type id', byName('sidebar.right.pane.tab').length === 1)

// #region in-conversation panel -----------------------------------------------

const bodyRegistration = byName('sidebar.right.pane.tab')[0]
const panelProps = {
  t,
  sessionId: 'session-1',
  useChat,
  useSession,
  requestOlder: () => true,
  ...bodyRegistration.options.inject('session-1'),
}

let panelTree = await settle('panel', bodyRegistration.Component, panelProps)
const panelInput = findNode(panelTree, 'dsh-csearch-input')
check('search input rendered', panelInput !== null)
if (panelInput !== null) panelInput.props.onChange({ target: { value: '侧边栏 宽度' } })
const beforeMatches = renderComponent('panel', bodyRegistration.Component, panelProps)
check('the panel waits for a completed search before announcing no matches',
  flatten(beforeMatches).join('').includes('检索中') && !flatten(beforeMatches).join('').includes('没有匹配'))
panelTree = await settle('panel', bodyRegistration.Component, panelProps)
const panelText = flatten(panelTree).join('|')
const panelPlain = panelText.replace(/\|/g, '')
check('turn 1 group', panelText.includes('第 1 轮'), panelText.slice(0, 200))
check('turn 2 group', panelText.includes('第 2 轮'), panelText.slice(0, 300))
check('summary reports 2 groups and 4 matches', panelText.includes('2 组 · 4 条结果'), panelText.slice(0, 300))
check('group header carries the question', panelPlain.includes('帮我把右侧边栏的宽度调整一下'), panelText.slice(0, 300))
check('reports paragraph position', panelText.includes('第 1 段'))
check('assistant role label', panelText.includes('回复'))
check('user role label', panelText.includes('提问'))
check('unrelated paragraph excluded', !panelText.includes('这一段落与搜索词无关'))
/* The registry reported another owner for Ctrl+Shift+F: the panel must say so instead of looking broken. */
check(
  'shortcut conflict names the command and the native keys',
  panelText.includes('「全局搜索」') && panelText.includes('Ctrl+Shift+F') && panelText.includes('another-plugin.split-session'),
  panelText.slice(0, 300),
)

/* The second reply message of Turn 1: paragraph numbers continue across messages, and the file
   row of the first message must not consume a number (the Host numbers paragraphs the same way). */
let offsetTree = await settle('panel-offset', bodyRegistration.Component, panelProps)
const offsetInput = findNode(offsetTree, 'dsh-csearch-input')
if (offsetInput !== null) offsetInput.props.onChange({ target: { value: '补记一句话' } })
offsetTree = await settle('panel-offset', bodyRegistration.Component, panelProps)
const offsetText = flatten(offsetTree).join('|')
check('a second reply message keeps its Turn', offsetText.includes('第 1 轮'), offsetText.slice(0, 200))
check(
  'paragraph numbers continue across reply messages',
  offsetText.includes('第 4 段'),
  offsetText.slice(0, 300),
)

/* Typing must not page history in: the conversation scrollport has to stay where the reader left it. */
let olderRequests = 0
const panelPropsOlder = {
  ...panelProps,
  useSession: useSessionOlder,
  requestOlder: () => {
    olderRequests += 1
    return true
  },
}
let olderTree = await settle('panel-older', bodyRegistration.Component, panelPropsOlder)
const olderInput = findNode(olderTree, 'dsh-csearch-input')
if (olderInput !== null) olderInput.props.onChange({ target: { value: '侧边栏 宽度' } })
olderTree = await settle('panel-older', bodyRegistration.Component, panelPropsOlder)
const olderText = flatten(olderTree).join('|')
check('typing does not page older history', olderRequests === 0, `requestOlder calls: ${olderRequests}`)
check('banner explains the truncated window', olderText.includes('更早的历史尚未加载'), olderText.slice(0, 300))

// #endregion

// #region global page ----------------------------------------------------------

const page = byName('main').find((entry) => entry.options.key === 'global-search')
const pageProps = {
  ...page.options.inject(),
  t,
  useSessions: (selector) => selector({ byId: { s1: { title: '侧边栏宽度调整', cwd: 'C:/work/demo' } } }),
  openTarget: (sessionId, jump) => opened.push({ sessionId, jump }),
}

let pageTree = await settle('page', page.Component, pageProps)
const pageInput = findNode(pageTree, 'dsh-cg-input')
check('global input rendered', pageInput !== null)
check('global input enables autoFocus', pageInput !== null && pageInput.props.autoFocus === true)
const submitBtn = findNode(pageTree, 'dsh-cg-submit')
check('clickable search button rendered', submitBtn !== null && typeof submitBtn.props.onClick === 'function')
const globalScopeChecks = findAll(pageTree, 'dsh-cg-scope-check')
check('extra search fields default off', globalScopeChecks.filter(n => n.props['data-checked'] === 'true').length === 5)
check('all seven scope checkboxes rendered with tooltips', globalScopeChecks.length === 7 && globalScopeChecks.every((n) => typeof n.props.title === 'string' && n.props.title.length > 0), String(globalScopeChecks.length))
const globalScopeActs = findAll(pageTree, 'dsh-cg-scope-act')
check('select-all and invert scope buttons rendered with tooltips', globalScopeActs.length === 2 && globalScopeActs.every((n) => typeof n.props.title === 'string' && n.props.title.length > 0), String(globalScopeActs.length))
check('storage space summary bar renders index and actual session storage (collapsed by default)', findNode(pageTree, 'dsh-cg-storage-bar') !== null && findNode(pageTree, 'dsh-cg-storage-panel') === null && flatten(pageTree).join('|').includes('2.0 MiB'))
check('syntax helper button rendered', findNode(pageTree, 'dsh-cg-syntax-btn') !== null)
/* The idle page polls a non-blocking status; a built index hides the first-index hint. */
const indexedIdleText = flatten(pageTree).join('|')
check('first-index hint hides once the index exists', !indexedIdleText.includes('首次检索需要建立索引'), indexedIdleText.slice(0, 220))
check(
  'placeholder explains the multi-keyword search',
  pageInput !== null && typeof pageInput.props.placeholder === 'string' && pageInput.props.placeholder.includes('支持模糊搜索'),
  pageInput === null ? 'no input' : String(pageInput.props.placeholder),
)
check('subtitle names the four match targets', indexedIdleText.includes('标题、问题、段落与文件'), indexedIdleText.slice(0, 260))

if (pageInput !== null) pageInput.props.onChange({ target: { value: '侧边栏' } })
pageTree = await settle('page', page.Component, pageProps)
const renderSearch = () => renderComponent('page', page.Component, pageProps)
const currentField = () => findNode(renderSearch(), 'dsh-cg-input').props
const editing = currentField()
check('the global field separates draft and committed text', typeof editing.onCompositionStart === 'function')
if (editing.onCompositionStart) {
  const previous = lastSearchBody
  editing.onCompositionStart({ target: { value: '侧边栏' } })
  currentField().onChange({ target: { value: 'cebianlan' }, nativeEvent: { isComposing: true } })
  const draft = await settle('page', page.Component, pageProps)
  check('the IME draft is visible without sending it to the host',
    findNode(draft, 'dsh-cg-input').props.value === 'cebianlan' && lastSearchBody === previous)
  check('no actionable rows during composition', findNode(draft, 'dsh-cg-session') === null)
  currentField().onCompositionEnd({ target: { value: '另一项' } })
  const waiting = renderSearch()
  check('a new word immediately detaches previous rows and totals',
    !findNode(waiting, 'dsh-cg-session') && !findNode(waiting, 'dsh-cg-stats'))
  currentField().onKeyDown({ key: 'Enter', preventDefault() {} })
  pageTree = await settle('page', page.Component, pageProps)
  check('a confirmed query starts on the first page', lastSearchBody.query === '另一项' && lastSearchBody.offset === 0)
  const nextTimer = () => new Promise(resolve => setTimeout(resolve, 0))
  currentField().onChange({ target: { value: '键入' }, nativeEvent: { inputType: 'insertText' } })
  renderSearch()
  await nextTimer()
  check('ordinary typing waits for further edits', lastSearchBody.query === '另一项')
  currentField().onKeyDown({ key: 'ArrowDown', preventDefault() {} })
  renderSearch()
  await nextTimer()
  check('Down immediately requests the edited words', lastSearchBody.query === '键入')
  currentField().onChange({ target: { value: '粘贴' }, nativeEvent: { inputType: 'insertFromPaste' } })
  renderSearch()
  await nextTimer()
  check('pasted text runs on the next timer', lastSearchBody.query === '粘贴')
  currentField().onChange({ target: { value: '侧边栏' } })
  check('a regular edit also retires the previous open button', !findNode(renderSearch(), 'dsh-cg-open'))
  pageTree = await settle('page', page.Component, pageProps)
}
{
  const toggle = index => findAll(renderSearch(), 'dsh-cg-scope-check')[index].props.children[0].props.onChange()
  const recover = () => findAllInClass(renderSearch(), 'dsh-cg-recover')[0]
  currentField().onChange({ target: { value: '仅标题命中' } })
  toggle(0)
  toggle(5)
  await settle('page', page.Component, pageProps)
  check('mixed custom fields offer just the missing title field', flatten(recover()).includes('也搜索会话标题'))
  recover().props.onClick()
  await settle('page', page.Component, pageProps)
  check('widening keeps selected summaries without adding tool output', lastSearchBody.fields.includes('summary') &&
    lastSearchBody.fields.includes('session') && !lastSearchBody.fields.includes('output'))
  for (let i = 0; i < 6; i++) toggle(i)
  check('no fields offers defaults instead of idle history', flatten(recover()).includes('使用默认检索范围') &&
    !findNode(renderSearch(), 'dsh-cg-recent'))
  recover().props.onClick()
  check('recovering keeps the current query', currentField().value === '仅标题命中')
  currentField().onChange({ target: { value: '侧边栏' } })
  pageTree = await settle('page', page.Component, pageProps)
}
{
  currentField().onChange({ target: { value: 'output:观测' }, nativeEvent: { inputType: 'insertFromPaste' } })
  const disabled = await settle('page', page.Component, pageProps)
  const text = flatten(disabled)
  check('disabled tool output offers settings without changing them', !text.includes('没有匹配的内容') &&
    text.includes('工具输出未纳入索引') && text.includes('查看索引设置') && !rejectOutputChange)
  const toggle = () => findAll(renderSearch(), 'dsh-cg-tools-toggle')[1].props.children[0].props
  const count = outputQueries
  toggle().onChange({ target: { checked: true } })
  const waiting = await settle('page', page.Component, pageProps)
  check('search waits for the tool output setting to take effect',
    toggle().disabled && !findNode(waiting, 'dsh-cg-stats') && outputQueries === count)
  rejectOutputChange()
  const failed = await settle('page', page.Component, pageProps)
  check('a failed save restores the previous option', !toggle().checked && !toggle().disabled &&
    flatten(failed).includes('本次设置未保存') && currentField().value === 'output:观测')
}
{
  const show = async query => {
    currentField().onChange({ target: { value: query }, nativeEvent: { inputType: 'insertFromPaste' } })
    const tree = await settle('page', page.Component, pageProps)
    return findAllInClass(tree, 'dsh-cg-session')[0]
  }
  const clipped = flatten(await show('限量复核'))
  check('hidden rows and their hit counts use different units',
    clipped.includes('10 处命中') && clipped.includes('还有 2 条匹配未显示'))
  check('unmatched replies do not create a hidden match badge',
    !flatten(await show('仅两段')).some(text => String(text).includes('未显示')))
  const note = await show('note:侧边栏')
  check('a note hit does not highlight the same word in a title',
    findNode(note, 'dsh-cg-session-title')?.props.children[0] === '侧边栏宽度调整' &&
    flatten(findNode(note, 'dsh-cg-detail')).join('').includes('侧边栏复核') && note.props['data-match-kind'] === 'metadata')
  const mixed = await show('title:侧边栏 OR -note:排除')
  check('a note used only by an exclusion stays hidden even when it contains the title word',
    !findNode(mixed, 'dsh-cg-detail') && mixed?.props['data-match-kind'] === 'title')
  const tag = await show('note:复核 OR -tag:隐藏')
  check('positive note remains visible without the excluded field or a spurious title hit',
    findAll(tag, 'dsh-cg-detail').length === 1 && !flatten(tag).includes('内部标签') &&
    !findAllInClass(tag, 'dsh-cg-kind-pill--title').length && flatten(tag).includes('1 处命中'))
  const filtered = await show('in:demo')
  check('a filter has no fabricated title hit or hit count', filtered?.props['data-match-kind'] === 'filter' &&
    !findNode(filtered, 'dsh-cg-hits') && !findAllInClass(filtered, 'dsh-cg-kind-pill--title').length)
}
for (const query of ['翻页重排', '旧版末页']) {
  pageOffsets.length = 0
  currentField().onChange({ target: { value: query }, nativeEvent: { inputType: 'insertFromPaste' } })
  const first = await settle('page', page.Component, pageProps)
  check(query + ': a fresh query does not inherit the restart notice', !flatten(first).includes('搜索结果已更新，已返回第一页'))
  findAll(first, 'dsh-cg-page-btn')[1].props.onClick()
  const restored = await settle('page', page.Component, pageProps)
  check(query + ': a changed page is fetched again from the start', pageOffsets.join() === '0,1,0' &&
    lastSearchBody.query === query && findNode(restored, 'dsh-cg-session') &&
    flatten(restored).includes('搜索结果已更新，已返回第一页'), [pageOffsets.join(), ...flatten(restored)].join('|').slice(0, 550))
}
currentField().onChange({ target: { value: '侧边栏' }, nativeEvent: { inputType: 'insertFromPaste' } })
pageTree = await settle('page', page.Component, pageProps)
const pageText = flatten(pageTree).join('|')
const pagePlain = pageText.replace(/\|/g, '')
const findTag = (node, tag) => {
  if (node === null || node === undefined || node === false) return null
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findTag(child, tag)
      if (found !== null) return found
    }
    return null
  }
  if (typeof node !== 'object') return null
  if (node.type === tag) return node
  if (node.props && node.props.children !== undefined) return findTag(node.props.children, tag)
  return null
}
check('session title shown', pagePlain.includes('侧边栏宽度调整'), pageText.slice(0, 300))
check('session path shown', pageText.includes('work/demo'))
check('session hit count shown', pageText.includes('5 处命中'), pageText.slice(0, 300))
check('expand and collapse controls shown', pageText.includes('全部展开') && pageText.includes('全部收起'))
check('question group shown', pageText.includes('第 1 轮'))
check('paragraph row shown', pageText.includes('第 1 段'), pageText.slice(0, 400))
check('snippet shown', pagePlain.includes('我已经调整了侧边栏宽度'), pageText.slice(0, 400))
check('hit count shown', pageText.includes('2 处'))
check('output file chip', pageText.includes('sb.css'))
check('input file chip', pageText.includes('notes.md'))
check('stats line shown', pageText.includes('1 个会话 · 1 个问题 · 1 个段落'), pageText.slice(0, 300))
check('file row is labelled', pageText.includes('文件'), pageText.slice(0, 400))
check('deleted snapshot control shown', pageText.includes('包含已删除会话'))
check('active scope hint shown', pageText.includes('任一命中'))
check('the legend explains expand vs jump', pageText.includes('↗ 点击跳到该段落'), pageText.slice(0, 400))
check('paragraph rows advertise the jump', findAll(pageTree, 'dsh-cg-go').length > 0)

const sessionTitle = findNode(pageTree, 'dsh-cg-session-title')
check('session title highlights the match', sessionTitle !== null && findTag(sessionTitle, 'mark') !== null)

const paragraphButton = findNode(pageTree, 'dsh-cg-para')
check('paragraph row is clickable', paragraphButton !== null)
if (paragraphButton !== null) paragraphButton.props.onClick()
check('click opens the session', opened.length === 1 && opened[0].sessionId === 's1', JSON.stringify(opened))
check(
  'jump carries the sequence and kind',
  opened.length === 1 && opened[0].jump !== null && opened[0].jump.seq === 2 && opened[0].jump.kind === 'paragraph',
  JSON.stringify(opened[0] && opened[0].jump),
)
check(
  'jump carries the query and scope for the panel mirror',
  opened.length === 1 && opened[0].jump.query === '侧边栏' && opened[0].jump.scope === 'all',
  JSON.stringify(opened[0] && opened[0].jump),
)
check(
  'jump carries the text anchor and turn',
  opened.length === 1 && opened[0].jump.anchor === '我已经调整了侧边栏宽度。' && opened[0].jump.turn === 1,
  JSON.stringify(opened[0] && opened[0].jump),
)
check(
  'jump carries the paragraph anchor for the selection marker',
  opened.length === 1 && opened[0].jump.paragraph === '我已经调整了侧边栏宽度。',
  JSON.stringify(opened[0] && opened[0].jump),
)
check(
  'jump mirrors the page filter window into the panel',
  opened.length === 1 && opened[0].jump.filters !== undefined && opened[0].jump.filters.turns === 30,
  JSON.stringify(opened[0] && opened[0].jump),
)

// #endregion

// #region real open path -------------------------------------------------------

/* The page's own injected opener: clicking "打开" must reach uiWorkspace.openSession. */
const liveProps = {
  ...page.options.inject(),
  t,
  useSessions: (selector) => selector({ byId: {} }),
}
let liveTree = await settle('page-live', page.Component, liveProps)
const liveInput = findNode(liveTree, 'dsh-cg-input')
if (liveInput !== null) liveInput.props.onChange({ target: { value: '侧边栏' } })
liveTree = await settle('page-live', page.Component, liveProps)
const openButton = findNode(liveTree, 'dsh-cg-open')
check('session open button rendered', openButton !== null)
if (openButton !== null) openButton.props.onClick()
check('open button reaches uiWorkspace.openSession', openedSessions.length === 1 && openedSessions[0] === 's1', JSON.stringify(openedSessions))

/* Close that transition before the mask cases below start from a clean state. */
const watcherEntry = byName('conversation.session.header.utilities').find((entry) => String(entry.options.id).endsWith(':open'))
renderComponent('watcher-prime', watcherEntry.Component, {
  sessionId: 's1',
  useSession: (selector) => selector({ openState: 'open' }),
})

// #endregion

// #region opening mask ---------------------------------------------------------

const overlay = byName('shell.overlay').find((entry) => entry.options.id === 'conversation-search:opening')
check('opening mask registered in the frame overlay', overlay !== undefined)
const watcher = byName('conversation.session.header.utilities').find((entry) => String(entry.options.id).endsWith(':open'))
check('opening watcher registered', watcher !== undefined)

let maskTree = await settle('mask', overlay.Component, { t })
check('mask hidden before any open', maskTree === null, JSON.stringify(flatten(maskTree)))

/* Click a paragraph through the real opener: the indicator must name the jump. */
const maskPageProps = { ...page.options.inject(), t, useSessions: (selector) => selector({ byId: {} }) }
let maskPage = await settle('page-mask', page.Component, maskPageProps)
const maskInput = findNode(maskPage, 'dsh-cg-input')
if (maskInput !== null) maskInput.props.onChange({ target: { value: '侧边栏' } })
maskPage = await settle('page-mask', page.Component, maskPageProps)
const maskParagraph = findNode(maskPage, 'dsh-cg-para')
if (maskParagraph !== null) maskParagraph.props.onClick()
maskTree = await settle('mask', overlay.Component, { t })
const maskText = flatten(maskTree).join('|')
check('the jump indicator names the target turn', maskText.includes('正在跳到第 1 轮'), maskText)
check('the jump indicator names the session', maskText.includes('侧边栏宽度调整'), maskText)
check('the jump indicator carries a live status role', maskTree !== null && maskTree.props.role === 'status')

/* The Session opening is only half the trip: a pending jump keeps the mask up. */
renderComponent('watcher', watcher.Component, {
  sessionId: 's1',
  useSession: (selector) => selector({ openState: 'open' }),
})
maskTree = await settle('mask', overlay.Component, { t })
check('mask stays while a jump is pending', maskTree !== null, JSON.stringify(flatten(maskTree)))

/* A failed open releases it immediately. */
renderComponent('watcher-failed', watcher.Component, {
  sessionId: 's1',
  useSession: (selector) => selector({ openState: 'error' }),
})
maskTree = await settle('mask', overlay.Component, { t })
check('a failed open replaces the progress spinner with an actionable alert',
  maskTree?.props.role === 'alert' && flatten(maskTree).join('').includes('返回搜索结果') &&
  findNode(maskTree, 'dsh-spin') === null, JSON.stringify(flatten(maskTree)))

// #endregion

// #region find shortcut --------------------------------------------------------

const findDefinition = shortcutDefinitions.find((definition) => definition.id === 'conversation-search.find')
check('find shortcut registered', findDefinition !== undefined, JSON.stringify(shortcutDefinitions.map((d) => d.id)))
check(
  'find shortcut binds Ctrl/Cmd+F',
  findDefinition !== undefined && findDefinition.defaults['desktop:windows'].code === 'KeyF' && findDefinition.defaults['desktop:windows'].modifiers[0] === 'primary',
)
/* The Web runtime only admits a short allow-list; a rejected web default throws before anything is
   stored, which would also drop the desktop binding. Keep the registry desktop-only. */
check(
  'find shortcut declares no web default',
  findDefinition !== undefined && Object.keys(findDefinition.defaults).every((key) => !key.startsWith('web:')),
  findDefinition === undefined ? 'no definition' : JSON.stringify(Object.keys(findDefinition.defaults)),
)
const resolution = findDefinition === undefined ? null : findDefinition.resolve()
check('find shortcut resolves as handled', resolution !== null && resolution.status === 'handled', JSON.stringify(resolution))
if (resolution !== null && resolution.status === 'handled') resolution.run()
check('find shortcut opens the search tab', openedTabs.includes('conversation-search'), JSON.stringify(openedTabs))

/* Ctrl+Alt+Q is taken in this mock. The plugin must NOT move itself to another key: it registers
   the command with no default (still listed and bindable) and reports who owns the combo. */
const globalDefinition = shortcutDefinitions.find((definition) => definition.id === 'conversation-search.global')
check('global shortcut registered', globalDefinition !== undefined, JSON.stringify(shortcutDefinitions.map((d) => d.id)))
check(
  'an owned default leaves the command unbound',
  globalDefinition !== undefined && Object.keys(globalDefinition.defaults).length === 0,
  globalDefinition === undefined ? 'no definition' : JSON.stringify(globalDefinition.defaults),
)
check(
  'global shortcut declares no web default',
  globalDefinition !== undefined && Object.keys(globalDefinition.defaults).every((key) => !key.startsWith('web:')),
  globalDefinition === undefined ? 'no definition' : JSON.stringify(Object.keys(globalDefinition.defaults)),
)

/* Escape is intentionally not ours: the right-sidebar host closes every tab with Ctrl+W and owns
   that tooltip, so the panel must not intercept the key. */
const escCalls = []
const escProps = {
  ...panelProps,
  closeTab: () => escCalls.push('fallback'),
  useTabInfo: () => ({ tab: { id: 'tab-under-test', actions: { close: () => escCalls.push('seat') } } }),
}
const escTree = await settle('panel-escape', bodyRegistration.Component, escProps)
const escRoot = findNode(escTree, 'dsh-csearch-root')
if (escRoot !== null && typeof escRoot.props.onKeyDown === 'function') {
  let prevented = false
  escRoot.props.onKeyDown({
    key: 'Escape',
    preventDefault: () => {
      prevented = true
    },
    stopPropagation: () => {},
  })
  check('Escape is left to the host', escCalls.length === 0 && !prevented, JSON.stringify(escCalls))
}

// #endregion

// #region file rows and page memory ------------------------------------------

const panelFileProps = {
  ...bodyRegistration.options.inject('session-1'),
  t,
  sessionId: 'session-1',
  useChat,
  useSession,
  requestOlder: () => true,
}
let panelFileTree = await settle('panel-file', bodyRegistration.Component, panelFileProps)
const panelFileInput = findNode(panelFileTree, 'dsh-csearch-input')
if (panelFileInput !== null) panelFileInput.props.onChange({ target: { value: 'sb.css' } })
panelFileTree = await settle('panel-file', bodyRegistration.Component, panelFileProps)
const panelFileText = flatten(panelFileTree).join('|')
check('panel finds a file name', panelFileText.includes('sb.css'), panelFileText.slice(0, 400))
check('panel labels the file row', panelFileText.includes('文件'), panelFileText.slice(0, 400))

if (pageInput !== null) pageInput.props.onChange({ target: { value: '' } })
pageTree = await settle('page', page.Component, pageProps)
const idleText = flatten(pageTree).join('|')
check('recent searches are offered', idleText.includes('最近搜索') && idleText.includes('侧边栏'), idleText.slice(0, 400))

// #endregion

// #region filter window --------------------------------------------------------

/* The panel starts from the default window, so the 40-day-old Turn is out of scope. */
const panelOldProps = {
  ...bodyRegistration.options.inject('session-1'),
  t,
  sessionId: 'session-1',
  useChat,
  useSession,
  requestOlder: () => true,
}
let panelOldTree = await settle('panel-old', bodyRegistration.Component, panelOldProps)
const panelOldInput = findNode(panelOldTree, 'dsh-csearch-input')
if (panelOldInput !== null) panelOldInput.props.onChange({ target: { value: '远古标记' } })
panelOldTree = await settle('panel-old', bodyRegistration.Component, panelOldProps)
const panelOldText = flatten(panelOldTree).join('|')
check('the default window hides an old Turn', !panelOldText.includes('远古标记的回复'), panelOldText.slice(0, 400))
check('the panel shows the editable window directly', findAllInClass(panelOldTree, 'dsh-filter-input').length >= 2)
check('the panel has no extra summary layer above the fields', findNode(panelOldTree, 'dsh-filter-toggle') === null)

panelOldTree = await settle('panel-old', bodyRegistration.Component, panelOldProps)
const dateInputs = () => findAllInClass(panelOldTree, 'dsh-filter-input').filter((node) => node.props.type === 'date')
check('opening the filter reveals the fields', dateInputs().length === 2, String(dateInputs().length))
check('the turn count field is present', findAllInClass(panelOldTree, 'dsh-filter-input').some((node) => node.props.type === 'number'))

let dateFields = dateInputs()
if (dateFields.length === 2) {
  dateFields[0].props.onChange({ target: { value: '' } })
  panelOldTree = await settle('panel-old', bodyRegistration.Component, panelOldProps)
  dateFields = dateInputs()
  dateFields[1].props.onChange({ target: { value: '' } })
  panelOldTree = await settle('panel-old', bodyRegistration.Component, panelOldProps)
  const numberField = findAllInClass(panelOldTree, 'dsh-filter-input').find((node) => node.props.type === 'number') || null
  if (numberField !== null) numberField.props.onChange({ target: { value: '' } })
  panelOldTree = await settle('panel-old', bodyRegistration.Component, panelOldProps)
}
const clearedText = flatten(panelOldTree).join('|')
check('clearing the window exposes the old Turn', clearedText.replace(/\|/g, '').includes('远古标记的回复内容'), clearedText.slice(0, 400))

/* Changed values are marked blue and only then does the reset become clickable. */
const restoredPanel = await settle('panel-restored', bodyRegistration.Component, panelOldProps)
check('reopening the same session retains the search window', flatten(restoredPanel).join('').includes('远古标记的回复内容'))
const filterProps = { ...panelProps, sessionId: 'session-fresh', ...bodyRegistration.options.inject('session-fresh') }
let freshFilterTree = await settle('panel-filters', bodyRegistration.Component, filterProps)
const freshToggle = findNode(freshFilterTree, 'dsh-filter-toggle')
if (freshToggle !== null) freshToggle.props.onClick()
freshFilterTree = await settle('panel-filters', bodyRegistration.Component, filterProps)
const freshReset = findNode(freshFilterTree, 'dsh-filter-reset')
check('reset is disabled while the window is untouched', freshReset !== null && freshReset.props.disabled === true, freshReset === null ? 'no reset' : String(freshReset.props.disabled))
const freshDate = findAllInClass(freshFilterTree, 'dsh-filter-input').find((node) => node.props.type === 'date') || null
if (freshDate !== null) freshDate.props.onChange({ target: { value: '2026-01-01' } })
const changedFilterTree = await settle('panel-filters', bodyRegistration.Component, filterProps)
const changedDates = findAllInClass(changedFilterTree, 'dsh-filter-input').filter((node) => node.props.type === 'date')
check(
  'a changed date is marked as modified',
  changedDates.some((node) => String(node.props.className).includes('dsh-filter-input--modified')),
  changedDates.map((node) => node.props.className).join(' / '),
)
const changedReset = findNode(changedFilterTree, 'dsh-filter-reset')
check('reset becomes clickable after a change', changedReset !== null && changedReset.props.disabled === false, changedReset === null ? 'no reset' : String(changedReset.props.disabled))
check('a changed window is labelled', flatten(changedFilterTree).join('|').includes('已自定义'), flatten(changedFilterTree).join('|').slice(0, 220))

const pageFilterBar = findNode(pageTree, 'dsh-filters')
check('the page shows the filter bar', pageFilterBar !== null, flatten(pageTree).join('|').slice(0, 300))
check(
  'the page request carries the window',
  lastSearchBody !== null && lastSearchBody.filters !== undefined && lastSearchBody.filters.turns === 30,
  JSON.stringify(lastSearchBody),
)

// #endregion

// #region mirrored search and panel scope --------------------------------------

/* A panel scope limits which side of the exchange is searched. */
const scopeProps = {
  ...bodyRegistration.options.inject('session-1'),
  t,
  sessionId: 'session-1',
  useChat,
  useSession,
  requestOlder: () => true,
}
let scopeTree = await settle('panel-scope', bodyRegistration.Component, scopeProps)
const scopeInput = findNode(scopeTree, 'dsh-csearch-input')
if (scopeInput !== null) scopeInput.props.onChange({ target: { value: '侧边栏' } })
scopeTree = await settle('panel-scope', bodyRegistration.Component, scopeProps)
check(
  'scope checkboxes appear with a query',
  findAll(scopeTree, 'dsh-csearch-scope-check').length === 2 && findAll(scopeTree, 'dsh-csearch-scope-act').length === 2,
  String(findAll(scopeTree, 'dsh-csearch-scope-check').length),
)
check('the default scope shows both sides', flatten(scopeTree).join('|').replace(/\|/g, '').includes('我已经调整了侧边栏宽度'))
check('panel rows advertise the jump', findAll(scopeTree, 'dsh-csearch-go').length > 0)

const renderFind = () => renderComponent('panel-scope', bodyRegistration.Component, scopeProps)
const pressFind = (shiftKey = false) => {
  findNode(renderFind(), 'dsh-csearch-input').props.onKeyDown({ key: 'Enter', shiftKey, preventDefault() {} })
  return findAllInClass(renderFind(), 'dsh-csearch-item--picked')[0]?.key
}
scopeInput.props.onChange({ target: { value: '持久化 OR 回退' } })
check('immediate Enter uses the new query, not a result of the previous edit', pressFind() === 'n2b:1')
check('Enter moves to the next result', pressFind() === 'n4:1')
check('Shift+Enter moves back relative to the selected row', pressFind(true) === 'n2b:1')
scopeInput.props.onChange({ target: { value: '问题：上次 回复：回退' } })
check('mixed field syntax can land on the matching answer', pressFind() === 'n2b:1')
check('mixed field syntax also lists the contributing question', pressFind() === 'n3:1')
scopeInput.props.onChange({ target: { value: 'q:宽度 p:侧边栏' } })
pressFind()
const directed = renderFind()
const marked = className => findAll(directed, className).map(row => flatten(findTag(row, 'mark')).join(''))
check('the panel header and each item mark their own field only',
  marked('dsh-csearch-question').join() === '宽度,宽度' &&
  marked('dsh-csearch-snippet').join() === '宽度,侧边栏,宽度,侧边栏' && !findNode(directed, 'dsh-csearch-hits'))
scopeInput.props.onChange({ target: { value: 'p:侧边栏' } })
pressFind()
check('a context question does not borrow the answer highlight',
  findAll(renderFind(), 'dsh-csearch-question').every(row => findTag(row, 'mark') === null))
scopeInput.props.onChange({ target: { value: '侧边栏' } })
scopeTree = await settle('panel-scope', bodyRegistration.Component, scopeProps)

const scopeChecks = findAll(scopeTree, 'dsh-csearch-scope-check')
if (scopeChecks.length === 2) {
  // Uncheck the second checkbox (replies) so only questions remain.
  const replyInput = scopeChecks[1].props.children[0]
  replyInput.props.onChange({ target: { checked: false } })
  scopeTree = await settle('panel-scope', bodyRegistration.Component, scopeProps)
}
const questionOnlyText = flatten(scopeTree).join('|')
const questionOnlyPlain = questionOnlyText.replace(/\|/g, '')
check('the question-only scope drops replies', !questionOnlyPlain.includes('我已经调整了侧边栏宽度'), questionOnlyText.slice(0, 300))
check(
  'the question-only scope keeps the question',
  questionOnlyPlain.includes('帮我把右侧边栏的宽度调整一下'),
  questionOnlyText.slice(0, 300),
)

// #endregion

// #region panel opener ---------------------------------------------------------

const openerEntry = byName('conversation.session.header.utilities').find((entry) => String(entry.options.id).endsWith(':panel'))
check('panel opener registered', openerEntry !== undefined)
if (openerEntry !== undefined) {
  openedTabs.length = 0
  page.options.inject().openTarget(
    's9',
    {
      seq: 9,
      kind: 'paragraph',
      words: ['锚点'],
      anchor: '锚点段落',
      paragraph: '锚点段落',
      turn: 3,
      query: '锚点',
      scope: 'all',
      filters: { since: '', until: '', turns: 3 },
    },
    '测试会话',
  )
  check('a jump opens the tab immediately', openedTabs.includes('conversation-search'), JSON.stringify(openedTabs))

  openedTabs.length = 0
  renderComponent('panel-opener', openerEntry.Component, {
    ...openerEntry.options.inject('s9'),
    sessionId: 's9',
    useSession: (selector) => selector({ openState: 'open' }),
  })
  check(
    'the opener re-issues the tab once the Session reports open',
    openedTabs.includes('conversation-search'),
    JSON.stringify(openedTabs),
  )
}

// #endregion

for (const cleanup of cleanups.values()) cleanup?.()

if (failures.length > 0) {
  console.error('FAILURES:\n - ' + failures.join('\n - '))
  process.exit(1)
}
console.log('PASS: registrations, in-conversation panel, global page tree, and click-through')
