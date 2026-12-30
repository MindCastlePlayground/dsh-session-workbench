import { editsAt } from '../message-edit/targets.js'
import { switchEdits, VERSION_CHANGE } from '../message-edit/switch.js'
import { activeSidechatId, openSidechat, requestSidechat } from '../sidechat/navigation.js'
import { resolveBranchPointAnchor } from '../manager/client/logic.js'
import { extractHighlightWords, fieldMatchWords, matchingSearchClauses, matchesTextForField, parseSearchQuery } from './query-syntax.js'
import { landingExcerpt, messageSeq, nextMatch, resolveSearchNode, searchRow } from './landing.js'
import { extraLowercaseUnits, firstHitOffset, originalOffset, sliceText } from './text-offsets.js'

// Keep DSH's access check and primary matches. A disabled native index is
// explicitly distinguishable from permission, transport and query failures.
export function installSidebarSearch(sessions, post, onMatches) {
  if (typeof sessions?.search !== 'function' || !Object.isExtensible(sessions)) return () => {}
  const own = Object.getOwnPropertyDescriptor(sessions, 'search')
  const native = sessions.search
  async function search(query, signal) {
    onMatches?.(query, new Map())
    const result = await native.call(this, query, signal)
    signal?.throwIfAborted()
    const disabled = !result.ok && result.error?.code === 'gateway/internal'
      && result.error.message?.includes('session search is disabled')
    if (!result.ok && !disabled) return result
    const limit = sessions.searchResultLimit || 20
    const items = result.ok ? [...result.value.items] : []
    if (items.length >= limit || (!disabled && !/\p{Script=Han}/u.test(query))) return result
    let extra
    try {
      extra = await post({ action: 'sidebar', query }, signal)
    } catch (error) {
      if (disabled || signal?.aborted || error?.name === 'AbortError') throw error
      console.warn('[conversation-search] sidebar supplement failed')
      return result
    }
    signal?.throwIfAborted()
    const seen = new Set(items.map(item => item.sessionId))
    const targets = new Map()
    // The native workspace browser excludes side children in deriveSearchResults.
    // Attribute a side-only hit to its visible source, keeping main hits first.
    for (const item of extra.items) {
      if (item.origin === 'side' || seen.has(item.sessionId)) continue
      if (item.target) targets.set(item.sessionId, item)
      items.push(item)
      seen.add(item.sessionId)
    }
    for (const item of extra.items) {
      if (item.origin !== 'side' || !item.parentSession || seen.has(item.parentSession)) continue
      if (item.target) targets.set(item.parentSession, item)
      items.push({ sessionId: item.parentSession, snippet: '侧聊 · ' + item.snippet })
      seen.add(item.parentSession)
    }
    onMatches?.(query, targets)
    return { ok: true, value: {
      items: items.slice(0, limit), hasMore: !!result.value?.hasMore || extra.hasMore || items.length > limit,
    } }
  }
  if (!Reflect.set(sessions, 'search', search)) return () => {}
  return () => {
    if (sessions.search !== search) return
    if (own) Object.defineProperty(sessions, 'search', own)
    else delete sessions.search
  }
}

export function createSearchClient(React) {
  const h = React.createElement
  const { useCallback, useEffect, useMemo, useRef, useState } = React
  const useLayoutEffect = React.useLayoutEffect ?? useEffect
  let navigation

  /** Locale namespace owned by this plugin. */
  const NS = 'conversationSearch'
  /** The tab type's implementation id: also the key its body and chip register under. */
  const TAB_ID = 'dsh-chat-search/tab'
  /** The tab kind the header button opens through the right-sidebar controller. */
  const TAB_KIND = 'conversation-search'
  /** Custom Highlight name for the arrival marker. */
  const HIGHLIGHT = 'dsh-chat-search'
  /** Custom Highlight name for the paragraph the jump landed on (a different colour from HIGHLIGHT). */
  const SELECTED = 'dsh-chat-search-selected'
  /** How much of a paragraph's text identifies it, matching the Host's ANCHOR_CHARS. */
  const PARAGRAPH_ANCHOR_CHARS = 80
  /** Shown in the UI so a stale client module is visible at a glance; test/build asserts it. */
  const BUILD = typeof __PLUGIN_VERSION__ === 'string' ? 'v' + __PLUGIN_VERSION__ : 'dev'

  /** Diagnostics are off unless the reader opts in from DevTools. */
  function debugEnabled() {
    return globalThis.__dshChatSearchDebug === true
  }

  function debugLog(message, detail) {
    if (!debugEnabled()) return
    if (typeof console === 'undefined' || typeof console.debug !== 'function') return
    console.debug(`[dsh-chat-search] ${message}`, detail)
  }

  /**
   * Dev-only probe, so a report can say what the browser actually sees instead of guessing:
   * `__dshChatSearchProbe()` in DevTools returns the build, whether this build's CSS is loaded,
   * and what (if anything) carries the paragraph marker right now.
   */
  function installProbe() {
    if (typeof window === 'undefined') return
    const probe = () => {
      let pickedRuleLoaded = false
      try {
        const sheets = document.styleSheets || []
        for (let index = 0; index < sheets.length; index += 1) {
          const rules = sheets[index].cssRules || []
          for (let rule = 0; rule < rules.length; rule += 1) {
            if (String(rules[rule].selectorText || '').indexOf('--picked') >= 0) pickedRuleLoaded = true
          }
        }
      } catch (error) {
        /* A cross-origin sheet cannot be read; the flag stays false and says so. */
      }
      return {
        build: BUILD,
        pickedRuleLoaded,
        /* Which marker path is live right now, so a lag report can be answered without guessing. */
        nativeHighlight: typeof CSS !== 'undefined' && CSS !== null && Boolean(CSS.highlights),
        overlayBoxes: highlightBoxes.length,
        jumpMs: jumpTiming.lastMs,
        /* The last landing, so "clicked but nothing moved" can be answered with numbers. */
        jump: jumpTiming.last,
        reasserts: jumpTiming.reasserts,
        /* Which command already owns our default combo, when the registry says so. */
        shortcutConflict: shortcutNotice,
        followingTail: (() => {
          try {
            return document.querySelector('[data-chat-following-tail]') !== null
          } catch (error) {
            return null
          }
        })(),
        rail: railElement === null ? null : {
          display: getComputedStyle(railElement).display,
          left: getComputedStyle(railElement).left,
          top: getComputedStyle(railElement).top,
          height: getComputedStyle(railElement).height,
          visibility: getComputedStyle(railElement).visibility,
        },
      }
    }
    window.__dshChatSearchProbe = probe
    return () => {
      if (window.__dshChatSearchProbe === probe) delete window.__dshChatSearchProbe
    }
  }
  /** Any deliberate scroll after a jump cancels the landing replays. */
  function registerUserScrollWatch() {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => {}
    const mark = () => {
      cancelLanding()
    }
    const events = ['wheel', 'touchmove', 'keydown']
    for (const name of events) window.addEventListener(name, mark, { capture: true, passive: true })
    return () => {
      for (const name of events) window.removeEventListener(name, mark, true)
    }
  }

  /** Result and highlight budgets keep one search bounded on a very long log. */
  const MAX_RESULTS = 200
  const MAX_WORD_HITS = 60
  /** Tool-argument keys that name a file; `name` stays out because tools use it for labels. */
  const PATH_KEYS = ['path', 'file_path', 'filePath', 'filepath', 'target', 'filename']
  const NAME_KEYS = ['title', 'name', 'filename', 'file_name', 'path']
  const MAX_FILES = 6
  const SEARCH_DEBOUNCE_MS = 140
  const LOAD_PAGE_DELAY_MS = 120
  const MAX_PAGE_REQUESTS = 400
  /** The left rail's global-search panel id: also the `main` key it renders under. */
  const PANEL_ID = 'global-search'
  /** The Host route the global page posts to. */
  const GLOBAL_ROUTE = 'conversation-search/api'
  /** Default server-paged global search page size (bounded by Host MAX_RESULT_SESSIONS). */
  const DEFAULT_PAGE_SIZE = 20
  /** How long typing waits before a global request goes out. */
  const GLOBAL_DEBOUNCE_MS = 320
  /** The jump indicator never outlives a stalled jump. */
  const OPENING_TIMEOUT_MS = 20_000
  /** Global search fields. Summaries and tool output are explicit opt-ins. */
  const GLOBAL_SCOPE_FIELDS = [
    { id: 'session', label: 'global.field.session', tip: 'global.fieldTip.session' },
    { id: 'question', label: 'global.field.question', tip: 'global.fieldTip.question' },
    { id: 'paragraph', label: 'global.field.paragraph', tip: 'global.fieldTip.paragraph' },
    { id: 'file', label: 'global.field.file', tip: 'global.fieldTip.file' },
    { id: 'error', label: 'global.field.error', tip: 'global.fieldTip.error' },
    { id: 'summary', label: 'global.field.summary', tip: 'global.fieldTip.summary' },
    { id: 'output', label: 'global.field.output', tip: 'global.fieldTip.output' },
  ]
  const DEFAULT_GLOBAL_FIELD_IDS = ['session', 'question', 'paragraph', 'file', 'error']
  const ALL_GLOBAL_FIELD_IDS = GLOBAL_SCOPE_FIELDS.map((f) => f.id)
  const PANEL_SCOPE_FIELDS = [
    { id: 'question', label: 'panel.scope.question', tip: 'panel.scopeTip.question' },
    { id: 'paragraph', label: 'panel.scope.paragraph', tip: 'panel.scopeTip.paragraph' },
  ]
  const ALL_PANEL_FIELD_IDS = PANEL_SCOPE_FIELDS.map((f) => f.id)
  function scopeFromFields(fields) {
    const set = new Set(Array.isArray(fields) ? fields : ALL_GLOBAL_FIELD_IDS)
    if (ALL_GLOBAL_FIELD_IDS.every((id) => set.has(id))) return 'all'
    if (set.size === 1) return [...set][0]
    if (set.size === 2 && set.has('session') && set.has('question')) return 'session-question'
    return 'all'
  }
  function panelScopeFromFields(fields) {
    const set = new Set(Array.isArray(fields) ? fields : ALL_PANEL_FIELD_IDS)
    if (set.has('question') && set.has('paragraph')) return 'all'
    if (set.has('question')) return 'question'
    if (set.has('paragraph')) return 'paragraph'
    return 'none'
  }
  function panelFieldsFromScope(scope) {
    if (scope === 'question') return ['question']
    if (scope === 'paragraph') return ['paragraph']
    return ALL_PANEL_FIELD_IDS.slice()
  }

  const zh = {
    'meta.title': '会话搜索',
    'tab.title': '会话搜索',
    'tab.guideDesc': '在当前会话里搜索聊天记录、段落与文件名',
    'action.open': '检索当前对话',
    'placeholder': '输入关键词，检索本对话全部消息',
    'hint.title': '检索当前对话',
    'hint.body': '输入关键词后，结果会按「提问 → 段落」归类；点击任意结果即可跳到对话中的对应位置。多个关键词用空格分隔，需同时出现。',
    'empty.title': '没有匹配的内容',
    'empty.body': '换个关键词，或加载更早的历史后再试一次。',
    'group.turn': '第 {turn} 轮',
    'group.noQuestion': '（无输入文本）',
    'role.user': '输入',
    'role.assistant': '输出',
    'para.index': '第 {index} 段',
    'summary': '{turns} 组 · {matches} 条结果',
    'truncated': '结果较多，仅显示前 {count} 条',
    'history.missing': '更早的历史尚未加载，检索可能不完整',
    'shortcut.conflict': '「全局搜索」的默认快捷键 {keys} 已被其它命令占用（{ids}）；可在 设置 → 通用设置 → 快捷键 里为它重新绑定',
    'shortcut.fallback': '「全局搜索」的默认快捷键被占用，已临时改用 {keys}；可在 设置 → 通用设置 → 快捷键 里改键',
    'history.target': '正在加载到该段落 · 第 {pages} 页',
    'history.load': '加载全部',
    'history.loading': '加载中…',
    'history.failed': '无法自动加载更早的历史',
    'jump.missing': '该内容尚未加载，请先加载全部历史',
    'clear': '清空',
    'panel.scope.label': '检索范围',
    'panel.scope.all': '全部',
    'panel.scope.question': '输入',
    'panel.scope.paragraph': '输出',
    'panel.scopeTip.question': '匹配当前会话中的用户输入文本与附件',
    'panel.scopeTip.paragraph': '匹配当前会话中的助手输出段落与文件记录',
    'scope.selectAll': '全选',
    'scope.selectAllTip': '勾选全部检索范围',
    'scope.invert': '反选',
    'scope.invertTip': '反转当前检索范围的勾选状态',
    'scope.none': '未选范围',
    'scope.noneHint': '请至少勾选一个检索范围',
    'global.title': '全局搜索',
    /* The rail is icon-only: this longer label is the tooltip/aria text, so the scope is clear
       next to the panel tab that is named 会话搜索. */
    'global.railLabel': '全局搜索 · 所有会话',
    'global.placeholder': '支持模糊搜索与语法：空格(且)、OR(或)、-排除、"短语"、file:、error:',
    'global.subtitle': '按会话查找消息、文件和报错。可单独搜索压缩摘要和工具输出。',
    'global.field.session': '会话标题',
    'global.field.question': '输入',
    'global.field.paragraph': '输出',
    'global.field.file': '改动文件',
    'global.field.error': '报错信息',
    'global.field.summary': '压缩摘要',
    'global.field.output': '工具输出',
    'global.field.note': '备注',
    'global.field.tag': '标签',
    'global.fieldTip.summary': '搜索压缩检查点的正文，可用 summary: 指定',
    'global.fieldTip.output': '搜索工具返回的文本，可用 output: 指定',
    'global.outputIndex': '索引工具输出',
    'global.outputTip': '开启后会在本机保存工具返回的文本，可能包含敏感信息并增加磁盘占用。',
    'global.outputOff': '工具输出未纳入索引',
    'global.outputSettings': '查看索引设置',
    'global.surface': '消息范围',
    'global.all': '全部记录',
    'global.current': '当前上下文',
    'global.shadowed': '已被替换',
    'global.log-only': '仅日志',
    'global.order': '排序',
    'global.time': '默认时间顺序',
    'global.relevance': '相关度优先',
    'trace.label': '查看事件来源',
    'trace.sourceEventSeqs': '来源',
    'trace.replacementChain': '后续替换',
    'trace.replacedEventSeqs': '替换了',
    'trace.derivedEventSeqs': '派生事件',
    'global.fieldTip.session': '匹配会话标题（也可用 title: 语法）',
    'global.fieldTip.question': '匹配用户输入文本与附件（也可用 q: 语法）',
    'global.fieldTip.paragraph': '匹配助手输出的正文段落（也可用 reply: 语法）',
    'global.fieldTip.file': '匹配对话中读取、改动或附件涉及的文件记录（也可用 file: 语法；工具改动文件需开启工具调用索引）',
    'global.fieldTip.error': '匹配「本轮结束」错误与工具调用报错信息（也可用 error: 语法）',
    'global.syntax.btn': '语法',
    'global.syntax.tip': '查看与快捷插入搜索语法',
    'global.syntax.title': '搜索语法速查（点击示例插入）',
    'file.edited': '改动文件',
    'error.only': '报错',
    'global.building': '正在建立核心索引（标题 / 输入 / 输出）…',
    'global.includeInactive': '包含未选中的编辑版本',
    'global.inactive': '未选中版本',
    'global.includeDeleted': '包含已删除会话',
    'global.deleted': '已删除',
    'global.ready': '核心索引已就绪 · 共 {count} 个会话',
    'global.scope.label': '检索范围',
    'global.scope.all': '会话 + 输入 + 输出',
    'global.scope.sessionQuestion': '会话 + 输入',
    'global.scope.session': '仅会话',
    'global.scope.question': '仅输入',
    'global.scope.paragraph': '仅输出',
    'global.scopeHint.all': '任一检索字段命中',
    'global.scopeHint.session-question': '只匹配会话标题与输入文本',
    'global.scopeHint.session': '只匹配会话标题',
    'global.scopeHint.question': '只匹配输入文本',
    'global.scopeHint.paragraph': '只匹配输出段落',
    'global.scopeHint.file': '只匹配改动与涉及文件记录',
    'global.scopeHint.error': '只匹配报错信息',
    'global.scopeHint.summary': '只匹配压缩摘要',
    'global.scopeHint.output': '只匹配工具输出',
    'global.scopeHint.filterOnly': '仅按筛选条件显示会话',
    'global.search': '搜索',
    'global.idle': '输入关键词开始全局检索',
    'global.loading': '检索中…',
    'global.composing': '选字后搜索',
    'global.indexSettings': '索引设置',
    'global.defaultFields': '标题、问答等',
    'global.empty': '没有匹配的内容',
    'global.partialEmpty': '已索引的内容中没有匹配项',
    'global.partialBody': '部分会话未能读取或更新，结果可能不完整。',
    'global.partialRetry': '重试更新索引',
    'global.limitedBody': '部分记录已截断，未收录的内容无法检索。',
    'global.emptyBody': '换个关键词，或放宽日期/轮次筛选。',
    'global.error': '检索失败',
    'global.retry': '重试',
    'global.stats': '{sessions} 个会话 · {questions} 条输入 · {paragraphs} 段输出 · {ms}ms',
    'global.indexed': '已索引 {count} 个会话',
    'global.truncated': '部分会话仅显示前几条命中，可在会话中继续查找',
    'global.locate': '定位',
    'global.untitled': '（无标题会话）',
    'global.session.matched': '标题命中',
    'global.session.counts': '{questions} 输入 · {paragraphs} 输出',
    'global.session.open': '打开会话',
    'global.question.label': '第 {number} 轮',
    'global.question.matched': '输入命中',
    'global.question.empty': '（无输入文本）',
    'global.paragraph.label': '第 {index} 段',
    'global.paragraph.hits': '{count} 处',
    'global.paragraph.more': '还有 {count} 条匹配未显示',
    'global.file.input': '输入',
    'global.file.output': '输出',
    'global.sideFailed': '未能在右侧边栏打开这条侧聊。',
    'global.sourceFailed': '未能定位到开启侧聊的主会话轮次。',
    'global.jumpFailed': '未能定位这条原文，请返回搜索结果重试。',
    'global.resultCount': '{count} 处命中',
    'global.question.jump': '跳到该输入',
    'open': '打开',
    'expandAll': '全部展开',
    'collapseAll': '全部收起',
    'expand': '展开',
    'collapse': '收起',
    'panel.enter': '回车下一条 · Shift + 回车上一条',
    'panel.prev': '上一条', 'panel.next': '下一条',
    'opening.title': '正在打开会话…',
    'opening.tip': '历史较长时需要一点时间',
    'jump.title': '正在跳到第 {turn} 轮…',
    'jump.hint': '正在定位并高亮命中内容',
    'global.legend': '点击正文定位原文，点击「查看事件来源」追踪替换关系。',
    'global.refreshing': '正在刷新索引',
    'global.refreshingHint': '正在建立索引…',
    'jump.label': '跳转',
    'jump.paraHint': '跳到这一段并高亮命中内容',
    'file.only': '文件',
    'global.refresh': '刷新索引',
    'global.widen': '补全默认检索范围',
    'global.widenField': '也搜索{field}',
    'global.useDefaults': '使用默认检索范围',
    'global.recent': '最近搜索',
    'global.firstIndex': '首次检索需要建立索引，可能稍慢',
    'global.progress': '正在建立核心索引（标题 / 输入 / 输出）· {done}/{total} 个会话',
    'global.stage.migrate.progress': '正在迁移旧版索引 · {done}/{total} 个会话',
    'global.stage.backfill.progress': '正在补全迁移索引数据 · {done}/{total} 个会话',
    'global.stage.extras.progress': '正在异步加载其余数据（报错与附件）· {done}/{total} 个会话',
    'global.stage.tools.progress': '正在更新工具索引 · {done}/{total} 个会话',
    'command.find': '在对话中查找',
    'command.global': '全局搜索（所有会话）',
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
    'global.coverage.ratio': '已索引 {indexed}/{total} 个会话',
    'global.coverage.unreadable': '{count} 未读取',
    'global.coverage.retained': '{count} 个会话未完整更新，内容可能过时',
    'global.coverage.limited': '{count} 已截断',
    'global.coverage.title': '索引覆盖范围：已索引 {indexed} / 共 {total} 个会话（未读取 {unreadable}，日志截断 {limited}）',
    'global.section.content': '对话内容命中',
    'global.section.titleOnly': '仅标题命中',
    'global.section.details': '标题、备注或标签命中',
    'global.badge.content': '正文命中',
    'global.badge.titleOnly': '仅标题',
    'global.matchSummary': '{turns} 轮 · {snippets} 条片段',
    'global.pager.label': '搜索结果分页',
    'global.pager.range': '第 {from}–{to} 个，共 {total} 个会话',
    'global.pager.page': '第 {page} / {pages} 页',
    'global.pager.prev': '上一页',
    'global.pager.next': '下一页',
    'global.revisionChanged': '索引已更新',
    'global.pageRestarted': '搜索结果已更新，已返回第一页',
  }

  const en = {
    'meta.title': 'Session search',
    'tab.title': 'Session search',
    'tab.guideDesc': 'Search this conversation by paragraph or file name',
    'action.open': 'Search this conversation',
    'placeholder': 'Type keywords to search every message',
    'hint.title': 'Search this conversation',
    'hint.body': 'Results are grouped by question and paragraph. Click a result to jump to that spot. Separate several keywords with spaces; all of them must appear.',
    'empty.title': 'No matches',
    'empty.body': 'Try another keyword, or load older history first.',
    'group.turn': 'Turn {turn}',
    'group.noQuestion': '(no input text)',
    'role.user': 'Input',
    'role.assistant': 'Output',
    'para.index': 'Paragraph {index}',
    'summary': '{turns} groups · {matches} matches',
    'truncated': 'Showing the first {count} matches',
    'history.missing': 'Older history is not loaded, so results may be incomplete',
    'shortcut.conflict': 'The default shortcut for "Global search", {keys}, is already used by {ids}; rebind it in Settings → General → Shortcuts',
    'shortcut.fallback': 'The default shortcut for "Global search" was taken; using {keys} for now. Rebind it in Settings → General → Shortcuts.',
    'history.target': 'Loading up to that paragraph · page {pages}',
    'history.load': 'Load all',
    'history.loading': 'Loading…',
    'history.failed': 'Could not load older history',
    'jump.missing': 'That message is not loaded yet; load all history first',
    'clear': 'Clear',
    'panel.scope.label': 'Search in',
    'panel.scope.all': 'All',
    'panel.scope.question': 'Inputs',
    'panel.scope.paragraph': 'Outputs',
    'panel.scopeTip.question': 'Match user inputs and attachments in this conversation',
    'panel.scopeTip.paragraph': 'Match assistant output paragraphs and file records in this conversation',
    'scope.selectAll': 'Select all',
    'scope.selectAllTip': 'Check every searchable scope',
    'scope.invert': 'Invert',
    'scope.invertTip': 'Invert the current scope selection',
    'scope.none': 'No scope selected',
    'scope.noneHint': 'Select at least one search scope',
    'global.title': 'Global search',
    'global.railLabel': 'Global search · all sessions',
    'global.placeholder': 'Search with syntax: spaces (AND), OR, -exclude, "phrase", file:, error:',
    'global.subtitle': 'Find messages, files and errors across sessions. Optionally include summaries and tool output.',
    'global.field.session': 'Titles',
    'global.field.question': 'Inputs',
    'global.field.paragraph': 'Outputs',
    'global.field.file': 'Edited files',
    'global.field.error': 'Errors',
    'global.field.summary': 'Summaries',
    'global.field.output': 'Tool output',
    'global.field.note': 'Notes',
    'global.field.tag': 'Tags',
    'global.fieldTip.summary': 'Search compaction checkpoints with summary:',
    'global.fieldTip.output': 'Search tool response text with output:',
    'global.outputIndex': 'Index tool output',
    'global.outputTip': 'Indexing saves tool responses locally. They may contain sensitive information and use more disk space.',
    'global.outputOff': 'Tool output is not indexed',
    'global.outputSettings': 'View index settings',
    'global.surface': 'Message scope',
    'global.all': 'All records',
    'global.current': 'Current context',
    'global.shadowed': 'Replaced',
    'global.log-only': 'Log only',
    'global.order': 'Sort',
    'global.time': 'Default time order',
    'global.relevance': 'Most relevant',
    'trace.label': 'Trace event',
    'trace.sourceEventSeqs': 'Sources',
    'trace.replacementChain': 'Replaced by',
    'trace.replacedEventSeqs': 'Replaced events',
    'trace.derivedEventSeqs': 'Derived events',
    'global.fieldTip.session': 'Match session titles (or use title:)',
    'global.fieldTip.question': 'Match user inputs and attachments (or use q:)',
    'global.fieldTip.paragraph': 'Match assistant output paragraphs (or use reply:)',
    'global.fieldTip.file': 'Match read, edited, or attached file records (or use file:; enable tool-call indexing for tool edits)',
    'global.fieldTip.error': 'Match turn-end errors and tool error messages (or use error:)',
    'global.syntax.btn': 'Syntax',
    'global.syntax.tip': 'Show and insert search syntax examples',
    'global.syntax.title': 'Search syntax quick reference (click to insert)',
    'file.edited': 'Edited file',
    'error.only': 'Error',
    'global.building': 'Building core index (titles / inputs / outputs)…',
    'global.includeInactive': 'Include inactive edits',
    'global.inactive': 'Inactive edit',
    'global.includeDeleted': 'Include deleted sessions',
    'global.deleted': 'Deleted',
    'global.ready': 'Core index ready · {count} sessions',
    'global.scope.label': 'Scope',
    'global.scope.all': 'Session + input + output',
    'global.scope.sessionQuestion': 'Session + input',
    'global.scope.session': 'Session only',
    'global.scope.question': 'Input only',
    'global.scope.paragraph': 'Output only',
    'global.scopeHint.all': 'Match any search field',
    'global.scopeHint.session-question': 'only session titles and input text are matched',
    'global.scopeHint.session': 'only session titles are matched',
    'global.scopeHint.question': 'only input text is matched',
    'global.scopeHint.paragraph': 'only output paragraphs are matched',
    'global.scopeHint.file': 'only edited and referenced files are matched',
    'global.scopeHint.error': 'only error messages are matched',
    'global.scopeHint.summary': 'Only compaction summaries',
    'global.scopeHint.output': 'Only tool output',
    'global.scopeHint.filterOnly': 'Showing sessions that match the filters',
    'global.search': 'Search',
    'global.idle': 'Type keywords to search every session',
    'global.loading': 'Searching…',
    'global.composing': 'Search starts when you finish typing',
    'global.indexSettings': 'Index settings',
    'global.defaultFields': 'Titles, messages and more',
    'global.empty': 'No matches',
    'global.partialEmpty': 'No matches in indexed content',
    'global.partialBody': 'Some sessions could not be read or updated. Results may be incomplete.',
    'global.partialRetry': 'Retry index update',
    'global.limitedBody': 'Some logs were truncated. Content outside the index cannot be searched.',
    'global.emptyBody': 'Try another keyword, or widen the date/turn filter.',
    'global.error': 'Search failed',
    'global.retry': 'Retry',
    'global.stats': '{sessions} sessions · {questions} inputs · {paragraphs} outputs · {ms}ms',
    'global.indexed': '{count} sessions indexed',
    'global.truncated': 'Some results are shortened. Open the conversation to see more matches.',
    'global.locate': 'Jump',
    'global.untitled': '(untitled session)',
    'global.session.matched': 'title match',
    'global.session.counts': '{questions} in · {paragraphs} out',
    'global.session.open': 'Open',
    'global.question.label': 'Turn {number}',
    'global.question.matched': 'input match',
    'global.question.empty': '(no input text)',
    'global.paragraph.label': 'Paragraph {index}',
    'global.paragraph.hits': '{count} hits',
    'global.paragraph.more': '{count} more matching items not shown',
    'global.file.input': 'in',
    'global.file.output': 'out',
    'global.sideFailed': 'Could not open this side chat in the right sidebar.',
    'global.sourceFailed': 'Could not locate the turn that opened this side chat.',
    'global.jumpFailed': 'Could not locate this message. Return to search results to retry.',
    'global.resultCount': '{count} hits',
    'global.question.jump': 'Jump to this input',
    'open': 'Open',
    'expandAll': 'Expand all',
    'collapseAll': 'Collapse all',
    'expand': 'Expand',
    'collapse': 'Collapse',
    'panel.enter': 'Enter for next · Shift + Enter for previous',
    'panel.prev': 'Previous result', 'panel.next': 'Next result',
    'opening.title': 'Opening session…',
    'opening.tip': 'Longer histories take a moment',
    'jump.title': 'Jumping to turn {turn}…',
    'jump.hint': 'Locating and highlighting the match',
    'global.legend': 'Select a message to jump to it or trace an event to see its sources.',
    'global.refreshing': 'Refreshing…',
    'global.refreshingHint': 'Building the index…',
    'jump.label': 'Jump',
    'jump.paraHint': 'Jump to this paragraph and highlight the match',
    'file.only': 'File',
    'global.refresh': 'Refresh index',
    'global.widen': 'Add default search fields',
    'global.widenField': 'Also search {field}',
    'global.useDefaults': 'Use default search fields',
    'global.recent': 'Recent',
    'global.firstIndex': 'The first search builds the index, so it may take a moment',
    'global.progress': 'Building core index (titles / inputs / outputs) · {done}/{total} sessions',
    'global.stage.migrate.progress': 'Migrating existing index · {done}/{total} sessions',
    'global.stage.backfill.progress': 'Backfilling migrated index data · {done}/{total} sessions',
    'global.stage.extras.progress': 'Loading remaining data (errors & attachments) · {done}/{total} sessions',
    'global.stage.tools.progress': 'Indexing tool data · {done}/{total} sessions',
    'command.find': 'Find in conversation',
    'command.global': 'Global search (all sessions)',
    'filters.label': 'Filter',
    'filters.since': 'From',
    'filters.until': 'To',
    'filters.turns': 'Last turns',
    'filters.unlimited': 'Unlimited',
    'filters.reset': 'Reset',
    'filters.modified': 'Custom',
    'filters.summary.range': '{since} ~ {until}',
    'filters.summary.turns': 'last {count} turns',
    'filters.summary.all': 'All',
    'global.coverage.ratio': '{indexed}/{total} sessions indexed',
    'global.coverage.unreadable': '{count} unreadable',
    'global.coverage.retained': '{count} incomplete updates, results may be out of date',
    'global.coverage.limited': '{count} truncated',
    'global.coverage.title': 'Index coverage: {indexed} of {total} sessions indexed ({unreadable} unreadable, {limited} truncated logs)',
    'global.section.content': 'Conversation matches',
    'global.section.titleOnly': 'Title-only matches',
    'global.section.details': 'Title, note or tag matches',
    'global.badge.content': 'Content',
    'global.badge.titleOnly': 'Title only',
    'global.matchSummary': '{turns} turns · {snippets} snippets',
    'global.pager.label': 'Search result pagination',
    'global.pager.range': 'Showing {from}–{to} of {total} sessions',
    'global.pager.page': 'Page {page} of {pages}',
    'global.pager.prev': 'Previous',
    'global.pager.next': 'Next',
    'global.revisionChanged': 'Index updated',
    'global.pageRestarted': 'Results changed. Back on the first page.',
  }

  const SEARCH_CSS = [
    '.dsh-csearch-btn{box-sizing:border-box;appearance:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;flex:none;transition:background-color .14s ease,color .14s ease}',
    '@media (hover:hover){.dsh-csearch-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}',
    '.dsh-csearch-btn:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover))}',
    '.dsh-csearch-btn:disabled{opacity:.4;cursor:default}',
    '.dsh-csearch-btn:focus-visible,.dsh-csearch-clear:focus-visible,.dsh-cg-clear:focus-visible,.dsh-csearch-banner button:focus-visible,.dsh-cg-scope:focus-visible,.dsh-cg-jump-btn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4f6ef7));outline-offset:1px}',
    '.dsh-csearch-btn svg{width:16px;height:16px}',
    '.dsh-csearch-title{display:inline-flex;align-items:center;gap:5px;min-width:0}',
    '.dsh-csearch-title svg{width:13px;height:13px;flex:none;color:var(--dsw-alias-label-secondary)}',
    '.dsh-csearch-root{display:flex;flex-direction:column;min-height:0;height:100%;font-size:var(--dsh-content-font-size-secondary,13px);color:var(--dsw-alias-label-primary)}',
    '.dsh-csearch-head{flex:none;display:flex;flex-direction:column;gap:8px;padding:12px 12px 10px;border-bottom:.5px solid var(--dsw-alias-border-l1)}',
    /* Mirrors the host's own search field (插件 → 发现): hairline l3, 12px radius, hover l2,
       focus business-primary. Brand-primary is a different token and left the border black. */
    '.dsh-csearch-field{display:flex;align-items:center;gap:6px;height:34px;padding:0 6px 0 10px;border:.5px solid var(--dsw-alias-border-l3);border-radius:12px;background:var(--dsw-alias-bg-layer-1);transition:border-color .15s}',
    '.dsh-csearch-field:hover{border-color:var(--dsw-alias-border-l2)}',
    '.dsh-csearch-field:focus-within{border-color:var(--dsw-alias-state-business-primary,#4f6ef7)!important}',
    '.dsh-csearch-input:focus,.dsh-csearch-input:focus-visible{outline:none!important;box-shadow:none!important}',
    '.dsh-csearch-field>svg{width:14px;height:14px;flex:none;color:var(--dsw-alias-label-secondary)}',
    '.dsh-csearch-input{flex:1;min-width:0;height:100%;border:0;outline:0;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:var(--dsh-content-font-size,14px)}',
    '.dsh-csearch-input::placeholder{color:var(--dsw-alias-label-secondary)}',
    '.dsh-csearch-clear,.dsh-cg-clear{box-sizing:border-box;appearance:none;display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;padding:0;border:0;border-radius:50%;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;flex:none;transition:background-color .14s ease,color .14s ease}',
    '@media (hover:hover){.dsh-csearch-clear:hover,.dsh-cg-clear:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}',
    '.dsh-csearch-clear:active,.dsh-cg-clear:active{background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover))}',
    '.dsh-csearch-clear svg,.dsh-cg-clear svg{width:11px;height:11px}',
    '.dsh-csearch-banner{display:flex;align-items:center;gap:8px;padding:6px 8px;border:.5px dashed var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm,8px);color:var(--dsw-alias-label-secondary);line-height:1.45}',
    '.dsh-csearch-banner-warn{border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#eab308) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#eab308) 12%,var(--dsw-alias-bg-layer-1));color:var(--dsw-alias-label-primary)}',
    '.dsh-csearch-banner button{box-sizing:border-box;appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:4px;margin-left:auto;flex:none;height:28px;padding:0 10px;border:none;border-radius:var(--dsw-radius-sm,8px);background:transparent;box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:18px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background-color .14s ease,color .14s ease}',
    '@media (hover:hover){.dsh-csearch-banner button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}',
    '.dsh-csearch-banner button:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover))}',
    '.dsh-csearch-banner button:disabled{opacity:.4;cursor:default}',
    '.dsh-csearch-error{color:var(--dsw-alias-state-error-primary);line-height:1.45}',
    '.dsh-csearch-body{flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain;padding:6px 8px 16px;scrollbar-gutter:stable}',
    '.dsh-csearch-hint{display:flex;flex-direction:column;gap:6px;padding:20px 10px;line-height:1.65;color:var(--dsw-alias-label-secondary);text-align:center}',
    '.dsh-csearch-hint strong{color:var(--dsw-alias-label-primary);font-weight:600}',
    '.dsh-csearch-empty{padding:22px 10px;line-height:1.65;text-align:center;color:var(--dsw-alias-label-secondary)}',
    '.dsh-csearch-empty strong{display:block;margin-bottom:4px;color:var(--dsw-alias-label-primary);font-weight:600}',
    '.dsh-csearch-group{margin:2px 0 8px}',
    '.dsh-csearch-group-head{display:flex;align-items:baseline;gap:6px;padding:6px 8px;position:sticky;top:0;z-index:1;background:var(--dsw-specific-sidebar-fill,var(--dsw-alias-bg-base))}',
    '.dsh-csearch-turn{flex:none;color:var(--dsw-alias-brand-primary);font-size:11px;font-weight:600;letter-spacing:.02em}',
    '.dsh-csearch-question{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary);font-size:12px}',
    '.dsh-csearch-meta{display:flex;align-items:center;gap:6px;color:var(--dsw-alias-label-secondary);font-size:11px}',
    '.dsh-csearch-meta span+span::before{content:"·";margin-right:6px;opacity:.7}',
    '.dsh-csearch-snippet{display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere;line-height:1.55}',
    '.dsh-csearch-snippet mark{padding:0 1px;border-radius:2px;background:rgba(255,199,0,.45);color:inherit}',
    '.dsh-csearch-summary{padding:2px 8px 6px;color:var(--dsw-alias-label-secondary);font-size:11px}',
    '.dsh-cg-page{display:flex;flex-direction:column;flex:1 1 auto;height:100%;min-height:0;overflow:hidden;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:var(--dsh-content-font-size-secondary,13px)}',
    '.dsh-cg-head{display:flex;align-items:flex-start;justify-content:space-between;gap:24px;flex:none;width:100%;max-width:1080px;margin:0 auto;padding:28px 32px 0;box-sizing:border-box}',
    '.dsh-cg-head-text{min-width:0}',
    '.dsh-cg-head-text h1{display:flex;align-items:center;gap:7px}',
    '.dsh-cg-fold{display:grid;place-items:center;flex:none;width:26px;height:26px;padding:0;border:0;border-radius:7px;color:var(--dsw-alias-label-secondary);background:transparent;cursor:pointer}',
    '.dsh-cg-fold:hover{background:var(--dsw-alias-interactive-bg-hover)}',
    '.dsh-cg-body button[aria-current="true"]{box-shadow:inset 3px 0 var(--dsw-alias-state-business-primary);background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 10%,transparent)}',
    '.dsh-cg-body button[data-csearch-row]{scroll-margin-block:8px}',
    '.dsh-cg-title{margin:0;font-size:calc(var(--dsh-content-font-size,14px) + 7px);font-weight:600;line-height:1.3}',
    '.dsh-cg-sub{margin:8px 0 0;color:var(--dsw-alias-label-secondary);line-height:1.6}',
    '.dsh-cg-bar{flex:none;display:flex;flex-direction:column;gap:10px;width:100%;max-width:1080px;margin:0 auto;padding:16px 32px 12px;box-sizing:border-box;border-bottom:.5px solid var(--dsw-alias-border-l1)}',
    '.dsh-cg-row{display:flex;align-items:center;gap:8px}',
    '.dsh-cg-field{box-sizing:border-box;display:flex;align-items:center;gap:8px;flex:1;min-width:0;height:36px;padding:0 10px 0 12px;border:.5px solid var(--dsw-alias-border-l3);border-radius:12px;background:var(--dsw-alias-bg-layer-1);transition:border-color .15s}',
    '.dsh-cg-field:hover{border-color:var(--dsw-alias-border-l2)}',
    '.dsh-cg-field:focus-within{border-color:var(--dsw-alias-state-business-primary,#4f6ef7)!important}',
    '.dsh-cg-input:focus,.dsh-cg-input:focus-visible{outline:none!important;box-shadow:none!important}',
    '.dsh-cg-field>svg{width:16px;height:16px;flex:none;color:var(--dsw-alias-label-secondary)}',
    '.dsh-cg-input{flex:1;min-width:0;height:100%;border:0;outline:0;background:transparent;color:inherit;font:inherit;font-size:var(--dsh-content-font-size,14px)}',
    '.dsh-cg-input::placeholder{color:var(--dsw-alias-label-secondary)}',
    '.dsh-cg-submit{box-sizing:border-box;appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:4px;flex:none;height:36px;padding:0 14px;border:none;border-radius:var(--dsw-radius-md,10px);background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary)));color:var(--dsw-alias-label-primary-foreground,#fff);font:inherit;font-size:14px;line-height:22px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background-color .14s ease,opacity .14s ease,transform .08s ease}',
    '@media (hover:hover){.dsh-cg-submit:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary)))}}',
    '.dsh-cg-submit:active:not(:disabled){background:var(--dsw-alias-button-primary-hover,var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary)));transform:translateY(.5px)}',
    '.dsh-cg-submit:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4f6ef7));outline-offset:2px}',
    '.dsh-cg-submit:disabled{opacity:.4;cursor:default}',
    '.dsh-cg-submit svg{width:14px;height:14px;flex:none}',
    '.dsh-cg-scopes{display:flex;align-items:center;flex-wrap:wrap;gap:6px}',
    '.dsh-cg-scope-label{flex:none;color:var(--dsw-alias-label-secondary);font-size:12px;margin-right:2px}',
    '.dsh-cg-scope{height:26px;padding:0 10px;border:.5px solid var(--dsw-alias-border-l1);border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:24px;cursor:pointer}',
    '@media (hover:hover){.dsh-cg-scope:hover{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l2)}}',
    '.dsh-cg-scope[aria-checked="true"]{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);background:rgba(74,144,255,.12);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 10%,transparent)}',
    '.dsh-cg-body{flex:1;min-height:0;overflow-y:auto;scrollbar-gutter:stable;width:100%;max-width:1080px;margin:0 auto;padding:6px 32px 48px;box-sizing:border-box}',
    '.dsh-cg-stats{display:flex;align-items:center;flex-wrap:wrap;gap:10px;padding:10px 2px;color:var(--dsw-alias-label-secondary);font-size:12px}',
    '.dsh-cg-go{margin-left:auto;display:inline-flex;align-items:center;color:var(--dsw-alias-label-secondary);transition:color .12s}',
    '.dsh-cg-para:hover .dsh-cg-go,.dsh-cg-para:focus-visible .dsh-cg-go{color:var(--dsw-alias-brand-primary)}',
    '.dsh-cg-go svg,.dsh-csearch-go svg{display:block}',
    '.dsh-cg-jump-btn{box-sizing:border-box;appearance:none;display:inline-flex;align-items:center;justify-content:center;flex:none;height:22px;padding:0 6px;border:none;box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3);border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;cursor:pointer;transition:background-color .14s ease,color .14s ease}',
    '@media (hover:hover){.dsh-cg-jump-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}',
    '.dsh-cg-jump-btn:active{background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover))}',
    '.dsh-cg-legend{padding:0 2px 8px;color:var(--dsw-alias-label-secondary);font-size:11px;opacity:.85}',
    '.dsh-cg-spinner-sm{width:11px;height:11px;border-width:1.5px;margin-right:5px;vertical-align:-1px}',
    '.dsh-spin{flex:none;color:var(--dsw-alias-brand-primary);animation:dsh-cg-spin .9s linear infinite}',
    '.dsh-cg-pulse{display:inline-flex;align-items:center;color:var(--dsw-alias-brand-primary)}',
    '.dsh-cg-pill{position:fixed;top:42%;left:50%;transform:translate(-50%,-50%);z-index:2000;display:flex;align-items:center;gap:12px;max-width:min(560px,90vw);padding:12px 18px;border:.5px solid var(--dsw-alias-border-l2);border-radius:14px;background:var(--dsw-alias-bg-overlay);box-shadow:0 18px 48px rgba(0,0,0,.2);cursor:progress;pointer-events:none;animation:dsh-cg-mask-in .14s ease-out}',
    '.dsh-cg-tree{display:flex;flex-direction:column;gap:8px}',
    '.dsh-cg-session{border:.5px solid rgba(127,127,127,.28);border-radius:var(--dsw-radius-md,10px);background:var(--dsw-alias-bg-layer-1);overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,.05)}',
    '.dsh-cg-session-head{display:flex;align-items:center;gap:8px;padding:8px 10px 8px 8px}',
    '.dsh-cg-toggle{display:flex;align-items:center;gap:8px;flex:1;min-width:0;padding:4px;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}',
    '.dsh-cg-toggle:hover{background:var(--dsw-alias-interactive-bg-hover)}',
    '.dsh-cg-toggle:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}',
    '.dsh-cg-caret{flex:none;width:14px;height:14px;color:var(--dsw-alias-label-secondary);transition:transform .12s ease}',
    '.dsh-cg-caret-space{flex:none;width:14px;height:14px}',
    '.dsh-cg-caret[data-open="true"]{transform:rotate(90deg)}',
    '.dsh-cg-session-title{min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:var(--dsh-content-font-size,14px);font-weight:600}',
    '.dsh-cg-path{flex:none;max-width:280px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary);font-size:11px}',
    '.dsh-cg-badge{flex:none;padding:1px 7px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-brand-primary) 14%,transparent);color:var(--dsw-alias-brand-primary);font-size:11px;white-space:nowrap}',
    '.dsh-cg-count{flex:none;color:var(--dsw-alias-label-secondary);font-size:11px;white-space:nowrap}',
    '.dsh-cg-open{flex:none;height:26px;padding:0 10px;border:.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;cursor:pointer}',
    '.dsh-cg-open:hover{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary)}',
    '.dsh-cg-questions{border-top:.5px solid var(--dsw-alias-border-l1)}',
    '.dsh-cg-question{border-top:.5px solid var(--dsw-alias-border-l1)}',
    '.dsh-cg-question:first-child{border-top:0}',
    '.dsh-cg-question-head{display:flex;align-items:center;gap:8px;padding:6px 10px 6px 16px}',
    '.dsh-cg-question-toggle{display:flex;align-items:center;gap:8px;flex:1;min-width:0;padding:4px;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}',
    '.dsh-cg-question-toggle:hover{background:var(--dsw-alias-interactive-bg-hover)}',
    '.dsh-cg-question-toggle:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}',
    '.dsh-cg-q-label{flex:none;color:var(--dsw-alias-brand-primary);font-size:11px;font-weight:600;white-space:nowrap}',
    '.dsh-cg-q-text{min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary)}',
    '.dsh-cg-paras{display:flex;flex-direction:column;gap:2px;padding:0 8px 8px 30px}',
    '.dsh-cg-para{display:flex;flex-direction:column;gap:4px;width:100%;padding:8px 10px;border:.5px solid transparent;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}',
    '.dsh-cg-para:hover{border-color:var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2)}',
    '.dsh-cg-para:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}',
    '.dsh-cg-para-meta{display:flex;align-items:center;flex-wrap:wrap;gap:6px;color:var(--dsw-alias-label-secondary);font-size:11px}',
    '.dsh-cg-snippet{line-height:1.6;overflow-wrap:anywhere}',
    '.dsh-cg-snippet mark{padding:0 1px;border-radius:2px;background:color-mix(in srgb,var(--dsw-alias-brand-primary) 26%,transparent);color:inherit}',
    '.dsh-cg-files{display:flex;flex-wrap:wrap;gap:4px}',
    '.dsh-cg-file{max-width:220px;padding:1px 6px;border:.5px solid var(--dsw-alias-border-l1);border-radius:999px;color:var(--dsw-alias-label-secondary);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.dsh-cg-file[data-kind="in"]{border-style:dashed}',
    '.dsh-cg-state{padding:48px 12px;text-align:center;color:var(--dsw-alias-label-secondary);line-height:1.7}',
    '.dsh-cg-state .dsh-cg-recover{display:flex;margin:12px auto 0}',
    /* The loading row keeps the spinner and its label on one optical line. */
    '.dsh-cg-state--row{display:flex;align-items:center;justify-content:center;gap:8px;line-height:1}',
    /* First-build progress: the page swaps its whole workspace for this while it runs. */
    '.dsh-cg-progress-block{display:flex;flex-direction:column;align-items:center;gap:10px;padding:48px 0}',
    '.dsh-cg-progress--indeterminate .dsh-cg-progress-fill{width:35%;animation:dsh-cg-indeterminate 1.1s ease-in-out infinite}',
    '@keyframes dsh-cg-indeterminate{0%{transform:translateX(-120%)}100%{transform:translateX(320%)}}',
    '.dsh-cg-page{position:relative}',
    '.dsh-cg-toast{align-self:center;margin:10px auto 0;padding:6px 12px;border-radius:999px;border:.5px solid var(--dsw-alias-state-success-primary,#2f8f4e);color:var(--dsw-alias-state-success-primary,#2f8f4e);font-size:12px}',
    '.dsh-cg-progress{display:flex;flex-direction:column;align-items:center;gap:5px;width:min(320px,70%);margin:10px auto 2px}',
    '.dsh-cg-progress-track{width:100%;height:4px;border-radius:2px;background:var(--dsw-alias-bg-layer-2);overflow:hidden}',
    '.dsh-cg-progress-fill{height:100%;border-radius:2px;background:var(--dsw-alias-brand-primary);transition:width .25s ease}',
    '.dsh-cg-progress-text{font-size:12px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}',
    '.dsh-cg-state strong{display:block;margin-bottom:6px;color:var(--dsw-alias-label-primary);font-weight:600;font-size:var(--dsh-content-font-size,14px)}',
    '.dsh-cg-error-text{display:block;margin:4px 0 12px;color:var(--dsw-alias-state-error-primary);overflow-wrap:anywhere}',
  ].join('\n')

  /** Result-tree rules, loaded after the base sheet so they refine the older boxes. */
  const CSS_RESULTS = [
    '.dsh-cg-stats{display:flex;align-items:center;gap:8px 12px;flex-wrap:wrap;padding:12px 2px 8px;color:var(--dsw-alias-label-secondary);font-size:12px;font-variant-numeric:tabular-nums}',
    '.dsh-cg-stats-text{white-space:nowrap}',
    '.dsh-cg-coverage{display:inline-flex;align-items:center;flex-wrap:wrap;gap:6px;padding:2px 9px;border:.5px solid var(--dsw-alias-border-l2);border-radius:999px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font-size:11.5px;line-height:1.45;font-variant-numeric:tabular-nums}',
    '.dsh-cg-coverage--warn{border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#EAB308) 50%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#EAB308) 9%,var(--dsw-alias-bg-layer-1))}',
    '.dsh-cg-coverage-dot{width:6px;height:6px;border-radius:50%;flex:none;background:var(--dsw-alias-state-success-primary,#2f8f4e)}',
    '.dsh-cg-coverage--warn .dsh-cg-coverage-dot{background:var(--dsw-alias-state-warn-primary,#EAB308)}',
    '.dsh-cg-coverage-flag{padding:0 6px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#EAB308) 16%,transparent);color:var(--dsw-alias-label-primary);font-size:10.5px;font-weight:500}',
    '.dsh-cg-inline-err{display:flex;align-items:center;justify-content:space-between;gap:10px;margin:8px 0 4px;padding:8px 12px;border:.5px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,transparent);border-radius:10px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,var(--dsw-alias-bg-layer-1));color:var(--dsw-alias-state-error-primary);font-size:12px}',
    '.dsh-cg-inline-err button{box-sizing:border-box;appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:4px;flex:none;height:28px;padding:0 10px;border:none;box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,transparent);border-radius:var(--dsw-radius-sm,8px);background:transparent;color:inherit;font:inherit;font-size:12px;line-height:18px;font-weight:500;cursor:pointer;transition:background-color .14s ease}',
    '@media (hover:hover){.dsh-cg-inline-err button:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent)}}',
    '.dsh-cg-inline-err button:active:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 18%,transparent)}',
    '.dsh-cg-inline-err button:focus-visible,.dsh-cg-page-btn:focus-visible,.dsh-filter-reset:focus-visible,.dsh-cg-link:focus-visible,.dsh-cg-open:focus-visible,.dsh-cg-recent-item:focus-visible,.dsh-filter-toggle:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4f6ef7));outline-offset:1px}',
    '.dsh-cg-section-sep{display:flex;align-items:center;gap:10px;margin:6px 2px 2px;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));font-size:11px;font-weight:600;letter-spacing:.02em}',
    '.dsh-cg-section-sep::after{content:"";flex:1;height:.5px;background:var(--dsw-alias-border-l1)}',
    '.dsh-cg-kind-pill{flex:none;padding:1px 7px;border-radius:999px;font-size:10.5px;font-weight:500;line-height:1.5;white-space:nowrap}',
    '.dsh-cg-kind-pill--content{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 11%,transparent);color:var(--dsw-alias-brand-primary)}',
    '.dsh-cg-kind-pill--title{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);border:.5px solid var(--dsw-alias-border-l1)}',
    '.dsh-cg-pager{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;margin-top:14px;padding:10px 12px;border:.5px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1);font-size:12px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}',
    '.dsh-cg-pager-meta{display:flex;align-items:center;gap:10px;flex-wrap:wrap}',
    '.dsh-cg-pager-btns{display:flex;align-items:center;gap:6px;margin-left:auto}',
    '.dsh-cg-page-btn{box-sizing:border-box;appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:4px;min-height:28px;padding:0 10px;border:none;box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:18px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background-color .14s ease,color .14s ease}',
    '@media (hover:hover){.dsh-cg-page-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}',
    '.dsh-cg-page-btn:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover))}',
    '.dsh-cg-page-btn:disabled{opacity:.4;cursor:default}',
    '.dsh-filters{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
    '.dsh-filter-title{color:var(--dsw-alias-label-secondary);font-size:12px}',
    '.dsh-filter-body{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
    '.dsh-filter-field{display:flex;align-items:center;gap:4px}',
    '.dsh-filter-label{color:var(--dsw-alias-label-secondary);font-size:11px}',
    '.dsh-filter-input{box-sizing:border-box;height:28px;padding:0 6px;border:.5px solid var(--dsw-alias-border-l3);border-radius:7px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;transition:border-color .15s}',
    '.dsh-filter-input:focus{border-color:var(--dsw-alias-state-business-primary,#4f6ef7);outline:0}',
    /* A value the reader changed is blue, so a stale date cannot hide in plain sight. */
    '.dsh-filter-input--modified{color:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}',
    '.dsh-filter-badge{display:inline-flex;align-items:center;height:18px;padding:0 7px;border-radius:999px;background:rgba(74,144,255,.12);color:var(--dsw-alias-brand-primary);font-size:11px;line-height:1}',
    '.dsh-filter-head{display:inline-flex;align-items:center;gap:6px}',
    '.dsh-filter-number{width:64px}',
    '.dsh-filter-dash{color:var(--dsw-alias-label-secondary)}',
    '.dsh-filter-reset{box-sizing:border-box;appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:4px;height:28px;padding:0 10px;border:none;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:18px;font-weight:500;cursor:pointer;transition:background-color .14s ease,color .14s ease}',
    '@media (hover:hover){.dsh-filter-reset:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}',
    '.dsh-filter-reset:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover))}',
    /* The reset is only meaningful once something differs from the default window. */
    '.dsh-filter-reset:disabled{opacity:.4;cursor:default}',
    /* Enabled is just a normal, clickable text button — not a "selected" state. */
    '.dsh-filter-reset:not(:disabled){box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3);color:var(--dsw-alias-label-primary)}',
    '.dsh-filters-compact{flex-direction:column;align-items:stretch;gap:6px}',
    '.dsh-filter-toggle{display:flex;align-items:center;gap:6px;width:100%;padding:4px 6px;border:0;border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;text-align:left;cursor:pointer}',
    '@media (hover:hover){.dsh-filter-toggle:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}',
    '.dsh-filter-toggle svg{flex:none;width:12px;height:12px}',
    '.dsh-filter-toggle-label{flex:none}',
    '.dsh-filter-summary{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;opacity:.85}',
    '.dsh-csearch-scopes{display:flex;align-items:center;gap:4px;padding:0 2px}',
    '.dsh-csearch-scope{height:22px;padding:0 8px;border:.5px solid var(--dsw-alias-border-l1);border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;cursor:pointer}',
    '.dsh-csearch-scope[aria-checked="true"]{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);background:rgba(74,144,255,.12)}',
    '.dsh-cg-stats-actions{display:flex;gap:4px;margin-left:auto}',
    '.dsh-cg-link{box-sizing:border-box;appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:4px;height:28px;padding:0 10px;border:none;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:18px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background-color .14s ease,color .14s ease}',
    '.dsh-cg-link:disabled{opacity:.4;cursor:default}',
    '.dsh-cg-refresh-btn{display:inline-flex;align-items:center;gap:5px;border:0;background:transparent;color:var(--dsw-alias-label-secondary)}',
    '@media (hover:hover){.dsh-cg-link:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}',
    '.dsh-cg-link:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover))}',
    '.dsh-cg-tree{display:flex;flex-direction:column;gap:8px}',
    '.dsh-cg-tree[data-loading="true"]{opacity:.55;transition:opacity .15s ease}',
    '.dsh-cg-session{border:.5px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1);overflow:hidden;transition:border-color .14s ease}',
    '.dsh-cg-session[data-open="true"]{border-color:var(--dsw-alias-border-l2)}',
    '.dsh-cg-session--title-only{background:color-mix(in srgb,var(--dsw-alias-bg-layer-1) 72%,var(--dsw-alias-bg-base))}',
    '.dsh-cg-session-top{display:flex;align-items:center;gap:8px;padding:7px 10px 0}',
    '.dsh-cg-toggle{display:flex;align-items:center;gap:7px;flex:1;min-width:0;padding:3px 4px;border:0;border-radius:8px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}',
    '.dsh-cg-toggle:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4f6ef7));outline-offset:-2px}',
    '.dsh-cg-session-title{min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13.5px;font-weight:600;line-height:1.4;letter-spacing:-0.01em}',
    '.dsh-cg-session-sub{display:flex;align-items:center;flex-wrap:wrap;gap:6px;padding:2px 12px 7px 34px;color:var(--dsw-alias-label-secondary);font-size:11px;line-height:1.4;font-variant-numeric:tabular-nums}',
    '@media (max-width:520px){',
    '.dsh-cg-session-heading{display:flex;align-items:center;flex-wrap:wrap;gap:3px 6px;padding:3px 10px 7px}',
    '.dsh-cg-session-heading .dsh-cg-session-top{display:contents}',
    '.dsh-cg-session-heading .dsh-cg-toggle{order:-2;flex:1 1 calc(100% - 58px);min-height:44px}',
    '.dsh-cg-session-heading .dsh-cg-caret-space{display:none}',
    '.dsh-cg-session-heading .dsh-cg-open{order:-1;min-height:44px;min-width:48px}',
    '.dsh-cg-session-heading .dsh-cg-deleted{order:-1;text-align:center}',
    '.dsh-cg-session-heading .dsh-cg-session-title{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;white-space:normal;text-wrap:balance;overflow-wrap:anywhere}',
    '.dsh-cg-session-heading .dsh-cg-session-sub{flex:1 1 114px;min-width:0;padding:0;gap:4px}',
    '.dsh-cg-session-heading .dsh-cg-path{flex:1 1 60px;min-width:0;max-width:100%;direction:rtl;text-align:left}',
    '}',
    '.dsh-cg-dot{flex:none;width:2px;height:2px;border-radius:50%;background:currentColor;opacity:.6}',
    '.dsh-cg-path{max-width:300px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.dsh-cg-detail{display:flex;gap:8px;align-items:baseline;padding:0 12px 8px 34px;min-width:0}',
    '.dsh-cg-detail-label{flex:none;font-size:11px;color:var(--dsw-alias-label-secondary)}',
    '.dsh-cg-hits{flex:none;padding:1.5px 7px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:11px;font-variant-numeric:tabular-nums;white-space:nowrap}',
    '.dsh-cg-open{box-sizing:border-box;appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:4px;flex:none;min-height:28px;padding:0 10px;border:none;box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:18px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background-color .14s ease,color .14s ease}',
    '@media (hover:hover){.dsh-cg-open:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}',
    '.dsh-cg-open:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover))}',
    '.dsh-cg-open:disabled{opacity:.4;cursor:default}',
    '.dsh-cg-questions{margin:0 8px 6px 18px;padding-left:10px;border-left:1px solid var(--dsw-alias-border-l1)}',
    '.dsh-cg-question{border-top:.5px solid var(--dsw-alias-border-l1)}',
    '.dsh-cg-question:first-child{border-top:0}',
    '.dsh-cg-question-row{display:flex;align-items:center;gap:6px;margin:2px 0;padding:2px 4px;border-radius:8px;background:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 65%,transparent)}',
    '.dsh-cg-question-toggle{display:flex;align-items:center;gap:6px;flex:1;min-width:0;padding:4px 5px;border:0;border-radius:7px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}',
    '.dsh-cg-question-toggle:hover{background:var(--dsw-alias-interactive-bg-hover)}',
    '.dsh-cg-question-toggle:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}',
    '.dsh-cg-q-tag{flex:none;color:var(--dsw-alias-brand-primary);font-size:11px;font-weight:600;font-variant-numeric:tabular-nums;white-space:nowrap}',
    '.dsh-cg-q-text{min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12.5px;line-height:1.45}',
    '.dsh-cg-paras{display:flex;flex-direction:column;gap:3px;padding:2px 4px 6px}',
    '.dsh-cg-para{display:flex;flex-direction:column;gap:3px;width:100%;padding:6px 9px;border:.5px solid var(--dsw-alias-border-l1);border-radius:9px;background:var(--dsw-alias-bg-base);color:inherit;font:inherit;text-align:left;cursor:pointer;transition:background-color .14s ease,border-color .14s ease,box-shadow .14s ease}',
    '.dsh-cg-para:hover{border-color:var(--dsw-alias-brand-primary);background:rgba(74,144,255,.10);box-shadow:0 1px 6px rgba(0,0,0,.06)}',
    '.dsh-cg-para--picked{border-color:var(--dsw-alias-brand-primary);background:rgba(74,144,255,.14);box-shadow:inset 3px 0 0 var(--dsw-alias-brand-primary)}',
    '.dsh-cg-para--picked:hover{background:rgba(74,144,255,.2)}',
    '.dsh-cg-para:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}',
    '.dsh-cg-para-meta{display:flex;align-items:center;gap:6px;color:var(--dsw-alias-label-secondary);font-size:11px;font-variant-numeric:tabular-nums}',
    '.dsh-cg-para-hits{padding:0 6px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-brand-primary) 12%,transparent);color:var(--dsw-alias-brand-primary);font-weight:500}',
    '.dsh-cg-snippet{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;font-size:12.5px;line-height:1.58;overflow-wrap:anywhere}',
    '.dsh-cg-files{display:flex;flex-wrap:wrap;gap:4px}',
    '.dsh-cg-page mark{padding:0 1px;border-radius:2px;background:rgba(255,199,0,.45);color:inherit}',
    '.dsh-cg-build{margin-left:8px;padding:1px 6px;border-radius:999px;border:.5px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);font-size:11px;font-weight:400;vertical-align:middle}',
    '.dsh-csearch-build{margin-top:6px;padding:1px 6px;border-radius:999px;border:.5px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);font-size:10px;align-self:center}',
    '.dsh-cg-recent{display:flex;align-items:center;justify-content:center;gap:6px;flex-wrap:wrap;margin-top:12px}',
    '.dsh-cg-recent-label{color:var(--dsw-alias-label-secondary);font-size:12px}',
    '.dsh-cg-recent-item{height:26px;padding:0 10px;border:none;box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3);border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;cursor:pointer;transition:background-color .14s ease,color .14s ease}',
    '@media (hover:hover){.dsh-cg-recent-item:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}',
    '.dsh-cg-recent-item:active{background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover))}',
    '.dsh-csearch-files{display:flex;flex-wrap:wrap;gap:4px}',
    '.dsh-csearch-file{max-width:100%;padding:1px 7px;border:.5px solid var(--dsw-alias-border-l1);border-radius:999px;color:var(--dsw-alias-label-secondary);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '::highlight(dsh-chat-search){background-color:rgba(255,199,0,.5);color:inherit}',
    '.dsh-csearch-rail{position:fixed;width:3px;border-radius:2px;background:rgba(74,144,255,.7);box-shadow:0 0 6px rgba(74,144,255,.45);pointer-events:none;z-index:10}',
    '.dswb-side-origin,.dswb-side-target,.dswb-tree-target{box-shadow:inset 3px 0 var(--dsw-alias-state-business-primary,#4785dc);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4785dc) 7%,transparent)}',
    '.dsh-cg-locate{display:none}@media(max-width:767px){.dsh-cg-para:not(:disabled) .dsh-cg-locate{display:inline;margin-right:3px}}',
    '.dsh-csearch-highlight-layer{position:fixed;inset:0;z-index:900;pointer-events:none;overflow:hidden}',
    '.dsh-csearch-highlight{position:absolute;border-radius:2px;background:rgba(255,199,0,.5)}',
    '.dsh-csearch-results{display:flex;flex-direction:column;gap:2px}',
    '.dsh-csearch-results[data-loading="true"]{opacity:.6}',
    '.dsh-csearch-summary{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 6px 8px;color:var(--dsw-alias-label-secondary);font-size:11px}',
    '.dsh-csearch-enter{opacity:.85}',
    '.dsh-csearch-count{flex:none;font-size:12px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary)}',
    '.dsh-csearch-step{display:grid;place-items:center;width:26px;height:26px;flex:none;padding:0;border:0;border-radius:7px;background:transparent;color:inherit;cursor:pointer}',
    '.dsh-csearch-step:hover{background:var(--dsw-alias-interactive-bg-hover)}',
    '.dsh-csearch-step:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary)}',
    '.dsh-csearch-group{margin:0 0 8px;padding-left:9px;border-left:1.5px solid var(--dsw-alias-border-l1)}',
    '.dsh-csearch-group-head{display:flex;align-items:baseline;gap:6px;padding:5px 4px;position:sticky;top:0;z-index:1;background:var(--dsw-specific-sidebar-fill,var(--dsw-alias-bg-base))}',
    '.dsh-csearch-turn{flex:none;color:var(--dsw-alias-brand-primary);font-size:11px;font-weight:600;letter-spacing:.02em}',
    '.dsh-csearch-question{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary);font-size:12px}',
    '.dsh-csearch-item{display:flex;flex-direction:column;gap:4px;width:100%;margin:0 0 2px;padding:7px 8px;border:.5px solid transparent;border-radius:9px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;transition:background-color .12s ease,border-color .12s ease,box-shadow .12s ease}',
    '.dsh-csearch-item:hover{background:rgba(74,144,255,.08);border-color:var(--dsw-alias-brand-primary)}',
    /* Both lists use the same blue for "this is the row you opened last". */
    '.dsh-csearch-item--picked{background:rgba(74,144,255,.14);border-color:var(--dsw-alias-brand-primary);box-shadow:inset 3px 0 0 var(--dsw-alias-brand-primary)}',
    /* Hovering the picked row must not wipe its marker: it is the same row, slightly stronger. */
    '.dsh-csearch-item--picked:hover{background:rgba(74,144,255,.2);border-color:var(--dsw-alias-brand-primary)}',
    '.dsh-csearch-go{margin-left:auto;display:inline-flex;align-items:center;color:var(--dsw-alias-label-secondary);transition:color .12s}',
    '.dsh-csearch-item:hover .dsh-csearch-go,.dsh-csearch-item:focus-visible .dsh-csearch-go{color:var(--dsw-alias-brand-primary)}',
    '.dsh-csearch-item:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}',
    '.dsh-csearch-meta{display:flex;align-items:center;gap:6px;color:var(--dsw-alias-label-secondary);font-size:11px}',
    '.dsh-csearch-hits{padding:0 6px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-brand-primary) 12%,transparent);color:var(--dsw-alias-brand-primary)}',
    '.dsh-csearch-snippet{display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere;line-height:1.6;font-size:13px}',
    '.dsh-csearch-group mark,.dsh-csearch-snippet mark{padding:0 1px;border-radius:2px;background:rgba(255,199,0,.45);color:inherit}',
    /* The jump indicator: centred and non-blocking, so a click is always acknowledged. */
    '.dsh-cg-jump{position:fixed;top:42%;left:50%;transform:translate(-50%,-50%);z-index:2000;display:flex;align-items:center;gap:12px;max-width:min(560px,90vw);padding:12px 18px;border:.5px solid var(--dsw-alias-border-l2);border-radius:14px;background:var(--dsw-alias-bg-overlay);box-shadow:0 18px 48px rgba(0,0,0,.2);cursor:progress;pointer-events:none;animation:dsh-cg-mask-in .14s ease-out}',
    '.dsh-cg-mask-text{display:flex;flex-direction:column;gap:2px;min-width:0}',
    '.dsh-cg-mask-text strong{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary)}',
    '.dsh-cg-mask-sub{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;color:var(--dsw-alias-label-secondary)}',
    '@keyframes dsh-cg-spin{to{transform:rotate(360deg)}}',
    '@keyframes dsh-cg-mask-in{from{opacity:0}to{opacity:1}}',
    '@media (max-width:720px){.dsh-cg-head{padding:18px 16px 0}.dsh-cg-bar{padding:12px 16px 10px}.dsh-cg-body{padding:6px 16px 36px}.dsh-cg-session-top{flex-wrap:wrap}.dsh-cg-session-sub{padding-left:14px}.dsh-cg-questions{margin-left:10px;padding-left:8px}.dsh-cg-scope,.dsh-cg-page-btn,.dsh-cg-open{min-height:34px}.dsh-cg-pager{flex-direction:column;align-items:stretch}.dsh-cg-pager-btns{margin-left:0;justify-content:flex-end}.dsh-cg-stats-actions{margin-left:0;width:100%;justify-content:flex-end}}',
    '@media (prefers-reduced-motion:reduce){.dsh-spin,.dsh-cg-progress--indeterminate .dsh-cg-progress-fill,.dsh-cg-jump,.dsh-cg-pill{animation:none}.dsh-cg-caret,.dsh-cg-para,.dsh-cg-session,.dsh-cg-page-btn,.dsh-cg-open,.dsh-csearch-item{transition:none}}',
  ].join('\n')

  const EMPTY_RESULTS = { groups: [], matches: 0, truncated: false }

  // #region Module state: per-session query and the "focus the box" handshake

  /** Last query per Session, so closing and reopening the panel keeps the search. */
  const queries = new Map()
  const panelPositions = new Map()
  /** Sessions whose panel should focus its input as soon as it is on screen. */
  const focusPending = new Set()
  const focusListeners = new Set()

  function storedQuery(sessionId) {
    return queries.get(sessionId) || ''
  }

  function storeQuery(sessionId, query) {
    if (query === '') queries.delete(sessionId)
    else queries.set(sessionId, query)
  }

  function takePendingFocus(sessionId) {
    return focusPending.delete(sessionId)
  }

  function requestFocus(sessionId) {
    focusPending.add(sessionId)
    for (const listener of focusListeners) {
      try {
        listener(sessionId)
      } catch (error) {
        console.error('[conversation-search] focus listener failed', error)
      }
    }
  }

  function onFocusRequest(listener) {
    focusListeners.add(listener)
    return () => focusListeners.delete(listener)
  }

  /** Mirrored searches: a global jump asks the in-conversation panel to run the same query. */
  const panelSearches = new Map()
  const panelSearchListeners = new Set()

  function requestPanelSearch(sessionId, query, scope, filters, target) {
    if (typeof query !== 'string' || query.trim() === '') return
    panelSearches.set(sessionId, {
      query,
      scope: typeof scope === 'string' ? scope : 'all',
      filters: filters === undefined || filters === null ? null : normalizeFilters(filters),
      /* The paragraph the jump landed on: the panel marks that row, so both lists agree. */
      target,
    })
    for (const listener of panelSearchListeners) {
      try {
        listener(sessionId)
      } catch (error) {
        console.error('[conversation-search] panel search listener failed', error)
      }
    }
  }

  function takePanelSearch(sessionId) {
    const request = panelSearches.get(sessionId)
    panelSearches.delete(sessionId)
    return request
  }

  function onPanelSearchRequest(listener) {
    panelSearchListeners.add(listener)
    return () => panelSearchListeners.delete(listener)
  }

  /** Map the page's five scopes onto the panel's three; session titles stay page-only. */
  function panelScopeOf(scope) {
    if (scope === 'question') return 'question'
    if (scope === 'paragraph') return 'paragraph'
    return 'all'
  }

  /** What the global page shows when the reader comes back to it. */
  const globalMemory = { query: '', scope: 'all', fields: DEFAULT_GLOBAL_FIELD_IDS.slice(), surface: 'all', order: 'time', offset: 0, response: null, picked: '' }

  /** Recent global queries, newest first; page memory only, never persisted. */
  const recentQueries = []

  function recordRecent(query) {
    const index = recentQueries.indexOf(query)
    if (index >= 0) recentQueries.splice(index, 1)
    recentQueries.unshift(query)
    if (recentQueries.length > 6) recentQueries.length = 6
  }

  /** Jumps waiting for their Session to finish loading, keyed by Session id. */
  const pendingJumps = new Map()
  let sideLocation, sourceRow

  function clearSideLocation() {
    sideLocation?.abort()
    sideLocation = undefined
    sourceRow?.classList.remove('dswb-side-origin')
    sourceRow = undefined
  }
  /** Click-to-landing clock: `requestedAt` when a jump starts, `lastMs` once it lands. */
  const jumpTiming = { requestedAt: 0, lastMs: 0, last: null, reasserts: 0 }
  /** Readers currently showing a Session that may be asked to jump next. */
  const jumpListeners = new Set()

  /** The frame-wide "opening a Session" transition, shared by the page and the jump pill. */
  const openingState = { active: false, sessionId: '', title: '', kind: '', turn: null, token: 0, timer: null }
  const openingListeners = new Set()

  function openingSnapshot() {
    return {
      active: openingState.active,
      failure: openingState.failure,
      token: openingState.token,
      title: openingState.title,
      kind: openingState.kind,
      turn: openingState.turn,
    }
  }

  function publishOpening() {
    const snapshot = openingSnapshot()
    for (const listener of openingListeners) {
      try {
        listener(snapshot)
      } catch (error) {
        console.error('[conversation-search] opening listener failed', error)
      }
    }
  }

  function onOpeningChange(listener) {
    openingListeners.add(listener)
    return () => openingListeners.delete(listener)
  }

  /** Announce one Session open (or one jump inside it) to the frame-wide indicator. */
  function cancelPendingJump() {
    clearSideLocation()
    cancelLanding()
    for (const pending of pendingJumps.values()) pending.onFinish?.(false)
    pendingJumps.clear()
    for (const timer of tabRetries.values()) clearTimeout(timer)
    tabRetries.clear()
    panelOpens.clear()
    panelSearches.clear()
    endOpening()
  }

  function beginOpening(sessionId, title, target) {
    if (openingState.timer !== null) clearTimeout(openingState.timer)
    /* A new jump replaces whatever marker the last one left on screen. */
    clearHighlight()
    openingState.failure = false
    openingState.active = true
    openingState.sessionId = sessionId
    openingState.title = typeof title === 'string' ? title : ''
    openingState.kind = target !== null && target !== undefined && typeof target.kind === 'string' ? target.kind : ''
    openingState.turn = target !== null && target !== undefined && typeof target.turn === 'number' ? target.turn : null
    openingState.token += 1
    openingState.timer = setTimeout(() => {
      openingState.timer = null
      finishJump(sessionId, false)
    }, OPENING_TIMEOUT_MS)
    publishOpening()
  }

  function endOpening() {
    if (openingState.timer !== null) {
      clearTimeout(openingState.timer)
      openingState.timer = null
    }
    if (!openingState.active && !openingState.failure) return
    openingState.failure = false
    openingState.active = false
    openingState.sessionId = ''
    openingState.kind = ''
    openingState.turn = null
    publishOpening()
  }

  function finishJump(sessionId, landed) {
    const pending = pendingJumps.get(sessionId)
    pendingJumps.delete(sessionId)
    pending?.onFinish?.(landed)
    if (!isOpening(sessionId)) return
    endOpening()
    if (!landed) {
      openingState.failure = true
      openingState.timer = setTimeout(endOpening, 4500)
      publishOpening()
    }
  }

  function isOpening(sessionId) {
    return openingState.active && openingState.sessionId === sessionId
  }

  // #endregion

  // #region Conversation text: reading messages, splitting paragraphs, matching

  /** Segmented paragraph cache: a Chat node object is immutable, so its split is reused. */
  const paragraphCache = new WeakMap()

  /** The turn number a Chat node belongs to, or null for nodes outside a Turn. */
  function turnOf(node) {
    const location = node && node.location
    if (!location || typeof location !== 'object') return null
    if (location.kind !== 'turn' && location.kind !== 'step') return null
    const turn = location.turn && location.turn.turn
    return typeof turn === 'number' ? turn : null
  }

  /** Whether a Chat node is a message this panel searches, and as which side of the exchange. */
  function roleOf(node) {
    if (!node || typeof node !== 'object') return null
    if (node.kind === 'user') return 'user'
    if (node.kind === 'assistant-step') return 'assistant'
    return null
  }

  /** The start time of the Turn a Chat node belongs to, or null when the node has none. */
  function nodeTimeOf(node) {
    const location = node && node.location
    if (!location || typeof location !== 'object') return null
    if (location.kind !== 'turn' && location.kind !== 'step') return null
    const turn = location.turn
    if (!turn || typeof turn !== 'object') return null
    const start = turn.start && turn.start.time
    if (typeof start === 'number') return start
    const end = turn.end && turn.end.time
    return typeof end === 'number' ? end : null
  }

  // #region Filters

  function localDateValue(date) {
    const year = date.getFullYear()
    const month = String(date.getMonth() + 1).padStart(2, '0')
    const day = String(date.getDate()).padStart(2, '0')
    return `${year}-${month}-${day}`
  }

  /** The default window: the last two weeks, the last thirty turns, and it follows today. */
  function defaultFilters() {
    const now = new Date()
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 13)
    return { since: localDateValue(start), until: localDateValue(now), turns: 30, rolling: true, savedOn: localDateValue(now) }
  }

  function filterDay(value) {
    const parts = String(value).split('-').map(Number)
    if (parts.length !== 3 || parts.some((part) => !Number.isFinite(part))) return null
    const date = new Date(parts[0], parts[1] - 1, parts[2])
    return Number.isNaN(date.getTime()) ? null : date
  }

  function filterShift(value, days) {
    const date = filterDay(value)
    if (date === null) return value
    return localDateValue(new Date(date.getFullYear(), date.getMonth(), date.getDate() + days))
  }

  /** Move a window that is still the untouched default up to today; custom ranges never move. */
  function rollFilters(filters) {
    if (filters.rolling !== true) return filters
    const today = localDateValue(new Date())
    const savedOn = filters.savedOn === '' ? today : filters.savedOn
    if (savedOn >= today) return { ...filters, savedOn: today }
    const from = filterDay(savedOn)
    const to = filterDay(today)
    const delta = from === null || to === null ? 0 : Math.round((to.getTime() - from.getTime()) / 86_400_000)
    if (delta <= 0) return { ...filters, savedOn: today }
    return {
      since: filters.since === '' ? '' : filterShift(filters.since, delta),
      until: filters.until === '' ? '' : filterShift(filters.until, delta),
      turns: filters.turns,
      rolling: true,
      savedOn: today,
    }
  }

  /** Clamp one filter value; missing means "defaults", an explicit object means exactly itself. */
  function normalizeFilters(input) {
    if (input === null || input === undefined || typeof input !== 'object') return defaultFilters()
    let since = typeof input.since === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.since) ? input.since : ''
    let until = typeof input.until === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.until) ? input.until : ''
    if (since !== '' && until !== '' && since > until) {
      const swap = since
      since = until
      until = swap
    }
    const raw = typeof input.turns === 'number' ? input.turns : Number(input.turns)
    const turns = Number.isFinite(raw) && raw > 0 ? Math.min(Math.floor(raw), 5000) : 0
    let rolling = input.rolling === true
    let savedOn = typeof input.savedOn === 'string' ? input.savedOn : ''
    /* Legacy host record: a default-shaped window ending in the past was the rolling default. */
    if (typeof input.rolling !== 'boolean' && savedOn === '') {
      const from = since === '' ? null : filterDay(since)
      const to = until === '' ? null : filterDay(until)
      const span = from === null || to === null ? 0 : Math.round((to.getTime() - from.getTime()) / 86_400_000) + 1
      if (until !== '' && span === 14 && until < localDateValue(new Date())) {
        rolling = true
        savedOn = until
      }
    }
    return rollFilters({ since, until, turns, rolling, savedOn })
  }

  function dayStart(value) {
    if (value === '') return null
    const [year, month, day] = value.split('-').map(Number)
    const date = new Date(year, month - 1, day, 0, 0, 0, 0)
    return Number.isNaN(date.getTime()) ? null : date.getTime()
  }

  function dayEnd(value) {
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

  function shortDate(value) {
    return value.length === 10 && value.startsWith(new Date().getFullYear() + '-') ? value.slice(5) : value
  }

  /** Whether two windows are the same, so an unchanged load never re-runs a search. */
  function sameFilters(a, b) {
    return a.since === b.since && a.until === b.until && a.turns === b.turns
  }

  function filterPeriods(t, filters) {
    const parts = []
    if (filters.since !== '' || filters.until !== '') {
      parts.push(
        t('filters.summary.range', {
          since: filters.since === '' ? t('filters.unlimited') : shortDate(filters.since),
          until: filters.until === '' ? t('filters.unlimited') : shortDate(filters.until),
        }),
      )
    }
    if (filters.turns > 0) parts.push(t('filters.summary.turns', { count: filters.turns }))
    return parts.length === 0 ? [t('filters.summary.all')] : parts
  }

  // #endregion

  /**
   * The searchable parts of one message.
   *
   * A user message carries `data.content` blocks typed `text`; an assistant step carries
   * `data.blocks` block kinds `text`. Text blocks are joined by a blank line so each block is a
   * paragraph of its own; reasoning blocks are skipped, and file names come from user
   * attachments and from Tool-call path arguments.
   */
  function textOfNode(node, role) {
    const data = node && node.data
    if (!data || typeof data !== 'object') return { text: '', files: [] }
    const blocks = role === 'user' ? data.content : data.blocks
    if (!Array.isArray(blocks)) return { text: '', files: [] }
    let out = ''
    const files = []
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue
      const isText = role === 'user' ? block.type === 'text' : block.kind === 'text'
      if (isText && typeof block.text === 'string') {
        const text = block.text.trim()
        if (text !== '') out = out === '' ? text : out + '\n\n' + text
        continue
      }
      if (role === 'assistant' && block.kind === 'tool-call') {
        const args = parseArguments(block.argsRaw)
        if (args !== undefined) {
          for (const name of pathsInArgs(args)) pushUnique(files, name, MAX_FILES)
          for (const name of patchPaths(args)) pushUnique(files, name, MAX_FILES)
        }
        continue
      }
      if (role === 'user') {
        const name = attachmentName(block)
        if (name !== undefined) pushUnique(files, name, 4)
      }
    }
    return { text: out, files }
  }

  /** The display name one user content block or its attachment carries. */
  function attachmentName(block) {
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

  /** Parse one Tool call's raw arguments. */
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

  function looksLikePath(value) {
    const text = String(value).trim()
    if (text === '' || text.length > 160) return false
    if (/[\r\n]/.test(text)) return false
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return false
    if (/\s/.test(text)) return false
    return text.includes('/') || text.includes('\\') || /\.[A-Za-z0-9]{1,8}$/.test(text)
  }

  function basename(value) {
    const text = String(value).replace(/\\/g, '/')
    const name = text.slice(text.lastIndexOf('/') + 1).trim()
    if (name === '' || name.length > 120 || /[\r\n]/.test(name)) return ''
    return name
  }

  function pathsInArgs(args) {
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
    return out.filter(looksLikePath).map(basename).filter((name) => name !== '')
  }

  function patchPaths(args) {
    const out = []
    for (const key of ['patch', 'input', 'diff', 'text']) {
      const value = args[key]
      if (typeof value !== 'string') continue
      for (const line of value.split('\n')) {
        const match = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/.exec(line.trim())
        if (match !== null) out.push(match[1].trim())
      }
    }
    return out.filter(looksLikePath).map(basename).filter((name) => name !== '')
  }

  function pushUnique(list, value, cap) {
    if (list.length >= cap || list.includes(value)) return
    list.push(value)
  }

  /** A message split into display paragraphs: blank lines separate, runs of whitespace collapse. */
  function splitParagraphs(text) {
    const parts = text.split(/\n\s*\n/)
    const out = []
    for (const part of parts) {
      const normalized = part.replace(/\s+/g, ' ').trim()
      if (normalized !== '') out.push(normalized)
    }
    return out
  }

  function paragraphsOf(node, text) {
    const cached = paragraphCache.get(node)
    if (cached !== undefined && cached.text === text) return cached.paragraphs
    const paragraphs = splitParagraphs(text)
    paragraphCache.set(node, { text, paragraphs })
    return paragraphs
  }

  function countHits(text, words) {
    const lower = text.toLowerCase()
    let total = 0
    for (const word of words) {
      let from = 0
      while (total < MAX_WORD_HITS) {
        const at = lower.indexOf(word, from)
        if (at < 0) break
        total += 1
        from = at + word.length
      }
    }
    return total
  }

  /** A window of the paragraph around its earliest keyword, with ellipses where it was cut. */
  function snippetOf(text, words) {
    const anchor = Math.max(0, firstHitOffset(text, words))
    const start = Math.max(0, anchor - 30)
    const end = Math.min(text.length, anchor + 130)
    let body = sliceText(text, start, end)
    if (start > 0) body = '…' + body
    if (end < text.length) body = body + '…'
    return body
  }

  /** Split a snippet into plain runs and highlighted runs, merging overlapping keywords. */
  function segmentsOf(text, words) {
    const lower = text.toLowerCase()
    const added = extraLowercaseUnits(text, lower)
    const ranges = []
    for (const word of words) {
      let from = 0
      while (ranges.length < 200) {
        const at = lower.indexOf(word, from)
        if (at < 0) break
        ranges.push([originalOffset(text, added, at), originalOffset(text, added, at + word.length, true)])
        from = at + word.length
      }
    }
    if (ranges.length === 0) return [{ text, hit: false }]
    ranges.sort((left, right) => left[0] - right[0] || right[1] - left[1])
    const merged = []
    for (const range of ranges) {
      const last = merged[merged.length - 1]
      if (last !== undefined && range[0] <= last[1]) last[1] = Math.max(last[1], range[1])
      else merged.push([range[0], range[1]])
    }
    const out = []
    let cursor = 0
    for (const [start, end] of merged) {
      if (start > cursor) out.push({ text: text.slice(cursor, start), hit: false })
      out.push({ text: text.slice(start, end), hit: true })
      cursor = end
    }
    if (cursor < text.length) out.push({ text: text.slice(cursor), hit: false })
    return out
  }

  /** A one-line question preview for a group header. */
  function previewLine(text) {
    const normalized = text.replace(/\s+/g, ' ').trim()
    if (normalized.length <= 90) return normalized
    return normalized.slice(0, 89).trimEnd() + '…'
  }

  /**
   * Search the loaded conversation and group the hits by Turn.
   *
   * Every message of a Turn is split into paragraphs; a paragraph that contains all
   * keywords is one result. The Turn's own question is the group header, so a reader
   * sees "which question does this answer belong to" before the paragraph itself.
   * `filters` narrows the window to the last N Turns and/or a calendar date range; `scope`
   * keeps only questions, only replies, or both (the panel never indexes Session titles).
   */
  function searchConversation(order, nodes, query, filters, scope, mirrored, inactive, includeInactive, turnNumbers) {
    const editOf = node => editsAt(inactive, messageSeq(node))
    if (inactive?.length && !includeInactive) order = order.filter(key => !editOf(nodes.get(key) ?? {}))
    if (scope === 'none') return EMPTY_RESULTS
    const parsed = parseSearchQuery(query)
    const local = term => !term.field || ['question', 'paragraph', 'file'].includes(term.field)
    // A global result has already passed its workspace and session metadata filters.
    if (mirrored) {
      parsed.clauses = parsed.clauses.map(c => ({
        positives: c.positives.filter(local), negatives: c.negatives.filter(local),
      })).filter(c => c.positives.length || c.negatives.length)
    }
    if (!parsed.clauses.length) return EMPTY_RESULTS
    const unqualifiedFields = [...panelFieldsFromScope(scope), 'file']
    const options = { unqualifiedFields, partial: true, localExclusions: true }
    const scopeFilters = filters === undefined ? defaultFilters() : filters
    const sinceMs = dayStart(parsed.since || scopeFilters.since)
    const untilMs = dayEnd(parsed.until || scopeFilters.until)
    const turnLimit = scopeFilters.turns > 0 ? scopeFilters.turns : 0
    let maxTurn = -1
    if (turnLimit > 0) {
      for (const key of order) {
        const node = nodes.get(key)
        const located = node === undefined ? null : turnOf(node)
        if (located !== null && located > maxTurn) maxTurn = located
      }
    }
    const minTurn = turnLimit > 0 && maxTurn >= 0 ? maxTurn - turnLimit + 1 : Number.NEGATIVE_INFINITY
    const groups = []
    /* One header per Turn: the first question asked in it, exactly like the Host shows it. */
    const turnQuestions = new Map()
    for (const key of order) {
      const node = nodes.get(key)
      const located = node === undefined ? null : turnOf(node)
      if (located === null || turnQuestions.has(located)) continue
      if (roleOf(node) !== 'user') continue
      const content = textOfNode(node, 'user')
      if (content.text === '' && content.files.length === 0) continue
      turnQuestions.set(located, {
        key: node.key, kind: content.text ? 'text' : 'file',
        text: previewLine(content.text || content.files.join(' ')),
      })
    }
    /* Paragraph numbers continue across every reply message of a Turn, like the Host corpus. */
    const turnOffsets = new Map()
    const rows = []
    const fields = { question: [], paragraph: [], file: [] }
    let group = null
    let matches = 0
    let truncated = false
    let turn = 0

    for (let index = 0; index < order.length; index += 1) {
      const node = nodes.get(order[index])
      if (!node) continue
      const located = turnOf(node)
      if (located !== null) turn = located
      if (turn < minTurn) continue
      if (!inWindow(nodeTimeOf(node), sinceMs, untilMs)) continue
      const role = roleOf(node)
      if (role === null) continue
      if (node.visibility === 'hidden') continue
      const content = textOfNode(node, role)
      if (content.text === '' && content.files.length === 0) continue
      const units = messageUnits(node, content.text, content.files)
      const numbered = textUnitCount(units)
      const base = role === 'assistant' ? turnOffsets.get(turn) || 0 : 0
      if (role === 'assistant') turnOffsets.set(turn, base + numbered)
      const field = role === 'user' ? 'question' : 'paragraph'
      const includeFiles = unqualifiedFields.includes(field) || parsed.clauses.some(c =>
        [...c.positives, ...c.negatives].some(term => term.field === 'file'))
      for (const unit of units) {
        if (unit.kind === 'file' && !includeFiles) continue
        if (unit.text) fields[field].push(unit.text)
        else fields.file.push(...unit.files)
        rows.push({ node, role, turn, unit, field, numbered, base })
      }
    }

    // Plain exclusions narrow the matching paragraph. Directed exclusions span fields.
    const active = { clauses: matchingSearchClauses(fields, parsed, options) }
    for (const { node, role, turn, unit, field, numbered, base } of rows) {
      const textMatched = matchesTextForField(unit.text, active, field, options)
      const fileHits = unit.files.filter(name => matchesTextForField(name, active, 'file', options))
      if (!textMatched && fileHits.length === 0) continue
      if (matches >= MAX_RESULTS) { truncated = true; break }
      const header = turnQuestions.get(turn)
      if (group === null || group.turn !== turn) {
        group = { turn, logicalTurn: turnNumbers?.[turn], question: header?.text ?? '', questionWords: new Set(), items: [] }
        groups.push(group)
      }
      const fileWords = unit.files.map(name => fieldMatchWords('file', name, active.clauses, unqualifiedFields))
      const words = textMatched ? fieldMatchWords(field, unit.text, active.clauses, unqualifiedFields)
        : [...new Set(fileWords.flat())]
      if (header?.key === node.key && header.kind === unit.kind) {
        for (const word of words) group.questionWords.add(word)
      }
      group.items.push({
        id: node.key + ':' + unit.index,
        key: node.key, seq: messageSeq(node), turn, role, edits: editOf(node),
        index: base + unit.index, localIndex: unit.index,
        kind: unit.kind, total: numbered,
        anchor: unit.kind === 'file' ? fileHits[0] : sliceText(unit.text, 0, PARAGRAPH_ANCHOR_CHARS),
        hits: (textMatched ? countHits(unit.text, words) : 0) + fileHits.length,
        textMatched, files: unit.files, matchedFiles: fileHits, words, fileWords,
        segments: unit.kind === 'file' ? [] : segmentsOf(snippetOf(unit.text, words), words),
      })
      matches += 1
    }
    return { groups, matches, truncated }
  }

  /** The searchable units of one message: its text paragraphs, plus one file row when needed. */
  function messageUnits(node, text, files) {
    const paragraphs = paragraphsOf(node, text)
    const units = paragraphs.map((paragraph, index) => ({ kind: 'text', text: paragraph, index: index + 1, files: [] }))
    /* A file row names files, it is not a paragraph: it must not take a number, otherwise the
       panel and the Host drift apart by one for every tool-only step in the Turn. */
    if (files.length > 0 && !files.every((name) => text.includes(name))) {
      units.push({ kind: 'file', text: '', index: 0, files })
    }
    return units
  }

  /** How many numbered paragraphs these units carry (file rows excluded). */
  function textUnitCount(units) {
    return units.reduce((count, unit) => (unit.kind === 'text' ? count + 1 : count), 0)
  }

  // #endregion

  // #region Jumping: find the rendered row, scroll it into view, mark the words

  /** The nearest ancestor that actually scrolls, so the page itself never moves. */
  function scrollerOf(element) {
    let node = element.parentElement
    while (node !== null && node !== document.body && node !== document.documentElement) {
      const overflow = getComputedStyle(node).overflowY
      if ((overflow === 'auto' || overflow === 'scroll') && node.scrollHeight > node.clientHeight + 2) return node
      node = node.parentElement
    }
    return null
  }

  /** The scrollport to clip markers to: a scrolling ancestor, else the host's known chat scroller. */
  function conversationScrollerOf(row) {
    const found = scrollerOf(row)
    if (found !== null) return found
    try {
      if (row !== null && row !== undefined && typeof row.closest === 'function') {
        return row.closest('[data-conversation-scroll]')
      }
    } catch (error) {
      /* A detached row has no host ancestor. */
    }
    return null
  }

  function prefersReducedMotion() {
    try {
      return window.matchMedia('(prefers-reduced-motion: reduce)').matches
    } catch (error) {
      return false
    }
  }

  function centerInScroller(scroller, top, height) {
    const box = scroller.getBoundingClientRect()
    const target = scroller.scrollTop + (top - box.top) - Math.max(0, (scroller.clientHeight - height) / 2)
    const distance = Math.abs(target - scroller.scrollTop)
    /* A long jump must arrive: a smooth animation over thousands of pixels takes a second, and
       anything that re-lays-out in that window cancels it. Only short hops stay animated. */
    scroller.scrollTo({
      top: Math.max(0, target),
      behavior: !prefersReducedMotion() && distance < scroller.clientHeight * 2 ? 'smooth' : 'auto',
    })
    return Math.max(0, target)
  }

  /**
   * Every element between the row and the page that could carry the scroll.
   *
   * The host nests two scrollports (conversation root + `[data-conversation-scroll]`), and which
   * one actually moves depends on the layout mode; guessing one is how a jump silently does
   * nothing, so the caller may walk this list until one accepts the offset.
   */
  function scrollCandidates(row) {
    const found = []
    try {
      const host = row.closest('[data-conversation-scroll]')
      if (host !== null && host !== undefined) found.push(host)
    } catch (error) {
      /* Detached row. */
    }
    const nearest = conversationScrollerOf(row)
    if (nearest !== null) found.push(nearest)
    let node = row.parentElement
    while (node !== null && node !== document.body && node !== document.documentElement) {
      try {
        const overflow = getComputedStyle(node).overflowY
        if ((overflow === 'auto' || overflow === 'scroll') && node.scrollHeight > node.clientHeight + 2 && found.indexOf(node) < 0) {
          found.push(node)
        }
      } catch (error) {
        /* Ignore ancestors that refuse to be measured. */
      }
      node = node.parentElement
    }
    return found
  }

  /** Apply one offset to the first scrollport that can take it, and report which one it was. */
  function scrollByAny(candidates, delta) {
    for (const element of candidates) {
      try {
        const before = element.scrollTop
        element.scrollTop = Math.max(0, before + delta)
        if (Math.abs(element.scrollTop - before) > 0.5) return element
        element.scrollTop = before
      } catch (error) {
        /* Try the next candidate. */
      }
    }
    return null
  }

  /** The matched-word ranges inside one rendered row. */
  function wordRanges(row, words) {
    const ranges = []
    if (words.length === 0) return ranges
    if (typeof document.createTreeWalker !== 'function') return ranges
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT, null)
    let text = walker.nextNode()
    while (text !== null && ranges.length < MAX_WORD_HITS) {
      const value = text.nodeValue || ''
      const lower = value.toLowerCase()
      const added = extraLowercaseUnits(value, lower)
      for (const word of words) {
        let from = 0
        while (ranges.length < MAX_WORD_HITS) {
          const at = lower.indexOf(word, from)
          if (at < 0) break
          const range = document.createRange()
          range.setStart(text, originalOffset(value, added, at))
          range.setEnd(text, originalOffset(value, added, at + word.length, true))
          ranges.push(range)
          from = at + word.length
        }
      }
      text = walker.nextNode()
    }
    return ranges
  }

  let highlightLayer = null
  let highlightBoxes = []
  let highlightRanges = []
  let highlightFrame = 0
  /** The scrollport the fallback boxes are clipped to (the conversation, never the window). */
  let highlightScroller = null
  /** Watches the scrollport and the composer seat so a resize repaints instead of drifting. */
  let highlightObserver = null
  /** Where the last jump landed: the message row plus the paragraph range inside it. */
  let selectedRange = null
  let selectedAnchor = ''
  let selectedRow = null
  /** Left-edge rail that shows where the landed paragraph sits in the conversation. */
  let railElement = null
  /* Layout can move the scrollport without a scroll event: hiding the left sidebar, opening the
     right panel, a zoom change. Without an observer the rail keeps the old offset and looks
     detached from its paragraph. */
  let railObserver = null
  let railViewportHandler = null
  const landingTimers = new Set()
  function cancelLanding() {
    for (const timer of landingTimers) clearTimeout(timer)
    landingTimers.clear()
  }

  /** Draw (or move) the left rail next to the landed paragraph. */
  function paintRail(row, range) {
    if (typeof document === 'undefined' || !document.body) return
    selectedRow = row
    selectedRange = range
    if (railElement === null) {
      try {
        railElement = document.createElement('div')
        railElement.className = 'dsh-csearch-rail'
        railElement.setAttribute('aria-hidden', 'true')
        /* Positioned before it is shown, so it never appears in the wrong place first. */
        railElement.style.visibility = 'hidden'
        document.body.appendChild(railElement)
        document.addEventListener('scroll', onRailScroll, { capture: true, passive: true })
        window.addEventListener('resize', onRailScroll)
        if (typeof window.visualViewport !== 'undefined' && window.visualViewport !== null) {
          railViewportHandler = () => onRailScroll()
          window.visualViewport.addEventListener('resize', railViewportHandler)
        }
      } catch (error) {
        railElement = null
        return
      }
    }
    watchRailLayout()
    onRailScroll()
  }

  /** Follow the scrollport itself, so a sidebar toggle or panel resize repositions the rail. */
  function watchRailLayout() {
    if (typeof ResizeObserver !== 'function') return
    if (railObserver === null) {
      try {
        railObserver = new ResizeObserver(() => onRailScroll())
      } catch (error) {
        railObserver = null
        return
      }
    }
    try {
      railObserver.disconnect()
      const scroller = selectedRow === null ? null : conversationScrollerOf(selectedRow)
      if (scroller !== null) railObserver.observe(scroller)
      const seat = document.querySelector('[data-composer-seat]')
      if (seat !== null) railObserver.observe(seat)
    } catch (error) {
      /* An element that refuses observation simply falls back to scroll/resize. */
    }
  }

  /** The rectangle the rail should follow: the paragraph when known, its message otherwise. */
  function railRect() {
    if (selectedRange !== null) {
      try {
        const rect = selectedRange.getBoundingClientRect()
        if (rect !== null && rect.height >= 1) return rect
      } catch (error) {
        /* A re-render replaced the text nodes; fall back to the message row. */
      }
    }
    if (selectedRow === null) return null
    try {
      const rect = selectedRow.getBoundingClientRect()
      if (rect !== null && rect.height >= 1) return rect
    } catch (error) {
      return null
    }
    return null
  }

  function onRailScroll() {
    if (railElement === null) return
    const rect = railRect()
    if (rect === null) {
      railElement.style.display = 'none'
      return
    }
    const scroller = selectedRow === null ? null : conversationScrollerOf(selectedRow)
    let left = 2
    let top = rect.top
    let height = rect.height
    if (scroller !== null) {
      const box = scroller.getBoundingClientRect()
      left = Math.max(0, box.left + 2)
      top = Math.max(box.top, rect.top)
      height = Math.min(rect.bottom, box.bottom) - top
    }
    if (height < 8) {
      railElement.style.display = 'none'
      return
    }
    railElement.style.display = 'block'
    railElement.style.left = left + 'px'
    railElement.style.top = Math.max(0, top) + 'px'
    railElement.style.height = Math.min(height, window.innerHeight - Math.max(0, top)) + 'px'
    railElement.style.visibility = 'visible'
  }

  function clearRail() {
    selectedRange = null
    if (railElement !== null) {
      try {
        railElement.remove()
      } catch (error) {
        /* The layer may already be gone with its document. */
      }
      railElement = null
    }
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('scroll', onRailScroll, true)
    }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('resize', onRailScroll)
    }
    if (railViewportHandler !== null && typeof window !== 'undefined' && window.visualViewport !== undefined) {
      try {
        window.visualViewport.removeEventListener('resize', railViewportHandler)
      } catch (error) {
        /* A viewport that already went away needs no cleanup. */
      }
      railViewportHandler = null
    }
    if (railObserver !== null) {
      try {
        railObserver.disconnect()
      } catch (error) {
        /* An observer on a removed element is harmless. */
      }
      railObserver = null
    }
  }

  /** Paint every visible match in the conversation, so a search shows its hits without a click. */
  function highlightEverywhere(sessionId, results) {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return 0
    const byNode = new Map()
    for (const group of results.groups) {
      for (const item of group.items) {
        if (!byNode.has(item.key)) byNode.set(item.key, new Set())
        for (const word of item.words) byNode.get(item.key).add(word)
      }
    }
    let rows = []
    try {
      rows = Array.from(document.querySelectorAll('[data-conversation-session="' + CSS.escape(sessionId) + '"] [data-chat-node-key]'))
        .filter(row => byNode.has(row.dataset.chatNodeKey) && !row.closest('[data-sidebar-right-tab], [data-sidechat]'))
    } catch (error) {
      return 0
    }
    const ranges = []
    for (const row of rows) {
      if (!row.getClientRects().length || row.closest('[hidden]')) continue
      for (const range of wordRanges(row, [...byNode.get(row.dataset.chatNodeKey)])) {
        ranges.push(range)
        if (ranges.length >= 300) break
      }
      if (ranges.length >= 300) break
    }
    if (ranges.length === 0) {
      clearNativeHighlight()
      return 0
    }
    return applyNativeHighlight(ranges) ? ranges.length : 0
  }

  /** Native text highlight: the browser-find look, anchored to the text so it scrolls with it. */
  function applyNativeHighlight(ranges) {
    if (ranges.length === 0) return false
    if (typeof Highlight === 'undefined') return false
    if (typeof CSS === 'undefined' || !CSS || !CSS.highlights || typeof CSS.highlights.set !== 'function') return false
    try {
      CSS.highlights.set(HIGHLIGHT, new Highlight(...ranges))
      return true
    } catch (error) {
      return false
    }
  }

  function clearNativeHighlight() {
    try {
      if (typeof CSS !== 'undefined' && CSS && CSS.highlights && typeof CSS.highlights.delete === 'function') {
        CSS.highlights.delete(HIGHLIGHT)
      }
    } catch (error) {
      /* Nothing to clear without the API. */
    }
  }

  /**
   * The viewport rectangle the fallback marker may paint in.
   *
   * A `position: fixed` box does not follow the scrollport's clipping: once the text it marks
   * scrolls under the composer or out of the conversation, the box would still hang there.
   * Clamp to the conversation scrollport and stop at the composer seat.
   */
  function overlayClip() {
    const view = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight }
    const scroller = highlightScroller
    if (scroller === null) return view
    let rect
    try {
      rect = scroller.getBoundingClientRect()
    } catch (error) {
      return view
    }
    let bottom = rect.bottom
    try {
      const seat = typeof scroller.querySelector === 'function' ? scroller.querySelector('[data-composer-seat]') : null
      if (seat !== null) {
        const seatRect = seat.getBoundingClientRect()
        if (seatRect.height > 0 || seatRect.top > rect.top) bottom = Math.min(bottom, seatRect.top)
      }
    } catch (error) {
      /* The composer seat is optional; the scrollport alone still clips the marker. */
    }
    return {
      left: Math.max(view.left, rect.left),
      top: Math.max(view.top, rect.top),
      right: Math.min(view.right, rect.right),
      bottom: Math.min(view.bottom, bottom),
    }
  }

  /** Move the fallback boxes onto their ranges' current position, clipped to the scrollport. */
  function positionOverlay() {
    highlightFrame = 0
    const clip = overlayClip()
    for (let index = 0; index < highlightBoxes.length; index += 1) {
      const box = highlightBoxes[index]
      const range = highlightRanges[index]
      let rect
      try {
        rect = range.getBoundingClientRect()
      } catch (error) {
        box.style.display = 'none'
        continue
      }
      if (rect === null || rect === undefined || rect.width < 1 || rect.height < 1) {
        box.style.display = 'none'
        continue
      }
      const left = Math.max(rect.left, clip.left)
      const top = Math.max(rect.top, clip.top)
      const right = Math.min(rect.right, clip.right)
      const bottom = Math.min(rect.bottom, clip.bottom)
      if (right - left < 1 || bottom - top < 1) {
        box.style.display = 'none'
        continue
      }
      box.style.display = ''
      box.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`
      box.style.width = `${Math.ceil(right - left)}px`
      box.style.height = `${Math.ceil(bottom - top)}px`
    }
  }

  function scheduleOverlay() {
    if (highlightFrame !== 0) return
    if (typeof requestAnimationFrame !== 'function') {
      positionOverlay()
      return
    }
    highlightFrame = requestAnimationFrame(positionOverlay)
  }

  function detachOverlay() {
    if (highlightFrame !== 0 && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(highlightFrame)
      highlightFrame = 0
    }
    /* A capture listener on the document sees every scroller, including one replaced mid-jump. */
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('scroll', scheduleOverlay, true)
    }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('resize', scheduleOverlay)
    }
    if (highlightObserver !== null) {
      const observer = highlightObserver
      highlightObserver = null
      try {
        observer.disconnect()
      } catch (error) {
        /* An observer on a removed element is harmless. */
      }
    }
    highlightScroller = null
    highlightBoxes = []
    highlightRanges = []
    if (highlightLayer !== null) {
      const layer = highlightLayer
      highlightLayer = null
      try {
        layer.remove()
      } catch (error) {
        /* The layer may already be gone with its document. */
      }
    }
  }

  /** Fallback marker for a build without the Custom Highlight API: boxes that follow scrolling. */
  function paintOverlay(ranges, scroller) {
    detachOverlay()
    if (ranges.length === 0) return
    if (typeof document === 'undefined' || !document.body) return
    let layer
    try {
      layer = document.createElement('div')
      layer.className = 'dsh-csearch-highlight-layer'
      document.body.appendChild(layer)
    } catch (error) {
      return
    }
    for (const range of ranges.slice(0, 40)) {
      const box = document.createElement('span')
      box.className = 'dsh-csearch-highlight'
      layer.appendChild(box)
      highlightBoxes.push(box)
      highlightRanges.push(range)
    }
    highlightLayer = layer
    highlightScroller = scroller === undefined ? null : scroller
    if (typeof document.addEventListener === 'function') {
      document.addEventListener('scroll', scheduleOverlay, { capture: true, passive: true })
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('resize', scheduleOverlay)
    }
    if (highlightScroller !== null && typeof ResizeObserver === 'function') {
      try {
        highlightObserver = new ResizeObserver(() => scheduleOverlay())
        highlightObserver.observe(highlightScroller)
        const seat = typeof highlightScroller.querySelector === 'function'
          ? highlightScroller.querySelector('[data-composer-seat]')
          : null
        if (seat !== null) highlightObserver.observe(seat)
      } catch (error) {
        highlightObserver = null
      }
    }
    positionOverlay()
  }

  function clearNativeSelection() {
    try {
      if (typeof CSS !== 'undefined' && CSS && CSS.highlights && typeof CSS.highlights.delete === 'function') {
        CSS.highlights.delete(SELECTED)
      }
    } catch (error) {
      /* Nothing to clear without the API. */
    }
  }

  /** Collapse one rendered row's text, keeping a map back to its text nodes. */
  function normalizedTextMap(root) {
    if (typeof document.createTreeWalker !== 'function' || typeof NodeFilter === 'undefined') return null
    let walker
    try {
      walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null)
    } catch (error) {
      return null
    }
    const map = []
    let text = ''
    let pendingSpace = false
    let node = walker.nextNode()
    while (node !== null) {
      const value = node.nodeValue || ''
      for (let offset = 0; offset < value.length; offset += 1) {
        const char = value[offset]
        if (/\s/.test(char)) {
          if (text !== '') pendingSpace = true
          continue
        }
        if (pendingSpace) {
          text += ' '
          map.push({ node, offset })
          pendingSpace = false
        }
        text += char
        map.push({ node, offset })
      }
      node = walker.nextNode()
    }
    return { text, map }
  }

  /** A range covering the paragraph that starts with `anchor` inside one rendered message row. */
  function paragraphRange(row, anchor) {
    const needle = normalizeAnchor(anchor.text)
    if (needle === '') return null
    const built = normalizedTextMap(row)
    if (built === null || built.map.length === 0) return null
    const lowered = built.text.toLowerCase()
    /* A long anchor can still miss when the renderer drops more than inline markers (a link
       target, an emoji shortcode): fall back to a shorter prefix of the same paragraph. */
    let at = lowered.indexOf(needle)
    let length = needle.length
    for (const cut of [120, 80, 50, 30]) {
      if (at >= 0) break
      if (needle.length <= cut) continue
      at = lowered.indexOf(needle.slice(0, cut))
      length = cut
    }
    if (at < 0) return null
    for (let n = 0; n < anchor.occurrence; n++) {
      const next = lowered.indexOf(needle.slice(0, length), at + length)
      if (next < 0) break
      at = next
    }
    const added = extraLowercaseUnits(built.text, lowered)
    const start = built.map[originalOffset(built.text, added, at)]
    const end = built.map[originalOffset(built.text, added, at + length, true) - 1]
    if (start === undefined || end === undefined) return null
    try {
      const range = document.createRange()
      range.setStart(start.node, start.offset)
      range.setEnd(end.node, end.offset + 1)
      return range
    } catch (error) {
      return null
    }
  }

  /** Drop the arrival marker and the rail; the next jump paints both again. */
  function clearSelection() {
    clearNativeSelection()
    clearRail()
    selectedAnchor = ''
    selectedRow?.classList?.remove('dswb-side-target', 'dswb-tree-target')
    selectedRow = null
  }

  /**
   * Mark where the jump landed.
   *
   * The rail is the only visual: a tinted block was tried for a while, but it only worked when the
   * raw anchor could be found in the rendered DOM (emoji, tables and code blocks broke it), so the
   * rail — drawn from the paragraph's own range — is what readers actually get, every time.
   */
  function paintSelection(row, anchor) {
    const wanted = anchor.text
    if (wanted === '') {
      clearSelection()
      return false
    }
    selectedAnchor = wanted
    selectedRow = row
    const range = paragraphRange(row, anchor)
    paintRail(row, range)
    return range !== null
  }

  /** Remove every arrival marker (keywords + paragraph selection). It stays until the search changes. */
  function clearHighlight() {
    cancelLanding()
    clearNativeHighlight()
    clearSelection()
    detachOverlay()
  }

  /** The ranges painted last, so a replay can tell "still valid" from "a re-render killed them". */
  function rangesAlive(ranges) {
    if (ranges.length === 0) return false
    for (const range of ranges) {
      const node = range.startContainer
      if (node === null || node === undefined || range.collapsed) return false
      if (typeof node.isConnected === 'boolean' && !node.isConnected) return false
    }
    return true
  }

  /**
   * Mark one row: the landed paragraph keeps its left blue rail (paintSelection), then the
   * matched words are highlighted in amber.
   *
   * Registration order is the paint order of Custom Highlights, so the amber words stay
   * readable instead of being tinted by an earlier layer.
   */
  function paintHighlight(row, words, scroller, anchor) {
    paintSelection(row, anchor)
    const ranges = wordRanges(row, words)
    /* An empty word list must retire the previous keyword marker instead of leaving it behind. */
    if (ranges.length === 0) clearNativeHighlight()
    const native = applyNativeHighlight(ranges)
    if (native) detachOverlay()
    else paintOverlay(ranges, scroller)
    debugLog('highlight', { ranges: ranges.length, native, selected: selectedRange !== null })
    return ranges
  }

  /** Whether the host currently pins the conversation to the tail (new content keeps it at the bottom). */
  function hasFollowingTail() {
    try {
      return document.querySelector('[data-chat-following-tail]') !== null
    } catch (error) {
      return null
    }
  }

  /** A short label for logs: tag plus the first class. */
  function elementLabel(element) {
    try {
      const raw = element.className && element.className.baseVal !== undefined ? element.className.baseVal : element.className
      const first = String(raw || '').trim().split(/\s+/)[0] || ''
      return element.tagName.toLowerCase() + (first === '' ? '' : '.' + first)
    } catch (error) {
      return 'unknown'
    }
  }

  /**
   * Release the host's tail follow before a jump.
   *
   * The host pauses follow on reader input; a click inside this panel is reader input, but it
   * never reaches the conversation's own pointer handler. Re-sending the same pointerdown on the
   * scrollport is the cheapest way to hand the scroll back to us, and it is what makes the first
   * click after a reply finishes land instead of being pulled back to the bottom.
   */
  function pauseTailFollow(scroller) {
    if (scroller === null || hasFollowingTail() !== true) return false
    try {
      if (typeof window.PointerEvent === 'function') {
        scroller.dispatchEvent(
          new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', isPrimary: true }),
        )
        return true
      }
    } catch (error) {
      /* A host that rejects synthetic pointers simply keeps following. */
    }
    return false
  }

  /** Scroll and mark one row at its CURRENT position. */
  function scrollAndPaint(row, words, anchor) {
    const scroller = conversationScrollerOf(row)
    const before = scroller === null ? null : scroller.scrollTop
    const released = pauseTailFollow(scroller)
    const ranges = paintHighlight(row, words, scroller, anchor)
    /* Centre on the paragraph itself, not on the first keyword: a target that is already on
       screen must still move to the middle, which is what "jump" means to a reader. */
    const paragraph = selectedRange
    const focus = paragraph !== null ? paragraph.getBoundingClientRect() : null
    if (scroller !== null) {
      const rect = focus !== null && focus.height > 0
        ? focus
        : ranges.length > 0
          ? ranges[0].getBoundingClientRect()
          : row.getBoundingClientRect()
      const box = scroller.getBoundingClientRect()
      const delta = (rect.top - box.top) - Math.max(0, (scroller.clientHeight - rect.height) / 2)
      const beforeTop = scroller.scrollTop
      centerInScroller(scroller, rect.top, rect.height)
      /* A clamped or non-scrolling port takes nothing; hand the same offset to the next one.
         Long offsets are written instantly, so scrollTop has already moved when we check. */
      if (Math.abs(delta) > scroller.clientHeight && Math.abs(scroller.scrollTop - beforeTop) < 0.5) {
        const used = scrollByAny(scrollCandidates(row), delta)
        if (used !== null && jumpTiming.last !== null) jumpTiming.last.used = elementLabel(used)
      }
    } else if (focus !== null && focus.height > 0 && typeof row.scrollIntoView === 'function') {
      row.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
    } else if (typeof row.scrollIntoView === 'function') {
      row.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
    }
    jumpTiming.last = {
      key: row.getAttribute('data-chat-node-key') || '',
      scroller: scroller === null ? 'none' : elementLabel(scroller),
      before,
      after: scroller === null ? null : scroller.scrollTop,
      following: hasFollowingTail(),
      released,
    }
    return ranges
  }

  /**
   * Put the paragraph back in the middle when something else moved the scrollport after the jump.
   *
   * The host's tail follow, a fold opening, or a late resize can undo the smooth scroll; this pass
   * re-measures and writes the offset instantly, and only when the target is clearly off-centre.
   */
  function reassertLanding(row, anchor, delay) {
    if (row === undefined || row === null) return false
    const scroller = conversationScrollerOf(row)
    const range = paragraphRange(row, anchor)
    const rect = range !== null ? range.getBoundingClientRect() : row.getBoundingClientRect()
    if (scroller === null || rect === null || rect.height < 1) return false
    const box = scroller.getBoundingClientRect()
    const delta = (rect.top - box.top) - (scroller.clientHeight - rect.height) / 2
    if (Math.abs(delta) <= Math.max(24, scroller.clientHeight * 0.15)) return false
    let used = null
    try {
      const before = scroller.scrollTop
      scroller.scrollTop = Math.max(0, before + delta)
      if (Math.abs(scroller.scrollTop - before) > 0.5) used = scroller
      else scroller.scrollTop = before
    } catch (error) {
      /* Fall through to the other scrollports. */
    }
    if (used === null) used = scrollByAny(scrollCandidates(row), delta)
    if (used === null) return false
    jumpTiming.reasserts += 1
    if (jumpTiming.last !== null) {
      jumpTiming.last.reassertedAt = delay
      jumpTiming.last.used = elementLabel(used)
    }
    debugLog('jump: reassert', { delay, delta: Math.round(delta), used: elementLabel(used) })
    return true
  }

  function landSource(row) {
    if (row !== sourceRow) {
      sourceRow?.classList.remove('dswb-side-origin')
      sourceRow = row
      row.classList.add('dswb-side-origin')
    }
    const scroller = conversationScrollerOf(row)
    if (!scroller) return
    pauseTailFollow(scroller)
    const rect = row.getBoundingClientRect()
    const box = scroller.getBoundingClientRect()
    const delta = rect.top - box.top - Math.max(0, (scroller.clientHeight - rect.height) / 2)
    if (Math.abs(delta) > 2) scroller.scrollTop += delta
  }

  function jumpToNode(sessionId, target, words, row = searchRow(sessionId, target.key, target.side)) {
    if (!row) return false
    // The two panes lay out independently. The parent must never replace the
    // side's text selection or cancel its pending scroll corrections.
    if (target.source) {
      landSource(row)
      for (const delay of [180, 500, 1100, 2000]) {
        const timer = setTimeout(() => {
          landingTimers.delete(timer)
          const current = searchRow(sessionId, target.key)
          if (current) landSource(current)
        }, delay)
        landingTimers.add(timer)
      }
      return true
    }
    const anchor = { text: target.anchor, occurrence: target.occurrence }
    // A step can have its own scrollport inside the transcript.
    const inner = row.closest('[data-step-process-body]')
    if (inner) inner.scrollIntoView({ block: 'nearest', behavior: 'instant' })
    let ranges = scrollAndPaint(row, words, anchor)
    const marker = target.treeTurn ? 'dswb-tree-target' : target.side && !words?.length ? 'dswb-side-target' : null
    if (marker) row.classList.add(marker)
    jumpTiming.lastMs = Date.now() - (jumpTiming.requestedAt || Date.now())
    jumpTiming.requestedAt = 0
    // DSH may replace nodes or restore its reading position after mounting.
    // Cancel every correction together on a new pick, navigation or reader input.
    for (const delay of [160, 420, 900, 1800, 3000]) {
      const timer = setTimeout(() => {
        landingTimers.delete(timer)
        const current = searchRow(sessionId, target.key, target.side)
        if (!current) return
        if (current !== selectedRow || !rangesAlive(ranges)) {
          ranges = paintHighlight(current, words, conversationScrollerOf(current), anchor)
          if (marker) current.classList.add(marker)
        }
        reassertLanding(current, anchor, delay)
      }, delay)
      landingTimers.add(timer)
    }
    return true
  }

  // #endregion

  // A freshly mounted chat can restore its tail position after the first frame.
  // Tree picks use the same scoped scroll and cancellable corrections as search.
  function landTreeTurn(sessionId, key) {
    const row = searchRow(sessionId, key)
    if (!row) return false
    cancelPendingJump()
    clearHighlight()
    const anchor = sliceText(row.textContent.trim(), 0, PARAGRAPH_ANCHOR_CHARS)
    return jumpToNode(sessionId, { key, anchor, occurrence: 0, treeTurn: true }, [], row)
  }

  // #region Right sidebar entry points

  /** How long one jump-requested panel open keeps retrying across a Session switch. */
  const PANEL_OPEN_TIMEOUT_MS = 10_000
  /** Pending retry timers for a tab that is asked for before the sidebar is ready. */
  const tabRetries = new Map()
  /** Jump-requested panel opens, alive until the panel confirms it mounted (or the deadline). */
  const panelOpens = new Map()

  function requestPanelOpen(sessionId) {
    panelOpens.set(sessionId, Date.now() + PANEL_OPEN_TIMEOUT_MS)
  }

  /** The deadline of a pending open, or 0 when there is none (and cleaning up an expired one). */
  function panelOpenWanted(sessionId) {
    const until = panelOpens.get(sessionId)
    if (until === undefined) return 0
    if (Date.now() > until) {
      panelOpens.delete(sessionId)
      return 0
    }
    return until
  }

  function panelOpenDeadline(sessionId) {
    return panelOpens.get(sessionId) || 0
  }

  /** The panel itself is the only proof that the request succeeded. */
  function markPanelOpen(sessionId) {
    panelOpens.delete(sessionId)
  }

  /**
   * Open the search tab for one Session and ask its panel for focus.
   *
   * Right after a session switch the sidebar registries can still be mid-mount, so a failed
   * attempt is retried until `until` instead of being dropped after a fixed number of tries.
   */
  function openSearchTab(ctx, sessionId, options) {
    const focus = options === undefined || options === null || options.focus !== false
    const until = options !== undefined && options !== null && typeof options.until === 'number'
      ? options.until
      : Date.now() + 1_100
    const pending = tabRetries.get(sessionId)
    if (pending !== undefined) clearTimeout(pending)

    const attempt = () => {
      const tabs = ctx.get('sidebarRightTabs')
      const sidebar = ctx.get('sidebarRight')
      const ready = Boolean(tabs) && typeof tabs.get === 'function' && tabs.get(TAB_KIND) !== undefined && Boolean(sidebar)
      if (ready && (!sessionId || !sidebar.mounted || sidebar.mounted.getSnapshot() === sessionId)) {
        try {
          /* The on-screen Session's own path, the one a chat file link takes: it also expands the column. */
          sidebar.openTab(TAB_KIND, { revealIfOpened: true })
          tabRetries.delete(sessionId)
          if (focus) requestFocus(sessionId)
          return
        } catch (error) {
          try {
            if (typeof sidebar.openTabIn !== 'function') throw error
            sidebar.openTabIn(sessionId, TAB_KIND, { revealIfOpened: true })
            tabRetries.delete(sessionId)
            if (focus) requestFocus(sessionId)
            return
          } catch (fallbackError) {
            /* Fall through to a short retry: the column may still be mounting. */
          }
        }
      }
      if (Date.now() >= until) {
        tabRetries.delete(sessionId)
        console.warn('[conversation-search] the right-sidebar tab is still unavailable')
        return
      }
      tabRetries.set(
        sessionId,
        setTimeout(attempt, 180),
      )
    }
    attempt()
  }

  const globalFocusListeners = new Set()
  function focusGlobalInput() {
    globalFocusListeners.forEach((fn) => {
      try {
        fn()
      } catch (error) {
        debugLog('global focus listener failed', { message: String(error && error.message) })
      }
    })
  }

  /** Bind Ctrl/Cmd+F to the in-conversation search, preferring the app's shortcut registry. */
  /** Switch the main area to the global page; the left rail entry stays the visible affordance. */
  function openGlobalPanel(ctx) {
    const layout = ctx.get('layout')
    if (layout !== undefined && layout !== null && typeof layout.selectPanel === 'function') {
      try {
        layout.selectPanel(PANEL_ID)
        focusGlobalInput()
        return true
      } catch (error) {
        debugLog('global panel selection failed', { message: String(error && error.message) })
      }
    }
    return false
  }

  /**
   * Bind the two search entries.
   *
   * The registry validates a command's defaults for every runtime before it stores anything, and
   * the Web runtime only admits a short allow-list — `primary+KeyF` is not on it, so a web default
   * refused the whole command (desktop included). Both commands therefore declare desktop keys
   * only, and the page keeps its own listener for the Web.
   *
   *   Ctrl/Cmd+F        in-conversation panel
   *   Ctrl/Cmd+Shift+F  global search page
   */
  function registerFindShortcut(ctx, t, open) {
    const shortcuts = ctx.get('shortcuts')
    const disposeList = []
    if (shortcuts !== undefined && shortcuts !== null && typeof shortcuts.register === 'function') {
      const commands = [
        {
          id: 'conversation-search.find',
          label: () => t('command.find'),
          aliases: ['search conversation', 'find in conversation'],
          run: open,
        },
        {
          id: 'conversation-search.global',
          label: () => t('command.global'),
          aliases: ['search all sessions', 'global search'],
          run: () => openGlobalPanel(ctx),
        },
      ]
      for (const command of commands) {
        const isGlobal = command.id.endsWith('.global')
        const preferred = isGlobal ? GLOBAL_CANDIDATES[0] : { code: 'KeyF', modifiers: ['primary'] }
        /* Conflicts with our own command are not conflicts: the plugin can apply twice (desktop
           reload, HMR), and the second apply would otherwise "discover" itself as the owner and
           move the shortcut to another key. */
        const ours = (id) => id === command.id || id.startsWith('conversation-search.')
        const foreign = isGlobal ? bindingConflicts(shortcuts, preferred).filter((id) => !ours(id)) : []
        const defaults =
          foreign.length === 0
            ? { 'desktop:macos': preferred, 'desktop:windows': preferred, 'desktop:linux': preferred }
            : {}
        let registered = false
        try {
          const dispose = shortcuts.register({
            id: command.id,
            label: command.label,
            aliases: command.aliases,
            defaults,
            regions: ['page', 'editable'],
            modals: [],
            resolve: () => ({ status: 'handled', run: command.run }),
          })
          if (typeof dispose === 'function') disposeList.push(dispose)
          if (isGlobal) {
            globalBinding = preferred
            if (foreign.length > 0) {
              shortcutNotice = {
                id: command.id,
                keys: formatShortcut(preferred, shortcuts.platform),
                ids: foreign,
                conflict: true,
              }
              console.warn('[conversation-search] global shortcut already owned:', shortcutNotice.keys, '->', foreign.join(', '))
            }
          }
          registered = true
        } catch (error) {
          const owners = isGlobal ? bindingConflicts(shortcuts, preferred).filter((id) => !ours(id)) : []
          if (isGlobal && owners.length === 0) {
            /* Our own earlier apply already registered it: keep that binding and stay quiet. */
            globalBinding = preferred
            registered = true
          } else if (isGlobal) {
            /* Never move to another combo. The command may drop out of Settings if the registry
               refuses even an unbound registration; the page listener still watches the default
               key, so the shortcut itself keeps working. */
            shortcutNotice = {
              id: command.id,
              keys: formatShortcut(preferred, shortcuts.platform),
              ids: owners.length > 0 ? owners : foreign,
              conflict: true,
            }
            globalBinding = preferred
            console.warn('[conversation-search] global shortcut already owned:', shortcutNotice.keys, '->', shortcutNotice.ids.join(', '))
          }
          debugLog('shortcut registry refused the binding', { id: command.id, code: preferred.code, message: String(error && error.message) })
        }
        if (!registered) debugLog('shortcut command could not be registered', { id: command.id })
      }
    }
    /* The page listener is the only binding the Web runtime gets, and on desktop it stays quiet
       because the registry handles the key first (it marks the event prevented). */
    disposeList.push(registerDomFindShortcut(open, () => openGlobalPanel(ctx)))
    return () => {
      for (const dispose of disposeList) {
        try {
          dispose()
        } catch (error) {
          debugLog('releasing a shortcut binding failed', { message: String(error && error.message) })
        }
      }
    }
  }

  /** Set when the registry reports that another command already owns our default combo. */
  let shortcutNotice = null

  /** The combo the registry accepted for the global page; the page-level fallback follows it. */
  let globalBinding = { code: 'KeyF', modifiers: ['primary', 'shift'] }

  /* The preferred default comes first. The rest are only a last resort, used when even an unbound
     registration is refused; the plugin prefers to yield the key (and say so) over moving itself. */
  const GLOBAL_CANDIDATES = [
    { code: 'KeyF', modifiers: ['primary', 'shift'] },
    { code: 'KeyQ', modifiers: ['primary', 'alt'] },
    { code: 'Digit1', modifiers: ['primary', 'alt'] },
    { code: 'KeyK', modifiers: ['primary', 'alt'] },
    { code: 'KeyJ', modifiers: ['primary', 'alt'] },
  ]

  /** Which commands already own a combo, according to the registry. */
  function bindingConflicts(shortcuts, binding) {
    try {
      if (shortcuts !== undefined && shortcuts !== null && typeof shortcuts.describeBinding === 'function') {
        const described = shortcuts.describeBinding(binding)
        if (described !== null && described !== undefined && Array.isArray(described.conflicts)) return described.conflicts
      }
    } catch (error) {
      /* A registry without the probe simply reports no conflict. */
    }
    return []
  }

  /** Platform-native key label: Ctrl+Alt+1 on Windows/Linux, Cmd+Option+1 on macOS. */
  function formatShortcut(binding, platform) {
    const mac = platform === 'macos'
    const names = {
      primary: mac ? 'Cmd' : 'Ctrl',
      control: 'Ctrl',
      alt: mac ? 'Option' : 'Alt',
      shift: 'Shift',
      meta: mac ? 'Cmd' : 'Win',
    }
    const parts = binding.modifiers.map((modifier) => names[modifier] || modifier)
    const code = binding.code
    const key = code.startsWith('Key') ? code.slice(3) : code.startsWith('Digit') ? code.slice(5) : code
    parts.push(key)
    return parts.join('+')
  }

  /** Page-level bindings: Ctrl/Cmd+F opens the panel, Ctrl/Cmd+Shift+F the global page. */
  function registerDomFindShortcut(open, openGlobal) {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return () => {}
    const keyForCode = { KeyF: 'f', KeyQ: 'q', KeyK: 'k', KeyJ: 'j', Digit1: '1' }
    const handler = (event) => {
      if (event.defaultPrevented) return
      if (!(event.ctrlKey || event.metaKey)) return
      const code = typeof event.code === 'string' && event.code !== '' ? event.code : ''
      const key = typeof event.key === 'string' ? event.key.toLowerCase() : ''
      const wantsShift = Array.isArray(globalBinding.modifiers) && globalBinding.modifiers.includes('shift')
      const wantsAlt = Array.isArray(globalBinding.modifiers) && globalBinding.modifiers.includes('alt')
      const matchesGlobalBinding =
        Boolean(event.shiftKey) === wantsShift &&
        Boolean(event.altKey) === wantsAlt &&
        (code === globalBinding.code || (code === '' && key === (keyForCode[globalBinding.code] || '')))
      const matchesDefaultGlobal =
        Boolean(event.shiftKey) &&
        !event.altKey &&
        (code === 'KeyF' || key === 'f')
      if (matchesGlobalBinding || matchesDefaultGlobal) {
        const target = event.target
        const inEditor =
          target !== null &&
          target !== undefined &&
          typeof target.closest === 'function' &&
          target.closest('.cm-editor, .xterm, .xterm-helper-textarea') !== null
        if (inEditor) return
        event.preventDefault()
        openGlobal()
        return
      }
      if (event.altKey || event.shiftKey) return
      if (code !== 'KeyF' && key !== 'f') return
      const target = event.target
      const inEditor =
        target !== null &&
        target !== undefined &&
        typeof target.closest === 'function' &&
        target.closest('.cm-editor, .xterm, .xterm-helper-textarea') !== null
      if (inEditor) return
      event.preventDefault()
      open()
    }
    /* Bubble phase on purpose: a registry binding on document/window runs first and marks the
       event handled, so the two never both act on one press. */
    document.addEventListener('keydown', handler, false)
    return () => document.removeEventListener('keydown', handler, false)
  }

  /** Ask the Session to page in one more slice of older history. */
  function loadOlderPage(ctx, sessionId) {      const sessions = ctx.get('sessions')
    if (!sessions || typeof sessions.binding !== 'function') return false
    const binding = sessions.binding(sessionId)
    const session = binding && binding.session
    if (!session || typeof session.loadOlder !== 'function') return false
    try {
      session.loadOlder()
      return true
    } catch (error) {
      console.error('[conversation-search] loading older history failed', error)
      return false
    }
  }

  // #endregion

  // #region Global search: Host route, result tree, cross-Session jumps

  /** The page's own base, so a reverse-proxy prefix or the desktop shell's scheme still reaches the Host. */
  function apiBase() {
    const fallback = 'http://dsh.internal/'
    let base = fallback
    try {
      if (typeof document !== 'undefined' && typeof document.baseURI === 'string' && document.baseURI !== '') base = document.baseURI
    } catch (error) {
      base = fallback
    }
    let url
    try {
      url = new URL(base)
    } catch (error) {
      return fallback
    }
    const slash = url.pathname.lastIndexOf('/')
    url.pathname = slash < 0 ? '/' : url.pathname.slice(0, slash + 1)
    url.search = ''
    url.hash = ''
    return url.href
  }

  function apiUrl(path) {
    return apiBase() + String(path).replace(/^\/+/, '')
  }

  /** One POST to the plugin route, unwrapping its `{ ok, value }` envelope. */
  async function postGlobal(body, signal) {
    const response = await fetch(apiUrl(GLOBAL_ROUTE), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    })
    const payload = await response.json().catch(() => null)
    if (!response.ok || payload === null || payload.ok !== true) {
      const message =
        payload !== null && payload.error !== null && typeof payload.error === 'object' && typeof payload.error.message === 'string'
          ? payload.error.message
          : 'HTTP ' + response.status
      throw new Error(message)
    }
    return payload.value
  }

  /** Ask the Host for one page of global results. */
  function fetchGlobalSearch(query, scope, signal, filters, offset, pageSize, revision, fields, surface, order, refresh) {
    const body = { action: 'search', query, scope, surface, order, refresh, matchSources: true, includeInactive: filters?.includeInactive === true }
    if (Array.isArray(fields)) body.fields = fields
    if (filters !== undefined) body.filters = filters
    if (typeof offset === 'number' && Number.isFinite(offset) && offset >= 0) body.offset = Math.floor(offset)
    if (typeof pageSize === 'number' && Number.isFinite(pageSize) && pageSize > 0) body.pageSize = Math.floor(pageSize)
    if (Number.isInteger(revision) && offset > 0) body.revision = revision
    return postGlobal(body, signal)
  }

  /** Fetch actual on-disk session storage stats from the session manager host route. */
  async function fetchStorageStats(signal) {
    const response = await fetch('/archived-sessions/storage', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ topN: 5 }),
      signal,
    })
    const payload = await response.json().catch(() => null)
    if (!response.ok || payload === null || typeof payload !== 'object') {
      throw new Error((payload && payload.error) || ('HTTP ' + response.status))
    }
    return payload
  }

  /** Non-blocking index state: `progress` reports the first build while it is still running. */
  function fetchIndexStatus(signal) { return postGlobal({ action: 'status' }, signal) }
  function fetchIndexActivity(signal) { return postGlobal({ action: 'activity' }, signal) }
  function startIndexUpdate(signal) { return postGlobal({ action: 'start' }, signal) }
  function saveIndexCapacity(maxBytes, signal) { return postGlobal({ action: 'capacity', maxBytes }, signal) }
  function saveIndexOptions(key, enabled, signal) { return postGlobal({ action: 'options', [key]: enabled }, signal) }

  const MIN_INDEX_BYTES = 1048576
  let capacityInputSequence = 0
  const INDEX_I18N = {
    zh: {
      indexReady: '索引就绪', indexUpdating: '索引更新中', indexFull: '容量已达上限', indexIdle: '待构建',
      indexIncomplete: '索引未完整更新', indexFailed: '索引更新失败',
      indexUnlimited: '不限', indexLimitLabel: '上限', indexLimitAria: '索引容量上限（MiB）',
      indexBlankHint: '留空不限', indexSave: '保存', indexSaving: '保存中',
      indexUpdate: '更新索引', indexSaved: '已保存', indexMinErr: '请输入 ≥ 1 MiB，或留空不限',
      spacePanelTitle: '存储空间', spaceIndexTitle: '搜索索引占用', spaceSessionsTitle: '全部会话实际占用',
      spaceTotalLabel: '合计', spaceSessionsCount: '{count} 个会话', spaceUnknownCount: '（{count} 个未统计）',
      spaceExpand: '展开空间面板', spaceCollapse: '收起空间面板', spaceWorkspaceTop: '按工作区占用（Top 5）',
      spaceRefresh: '刷新统计', spaceLoading: '统计中…', spaceUnavailable: '暂未获取到会话存储统计',
      spaceUngrouped: '未分组',
      indexToolsToggle: '工具调用索引', indexToolsToggleTip: '默认关闭；启用后将独立加载工具调用涉及与改动的文件记录',
    },
    en: {
      indexReady: 'Ready', indexUpdating: 'Updating', indexFull: 'Limit reached', indexIdle: 'Not built',
      indexIncomplete: 'Partially updated', indexFailed: 'Index update failed',
      indexUnlimited: 'Unlimited', indexLimitLabel: 'Limit', indexLimitAria: 'Index capacity limit in MiB',
      indexBlankHint: 'Blank = unlimited', indexSave: 'Save', indexSaving: 'Saving',
      indexUpdate: 'Update index', indexSaved: 'Saved', indexMinErr: 'Enter at least 1 MiB, or leave blank',
      spacePanelTitle: 'Storage space', spaceIndexTitle: 'Search index', spaceSessionsTitle: 'All sessions on disk',
      spaceTotalLabel: 'Combined', spaceSessionsCount: '{count} sessions', spaceUnknownCount: ' ({count} unknown)',
      spaceExpand: 'Show storage panel', spaceCollapse: 'Hide storage panel', spaceWorkspaceTop: 'Top workspaces by disk usage',
      spaceRefresh: 'Refresh stats', spaceLoading: 'Calculating…', spaceUnavailable: 'Session storage stats unavailable',
      spaceUngrouped: 'Ungrouped',
      indexToolsToggle: 'Tool-call index', indexToolsToggleTip: 'Off by default; enable to run a separate pass indexing tool-call file records',
    },
  }
  const indexStore = { active: false, searchMounts: 0, listeners: new Set() }
  function notifyIndexStore() {
    const snap = { active: indexStore.active, searchMounts: indexStore.searchMounts }
    indexStore.listeners.forEach((fn) => fn(snap))
  }
  function setSharedIndexActive(active) {
    const next = Boolean(active)
    if (indexStore.active === next) return
    indexStore.active = next
    notifyIndexStore()
  }
  function trackSearchMount(delta) {
    indexStore.searchMounts = Math.max(0, indexStore.searchMounts + delta)
    notifyIndexStore()
  }
  function subscribeIndexActivity(fn) {
    indexStore.listeners.add(fn)
    fn({ active: indexStore.active, searchMounts: indexStore.searchMounts })
    return () => indexStore.listeners.delete(fn)
  }
  function isIndexFull(st) {
    return st?.error?.code === 'index-full'
  }
  function indexIndicator(st, pending, failed, unreadable, built) {
    if (pending) return ['active', 'indexUpdating']
    if (isIndexFull(st)) return ['full', 'indexFull']
    if (failed || st?.error) return ['err', 'indexFailed']
    if (Number(unreadable ?? st?.unreadable) > 0) return ['warn', 'indexIncomplete']
    return built ? ['ready', 'indexReady'] : ['', 'indexIdle']
  }
  function formatIndexBytes(bytes) {
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '—'
    if (bytes === 0) return '0 MiB'
    return bytes < MIN_INDEX_BYTES ? Math.max(1, Math.round(bytes / 1024)) + ' KiB' : (bytes / MIN_INDEX_BYTES).toFixed(1) + ' MiB'
  }
  function formatMibInput(maxBytes) {
    if (typeof maxBytes !== 'number' || !Number.isFinite(maxBytes) || maxBytes <= 0) return ''
    const mib = maxBytes / MIN_INDEX_BYTES
    return maxBytes % MIN_INDEX_BYTES === 0 ? String(mib) : String(Number(mib.toFixed(2)))
  }
  function readIndexError(err) {
    if (!err) return ''
    return typeof err === 'object' && typeof err.message === 'string' ? err.message : String(err)
  }
  function parseMibInput(text) {
    const s = String(text || '').trim()
    if (s === '') return { ok: true, value: null }
    const n = Number(s)
    return !Number.isFinite(n) || n < 1 ? { ok: false, value: null } : { ok: true, value: Math.round(n * MIN_INDEX_BYTES) }
  }
  const INDEX_CSS = [
    '.dsh-cg-icon-wrap{position:relative;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0}',
    '.dsh-cg-index-marker{position:absolute;top:-1px;right:-1px;width:6px;height:6px;border-radius:999px;background:var(--dsh-cg-accent,#0284c7);box-shadow:0 0 0 1.5px var(--dsh-cg-surface,#fff);animation:dsh-cg-idx-pulse 1.5s ease-in-out infinite}',
    '.dsh-cg-storage-wrap{flex:none;width:100%;max-width:1080px;margin:0 auto;padding:12px 32px 0;box-sizing:border-box}',
    '.dsh-cg-storage-bar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 14px;min-height:44px;padding:8px 12px;box-sizing:border-box;border-radius:10px;border:1px solid color-mix(in srgb,currentColor 13%,transparent);background:color-mix(in srgb,currentColor 3.5%,transparent);font-size:12px;line-height:1.35;font-variant-numeric:tabular-nums}',
    '.dsh-cg-storage-summary{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;flex:1 1 400px;min-width:0}',
    '.dsh-cg-storage-chip{display:inline-flex;align-items:center;gap:6px;white-space:nowrap}',
    '.dsh-cg-storage-sep{opacity:.3;user-select:none}',
    '.dsh-cg-storage-panel{margin-top:8px;padding:12px;border-radius:10px;border:1px solid color-mix(in srgb,currentColor 13%,transparent);background:var(--dsw-alias-bg-layer-1,color-mix(in srgb,currentColor 3%,transparent));font-size:12px;font-variant-numeric:tabular-nums}',
    '.dsh-cg-storage-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}',
    '.dsh-cg-storage-card{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-radius:8px;border:1px solid color-mix(in srgb,currentColor 10%,transparent);background:color-mix(in srgb,currentColor 2%,transparent);min-width:0}',
    '.dsh-cg-storage-card-head{display:flex;align-items:center;justify-content:space-between;gap:8px}',
    '.dsh-cg-storage-card-title{font-size:11.5px;font-weight:600;color:var(--dsw-alias-label-secondary)}',
    '.dsh-cg-storage-metric{font-size:15px;font-weight:600;letter-spacing:-0.01em;color:var(--dsw-alias-label-primary)}',
    '.dsh-cg-storage-sub{font-size:11.5px;color:var(--dsw-alias-label-secondary)}',
    '.dsh-cg-storage-meter{height:5px;border-radius:999px;background:color-mix(in srgb,currentColor 10%,transparent);overflow:hidden}',
    '.dsh-cg-storage-meter-fill{height:100%;border-radius:999px;background:var(--dsh-cg-accent,#0284c7);transition:width .2s ease}',
    '.dsh-cg-storage-meter-fill--warn{background:#d97706}',
    '.dsh-cg-storage-ws-list{display:flex;flex-direction:column;gap:5px;margin-top:4px;padding-top:8px;border-top:.5px solid color-mix(in srgb,currentColor 10%,transparent)}',
    '.dsh-cg-storage-ws-row{display:flex;align-items:center;gap:8px;font-size:11.5px;min-width:0}',
    '.dsh-cg-storage-ws-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary)}',
    '.dsh-cg-storage-ws-bar{width:64px;height:4px;border-radius:999px;background:color-mix(in srgb,currentColor 10%,transparent);overflow:hidden;flex:none}',
    '.dsh-cg-storage-ws-bar>span{display:block;height:100%;background:var(--dsh-cg-accent,#0284c7)}',
    '.dsh-cg-storage-ws-val{flex:none;color:var(--dsw-alias-label-secondary);min-width:56px;text-align:right}',
    '.dsh-cg-index-meta{display:flex;flex-wrap:wrap;align-items:center;gap:6px 8px;min-width:0}',
    '.dsh-cg-index-dot{width:6px;height:6px;border-radius:999px;flex-shrink:0;background:color-mix(in srgb,currentColor 35%,transparent)}',
    '.dsh-cg-index-dot--active{background:var(--dsh-cg-accent,#0284c7);animation:dsh-cg-idx-pulse 1.4s ease-in-out infinite}',
    '.dsh-cg-index-dot--full,.dsh-cg-index-dot--warn{background:#d97706}.dsh-cg-index-dot--ready{background:#16a34a}.dsh-cg-index-dot--err{background:#dc2626}',
    '.dsh-cg-index-stat{font-weight:500;letter-spacing:-0.01em}',
    '.dsh-cg-index-size{opacity:.78;font-weight:400}',
    '.dsh-cg-index-msg{box-sizing:border-box;max-width:100%;overflow-wrap:anywhere;font-size:11px;padding:1px 6px;border-radius:6px}',
    '.dsh-cg-index-msg--err{color:#dc2626;background:color-mix(in srgb,#dc2626 10%,transparent)}',
    '.dsh-cg-index-msg--ok{color:#15803d;background:color-mix(in srgb,#16a34a 11%,transparent)}',
    '.dsh-cg-index-actions{display:flex;flex-wrap:wrap;max-width:100%;align-items:center;gap:6px;flex:none}',
    '.dsh-cg-index-label{font-size:11px;opacity:.74;font-weight:500}',
    '.dsh-cg-index-field{box-sizing:border-box;display:inline-flex;align-items:center;height:28px;padding:0 7px;border-radius:var(--dsw-radius-sm,8px);border:1px solid color-mix(in srgb,currentColor 16%,transparent);background:color-mix(in srgb,currentColor 2%,transparent);transition:border-color 140ms ease}',
    '.dsh-cg-index-field:focus-within{border-color:var(--dsh-cg-accent,#0284c7);outline:2px solid color-mix(in srgb,var(--dsh-cg-accent,#0284c7) 25%,transparent);outline-offset:1px}',
    '.dsh-cg-index-input{width:76px;border:0;outline:0;background:transparent;color:inherit;font:inherit;font-size:12px;padding:0;min-width:0;font-variant-numeric:tabular-nums}',
    '.dsh-cg-index-input::placeholder{opacity:.5;font-size:11px}',
    '.dsh-cg-index-unit{font-size:10.5px;opacity:.6;margin-left:4px;user-select:none;letter-spacing:.02em}',
    '.dsh-cg-index-btn{box-sizing:border-box;appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:4px;height:28px;padding:0 10px;border:none;border-radius:var(--dsw-radius-sm,8px);background:transparent;box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:18px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background-color 140ms ease,color 140ms ease,transform 80ms ease}',
    '@media (hover:hover){.dsh-cg-index-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}',
    '.dsh-cg-index-btn:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover));transform:translateY(.5px)}',
    '.dsh-cg-index-btn:focus-visible,.dsh-cg-scope-act:focus-visible,.dsh-csearch-scope-act:focus-visible,.dsh-cg-trace-link:focus-visible,.dsh-cg-syntax-btn:focus-visible,.dsh-cg-syntax-chip:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4f6ef7));outline-offset:1px}',
    '.dsh-cg-index-btn--primary{box-shadow:none;background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-state-business-primary,#4f6ef7));color:var(--dsw-alias-label-primary-foreground,#fff);font-weight:600}',
    '@media (hover:hover){.dsh-cg-index-btn--primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,var(--dsw-alias-state-business-primary,#4f6ef7))}}',
    '.dsh-cg-index-btn--primary:active:not(:disabled){background:var(--dsw-alias-button-primary-hover,var(--dsw-alias-state-business-primary,#4f6ef7));opacity:.92}',
    '.dsh-cg-index-btn:disabled{opacity:.4;cursor:not-allowed}',
    '.dsh-cg-scope-check,.dsh-csearch-scope-check{display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 9px;border:.5px solid var(--dsw-alias-border-l1);border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;cursor:pointer;user-select:none;transition:border-color .14s,color .14s,background-color .14s}',
    '@media (hover:hover){.dsh-cg-scope-check:hover,.dsh-csearch-scope-check:hover{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l2)}}',
    '.dsh-cg-scope-check[data-checked="true"],.dsh-csearch-scope-check[data-checked="true"]{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 10%,transparent)}',
    '.dsh-cg-scope-check input,.dsh-csearch-scope-check input{margin:0;width:13px;height:13px;accent-color:var(--dsw-alias-brand-primary);cursor:pointer}',
    '.dsh-cg-scope-act,.dsh-csearch-scope-act{box-sizing:border-box;appearance:none;display:inline-flex;align-items:center;justify-content:center;height:26px;padding:0 9px;border:.5px dashed var(--dsw-alias-border-l2);border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11.5px;cursor:pointer;transition:background-color .14s,border-color .14s,color .14s}',
    '@media (hover:hover){.dsh-cg-scope-act:hover,.dsh-csearch-scope-act:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-brand-primary)}}',
    '.dsh-cg-scope-warn{font-size:11.5px;color:var(--dsw-alias-state-warn-primary,#d97706);margin-left:4px}',
    '.dsh-cg-options{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;font-size:12px}',
    '.dsh-cg-options select{font:inherit;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);border-radius:7px;padding:4px 6px;min-height:28px}',
    '.dsh-cg-surface,.dsh-cg-trace{font-size:11.5px;color:var(--dsw-alias-label-secondary)}',
    '.dsh-cg-trace{display:block;overflow-wrap:anywhere;padding:5px 8px;background:var(--dsw-alias-bg-layer-1);border-radius:6px}',
    '.dsh-cg-trace-link{flex:none;margin-left:auto;font:inherit;color:var(--dsw-alias-brand-primary);font-size:11.5px;cursor:pointer;border:none;background:none}',
    '.dsh-cg-syntax-btn{box-sizing:border-box;appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:4px;flex:none;height:36px;padding:0 14px;border:none;box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md,10px);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:14px;line-height:22px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background-color .14s ease,color .14s ease,box-shadow .14s ease}',
    '@media (hover:hover){.dsh-cg-syntax-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}',
    '.dsh-cg-syntax-btn:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover))}',
    '.dsh-cg-syntax-btn[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary));box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary)) 45%,transparent)}',
    '.dsh-cg-syntax-box{display:flex;flex-direction:column;gap:6px;padding:9px 11px;border-radius:10px;border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);font-size:11.5px}',
    '.dsh-cg-syntax-title{font-weight:600;color:var(--dsw-alias-label-secondary)}',
    '.dsh-cg-syntax-chips{display:flex;flex-wrap:wrap;gap:6px}',
    '.dsh-cg-syntax-chip{display:inline-flex;align-items:center;gap:5px;padding:3px 8px;border:none;box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3);border-radius:7px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:11.5px;cursor:pointer;transition:background-color .14s ease,color .14s ease}',
    '@media (hover:hover){.dsh-cg-syntax-chip:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-brand-primary)}}',
    '.dsh-cg-syntax-chip code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;opacity:.92}',
    '.dsh-cg-syntax-chip span{opacity:.68;font-size:11px}',
    '.dsh-cg-para-tag--err{display:inline-flex;align-items:center;padding:0 6px;border-radius:999px;background:color-mix(in srgb,#dc2626 12%,transparent);color:#dc2626;font-size:10.5px;font-weight:600}',
    '.dsh-cg-para-tag--edit{display:inline-flex;align-items:center;padding:0 6px;border-radius:999px;background:color-mix(in srgb,#0284c7 12%,transparent);color:var(--dsh-cg-accent,#0284c7);font-size:10.5px;font-weight:600}',
    '.dsh-cg-stage-bars{flex:none;width:100%;margin:4px 0 8px;padding:0;box-sizing:border-box;display:flex;flex-direction:column;gap:6px}',
    '.dsh-cg-stage-bar{display:flex;align-items:center;gap:10px;padding:6px 12px;border-radius:8px;border:1px solid color-mix(in srgb,currentColor 12%,transparent);background:color-mix(in srgb,currentColor 3%,transparent);font-size:12px;font-variant-numeric:tabular-nums}',
    '.dsh-cg-stage-track{flex:1;max-width:220px;height:4px;border-radius:999px;background:color-mix(in srgb,currentColor 12%,transparent);overflow:hidden}',
    '.dsh-cg-stage-fill{height:100%;border-radius:999px;background:var(--dsh-cg-accent,#0284c7);transition:width .2s ease}',
    '.dsh-cg-stage-fill--tools{background:#7c3aed}',
    '.dsh-cg-tools-toggle{box-sizing:border-box;display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 8px;border-radius:var(--dsw-radius-sm,8px);border:1px solid color-mix(in srgb,currentColor 16%,transparent);font-size:11.5px;cursor:pointer;user-select:none;white-space:nowrap}',
    '.dsh-cg-tools-toggle input{margin:0;width:13px;height:13px;accent-color:var(--dsh-cg-accent,#0284c7);cursor:pointer}',
    '.dsh-cg-tools-toggle:focus-within{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary));outline-offset:2px}',
    '.dsh-cg-scope-warn .dsh-cg-link{color:var(--dsw-alias-brand-primary);text-decoration:underline;text-underline-offset:3px}',
    '@keyframes dsh-cg-idx-pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.45;transform:scale(.85)}}',
    '@media (prefers-reduced-motion:reduce){.dsh-cg-index-marker,.dsh-cg-index-dot,.dsh-cg-storage-wrap *{animation:none!important;transition:none!important}}',
    '@media (max-width:760px){.dsh-cg-storage-wrap{padding:10px 16px 0}.dsh-cg-storage-grid{grid-template-columns:1fr}}',
    '@media (max-width:760px),(max-height:620px){.dsh-cg-page{overflow-y:auto}.dsh-cg-page .dsh-cg-body{flex:1 0 auto;overflow:visible}}',
    '@media (max-width:760px){.dsh-cg-options select{min-height:32px}}',
    '@media (max-width:760px){',
    '.dsh-cg-question-row{display:grid;grid-template-columns:auto minmax(0,1fr);row-gap:0}',
    '.dsh-cg-question-toggle{display:grid;grid-template-columns:minmax(0,1fr) auto;row-gap:2px}',
    '.dsh-cg-q-tag{overflow:hidden;text-overflow:ellipsis}',
    '.dsh-cg-q-text{grid-area:2/1/3/-1;white-space:normal;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}',
    '.dsh-cg-question-row>.dsh-cg-hits{grid-column:2;justify-self:start;margin:0 0 4px 5px}',
    '}',
    '@media (max-width:520px){.dsh-cg-index-actions{width:100%}.dsh-cg-index-input{width:70px}}',
    '.dsh-cg-compact{display:none}',
    '@media (max-width:760px){',
    '.dsh-cg-head{align-items:center;gap:10px;padding-top:12px}',
    '.dsh-cg-head .dsh-cg-sub,.dsh-cg-toast,.dsh-cg-body .dsh-cg-legend{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;padding:0;margin:0;border:0}',
    '.dsh-cg-storage-wrap[data-folded="true"],.dsh-cg-bar[data-folded="true"]>:is(.dsh-cg-scopes,.dsh-filters){display:none}',
    '.dsh-cg-compact{display:flex;align-items:center;gap:6px}',
    'button.dsh-cg-compact{color:inherit;background:transparent;min-height:44px;font:inherit;font-size:13px;border:0;padding:4px 2px;border-radius:6px;text-align:start;cursor:pointer}',
    'button.dsh-cg-compact:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4f6ef7);outline-offset:2px}',
    'button.dsh-cg-compact:active,button.dsh-cg-compact:hover{background:var(--dsw-alias-interactive-bg-hover)}',
    '.dsh-cg-compact-label{flex:none;font-weight:500}',
    '.dsh-cg-period{display:inline-block;max-width:100%;vertical-align:bottom}',
    '.dsh-cg-compact-summary{flex:1;min-width:0;line-height:1.5;text-align:end;color:var(--dsw-alias-label-secondary);font-size:12px;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}',
    '.dsh-cg-bar[data-folded="true"]+.dsh-cg-body .dsh-cg-active-window{display:none}',
    '.dsh-cg-bar[data-folded="true"]{padding-bottom:4px;gap:6px}',
    '.dsh-cg-body .dsh-cg-stats{padding-top:6px}',
    '.dsh-cg-body .dsh-cg-stats-actions{width:auto;margin-left:auto}',
    '.dsh-cg-compact.dsh-cg-index-msg{margin:4px 16px 0;padding:6px 10px;border-radius:6px;overflow-wrap:anywhere}',
    '.dsh-cg-bar[data-folded="true"]>.dsh-cg-options:not(:has(.dsh-cg-scope-warn)),.dsh-cg-bar[data-folded="true"]>.dsh-cg-options>:not(.dsh-cg-scope-warn){display:none}',
    '}',
  ].join('')


  /** Ask the Host for the persisted query history. */
  async function fetchRecent(signal) {
    const value = await postGlobal({ action: 'recent' }, signal)
    return Array.isArray(value.recent) ? value.recent.filter((entry) => typeof entry === 'string') : []
  }

  /** Ask the Host for the saved filter window. */
  async function fetchFilters(signal) {
    const value = await postGlobal({ action: 'filters' }, signal)
    return { ...normalizeFilters(value.filters), includeDeleted: value.filters?.includeDeleted === true }
  }

  /** Persist the filter window; a failure keeps the in-page value. */
  function saveFilters(filters) {
    return postGlobal({ action: 'filters', filters }).catch((error) => {
      console.error('[conversation-search] saving filters failed', error)
    })
  }

  /** The tail of a working directory: enough to identify a project without the drive noise. */
  function displayPath(cwd) {
    if (typeof cwd !== 'string' || cwd === '') return ''
    const parts = cwd.replace(/\\/g, '/').split('/').filter((part) => part !== '')
    if (parts.length === 0) return ''
    return parts.slice(-2).join('/')
  }

  /** Keep conversation-text matches ahead of session details in time order. */
  function prioritizeSessions(raw, order) {
    const list = Array.isArray(raw) ? raw : []
    const content = []
    const titleOnly = []
    for (const session of list) {
      if (session !== null && typeof session === 'object' && Array.isArray(session.questions) && session.questions.length > 0) {
        content.push(session)
      } else if (session !== null && typeof session === 'object') {
        titleOnly.push(session)
      }
    }
    return { ordered: order === 'relevance' ? list : content.concat(titleOnly), contentCount: content.length, titleOnlyCount: titleOnly.length }
  }

  /** Session and question keys a fresh result starts expanded. */
  function defaultOpen(result) {
    const open = new Set()
    if (result === null || !Array.isArray(result.sessions)) return open
    const { ordered } = prioritizeSessions(result.sessions, result.order)
    /* Expand the top conversation-text matches right away so grouped snippets are scannable. */
    let expandedCount = 0
    for (const session of ordered) {
      if (!Array.isArray(session.questions) || session.questions.length === 0) continue
      if (expandedCount >= 3) break
      open.add('s:' + session.id)
      for (const question of session.questions) open.add('q:' + session.id + ':' + question.seq)
      expandedCount += 1
    }
    return open
  }

  /** Cached lowercase text per Chat node, so anchor matching stays cheap. */
  const nodeTextCache = new WeakMap()

  function nodeTextOf(node) {
    const cached = nodeTextCache.get(node)
    if (cached !== undefined) return cached
    const role = roleOf(node)
    /* Collapse whitespace exactly like the Host does when it builds the anchor, otherwise a
       multi-line paragraph never matches its own copied text. */
    const text = role === null ? '' : normalizeAnchor(textOfNode(node, role).text)
    nodeTextCache.set(node, text)
    return text
  }

  function normalizeAnchor(value) {
    if (value === undefined || value === null) return ''
    return stripInlineMarkdown(String(value)).toLowerCase().replace(/\s+/g, ' ').trim()
  }

  /**
   * Do two paragraph anchors name the same paragraph? The page and the panel cut anchors at
   * slightly different lengths, so compare the shared prefix instead of the whole string.
   */
  function anchorMatches(left, right) {
    const a = normalizeAnchor(left)
    const b = normalizeAnchor(right)
    if (a === '' || b === '') return false
    const size = Math.min(32, a.length, b.length)
    return a === b || (size >= 8 && a.slice(0, size) === b.slice(0, size))
  }

  /**
   * Inline markdown the rendered text never shows: anchors are cut from the raw message, the DOM
   * holds the rendered form, so `**筛选窗口**` must compare equal to `筛选窗口`.
   */
  function stripInlineMarkdown(value) {
    return String(value)
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/`{1,3}([^`]*)`{1,3}/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/\*([^*]+)\*/g, '$1')
      .replace(/~~([^~]+)~~/g, '$1')
  }

  function resolveJump(order, nodes, pending) {
    if (pending.kind === 'source-turn' || pending.kind === 'side-turn') {
      const point = { treeTurn: true, turn: pending.turn, messageId: pending.messageId, atSeq: pending.seq }
      const key = resolveBranchPointAnchor(point, order, nodes)?.nodeKey
      if (!key) return null
      const node = nodes.get(key)
      const anchor = sliceText(nodeTextOf(node), 0, PARAGRAPH_ANCHOR_CHARS)
      return { key, source: pending.kind === 'source-turn', side: pending.side, anchor, occurrence: 0 }
    }
    const key = pending.key ?? resolveSearchNode(order, nodes,
      { ...pending, anchor: normalizeAnchor(pending.anchor) }, nodeTextOf, turnOf)
    const node = key === undefined ? null : nodes.get(key)
    if (!node) return null
    const parts = paragraphsOf(node, textOfNode(node, roleOf(node)).text)
    let localIndex = pending.localIndex
    if (!localIndex && pending.index && pending.kind === 'paragraph') {
      localIndex = pending.index
      for (const otherKey of order) {
        if (otherKey === key) break
        const other = nodes.get(otherKey)
        if (roleOf(other) === 'assistant' && turnOf(other) === pending.turn) {
          localIndex -= paragraphsOf(other, textOfNode(other, 'assistant').text).length
        }
      }
    }
    const anchor = pending.anchor || ''
    if (pending.kind === 'paragraph' && !pending.localIndex && !anchorMatches(parts[localIndex - 1], anchor)) {
      // A partially loaded turn may be missing the steps preceding this message.
      localIndex = parts.findIndex(part => anchorMatches(part, anchor)) + 1
    }
    return { key, side: pending.side, ...landingExcerpt(parts, localIndex, anchor, pending.words, normalizeAnchor) }
  }

  /** Remember a jump for a Session that is about to open, and wake a reader already showing it. */
  function requestJump(sessionId, jump) {
    if (jump.kind !== 'source-turn') {
      if (!jump.side) clearSideLocation()
      pendingJumps.clear()
      cancelLanding()
    }
    pendingJumps.set(sessionId, {
      messageId: jump.messageId,
      side: jump.side,
      key: jump.key,
      index: jump.index,
      localIndex: jump.localIndex,
      seq: jump.seq,
      kind: jump.kind,
      words: jump.words,
      anchor: typeof jump.anchor === 'string' ? jump.anchor : '',
      onFinish: jump.onFinish,
      turn: typeof jump.turn === 'number' ? jump.turn : undefined,
      tries: 0,
      at: Date.now(),
    })
    for (const listener of jumpListeners) {
      try {
        listener(sessionId)
      } catch (error) {
        console.error('[conversation-search] jump listener failed', error)
      }
    }
  }

  /** Start one pending jump as soon as it is requested, not only when the Session mounts. */
  function onJumpRequest(listener) {
    jumpListeners.add(listener)
    return () => jumpListeners.delete(listener)
  }

  /** Page in history through one sequence so an unloaded paragraph becomes reachable. */
  async function requestThrough(ctx, sessionId, seq) {
    const sessions = ctx.get('sessions')
    if (!sessions || typeof sessions.binding !== 'function') return
    const binding = sessions.binding(sessionId)
    const session = binding && binding.session
    if (Number.isSafeInteger(seq)) return session?.loadThrough?.(seq)
  }

  function openSideTarget(ctx, sessionId, session, jump, title) {
    const row = ctx.get('sessions')?.list?.getSnapshot?.()?.byId?.[sessionId]
    if ((row?.origin ?? session?.origin) !== 'side') return false
    cancelPendingJump()
    const controller = new AbortController()
    const { signal } = controller
    let parent
    if (!openSidechat(ctx, sessionId, session, {
      signal, onOpen: id => { parent = id; navigation?.showSideSource(id, sessionId) },
      onFailure: () => {
        if (signal.aborted) return
        cancelPendingJump()
        openingState.failure = 'global.sideFailed'
        openingState.timer = setTimeout(endOpening, 4500)
        publishOpening()
      },
    })) return false
    sideLocation = controller
    const unlisten = navigation?.onRouteChange?.(route => {
      if (route?.sessionId !== parent || route.view !== 'chat' ||
          (route.tab && activeSidechatId(ctx.get('sidebarRight')) !== sessionId)) {
        cancelPendingJump()
        clearHighlight()
      }
    })
    if (unlisten) signal.addEventListener('abort', unlisten, { once: true })
    clearHighlight()
    if (jump) {
      beginOpening(sessionId, title, { ...jump, turn: jump.logicalTurn ?? jump.turn })
      requestJump(sessionId, { ...jump, side: true })
    }
    // Only an explicit branch-tree navigation may move the main reader.
    if (jump?.kind !== 'side-turn') return true
    const sourceFailed = () => {
      if (signal.aborted) return
      if (openingState.active) {
        const off = onOpeningChange(state => {
          if (state.active) return
          off()
          if (!signal.aborted) sourceFailed()
        })
        signal.addEventListener('abort', off, { once: true })
        return
      }
      if (openingState.failure) return
      openingState.failure = 'global.sourceFailed'
      openingState.timer = setTimeout(endOpening, 4500)
      publishOpening()
    }
    const locate = ({ parentSession, sourceTurn }) => {
      if (signal.aborted) return
      if (parentSession !== parent || !sourceTurn) return sourceFailed()
      requestJump(parent, {
        kind: 'source-turn', seq: sourceTurn.startSeq, messageId: sourceTurn.messageId,
        turn: sourceTurn.rawTurn ?? sourceTurn.turn, words: [],
        onFinish: landed => { if (!landed) sourceFailed() },
      })
    }
    if (session?.sourceTurn) locate(session)
    else {
      requestSidechat(sessionId, { action: 'location' }, signal, apiUrl('/archived-sessions/sidechat')).then(locate).catch(error => {
        if (signal.aborted) return
        console.error('[conversation-search] side source unavailable', error)
        sourceFailed()
      })
    }
    return true
  }

  /** Open one Session in the conversation panel, with an optional pending jump. */
  function openSearchTarget(ctx, sessionId, jump, title, session) {
    if (openSideTarget(ctx, sessionId, session, jump, title)) return
    cancelPendingJump()
    /* `ctx.get` rather than `ctx.uiWorkspace`: the plugin context only injects the slots and
       locale services, so an un-injected service property can read as undefined. */
    const workspace = ctx.get('uiWorkspace')
    const openSession = workspace !== undefined && workspace !== null && typeof workspace.openSession === 'function'
      ? workspace.openSession.bind(workspace)
      : null
    if (openSession === null) {
      console.error('[conversation-search] uiWorkspace.openSession is unavailable')
      return
    }
    /* Feedback first: the indicator appears at once, so the click is always acknowledged. */
    beginOpening(sessionId, title, jump === null || jump === undefined ? null : { kind: jump.kind, turn: jump.turn })
    /* Click-to-landing clock starts here, before the Session switch, so it includes everything. */
    jumpTiming.requestedAt = Date.now()
    if (jump !== null && jump !== undefined) requestJump(sessionId, jump)
    try {
      /* Opening a Session also reveals the conversation panel (it selects the null panel id). */
      openSession(sessionId)
      if (jump) navigation?.showChat(sessionId, false, !window.matchMedia?.('(max-width: 767px)').matches)
    } catch (error) {
      finishJump(sessionId, false)
      console.error('[conversation-search] opening the session failed', error)
      return
    }
    /* Mirror the page's query into the panel so both entries behave the same afterwards. */
    if (jump !== null && jump !== undefined && typeof jump.query === 'string' && jump.query.trim() !== '') {
      requestPanelSearch(sessionId, jump.query, panelScopeOf(jump.scope), jump.filters, jump)
      // On narrow screens a fullscreen panel would immediately cover the hit.
      if (window.matchMedia?.('(max-width: 767px)').matches) return
      /* Opening the tab right away is only the fast path: a cross-Session switch can remount the
         sidebar after this call, so the request stays pending until the Session is actually open. */
      requestPanelOpen(sessionId)
      openSearchTab(ctx, sessionId, { focus: false, until: panelOpenDeadline(sessionId) })
    }
  }

  /** Render one segmented text run list, marking the matched runs. */
  function markSegments(segments) {
    return segments.map((segment, index) =>
      segment.hit ? h('mark', { key: index }, segment.text) : h('span', { key: index }, segment.text),
    )
  }

  /** Move focus between the result rows of one panel; false when there is nowhere to go. */
  function moveRowFocus(container, delta) {
    if (!container || typeof container.querySelectorAll !== 'function') return false
    const rows = Array.from(container.querySelectorAll('[data-csearch-row]:not(:disabled)'))
    if (rows.length === 0) return false
    let next
    if (delta === 'first') next = 0
    else if (delta === 'last') next = rows.length - 1
    else {
      const current = rows.indexOf(document.activeElement)
      next = current < 0 ? (delta > 0 ? 0 : rows.length - 1) : Math.min(rows.length - 1, Math.max(0, current + delta))
    }
    const row = rows[next]
    if (row === undefined) return false
    row.focus()
    return true
  }

  // #endregion

  // #region Icons

  /** One inline SVG spinner: border-free, so it renders the same in every host build. */
  function spinner(size) {
    const edge = size === 'sm' ? 12 : 16
    return h(
      'svg',
      { className: 'dsh-spin', viewBox: '0 0 24 24', width: edge, height: edge, 'aria-hidden': 'true' },
      h('circle', { cx: 12, cy: 12, r: 9, fill: 'none', stroke: 'currentColor', strokeWidth: 3, opacity: 0.2 }),
      h('path', { d: 'M21 12a9 9 0 0 0-9-9', fill: 'none', stroke: 'currentColor', strokeWidth: 3, strokeLinecap: 'round' }),
    )
  }

  function IconSearch() {
    return h(
      'svg',
      { viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
      h('circle', { cx: '7', cy: '7', r: '4.4', stroke: 'currentColor', strokeWidth: 1.5 }),
      h('path', { d: 'M10.4 10.4 14 14', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
    )
  }

  /**
   * The guide capsule's glyph: the same magnifier as the left-rail entry, but sized by the host.
   *
   * Guide entries take `ComponentType<IconProps>`, so the component must accept the host's props
   * instead of hard-coding a size (the header icon can keep its CSS-driven size).
   */
  function GuideSearchIcon(props) {
    const size = props !== null && props !== undefined && typeof props.size === 'number' ? props.size : 16
    return h(
      'svg',
      {
        viewBox: '0 0 16 16',
        width: size,
        height: size,
        fill: 'none',
        'aria-hidden': 'true',
        className: props !== null && props !== undefined ? props.className : undefined,
      },
      h('circle', { cx: '7', cy: '7', r: '4.4', stroke: 'currentColor', strokeWidth: 1.5 }),
      h('path', { d: 'M10.4 10.4 14 14', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
    )
  }

  function IconClose() {
    return h(
      'svg',
      { viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
      h('path', { d: 'M4 4 12 12M12 4 4 12', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }),
    )
  }

  /** The left rail's glyph: a magnifier over message lines. */
  function GlobalSearchIcon(props) {
    const size = typeof props.size === 'number' ? props.size : 18
    const [active, setActive] = useState(() => indexStore.active)
    const [inSearch, setInSearch] = useState(() => indexStore.searchMounts > 0)
    useEffect(() => {
      return subscribeIndexActivity((snap) => { setActive(snap.active); setInSearch(snap.searchMounts > 0) })
    }, [])
    useEffect(() => {
      if (inSearch) return undefined
      let cancelled = false, timer = null, controller = null
      const poll = () => {
        controller = new AbortController()
        fetchIndexActivity(controller.signal).then(
          (val) => {
            if (cancelled) return
            setSharedIndexActive(Boolean(val && (val.progress ? val.progress.active : val.active)))
            timer = setTimeout(poll, 2500)
          },
          () => { if (!cancelled) timer = setTimeout(poll, 4000) },
        )
      }
      poll()
      return () => { cancelled = true; if (controller) controller.abort(); if (timer !== null) clearTimeout(timer) }
    }, [inSearch])
    return h(
      'span',
      { className: 'dsh-cg-icon-wrap', style: { width: size, height: size } },
      h(
        'svg',
        { viewBox: '0 0 20 20', width: size, height: size, fill: 'none', 'aria-hidden': 'true' },
        h('circle', { cx: '8.5', cy: '8.5', r: '5.2', stroke: 'currentColor', strokeWidth: 1.5 }),
        h('path', { d: 'M12.4 12.4 17 17', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
        h('path', { d: 'M6.2 8.7h4.6M6.2 6.3h2.6', stroke: 'currentColor', strokeWidth: 1.1, strokeLinecap: 'round', opacity: '0.7' }),
      ),
      active ? h('span', {
        className: 'dsh-cg-index-marker',
        title: props.t?.('indexUpdating'),
        role: 'status',
        'aria-label': props.t?.('indexUpdating'),
      }) : null,
    )
  }

  function IconCaret(props) {
    return h(
      'svg',
      { viewBox: '0 0 16 16', fill: 'none', className: props.className, 'data-open': props.open ? 'true' : 'false', 'aria-hidden': 'true' },
      h('path', { d: 'M6 4l4 4-4 4', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' }),
    )
  }

  /** Jump affordance: the curved "go to" arrow, sized like the host's inline icons. */
  function IconJump(props) {
    const size = typeof props.size === 'number' ? props.size : 14
    return h(
      'svg',
      {
        viewBox: '0 0 1024 1024',
        width: size,
        height: size,
        fill: 'currentColor',
        className: props.className,
        'aria-hidden': 'true',
      },
      h('path', {
        d: 'M590.665387 86.129778v178.119111c-390.144 0-713.386667 129.649778-544.995556 703.260444-26.396444-358.570667 147.456-471.096889 544.995556-471.096889v174.762667a30.606222 30.606222 0 0 0 52.451555 21.959111l371.768889-291.783111a31.232 31.232 0 0 0 0-44.032l-371.768889-293.205333a30.606222 30.606222 0 1 0-52.451555 22.016z',
      }),
    )
  }

  /** A small funnel for the filter toggle. */
  function IconFilter() {
    return h(
      'svg',
      { viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
      h('path', {
        d: 'M2.5 3.5h11l-4.2 5v4l-2.6-1.4V8.5z',
        stroke: 'currentColor',
        strokeWidth: 1.3,
        strokeLinejoin: 'round',
      }),
    )
  }

  // #endregion

  // #region Components

  /** Whether the window differs from the default "last 14 days / 30 turns" one. */
  function filtersModified(value) {
    const defaults = defaultFilters()
    return value.since !== defaults.since || value.until !== defaults.until || value.turns !== defaults.turns
  }

  /**
   * The date-range and turn-count inputs, shared by the page and the panel.
   *
   * Empty dates and a zero turn count mean "no bound"; the reset button restores the defaults.
   */
  function filterFields(t, value, onChange) {
    /* Any hand edit turns the window from "last 14 days" into a fixed range: it stops following
       today, which is what the reader asked for by typing dates. */
    const update = (patch) => onChange({ ...value, ...patch, rolling: false, savedOn: '' })
    /* Compare against the window the control would show untouched, so each changed value can be
       marked separately and the reset can stay disabled while nothing changed. */
    const defaults = defaultFilters()
    const modified = filtersModified(value)
    const fieldClass = (changed) => (changed ? 'dsh-filter-input dsh-filter-input--modified' : 'dsh-filter-input')
    return h(
      'div',
      { className: 'dsh-filter-body' },
      h(
        'label',
        { className: 'dsh-filter-field' },
        h('span', { className: 'dsh-filter-label' }, t('filters.since')),
        h('input', {
          type: 'date',
          className: fieldClass(value.since !== defaults.since),
          value: value.since,
          'aria-label': t('filters.since'),
          onChange: (event) => update({ since: event.target.value }),
        }),
      ),
      h('span', { className: 'dsh-filter-dash', 'aria-hidden': 'true' }, '~'),
      h(
        'label',
        { className: 'dsh-filter-field' },
        h('span', { className: 'dsh-filter-label' }, t('filters.until')),
        h('input', {
          type: 'date',
          className: fieldClass(value.until !== defaults.until),
          value: value.until,
          'aria-label': t('filters.until'),
          onChange: (event) => update({ until: event.target.value }),
        }),
      ),
      h(
        'label',
        { className: 'dsh-filter-field dsh-filter-field-turns' },
        h('span', { className: 'dsh-filter-label' }, t('filters.turns')),
        h('input', {
          type: 'number',
          min: 0,
          step: 1,
          className: fieldClass(value.turns !== defaults.turns) + ' dsh-filter-number',
          value: value.turns === 0 ? '' : String(value.turns),
          placeholder: t('filters.unlimited'),
          'aria-label': t('filters.turns'),
          onChange: (event) =>
            update({ turns: event.target.value === '' ? 0 : Math.max(0, Math.floor(Number(event.target.value) || 0)) }),
        }),
      ),
      h(
        'button',
        {
          type: 'button',
          className: 'dsh-filter-reset',
          disabled: !modified,
          onClick: () => onChange(defaultFilters()),
        },
        t('filters.reset'),
      ),
    )
  }

  /** Date and turn controls on the global page. */
  function filterBarWide(t, value, onChange) {
    return h(
      'div',
      { className: 'dsh-filters' },
      filterHead(t, value),
      filterFields(t, value, onChange),
    )
  }

  /** Title plus the "已自定义" badge, so the badge sits beside 筛选 instead of above the fields. */
  function filterHead(t, value) {
    return h(
      'span',
      { className: 'dsh-filter-head' },
      h('span', { className: 'dsh-filter-title' }, t('filters.label')),
      filtersModified(value) ? h('span', { className: 'dsh-filter-badge' }, t('filters.modified')) : null,
    )
  }

  /** The panel's bar: the editable fields themselves, with no extra summary line above them. */
  function filterBarCompact(t, value, onChange) {
    return h(
      'div',
      { className: 'dsh-filters dsh-filters-compact' },
      filterHead(t, value),
      filterFields(t, value, onChange),
    )
  }

  /** Header utility: the one click that opens the panel. */
  function SearchButton(props) {
    const t = props.t
    const openSearch = props.openSearch
    return h(
      'button',
      {
        type: 'button',
        className: 'dsh-csearch-btn',
        title: t('action.open'),
        'aria-label': t('action.open'),
        onClick: () => {
          try {
            openSearch()
          } catch (error) {
            console.error('[conversation-search] opening the panel failed', error)
          }
        },
      },
      h(IconSearch, null),
    )
  }

  /** The tab chip. */
  function SearchTitle(props) {
    return h('span', { className: 'dsh-csearch-title' }, h(IconSearch, null), props.t('tab.title'))
  }

  /** Keep uncommitted IME text in the input, out of searches and history. */
  function useSearchField(query, commit) {
    const [draft, setDraft] = useState(null)
    const composing = draft !== null
    const field = {
      value: draft ?? query,
      onCompositionStart: event => setDraft(event.target.value),
      onCompositionEnd(event) {
        setDraft(null)
        if (event.target.value !== query) commit(event.target.value)
      },
      onChange(event) {
        if (composing || event.nativeEvent?.isComposing) setDraft(event.target.value)
        else commit(event.target.value, event.nativeEvent?.inputType)
      },
    }
    return { field, composing }
  }

  /** The search panel: input, history notice, and the grouped result list. */
  function SearchPanel(props) {
    const t = props.t
    const sessionId = props.sessionId
    const useChat = props.useChat
    const useSession = props.useSession
    const requestOlder = props.requestOlder

    const order = useChat((snapshot) => snapshot.order)
    const nodeStore = useChat((snapshot) => snapshot.nodes)
    const running = useSession((snapshot) => snapshot.running)
    const hasMore = useSession((snapshot) => snapshot.hasMore)
    const loadingOlder = useSession((snapshot) => snapshot.loadingOlder)

    const [query, setQuery] = useState(() => storedQuery(sessionId))
    const [includeInactive, setIncludeInactive] = useState(false)
    const [inactive, setInactive] = useState(null)
    const [turnNumbers, setTurnNumbers] = useState(null)
    useEffect(() => {
      const controller = new AbortController()
      setInactive(null)
      setResponse(null)
      const update = ({ detail }) => {
        if (detail.sessionId === sessionId) {
          controller.abort()
          setResponse(null)
          setTurnNumbers(detail.turnNumbers)
          setInactive(detail.inactive ?? [])
        }
      }
      window.addEventListener?.(VERSION_CHANGE, update)
      fetch(apiUrl('/dswb-msg-edit/state') + '?sessionId=' + encodeURIComponent(sessionId), { signal: controller.signal })
        .then(res => res.json()).then(data => {
          if (controller.signal.aborted) return
          if (!data.ok) throw new Error(data.error || '无法读取编辑版本')
          setTurnNumbers(data.turnNumbers)
          setInactive(data.inactive ?? [])
        }).catch(err => { if (!controller.signal.aborted) setError(err.message) })
      return () => { controller.abort(); window.removeEventListener?.(VERSION_CHANGE, update) }
    }, [sessionId])
    const [filters, setFilters] = useState(() => panelPositions.get(sessionId)?.filters || defaultFilters())
    const [scope, setScope] = useState(() => panelPositions.get(sessionId)?.scope || 'all')
    /* The row that was opened last (or that a global jump landed on): both lists mark it the same. */
    const [selection, setSelection] = useState(() => panelPositions.get(sessionId)?.selection)
    const [response, setResponse] = useState(null)
    const [error, setError] = useState('')
    const [autoLoad, setAutoLoad] = useState(false)
    /* The result row waiting for older history; '' when nothing is being loaded. */
    const [loadingTarget, setLoadingTarget] = useState('')
    const inputRef = useRef(null)
    const bodyRef = useRef(null)
    const pagesRequested = useRef(0)
    const savedPosition = useRef(panelPositions.get(sessionId))
    /* True while the query came from a global jump rather than from typing. */
    const mirrored = useRef(savedPosition.current?.mirrored ?? false)
    const changedFilters = useRef(Boolean(savedPosition.current?.filters))
    const { field, composing } = useSearchField(query, next => {
      mirrored.current = false
      setSelection(null)
      setLoadingTarget('')
      pendingJumps.delete(sessionId)
      setQuery(next)
      storeQuery(sessionId, next)
    })
    // Streaming more text can reuse the current list. Editing its search cannot.
    const searchKey = JSON.stringify([sessionId, query.trim(), scope, filters, includeInactive])
    const current = !composing && response?.key === searchKey
    const results = current ? response.value : EMPTY_RESULTS

    /* Focus the box when the header button opened (or re-revealed) this panel. */
    useEffect(() => {
      const focusNow = () => {
        const input = inputRef.current
        if (input === null) return
        input.focus()
        if (typeof input.select === 'function') input.select()
      }
      /* A shortcut asks "whatever panel is on screen" to focus; hidden panels skip themselves. */
      const focusVisible = () => {
        const input = inputRef.current
        if (input === null || input.offsetParent === null) return
        focusNow()
      }
      if (takePendingFocus(sessionId)) focusNow()
      if (takePendingFocus(null)) focusVisible()
      return onFocusRequest((target) => {
        if (target === sessionId) focusNow()
        else if (target === null) focusVisible()
      })
    }, [sessionId])

    /* The panel being on screen is the only acknowledgement a jump-requested open needs. */
    useEffect(() => {
      markPanelOpen(sessionId)
    }, [sessionId])

    /* A global jump mirrors itself here: same words, same window, same landing. */
    useEffect(() => {
      const apply = (request) => {
        if (request === undefined) return
        mirrored.current = true
        setQuery(request.query)
        storeQuery(sessionId, request.query)
        setScope(request.scope)
        /* Same window as the page that jumped, or the two trees would show different Turns. */
        if (request.filters !== null && request.filters !== undefined) setFilters(request.filters)
        /* The jump names the paragraph it landed on: mark that row once the results are in. */
        setSelection(request.target)
      }
      apply(takePanelSearch(sessionId))
      return onPanelSearchRequest((target) => {
        if (target === sessionId) apply(takePanelSearch(sessionId))
      })
    }, [sessionId])

    /* A mirrored query must not erase the jump from the global page. */
    const lastQuery = useRef(query)
    useEffect(() => {
      if (lastQuery.current === query) return
      lastQuery.current = query
      if (!mirrored.current) clearHighlight()
    }, [query])

    /* Load the saved window once, then keep it in this Session only. */
    useEffect(() => {
      const controller = new AbortController()
      let cancelled = false
      fetchFilters(controller.signal).then(
        (next) => {
          if (!cancelled && !mirrored.current && !changedFilters.current) setFilters((current) => (sameFilters(current, next) ? current : next))
        },
        () => {},
      )
      return () => {
        cancelled = true
        controller.abort()
      }
    }, [])

    const filterSaveTimer = useRef(null)
    const applyFilters = useCallback((next) => {
      changedFilters.current = true
      const normalized = normalizeFilters(next)
      setFilters((current) => (sameFilters(current, normalized) ? current : normalized))
      if (filterSaveTimer.current !== null) clearTimeout(filterSaveTimer.current)
      filterSaveTimer.current = setTimeout(() => {
        filterSaveTimer.current = null
        saveFilters(normalized)
      }, 400)
    }, [])
    useEffect(
      () => () => {
        if (filterSaveTimer.current !== null) clearTimeout(filterSaveTimer.current)
      },
      [],
    )

    /* Enter flushes the latest edit before navigating, even during the debounce. */
    const queuedSearch = useRef(null)
    useEffect(() => {
      if (composing || !inactive) return undefined
      const trimmed = query.trim()
      if (trimmed === '') {
        setResponse(null)
        setError('')
        return undefined
      }
      const run = () => {
        clearTimeout(timer)
        queuedSearch.current = null
        try {
          const results = searchConversation(order, nodeStore, trimmed, filters, scope, mirrored.current, inactive, includeInactive, turnNumbers)
          setResponse({ key: searchKey, value: results })
          setError('')
          /* Search itself marks the hits; clicking a result still narrows it to that paragraph. */
          if (inputRef.current?.getClientRects().length && !mirrored.current && !pendingJumps.has(sessionId)) {
            if (results.matches) highlightEverywhere(sessionId, results)
            else clearHighlight()
          }
          return results
        } catch (failure) {
          console.error('[conversation-search] search failed', failure)
          setResponse({ key: searchKey, value: EMPTY_RESULTS })
          setError(String((failure && failure.message) || failure))
          return EMPTY_RESULTS
        }
      }
      queuedSearch.current = run
      const timer = setTimeout(run, SEARCH_DEBOUNCE_MS)
      return () => { clearTimeout(timer); queuedSearch.current = null }
    }, [query, order, nodeStore, running, filters, scope, composing, searchKey, inactive, includeInactive, turnNumbers])

    /* Typing never pages history: the conversation scrollport must stay where the reader left it.
       Only a pick whose row is outside the loaded window loads older pages (see onPick + the
       pending-pick effect below). The banner still offers a manual "load all". */

    /* Page in the rest of the log one slice at a time until nothing older is left (manual). */
    useEffect(() => {
      if (!autoLoad) return undefined
      if (!hasMore) {
        setAutoLoad(false)
        return undefined
      }
      if (loadingOlder) return undefined
      const timer = setTimeout(() => {
        if (pagesRequested.current >= MAX_PAGE_REQUESTS) {
          setAutoLoad(false)
          setError(t('history.failed'))
          return
        }
        pagesRequested.current += 1
        if (!requestOlder()) {
          setAutoLoad(false)
          setError(t('history.failed'))
        }
      }, LOAD_PAGE_DELAY_MS)
      return () => clearTimeout(timer)
    }, [autoLoad, hasMore, loadingOlder, requestOlder, t])

    const onClear = useCallback(() => {
      mirrored.current = false
      setSelection(null)
      setLoadingTarget('')
      pendingJumps.delete(sessionId)
      setQuery('')
      storeQuery(sessionId, '')
      const input = inputRef.current
      if (input !== null) input.focus()
    }, [sessionId])

    const items = useMemo(() => results.groups.flatMap(group => group.items), [results])
    const picked = selection?.id ? items.find(item => item.id === selection.id) : items.find(item =>
      selection && item.turn === selection.turn && item.role === (selection.kind === 'question' ? 'user' : 'assistant') &&
      (item.seq === selection.seq || anchorMatches(item.anchor, selection.anchor)) &&
      (selection.index == null || item.index === selection.index))
    useLayoutEffect(() => {
      if (query) panelPositions.set(sessionId, { selection, scope, filters, mirrored: mirrored.current })
      else panelPositions.delete(sessionId)
      if (picked) bodyRef.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest' })
    }, [sessionId, selection, picked, scope, filters, query])

    const onPick = async (item) => {
      if (!item) return
      if (item.edits) {
        try {
          if (!await switchEdits(sessionId, item.edits, true)) return
        } catch (failure) { setError(failure.message); return }
      }
      setSelection(item)
      setLoadingTarget(item.id)
      setError('')
      navigation?.showChat(sessionId, true)
      requestJump(sessionId, {
        ...item, kind: item.role === 'user' ? 'question' : 'paragraph',
        onFinish: landed => {
          setLoadingTarget('')
          if (!landed) setError(t('global.jumpFailed'))
        },
      })
    }
    const move = direction => {
      if (!query.trim()) return
      const latest = queuedSearch.current?.()
      const hits = latest ? latest.groups.flatMap(group => group.items) : items
      onPick(nextMatch(hits, picked?.id, direction))
    }
    const onKeyDown = event => {
      if (composing || event.nativeEvent?.isComposing || event.isComposing || event.keyCode === 229) return
      if (event.key === 'Enter') {
        event.preventDefault()
        move(event.shiftKey ? -1 : 1)
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        if (moveRowFocus(bodyRef.current, event.key === 'ArrowDown' ? 1 : -1)) event.preventDefault()
      }
    }
    const onListKeyDown = event => {
      if (event.key === 'Escape') {
        inputRef.current?.focus()
        event.stopPropagation()
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        if (moveRowFocus(event.currentTarget, event.key === 'ArrowDown' ? 1 : -1)) event.preventDefault()
      }
    }

    const total = results.groups.length
    const showBanner = hasMore

    let body
    if (composing || (query.trim() && !current)) {
      body = h('div', { className: 'dsh-csearch-empty', role: 'status' }, t(composing ? 'global.composing' : 'global.loading'))
    } else if (query.trim() === '') {
      body = h(
        'div',
        { className: 'dsh-csearch-hint' },
        h('strong', null, t('hint.title')),
        h('span', null, t('hint.body')),
        h('span', { className: 'dsh-csearch-build' }, BUILD),
      )
    } else if (total === 0 && error) {
      body = null
    } else if (total === 0) {
      body = h(
        'div',
        { className: 'dsh-csearch-empty' },
        h('strong', null, t('empty.title')),
        h('span', null, t('empty.body')),
      )
    } else {
      body = h(
        'div',
        { className: 'dsh-csearch-results', 'data-loading': running ? 'true' : 'false' },
        h(
          'div',
          { className: 'dsh-csearch-summary' },
          h('span', null, t('summary', { turns: total, matches: results.matches })),
          h('span', { className: 'dsh-csearch-enter' }, t('panel.enter')),
        ),
        results.truncated ? h('div', { className: 'dsh-csearch-summary' }, t('truncated', { count: MAX_RESULTS })) : null,
        results.groups.map((group) =>
          h(
            'section',
            { className: 'dsh-csearch-group', key: 'turn:' + group.turn },
            h(
              'div',
              { className: 'dsh-csearch-group-head' },
              h('span', { className: 'dsh-csearch-turn' }, t('group.turn', { turn: group.logicalTurn ?? group.turn })),
              h(
                'span',
                { className: 'dsh-csearch-question', title: group.question },
                markSegments(segmentsOf(group.question === '' ? t('group.noQuestion') : group.question, group.questionWords)),
              ),
            ),
            group.items.map((item) => {
              const current = item === picked
              return h(
                'button',
                {
                  type: 'button',
                  className: current ? 'dsh-csearch-item dsh-csearch-item--picked' : 'dsh-csearch-item',
                  key: item.id,
                  'aria-current': current ? 'true' : undefined,
                  'data-csearch-row': '',
                  title: t('jump.paraHint'),
                  onClick: () => onPick(item),
                },
                h(
                  'span',
                  { className: 'dsh-csearch-meta' },
                  h('span', null, t('role.' + item.role)),
                  item.edits && h('span', null, t('global.inactive') + ' ' + item.edits.at(-1).index),
                  h('span', null, item.kind === 'file' ? t('file.only') : t('para.index', { index: item.index })),
                  typeof item.hits === 'number' && item.hits > 1
                    ? h('span', { className: 'dsh-csearch-hits' }, t('global.paragraph.hits', { count: item.hits }))
                    : null,
                  loadingTarget === item.id ? spinner('sm') : current ? null : h('span', { className: 'dsh-csearch-go', 'aria-hidden': 'true' }, h(IconJump, null)),
                ),
                item.kind === 'file'
                  ? h(
                      'span',
                      { className: 'dsh-csearch-files' },
                      item.files.map((name, index) =>
                        h('span', { className: 'dsh-csearch-file', key: name, title: name }, markSegments(segmentsOf(name, item.fileWords[index]))),
                      ),
                    )
                  : h('span', { className: 'dsh-csearch-snippet' }, markSegments(item.segments)),
              )
            }),
          ),
        ),
      )
    }

    return h(
      'div',
      { className: 'dsh-csearch-root' },
      h(
        'div',
        { className: 'dsh-csearch-head' },
        h(
          'div',
          { className: 'dsh-csearch-field' },
          h(IconSearch, null),
          h('input', {
            ref: inputRef,
            className: 'dsh-csearch-input',
            ...field,
            placeholder: t('placeholder'),
            spellCheck: false,
            autoComplete: 'off',
            'aria-label': t('placeholder'),
            onKeyDown,
          }),
          items.length > 0 && h('span', { className: 'dsh-csearch-count', 'aria-live': 'polite' },
            (picked ? items.indexOf(picked) + 1 : '–') + ' / ' + items.length),
          items.length > 0 && [-1, 1].map(direction => {
            const label = t(direction < 0 ? 'panel.prev' : 'panel.next')
            return h('button', { type: 'button', key: direction, className: 'dsh-csearch-step', title: label,
              'aria-label': label, onClick: () => move(direction) },
              h('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
                h('path', { d: direction < 0 ? 'M3 10l5-5 5 5' : 'M3 6l5 5 5-5', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' })))
          }),
          query === ''
            ? null
            : h('button', { type: 'button', className: 'dsh-csearch-clear', title: t('clear'), 'aria-label': t('clear'), onClick: onClear }, h(IconClose, null)),
        ),
        filterBarCompact(t, filters, applyFilters),
        query.trim() === ''
          ? null
          : (() => {
              const activeFields = panelFieldsFromScope(scope)
              const activeSet = new Set(scope === 'none' ? [] : activeFields)
              const togglePanelField = (id) => {
                const next = new Set(activeSet)
                if (next.has(id)) next.delete(id)
                else next.add(id)
                setScope(panelScopeFromFields([...next]))
              }
              return h(
                'div',
                { className: 'dsh-csearch-scopes', role: 'group', 'aria-label': t('panel.scope.label') },
                inactive?.length > 0 && h('label', { className: 'dsh-csearch-scope-check' },
                  h('input', { type: 'checkbox', checked: includeInactive, onChange: e => setIncludeInactive(e.target.checked) }),
                  t('global.includeInactive')),
                PANEL_SCOPE_FIELDS.map((item) => {
                  const checked = activeSet.has(item.id)
                  return h(
                    'label',
                    {
                      key: item.id,
                      className: 'dsh-csearch-scope-check',
                      'data-checked': checked ? 'true' : 'false',
                      title: t(item.tip),
                    },
                    h('input', {
                      type: 'checkbox',
                      checked,
                      onChange: () => togglePanelField(item.id),
                    }),
                    h('span', null, t(item.label)),
                  )
                }),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-csearch-scope-act',
                    title: t('scope.selectAllTip'),
                    onClick: () => setScope('all'),
                  },
                  t('scope.selectAll'),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-csearch-scope-act',
                    title: t('scope.invertTip'),
                    onClick: () => {
                      const inverted = ALL_PANEL_FIELD_IDS.filter((id) => !activeSet.has(id))
                      setScope(panelScopeFromFields(inverted))
                    },
                  },
                  t('scope.invert'),
                ),
              )
            })(),
        shortcutNotice === null
          ? null
          : h(
              'div',
              { className: 'dsh-csearch-banner dsh-csearch-banner-warn', role: 'status' },
              h(
                'span',
                null,
                shortcutNotice.fallback === true
                  ? t('shortcut.fallback', { keys: shortcutNotice.keys })
                  : t('shortcut.conflict', { keys: shortcutNotice.keys, ids: shortcutNotice.ids.join(', ') }),
              ),
            ),
        showBanner
          ? h(
              'div',
              { className: 'dsh-csearch-banner' },
              h(
                'span',
                null,
                loadingTarget === ''
                  ? t('history.missing')
                  : t('history.target', { pages: pagesRequested.current }),
              ),
              loadingTarget !== ''
                ? h(
                    'span',
                    { className: 'dsh-csearch-loading' },
                    h('span', { className: 'dsh-cg-spinner dsh-cg-spinner-sm', 'aria-hidden': 'true' }),
                    t('history.loading'),
                  )
                : h(
                    'button',
                    {
                      type: 'button',
                      disabled: autoLoad || loadingOlder,
                      onClick: () => {
                        pagesRequested.current = 0
                        setError('')
                        setAutoLoad(true)
                      },
                    },
                    autoLoad || loadingOlder
                      ? h(
                          'span',
                          { className: 'dsh-csearch-loading' },
                          h('span', { className: 'dsh-cg-spinner dsh-cg-spinner-sm', 'aria-hidden': 'true' }),
                          t('history.loading'),
                        )
                      : t('history.load'),
                  ),
            )
          : null,
        error === '' ? null : h('div', { className: 'dsh-csearch-error' }, error),
      ),
      h('div', { className: 'dsh-csearch-body', ref: bodyRef, onKeyDown: onListKeyDown }, body),
    )
  }

  /** The left rail's page: scope chips, one query box, and the three-layer result tree. */
  function GlobalSearchPage(props) {
    const t = props.t
    const useSessions = props.useSessions
    const openTarget = props.openTarget
    const sessionIndex = useSessions((snapshot) => snapshot.byId)

    const [query, setQuery] = useState(() => globalMemory.query)
    const parsedInput = useMemo(() => parseSearchQuery(query), [query])
    const [scopeFields, setScopeFields] = useState(() => (Array.isArray(globalMemory.fields) ? globalMemory.fields.slice() : DEFAULT_GLOBAL_FIELD_IDS.slice()))
    const [surface, setSurface] = useState(globalMemory.surface)
    const [supportsSurfaces, setSupportsSurfaces] = useState(true)
    const [order, setOrder] = useState(globalMemory.order)
    const scope = useMemo(() => scopeFromFields(scopeFields), [scopeFields])
    const [syntaxOpen, setSyntaxOpen] = useState(() => globalMemory.syntaxOpen ?? false)
    const [storageStats, setStorageStats] = useState(null)
    const [storageLoading, setStorageLoading] = useState(false)
    const [storageOpen, setStorageOpen] = useState(() => globalMemory.storageOpen ?? false)
    const [indexOpen, setIndexOpen] = useState(() => globalMemory.indexOpen ?? false)
    const [filtersOpen, setFiltersOpen] = useState(() => globalMemory.filtersOpen ?? false)
    const [offset, setOffset] = useState(() => (typeof globalMemory.offset === 'number' && globalMemory.offset > 0 ? globalMemory.offset : 0))
    const [response, setResponse] = useState(() => globalMemory.response)
    const [request, setRequest] = useState(null)
    const [expanded, setExpanded] = useState(() => globalMemory.expanded ?? defaultOpen(response?.value ?? null))
    const [picked, setPicked] = useState(() => globalMemory.picked)
    const resume = useRef(globalMemory.position)
    const pageRef = useRef(null)
    const [recent, setRecent] = useState(() => recentQueries.slice())
    const [filters, setFilters] = useState(() => globalMemory.filters ?? defaultFilters())
    const [tick, setTick] = useState(0)
    const [indexAttempt, setIndexAttempt] = useState(0)
    const [indexError, setIndexError] = useState('')
    const [indexStatus, setIndexStatus] = useState(null)
    const [capInput, setCapInput] = useState('')
    const [capNotice, setCapNotice] = useState('')
    const [capError, setCapError] = useState('')
    const [savingCap, setSavingCap] = useState(false)
    const [savingOption, setSavingOption] = useState(null)
    const [toolsEnabled, setToolsEnabled] = useState(false)
    const [outputsEnabled, setOutputsEnabled] = useState(false)
    const [stages, setStages] = useState(null)
    const [startingUpdate, setStartingUpdate] = useState(false)
    const indexBusy = savingCap || savingOption !== null || startingUpdate
    const [pollSeq, setPollSeq] = useState(0)
    const capDirtyRef = useRef(false)
    const actionAbortRef = useRef(null)
    const storageAbortRef = useRef(null)
    const outputToggleRef = useRef(null)
    const noticeTimerRef = useRef(null)
    const capInputId = useMemo(() => 'dsh-search-capacity-' + ++capacityInputSequence, [])
    const [includeInactive, setIncludeInactive] = useState(() => globalMemory.includeInactive === true)
    const [versionError, setVersionError] = useState('')
    const [includeDeleted, setIncludeDeleted] = useState(() => globalMemory.includeDeleted ?? false)
    const [revisionUpdated, setRevisionUpdated] = useState(false)
    const [pageRestarted, setPageRestarted] = useState(false)
    const revealPage = useRef(false)
    /* First-build progress, polled from the Host while the corpus is still being assembled. */
    const [build, setBuild] = useState(null)
    const [indexBuilt, setIndexBuilt] = useState(null)
    const coreActive = Boolean(stages?.core?.active === true || (build?.active === true && (!stages || build.stage === 'core')))
    const refreshing = !indexBuilt && (startingUpdate || coreActive)
    /* One-shot confirmation after the first build, then it disappears again. */
    const [readyNotice, setReadyNotice] = useState(false)
    /* The row whose jump is in flight: it spins in place, so feedback never depends on the overlay. */
    const [pendingRow, setPendingRow] = useState('')
    useEffect(() => onOpeningChange((snapshot) => {
      if (!snapshot.active) setPendingRow('')
    }), [])
    const abortRef = useRef(null)
    const requestSeqRef = useRef(0)
    const pageRevisionRef = useRef(response?.value?.revision ?? null)
    const inputRef = useRef(null)
    const bodyRef = useRef(null)
    const lastQuery = useRef(query)
    const searchDue = useRef(0)
    const savedFilters = useRef(Boolean(globalMemory.filters))
    const focusFirstResult = useRef(null)
    const { field, composing } = useSearchField(query, (next, source) => {
      setQuery(next)
      globalMemory.query = next
      resetPage()
      if (source !== 'insertFromPaste' && source !== 'insertFromDrop') {
        searchDue.current = performance.now() + GLOBAL_DEBOUNCE_MS
      }
    })
    // Stop accepting actions on old rows and page buttons as soon as the search changes.
    const trimmed = query.trim()
    const outputSelected = scopeFields.includes('output')
    const usesOutput = term => term.field === 'output' || (!term.field && outputSelected)
    const searchesOutput = parsedInput.clauses.some(clause =>
      clause.positives.some(usesOutput) || clause.negatives.some(usesOutput))
    const waitingForOutput = searchesOutput && savingOption?.output === true
    const searchKey = !trimmed || !scopeFields.length ? null
      : JSON.stringify([trimmed, scopeFields, filters, includeDeleted, includeInactive, offset, surface, order, searchesOutput && outputsEnabled])
    const result = !composing && !waitingForOutput && response?.key === searchKey ? response.value : null
    const error = !waitingForOutput && request?.key === searchKey ? request.error : ''
    const status = composing ? 'composing' : !searchKey ? 'idle' : waitingForOutput ? 'loading'
      : error ? 'error' : request?.key === searchKey ? 'loading' : result ? 'ready' : 'pending'
    useLayoutEffect(() => {
      Object.assign(globalMemory, { expanded, syntaxOpen, storageOpen, filters, includeDeleted, indexOpen, filtersOpen })
    }, [expanded, syntaxOpen, storageOpen, filters, includeDeleted, indexOpen, filtersOpen])
    useLayoutEffect(() => {
      const body = bodyRef.current
      const page = pageRef.current
      return () => {
        if (body && page) globalMemory.position = { body: body.scrollTop, page: page.scrollTop }
      }
    }, [])


    const applyIndexStatus = useCallback((st, syncCap) => {
      setIndexStatus(st)
      const next = st && st.progress !== undefined ? st.progress : null
      setBuild(next)
      const nextStages = st && st.stages && typeof st.stages === 'object' ? st.stages : null
      if (nextStages) setStages(nextStages)
      if (typeof st?.supportsSurfaces === 'boolean') setSupportsSurfaces(st.supportsSurfaces)
      if (typeof st?.outputsEnabled === 'boolean') setOutputsEnabled(st.outputsEnabled)
      if (st && typeof st.toolsEnabled === 'boolean') {
        setToolsEnabled(st.toolsEnabled)
      } else if (nextStages && nextStages.tools && typeof nextStages.tools.enabled === 'boolean') {
        setToolsEnabled(nextStages.tools.enabled)
      }
      const built = Boolean(
        st && (st.coreReady === true || (typeof st.builtAt === 'number' && st.builtAt > 0)),
      )
      setIndexBuilt(built)
      setSharedIndexActive(Boolean(next && next.active === true))
      if (syncCap && !capDirtyRef.current) setCapInput(formatMibInput(st && st.maxBytes))
      setIndexError(!built ? readIndexError(st?.error) : '')
      setCapError(built && !isIndexFull(st) ? readIndexError(st?.error) : '')
      return { next, built, full: isIndexFull(st) }
    }, [])

    useEffect(() => {
      trackSearchMount(1)
      return () => {
        trackSearchMount(-1)
        if (actionAbortRef.current) actionAbortRef.current.abort()
        if (storageAbortRef.current) storageAbortRef.current.abort()
        if (noticeTimerRef.current !== null) clearTimeout(noticeTimerRef.current)
      }
    }, [])

    useEffect(() => {
      let cancelled = false
      const controller = new AbortController()
      setIndexError('')
      setCapError('')
      fetchIndexStatus(controller.signal).then(
        (st) => {
          if (cancelled) return
          const info = applyIndexStatus(st, true)
          if (info.next && info.next.active === true) { setPollSeq((n) => n + 1); return }
          if (info.full) return
          setStartingUpdate(true)
          startIndexUpdate(controller.signal).then(
            (res) => {
              if (cancelled) return
              setStartingUpdate(false)
              if (res && res.progress) { setBuild(res.progress); setSharedIndexActive(res.progress.active === true) }
              if (res && res.error) setCapError(readIndexError(res.error))
              if (res && res.progress && res.progress.active === true) setPollSeq((n) => n + 1)
            },
            (err) => {
              if (cancelled) return
              setStartingUpdate(false)
              if (!info.built) setIndexError(String(err.message ?? err))
              else setCapError(String(err.message ?? err))
            },
          )
        },
          (failure) => {
            if (cancelled) return
            setIndexBuilt(false)
            setIndexError(String(failure.message ?? failure))
          },
      )
      return () => { cancelled = true; controller.abort() }
    }, [indexAttempt, applyIndexStatus])

    useEffect(() => {
      if (lastQuery.current === query) return
      lastQuery.current = query
      clearHighlight()
    }, [query])

    useEffect(() => {
      if (pollSeq === 0) return undefined
      let cancelled = false, timer = null
      const controller = new AbortController()
      const poll = () => {
        fetchIndexStatus(controller.signal).then(
          (value) => {
            if (cancelled) return
            const info = applyIndexStatus(value, false)
            if (info.next !== null && info.next.active === true) timer = setTimeout(poll, 500)
            else setTick(n => n + 1)
          },
          () => { if (!cancelled) timer = setTimeout(poll, 1600) },
        )
      }
      timer = setTimeout(poll, 450)
      return () => { cancelled = true; controller.abort(); if (timer !== null) clearTimeout(timer) }
    }, [pollSeq, applyIndexStatus])

    function startActionController() {
      if (actionAbortRef.current) actionAbortRef.current.abort()
      const c = new AbortController()
      actionAbortRef.current = c
      return c
    }
    function handleSaveCapacity(event) {
      event.preventDefault()
      if (indexBusy) return
      const parsed = parseMibInput(capInput)
      if (!parsed.ok) { setCapNotice(''); setCapError(t('indexMinErr')); return }
      const c = startActionController()
      setSavingCap(true); setCapError(''); setCapNotice('')
      saveIndexCapacity(parsed.value, c.signal).then(
        (st) => {
          if (c.signal.aborted) return
          setSavingCap(false); capDirtyRef.current = false
          applyIndexStatus(st, true)
          setCapNotice(t('indexSaved'))
          if (noticeTimerRef.current !== null) clearTimeout(noticeTimerRef.current)
          noticeTimerRef.current = setTimeout(() => setCapNotice(''), 2000)
        },
        (err) => { if (!c.signal.aborted) { setSavingCap(false); setCapError(String(err.message ?? err)) } },
      )
    }
    function handleManualUpdate() {
      const c = startActionController()
      setStartingUpdate(true); setCapError(''); setCapNotice('')
      setIndexError('')
      startIndexUpdate(c.signal).then(
        (res) => {
          if (c.signal.aborted) return
          setStartingUpdate(false)
          if (res && res.progress) { setBuild(res.progress); setSharedIndexActive(res.progress.active === true) }
          if (res && res.stages) setStages(res.stages)
          if (res && res.error) setCapError(readIndexError(res.error))
          setPollSeq((n) => n + 1)
        },
        (err) => { if (!c.signal.aborted) { setStartingUpdate(false); setCapError(String(err.message ?? err)) } },
      )
    }
    function handleToggleTools(event, output = false) {
      const setEnabled = output ? setOutputsEnabled : setToolsEnabled
      const nextEnabled = event.target.checked === true
      const c = startActionController()
      setSavingOption({ output, enabled: nextEnabled })
      setCapError('')
      saveIndexOptions(output ? 'includeOutputs' : 'includeTools', nextEnabled, c.signal).then(
        (st) => {
          if (c.signal.aborted) return
          setSavingOption(null)
          setEnabled(nextEnabled)
          const info = applyIndexStatus(st, false)
          if (info.next && info.next.active === true) setPollSeq((n) => n + 1)
        },
        (err) => {
          if (!c.signal.aborted) {
            setSavingOption(null)
            setCapError(String(err.message ?? err))
          }
        },
      )
    }

    /* One-shot "index ready" confirmation: only on the false -> true edge, never on remount. */
    const builtBefore = useRef(null)
    useEffect(() => {
      const previous = builtBefore.current
      builtBefore.current = indexBuilt
      if (startingUpdate || indexStatus?.error || indexStatus?.unreadable > 0 || result?.coverage?.unreadable > 0) {
        setReadyNotice(false)
      } else if (previous === false && indexBuilt === true) {
        setReadyNotice(true)
      }
    }, [indexBuilt, startingUpdate, indexStatus, result?.coverage?.unreadable])

    useEffect(() => {
      if (!readyNotice) return undefined
      const timer = setTimeout(() => setReadyNotice(false), 4000)
      return () => clearTimeout(timer)
    }, [readyNotice])

    const refreshStorageStats = useCallback((externalSignal) => {
      let signal = externalSignal
      if (!signal) {
        if (storageAbortRef.current) storageAbortRef.current.abort()
        const c = new AbortController()
        storageAbortRef.current = c
        signal = c.signal
      }
      setStorageLoading(true)
      fetchStorageStats(signal).then(
        (data) => {
          if (signal && signal.aborted) return
          setStorageStats(data)
          setStorageLoading(false)
        },
        () => {
          if (signal && signal.aborted) return
          setStorageLoading(false)
        },
      )
    }, [])

    useEffect(() => {
      const controller = new AbortController()
      refreshStorageStats(controller.signal)
      return () => controller.abort()
    }, [indexAttempt, refreshStorageStats])

    const activityKey = useMemo(() => JSON.stringify(Object.entries(sessionIndex ?? {}).map(
      ([id, row]) => [id, row?.updatedAt, row?.running, row?.title])), [sessionIndex])
    const lastActivity = useRef(activityKey)
    const needsRefresh = useRef(globalMemory.editsChanged === true)
    useEffect(() => {
      const changed = () => {
        needsRefresh.current = true
        globalMemory.editsChanged = true
        globalMemory.response = null
        setOffset(0)
        setTick(n => n + 1)
      }
      window.addEventListener?.(VERSION_CHANGE, changed)
      return () => window.removeEventListener?.(VERSION_CHANGE, changed)
    }, [])
    useEffect(() => {
      if (activityKey === lastActivity.current) return undefined
      const timer = setTimeout(() => {
        lastActivity.current = activityKey
        needsRefresh.current = true
        if (offset === 0 && query.trim()) setTick(n => n + 1)
      }, 700)
      return () => clearTimeout(timer)
    }, [activityKey, offset, query])

    useEffect(() => {
      if (composing || refreshing || indexError || waitingForOutput) return undefined
      if (abortRef.current !== null) {
        abortRef.current.abort()
        abortRef.current = null
      }
      const reqId = ++requestSeqRef.current
      if (!searchKey) {
        pageRevisionRef.current = null
        setRevisionUpdated(false)
        setRequest(null)
        setResponse(null)
        globalMemory.response = null
        globalMemory.offset = 0
        return undefined
      }
      const sameSearch = searchKey === globalMemory.response?.key
      const controller = new AbortController()
      abortRef.current = controller
      // An index refresh must neither flush nor restart the typing delay.
      const delay = Math.max(0, searchDue.current - performance.now())
      const timer = setTimeout(() => {
        if (controller.signal.aborted || reqId !== requestSeqRef.current) return
        setRequest({ key: searchKey, error: '' })
        const last = globalMemory.response?.value
        fetchGlobalSearch(trimmed, scope, controller.signal, { ...filters, includeDeleted, includeInactive }, offset, DEFAULT_PAGE_SIZE, pageRevisionRef.current, scopeFields, surface, order, needsRefresh.current).then(
          (value) => {
            if (controller.signal.aborted || reqId !== requestSeqRef.current) return
            if (offset === 0) { needsRefresh.current = false; globalMemory.editsChanged = false }
            // An offset only refers to the original order. Never present a
            // disappeared last page as an empty search, even on an older host.
            const reordered = (offset > 0 || revealPage.current) && last?.pageOrder && last.pageOrder !== value.pageOrder
            if (offset > 0 && (reordered || value.sessions?.length === 0)) {
              resetPage()
              revealPage.current = true
              setPageRestarted(true)
              setResponse(null)
              globalMemory.response = null
              return
            }
            if (offset > 0 || reordered) setPageRestarted(Boolean(reordered))
            /* Track index revision across pages so an index rebuild mid-pagination is visible. */
            const nextRevision = value !== null && typeof value.revision === 'number' ? value.revision : null
            if (offset === 0) {
              pageRevisionRef.current = nextRevision
              setRevisionUpdated(false)
            } else if (nextRevision !== null && pageRevisionRef.current !== null && nextRevision !== pageRevisionRef.current) {
              pageRevisionRef.current = nextRevision
              setRevisionUpdated(true)
            }
            /* The Host owns the persisted history; fall back to local memory if it has none. */
            if (Array.isArray(value.recent)) {
              recentQueries.length = 0
              recentQueries.push(...value.recent.filter((entry) => typeof entry === 'string'))
            } else {
              recordRecent(trimmed)
            }
            setRecent(recentQueries.slice())
            globalMemory.response = { key: searchKey, value }
            setResponse(globalMemory.response)
            setRequest(null)
            if (!sameSearch || !last?.sessions?.length) setExpanded(defaultOpen(value))
            globalMemory.offset = offset
          },
          (failure) => {
            if (controller.signal.aborted || reqId !== requestSeqRef.current) return
            const message =
              failure !== null && typeof failure === 'object' && typeof failure.message === 'string'
                ? failure.message
                : String(failure)
            setRequest({ key: searchKey, error: message || t('global.error') })
          },
        )
      }, delay)
      return () => {
        clearTimeout(timer)
        controller.abort()
      }
    }, [query, scope, scopeFields, tick, filters, offset, refreshing, indexError, includeDeleted, surface, order, waitingForOutput, composing, searchKey])

    /* Highlight the words the RESULTS matched, not what is being typed right now: typing must
       not rebuild the whole tree while the next request is in flight. */
    const resultWords = useMemo(() => {
      if (result !== null && Array.isArray(result.highlightWords) && result.highlightWords.length > 0) {
        return result.highlightWords
      }
      const source = result !== null && typeof result.query === 'string' ? result.query : query
      return extractHighlightWords(source)
    }, [result])

    const resetPage = useCallback(() => {
      searchDue.current = 0
      focusFirstResult.current = null
      revealPage.current = false
      resume.current = null
      globalMemory.position = null
      globalMemory.picked = ''
      setPicked('')
      setOffset(0)
      if (bodyRef.current) bodyRef.current.scrollTop = 0
      globalMemory.offset = 0
      setRevisionUpdated(false)
      setPageRestarted(false)
    }, [])

    const applyScopeFields = useCallback(
      (nextFields) => {
        const ordered = ALL_GLOBAL_FIELD_IDS.filter((id) => nextFields.includes(id))
        setScopeFields(ordered)
        globalMemory.fields = ordered
        globalMemory.scope = scopeFromFields(ordered)
        resetPage()
      },
      [resetPage],
    )

    const toggleScopeField = useCallback(
      (id) => {
        const next = scopeFields.includes(id)
          ? scopeFields.filter((item) => item !== id)
          : [...scopeFields, id]
        applyScopeFields(next)
      },
      [scopeFields, applyScopeFields],
    )

    const selectAllScopes = useCallback(() => {
      applyScopeFields(ALL_GLOBAL_FIELD_IDS)
    }, [applyScopeFields])

    const invertScopes = useCallback(() => {
      const inverted = ALL_GLOBAL_FIELD_IDS.filter((id) => !scopeFields.includes(id))
      applyScopeFields(inverted)
    }, [scopeFields, applyScopeFields])

    function recoverScope() {
      // Explicit qualifiers select their own fields. Widening the default set
      // can only help a search that also contains unqualified words.
      if (scopeFields.length && !parsedInput.clauses.some(clause =>
        clause.positives.some(term => !term.field))) return null
      const missing = DEFAULT_GLOBAL_FIELD_IDS.filter(id =>
        !scopeFields.includes(id) && (id !== 'session' || surface === 'all'))
      if (!missing.length) return null
      const labels = missing.map(id => t('global.field.' + id))
      const label = !scopeFields.length ? t('global.useDefaults')
        : missing.length === 1 ? t('global.widenField', { field: labels[0] }) : t('global.widen')
      return h('button', {
        type: 'button', className: 'dsh-cg-submit dsh-cg-recover', title: labels.join(' · '),
        onClick: () => {
          applyScopeFields([...scopeFields, ...missing])
          inputRef.current?.focus()
        },
      }, label)
    }

    const insertSyntaxExample = useCallback(
      (snippet) => {
        const field = inputRef.current
        const start = field?.selectionStart ?? query.length
        const end = field?.selectionEnd ?? start
        const before = query.slice(0, start).trimEnd()
        const after = query.slice(end).trimStart()
        const next = [before, snippet, after].filter(Boolean).join(' ')
        setQuery(next)
        globalMemory.query = next
        resetPage()
        const input = inputRef.current
        if (input) {
          input.focus()
          const pos = (before ? before.length + 1 : 0) + snippet.length
          requestAnimationFrame(() => input.setSelectionRange(pos, pos))
        }
      },
      [query, resetPage],
    )

    const submit = useCallback(() => {
      if (composing || status === 'loading') return
      if (query.trim() === '') {
        const input = inputRef.current
        if (input !== null && typeof input.focus === 'function') input.focus()
        return
      }
      searchDue.current = 0
      setTick((value) => value + 1)
    }, [query, composing, status])

    /* The window is a preference: debounce the write so typing a date or a count is cheap. */
    const filtersRef = useRef(filters)
    filtersRef.current = filters
    const filterSaveTimer = useRef(null)
    const applyFilters = useCallback(
      (next) => {
        savedFilters.current = true
        const normalized = normalizeFilters(next)
        if (!sameFilters(filtersRef.current, normalized)) {
          filtersRef.current = normalized
          setFilters(normalized)
          resetPage()
        }
        if (filterSaveTimer.current !== null) clearTimeout(filterSaveTimer.current)
        filterSaveTimer.current = setTimeout(() => {
          filterSaveTimer.current = null
          saveFilters({ ...normalized, includeDeleted })
        }, 400)
      },
      [resetPage, includeDeleted],
    )
    useEffect(
      () => () => {
        if (filterSaveTimer.current !== null) clearTimeout(filterSaveTimer.current)
      },
      [],
    )

    const pickRecent = useCallback(
      (value) => {
        setQuery(value)
        globalMemory.query = value
        resetPage()
      },
      [resetPage],
    )

    const expandAll = useCallback(() => {
      const sessions = result !== null && Array.isArray(result.sessions) ? result.sessions : []
      const next = new Set()
      for (const session of sessions) {
        next.add('s:' + session.id)
        for (const question of session.questions || []) next.add('q:' + session.id + ':' + question.seq)
      }
      setExpanded(next)
    }, [result])

    const collapseAll = useCallback(() => {
      setExpanded(new Set())
    }, [])

    const onListKeyDown = useCallback((event) => {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        if (moveRowFocus(event.currentTarget, event.key === 'ArrowDown' ? 1 : -1)) event.preventDefault()
        return
      }
      if (event.key === 'Home' || event.key === 'End') {
        if (moveRowFocus(event.currentTarget, event.key === 'Home' ? 'first' : 'last')) event.preventDefault()
        return
      }
      if (event.key === 'Escape') {
        const input = inputRef.current
        if (input !== null && typeof input.focus === 'function') {
          event.preventDefault()
          input.focus()
        }
      }
    }, [])

    /* A search page opens ready to type: focus once the input is mounted (after firstBuild clears)
       and whenever the global shortcut re-activates an already-mounted search page. */
    const focusSearchInput = useCallback(() => {
      const focusNow = () => {
        const input = inputRef.current
        if (input !== null && typeof input.focus === 'function') input.focus()
      }
      focusNow()
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(focusNow)
      }
    }, [])
    const indexReadyForInput = !(indexBuilt === null && build === null) && (indexBuilt === true || (!refreshing && status !== 'loading'))
    const focused = useRef(false)
    useLayoutEffect(() => {
      if (!indexReadyForInput || focused.current) return
      const position = resume.current
      if (position && bodyRef.current && result) {
        const body = bodyRef.current
        const page = pageRef.current
        const row = body.querySelector('[aria-current="true"]')
        body.scrollTop = position.body
        page.scrollTop = position.page
        if (row) {
          row.focus({ preventScroll: true })
          row.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        }
      } else focusSearchInput()
      focused.current = true
    }, [indexReadyForInput, focusSearchInput, result])
    useEffect(() => {
      globalFocusListeners.add(focusSearchInput)
      return () => {
        globalFocusListeners.delete(focusSearchInput)
      }
    }, [focusSearchInput])

    /* Pull the persisted history once; a failure keeps whatever memory already holds. */
    useEffect(() => {
      const controller = new AbortController()
      let cancelled = false
      fetchRecent(controller.signal).then(
        (list) => {
          if (cancelled) return
          recentQueries.length = 0
          recentQueries.push(...list)
          setRecent(recentQueries.slice())
        },
        () => {},
      )
      return () => {
        cancelled = true
        controller.abort()
      }
    }, [])

    /* A returning page already has its exact filter window. */
    useEffect(() => {
      if (savedFilters.current) return
      const controller = new AbortController()
      let cancelled = false
      fetchFilters(controller.signal).then(
        (next) => {
          if (!cancelled && !savedFilters.current) {
            setFilters((current) => (sameFilters(current, next) ? current : next))
            setIncludeDeleted(next.includeDeleted === true)
          }
        },
        () => {},
      )
      return () => {
        cancelled = true
        controller.abort()
      }
    }, [])

    useLayoutEffect(() => {
      if (!focusFirstResult.current || status === 'pending' || status === 'loading') return
      if (status === 'ready' && focusFirstResult.current === searchKey && document.activeElement === inputRef.current) {
        moveRowFocus(bodyRef.current, 'first')
      }
      focusFirstResult.current = null
    }, [status, searchKey])

    const onKeyDown = useCallback(
      (event) => {
        if (composing || event.nativeEvent?.isComposing || event.isComposing || event.keyCode === 229) return
        if (event.key === 'Enter') {
          event.preventDefault()
          submit()
        }
        if (event.key === 'ArrowDown') {
          if (!result && (status === 'pending' || status === 'loading')) {
            event.preventDefault()
            focusFirstResult.current = searchKey
            if (status === 'pending') submit()
            return
          }
          if (moveRowFocus(bodyRef.current, 1)) {
            event.preventDefault()
            return
          }
        }
        if (event.key === 'Escape' && query !== '') {
          event.stopPropagation()
          setQuery('')
          globalMemory.query = ''
          resetPage()
        }
      },
      [query, submit, resetPage, composing, status, searchKey, result],
    )

    const toggle = useCallback((key) => {
      setExpanded((current) => {
        const next = new Set(current)
        if (next.has(key)) next.delete(key)
        else next.add(key)
        return next
      })
    }, [])

    const titleOf = useCallback(
      (session) => {
        const known = sessionIndex === null || sessionIndex === undefined ? undefined : sessionIndex[session.id]
        if (known !== undefined && known !== null && typeof known.title === 'string' && known.title !== '') return known.title
        if (typeof session.displayTitle === 'string' && session.displayTitle !== '') return session.displayTitle
        if (typeof session.title === 'string' && session.title !== '') return session.title
        return t('global.untitled')
      },
      [sessionIndex, t],
    )

    const markOpened = useCallback(key => {
      globalMemory.picked = key
      setPicked(key)
      setPendingRow(key)
    }, [])
    const prepareTarget = async (session, row) => {
      setVersionError('')
      try {
        if (session.sourceEdits && !await switchEdits(session.parentSession, session.sourceEdits, true)) return false
        if (row?.edits && !await switchEdits(session.id, row.edits, true)) return false
        return true
      } catch (failure) {
        setVersionError(failure.message)
        return false
      }
    }
    const openSession = useCallback(
      async (session) => {
        if (session.sourceEdits && !await prepareTarget(session)) return
        markOpened('s:' + session.id)
        openTarget(session.id, null, titleOf(session), session)
      },
      [openTarget, titleOf],
    )
    /* The panel mirrors this query after the jump: same words, same window, same landing. */
    const jumpQuery = result === null || typeof result.query !== 'string' ? '' : result.query
    const openQuestion = useCallback(
      async (session, question) => {
        if ((session.sourceEdits || question.edits) && !await prepareTarget(session, question)) return
        markOpened('q:' + session.id + ':' + question.seq)
        openTarget(
          session.id,
          {
            seq: question.seq,
            kind: 'question',
            words: question.highlightWords ?? session.highlightWords ?? resultWords,
            anchor: question.anchor,
            turn: question.number,
            logicalTurn: question.logicalTurn,
            query: jumpQuery,
            scope,
            filters,
          },
          titleOf(session), session,
        )
      },
      [openTarget, resultWords, titleOf, jumpQuery, scope, filters],
    )
    const pickKey = (session, question, paragraph) =>
      [session.id, question.seq, paragraph.kind, paragraph.seq, paragraph.index].join('|')
    const openParagraph = useCallback(
      async (session, question, paragraph) => {
        if ((session.sourceEdits || paragraph.edits) && !await prepareTarget(session, paragraph)) return
        markOpened(pickKey(session, question, paragraph))
        openTarget(
          session.id,
          {
            seq: paragraph.seq,
            kind: 'paragraph',
            words: paragraph.highlightWords ?? paragraph.fileWords?.flat() ?? session.highlightWords ?? resultWords,
            anchor: paragraph.anchor,
            paragraph: paragraph.anchor,
            index: paragraph.index,
            turn: paragraph.turn,
            logicalTurn: question.logicalTurn,
            query: jumpQuery,
            scope,
            filters,
          },
          titleOf(session), session,
        )
      },
      [openTarget, resultWords, titleOf, jumpQuery, scope, filters],
    )

    const [trace, setTrace] = useState(null)
    const traceAbort = useRef(null)
    useEffect(() => {
      setTrace(null)
      return () => traceAbort.current?.abort()
    }, [result])
    function showTrace(session, row) {
      traceAbort.current?.abort()
      const key = session.id + ':' + row.seq
      if (trace?.key === key) { setTrace(null); return }
      const controller = new AbortController()
      traceAbort.current = controller
      setTrace({ key })
      postGlobal({ action: 'trace', sessionId: session.id, seq: row.seq }, controller.signal).then(
        value => { if (!controller.signal.aborted) setTrace({ key, value }) },
        error => { if (!controller.signal.aborted) setTrace({ key, error: error.message }) },
      )
    }
    function traceInfo(session, row) {
      if (trace?.key !== session.id + ':' + row.seq) return null
      const info = trace.value
      return h('span', { className: 'dsh-cg-trace', role: 'status' },
        !info ? (trace.error || spinner('sm')) : [
          info.type + ' #' + info.seq,
          ...['sourceEventSeqs', 'replacedEventSeqs', 'replacementChain', 'derivedEventSeqs'].flatMap(key => {
            const seqs = info[key] ?? []
            if (!seqs.length) return []
            return [t('trace.' + key) + ' ' + seqs.slice(0, 12).map(seq => '#' + seq).join(', ') +
              (seqs.length > 12 ? ' … (' + seqs.length + ')' : '')]
          }),
        ].join(' · '))
    }

    const paragraphRow = (session, question, paragraph) => {
      const files = Array.isArray(paragraph.outputFiles) ? paragraph.outputFiles : []
      const filePaths = Array.isArray(paragraph.outputFilePaths) ? paragraph.outputFilePaths : []
      const fileOnly = paragraph.kind === 'file'
      const errorOnly = paragraph.kind === 'error'
      const extraField = paragraph.kind === 'summary' || paragraph.kind === 'output'
      const traceOnly = paragraph.surface && (extraField || paragraph.surface !== 'current' || errorOnly)
      const editedFile = fileOnly && paragraph.edited === true
      const words = paragraph.highlightWords ?? session.highlightWords ?? resultWords
      const segments = segmentsOf(typeof paragraph.text === 'string' ? paragraph.text : '', words)
      return h(
        'button',
        {
          type: 'button',
          className: picked !== '' && picked === pickKey(session, question, paragraph) ? 'dsh-cg-para dsh-cg-para--picked' : 'dsh-cg-para',
          key: pickKey(session, question, paragraph),
          'aria-current': picked === pickKey(session, question, paragraph) ? 'true' : undefined,
          'data-csearch-row': '',
          title: traceOnly ? t('trace.label') : t('jump.paraHint'),
          disabled: session.deleted === true || (extraField && !traceOnly),
          onClick: () => traceOnly ? showTrace(session, paragraph) : openParagraph(session, question, paragraph),
        },
        h(
          'span',
          { className: 'dsh-cg-para-meta' },
          extraField ? h('span', null, t('global.field.' + paragraph.kind)) : errorOnly
            ? h('span', { className: 'dsh-cg-para-tag--err' }, t('error.only'))
            : editedFile
              ? h('span', { className: 'dsh-cg-para-tag--edit' }, t('file.edited'))
              : h('span', null, fileOnly ? t('file.only') : t('global.paragraph.label', { index: paragraph.index })),
          paragraph.edits || session.sourceEdits ? h('span', { className: 'dsh-cg-surface' }, t('global.inactive') + ' ' + (paragraph.edits ?? session.sourceEdits).at(-1).index)
            : paragraph.surface ? h('span', { className: 'dsh-cg-surface' }, t('global.' + paragraph.surface)) : null,
          typeof paragraph.hits === 'number' && paragraph.hits > 1
            ? h('span', { className: 'dsh-cg-para-hits' }, t('global.paragraph.hits', { count: paragraph.hits }))
            : null,
          traceOnly ? h('span', { className: 'dsh-cg-trace-link' }, t('trace.label')) : pendingRow === pickKey(session, question, paragraph)
            ? spinner('sm')
            : h('span', { className: 'dsh-cg-go', 'aria-hidden': 'true' },
              h('span', { className: 'dsh-cg-locate' }, t('global.locate')), h(IconJump, null)),
        ),
        fileOnly
          ? h(
              'span',
              { className: 'dsh-cg-files' },
              files.map((name, idx) => {
                const fullPath = filePaths[idx] || name
                return h('span', { className: 'dsh-cg-file', 'data-kind': 'out', key: name + ':' + idx, title: fullPath }, markSegments(segmentsOf(name, paragraph.fileWords?.[idx] ?? words)))
              }),
            )
          : h('span', { className: 'dsh-cg-snippet' }, markSegments(segments)),
        traceOnly ? traceInfo(session, paragraph) : null,
      )
    }

    const questionBlock = (session, question) => {
      const openKey = 'q:' + session.id + ':' + question.seq
      const open = expanded.has(openKey)
      const paragraphs = Array.isArray(question.paragraphs) ? question.paragraphs : []
      const inputFiles = Array.isArray(question.inputFiles) ? question.inputFiles : []
      const hidden = question.omittedMatches ?? 0
      const expandable = paragraphs.length > 0
      const traceOnly = question.surface && question.surface !== 'current'
      const label = h('span', { className: 'dsh-cg-q-tag' }, t('global.question.label', { number: question.logicalTurn ?? question.number }),
        question.edits || session.sourceEdits ? ' · ' + t('global.inactive') + ' ' + (question.edits ?? session.sourceEdits).at(-1).index
          : question.surface ? ' · ' + t('global.' + question.surface) : '')
      const text = h(
        'span',
        { className: 'dsh-cg-q-text', title: question.text },
        markSegments(segmentsOf(question.text === '' ? t('global.question.empty') : question.text, question.highlightWords ?? session.highlightWords ?? resultWords)),
      )
      const head = h('button', {
        type: 'button', className: 'dsh-cg-question-toggle', 'data-csearch-row': '',
        'aria-current': picked === openKey ? 'true' : undefined,
        title: traceOnly ? t('trace.label') : t('global.question.jump'),
        disabled: session.deleted === true || (!traceOnly && !question.anchor && !question.matched),
        onClick: () => traceOnly ? showTrace(session, question) : openQuestion(session, question),
      }, label, text, pendingRow === openKey ? spinner('sm') :
        traceOnly ? h('span', { className: 'dsh-cg-trace-link' }, t('trace.label')) :
        h('span', { className: 'dsh-cg-go', 'aria-hidden': true }, h(IconJump, { size: 13 })))
      return h(
        'div',
        { className: 'dsh-cg-question', key: openKey },
        h(
          'div',
          { className: 'dsh-cg-question-row' },
          expandable ? h('button', {
            type: 'button', className: 'dsh-cg-fold', 'aria-expanded': open,
            title: open ? t('collapse') : t('expand'),
            'aria-label': (open ? t('collapse') : t('expand')) + ' ' + t('global.question.label', { number: question.logicalTurn ?? question.number }),
            onClick: () => toggle(openKey),
          }, h(IconCaret, { className: 'dsh-cg-caret', open })) : h('span', { className: 'dsh-cg-caret-space' }),
          head,
          hidden > 0 ? h('span', { className: 'dsh-cg-hits' }, t('global.paragraph.more', { count: hidden })) : null,
        ),
        traceOnly ? traceInfo(session, question) : null,
        inputFiles.length === 0
          ? null
          : h(
              'div',
              { className: 'dsh-cg-paras' },
              h(
                'span',
                { className: 'dsh-cg-files' },
                inputFiles.map((name, idx) =>
                  h(
                    'span',
                    { className: 'dsh-cg-file', 'data-kind': 'in', key: name, title: t('global.file.input') + ': ' + name },
                    t('global.file.input') + ': ',
                    markSegments(segmentsOf(name, question.fileWords?.[idx] ?? session.highlightWords ?? resultWords)),
                  ),
                ),
              ),
            ),
        open && expandable
          ? h('div', { className: 'dsh-cg-paras' }, paragraphs.map((paragraph) => paragraphRow(session, question, paragraph)))
          : null,
      )
    }

    const sessionBlock = (session) => {
      const openKey = 's:' + session.id
      const open = expanded.has(openKey)
      const title = titleOf(session)
      const path = displayPath(session.cwd)
      const questions = Array.isArray(session.questions) ? session.questions : []
      const canExpand = questions.length > 0
      const words = session.highlightWords ?? resultWords
      const { title: titleWords, note: noteWords, tag: tagWords } = session.fieldWords ?? { title: session.matched ? words : [] }
      const note = noteWords?.length ? session.noteMatch : ''
      const tags = tagWords?.length ? session.tagMatches : []
      const details = Boolean(note || tags.length)
      const titleHit = titleWords.length > 0
      const headline = titleHit ? markSegments(segmentsOf(title, titleWords)) : title
      const detailRow = (label, text, highlights) => h('div', { className: 'dsh-cg-detail' },
        h('span', { className: 'dsh-cg-detail-label' }, t(label)),
        h('span', { className: 'dsh-cg-snippet', title: text }, markSegments(segmentsOf(text, highlights))))
      let hits = Number(titleHit) + Number(Boolean(note)) + tags.length + (session.omittedHits ?? 0)
      let snippetCount = 0
      for (const question of questions) {
        if (question.matched) hits += 1
        const paras = Array.isArray(question.paragraphs) ? question.paragraphs : []
        snippetCount += paras.length
        for (const paragraph of paras) hits += typeof paragraph.hits === 'number' && paragraph.hits > 0 ? paragraph.hits : 1
      }
      return h(
        'section',
        {
          className: canExpand ? 'dsh-cg-session' : 'dsh-cg-session dsh-cg-session--title-only',
          key: session.id,
          'data-open': open ? 'true' : 'false',
          'data-match-kind': canExpand ? 'content' : details ? 'metadata' : titleHit ? 'title' : 'filter',
        },
        h(
          'div',
          { className: 'dsh-cg-session-heading' },
          h(
            'div',
            { className: 'dsh-cg-session-top' },
            canExpand
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-cg-toggle',
                    'data-csearch-row': '',
                    'aria-expanded': open,
                    title: open ? t('collapse') : t('expand'),
                    onClick: () => toggle(openKey),
                  },
                  pendingRow === 's:' + session.id
                    ? spinner('sm')
                    : h(IconCaret, { className: 'dsh-cg-caret', open }),
                  h('span', { className: 'dsh-cg-session-title', title }, headline),
                )
              : h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-cg-toggle',
                    'data-csearch-row': '',
                    title: t('global.session.open'),
                    'aria-current': picked === openKey ? 'true' : undefined,
                    disabled: session.deleted === true,
                    onClick: () => openSession(session),
                  },
                  pendingRow === 's:' + session.id ? spinner('sm') : h('span', { className: 'dsh-cg-caret-space' }),
                  h('span', { className: 'dsh-cg-session-title', title }, headline),
                ),
            session.origin === 'side' ? h('span', { className: 'dsh-cg-kind-pill', title: session.parentSession }, '侧聊') : null,
            !canExpand && titleHit && !details
              ? h('span', { className: 'dsh-cg-kind-pill dsh-cg-kind-pill--title' }, t('global.badge.titleOnly'))
              : null,
            !canExpand && session.sourceEdits ? h('span', { className: 'dsh-cg-kind-pill' },
              t('global.inactive') + ' ' + session.sourceEdits.at(-1).index) : null,
            hits > 0 ? h('span', { className: 'dsh-cg-hits' }, t('global.resultCount', { count: hits })) : null,
            session.deleted
              ? h('span', { className: 'dsh-cg-kind-pill dsh-cg-deleted' }, t('global.deleted'))
              : h('button', { type: 'button', className: 'dsh-cg-open', 'aria-current': canExpand && picked === openKey ? 'true' : undefined, onClick: () => openSession(session) }, t('open')),
          ),
          h(
            'div',
            { className: 'dsh-cg-session-sub' },
            path === '' ? null : h('span', { className: 'dsh-cg-path', title: session.cwd }, h('bdi', { dir: 'ltr' }, path)),
            path === '' ? null : h('span', { className: 'dsh-cg-dot' }),
            h(
              'span',
              null,
              t('global.session.counts', { questions: session.questionTotal, paragraphs: session.paragraphTotal }),
            ),
            canExpand && (questions.length > 0 || snippetCount > 0)
              ? h('span', { className: 'dsh-cg-dot' })
              : null,
            canExpand && (questions.length > 0 || snippetCount > 0)
              ? h('span', null, t('global.matchSummary', { turns: questions.length, snippets: snippetCount }))
              : null,
          ),
        ),
        note ? detailRow('global.field.note', note, noteWords) : null,
        tags.length ? detailRow('global.field.tag', tags.join(' · '), tagWords) : null,
        open && canExpand ? h('div', { className: 'dsh-cg-questions' }, questions.map((question) => questionBlock(session, question))) : null,
      )
    }

    const stats = result !== null && result.stats !== null && typeof result.stats === 'object' ? result.stats : null
    const coverage = result !== null && result.coverage !== null && typeof result.coverage === 'object' ? result.coverage : null
    const { ordered: sessions, contentCount, titleOnlyCount } = useMemo(
      () => prioritizeSessions(result !== null ? result.sessions : [], result?.order),
      [result],
    )
    const effectivePageSize =
      result !== null && typeof result.pageSize === 'number' && result.pageSize > 0 ? result.pageSize : DEFAULT_PAGE_SIZE
    const activeOffset = result !== null && typeof result.offset === 'number' && result.offset >= 0 ? result.offset : offset
    const totalMatches =
      result !== null && typeof result.totalMatches === 'number'
        ? result.totalMatches
        : stats !== null && typeof stats.sessions === 'number'
          ? stats.sessions
          : sessions.length
    const nextOffset = result !== null && typeof result.nextOffset === 'number' ? result.nextOffset : null
    const showPager = sessions.length > 0 && (activeOffset > 0 || nextOffset !== null || totalMatches > sessions.length)
    const pageFrom = sessions.length > 0 ? activeOffset + 1 : 0
    const pageTo = activeOffset + sessions.length
    const currentPage = Math.floor(activeOffset / effectivePageSize) + 1
    const totalPages = Math.max(currentPage, Math.ceil(Math.max(totalMatches, pageTo) / effectivePageSize))

    useLayoutEffect(() => {
      if (!revealPage.current || status !== 'ready' || result?.offset !== offset) return
      revealPage.current = false
      const body = bodyRef.current
      const page = pageRef.current
      if (!body || !page) return
      // Narrow layouts scroll the page itself, wide layouts only the results.
      body.scrollTop = 0
      if (getComputedStyle(page).overflowY === 'auto') page.scrollTop = body.offsetTop
      if (document.activeElement === document.body || body.contains(document.activeElement)) {
        body.querySelector('[data-csearch-row]:not(:disabled)')?.focus({ preventScroll: true })
      }
    }, [offset, result, status])
    const scrollBodyTop = useCallback(() => {
      globalMemory.picked = ''
      setPicked('')
      revealPage.current = true
    }, [])
    const goPrevPage = useCallback(() => {
      if (status === 'loading' || activeOffset <= 0) return
      const prev = Math.max(0, activeOffset - effectivePageSize)
      setOffset(prev)
      globalMemory.offset = prev
      scrollBodyTop()
    }, [status, activeOffset, effectivePageSize, scrollBodyTop])
    const goNextPage = useCallback(() => {
      if (status === 'loading' || nextOffset === null) return
      setOffset(nextOffset)
      globalMemory.offset = nextOffset
      scrollBodyTop()
    }, [status, nextOffset, scrollBodyTop])

    /* One element tree per (result, expansion): status pulses and typing never rebuild it. */
    const tree = useMemo(() => {
      if (result === null) return null
      const items = []
      let sepInserted = false
      for (const session of sessions) {
        const isTitleOnly = !Array.isArray(session.questions) || session.questions.length === 0
        if (result.order !== 'relevance' && isTitleOnly && !sepInserted && contentCount > 0 && titleOnlyCount > 0) {
          sepInserted = true
          const details = sessions.some(s => !s.questions?.length && (s.noteMatch || s.tagMatches?.length))
          items.push(h('div', { className: 'dsh-cg-section-sep', key: 'sep:title-only' }, t(details ? 'global.section.details' : 'global.section.titleOnly')))
        }
        items.push(sessionBlock(session))
      }
      return items
    }, [result, sessions, contentCount, titleOnlyCount, expanded, resultWords, openTarget, pendingRow, picked, trace])

    const progressPercent =
      build !== null && build.total > 0 ? Math.min(100, Math.round((build.done / build.total) * 100)) : 0
    /* A real bar while the Host reports counts; nothing once the index exists. */
    const buildBar =
      build !== null && build.active === true && build.total > 0
        ? h(
            'div',
            {
              className: 'dsh-cg-progress',
              role: 'progressbar',
              'aria-valuenow': progressPercent,
              'aria-valuemin': 0,
              'aria-valuemax': 100,
            },
            h(
              'div',
              { className: 'dsh-cg-progress-track' },
              h('div', { className: 'dsh-cg-progress-fill', style: { width: progressPercent + '%' } }),
            ),
            h('span', { className: 'dsh-cg-progress-text' }, t('global.progress', { done: build.done, total: build.total })),
          )
        : null

    /* Building the first index replaces the whole workspace: there is nothing useful to type
       into yet. A refresh keeps the results in place and only borrows the header for progress. */
    const building = build !== null && build.active === true
    const [indexDot, indexLabel] = indexIndicator(indexStatus, building || startingUpdate, indexError, coverage?.unreadable, indexBuilt)
    /* Before the first status answer we do not know whether an index exists, so start in the
       building shape instead of flashing the idle page (and its hint) for one frame. */
    const indexUnknown = indexBuilt === null && build === null
    const firstBuild = !result && (indexUnknown || (indexBuilt !== true && (refreshing || status === 'loading')))
    const migrateStage = stages && stages.migrate ? stages.migrate : null
    const backfillStage = stages && stages.backfill ? stages.backfill : null
    const extrasStage = stages && stages.extras ? stages.extras : null
    const toolsStage = stages && stages.tools ? stages.tools : null
    const migrateRunning = Boolean(migrateStage && migrateStage.active === true)
    const backfillRunning = Boolean(backfillStage && backfillStage.active === true)
    const extrasRunning = Boolean(extrasStage && extrasStage.active === true)
    const toolsRunning = Boolean(toolsStage && toolsStage.active === true)
    const renderStageProgress = (stageObj, labelKey, fillClass) => {
      if (!stageObj || stageObj.active !== true) return null
      const total = typeof stageObj.total === 'number' ? stageObj.total : 0
      const done = typeof stageObj.done === 'number' ? stageObj.done : 0
      const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0
      return h(
        'div',
        { className: 'dsh-cg-stage-bar', role: 'progressbar', 'aria-valuenow': pct, 'aria-valuemin': 0, 'aria-valuemax': 100 },
        spinner('sm'),
        h('span', null, t(labelKey, { done, total })),
        h('div', { className: 'dsh-cg-stage-track' }, h('div', { className: fillClass, style: { width: pct + '%' } })),
      )
    }
    const stageBars = (migrateRunning || backfillRunning || extrasRunning || toolsRunning)
      ? h(
          'div',
          { className: 'dsh-cg-stage-bars', 'aria-live': 'polite' },
          renderStageProgress(migrateStage, 'global.stage.migrate.progress', 'dsh-cg-stage-fill'),
          renderStageProgress(backfillStage, 'global.stage.backfill.progress', 'dsh-cg-stage-fill'),
          renderStageProgress(extrasStage, 'global.stage.extras.progress', 'dsh-cg-stage-fill'),
          renderStageProgress(toolsStage, 'global.stage.tools.progress', 'dsh-cg-stage-fill dsh-cg-stage-fill--tools'),
        )
      : null
    const indeterminateBar = h(
      'div',
      { className: 'dsh-cg-progress dsh-cg-progress--indeterminate' },
      h('div', { className: 'dsh-cg-progress-track' }, h('div', { className: 'dsh-cg-progress-fill' })),
    )
    const progressBlock =
      buildBar !== null
        ? h('div', { className: 'dsh-cg-progress-block' }, spinner(), buildBar)
        : h(
            'div',
            { className: 'dsh-cg-progress-block' },
            spinner(),
            indeterminateBar,
            h('span', { className: 'dsh-cg-progress-text' }, t('global.building')),
          )

    const coverageBadge =
      coverage !== null
        ? (() => {
            const indexed = Number(coverage.indexed) || 0
            const total = Number(coverage.total) || indexed
            const retained = Number(coverage.retained) || 0
            const unreadable = Math.max(0, (Number(coverage.unreadable) || 0) - retained)
            const limited = Number(coverage.limited) || 0
            const hasWarn = unreadable > 0 || limited > 0 || retained > 0
            const warning = retained ? t('global.coverage.retained', { count: retained }) : ''
            const titleText = [t('global.coverage.title', { indexed, total, unreadable, limited }), warning].filter(Boolean).join(' · ')
            return h(
              'span',
              {
                className: hasWarn ? 'dsh-cg-coverage dsh-cg-coverage--warn' : 'dsh-cg-coverage',
                title: titleText,
                'aria-label': titleText,
              },
              h('span', { className: 'dsh-cg-coverage-dot', 'aria-hidden': 'true' }),
              h('span', null, t('global.coverage.ratio', { indexed, total })),
              unreadable > 0
                ? h('span', { className: 'dsh-cg-coverage-flag' }, t('global.coverage.unreadable', { count: unreadable }))
                : null,
              retained > 0 ? h('span', { className: 'dsh-cg-coverage-flag', role: 'status' }, warning) : null,
              limited > 0
                ? h('span', { className: 'dsh-cg-coverage-flag' }, t('global.coverage.limited', { count: limited }))
                : null,
            )
          })()
        : null

    const pagerBar = showPager
      ? h(
          'nav',
          { className: 'dsh-cg-pager', 'aria-label': t('global.pager.label') },
          h(
            'span',
            { className: 'dsh-cg-pager-meta' },
            h('span', null, t('global.pager.range', { from: pageFrom, to: pageTo, total: totalMatches })),
            h('span', { className: 'dsh-cg-dot', 'aria-hidden': 'true' }),
            h('span', null, t('global.pager.page', { page: currentPage, pages: totalPages })),
            revisionUpdated ? h('span', { className: 'dsh-cg-coverage-flag' }, t('global.revisionChanged')) : null,
          ),
          h(
            'span',
            { className: 'dsh-cg-pager-btns' },
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-cg-page-btn',
                disabled: status === 'loading' || activeOffset <= 0,
                onClick: goPrevPage,
              },
              t('global.pager.prev'),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-cg-page-btn',
                disabled: status === 'loading' || nextOffset === null,
                onClick: goNextPage,
              },
              t('global.pager.next'),
            ),
          ),
        )
      : null

    const outputOff = !waitingForOutput && !outputsEnabled && (searchesOutput || (!trimmed && outputSelected))
    const outputRequired = outputOff && parsedInput.clauses.length > 0 && parsedInput.clauses.every(clause =>
      clause.positives.some(term => term.field === 'output' ||
        (!term.field && scopeFields.length === 1 && scopeFields[0] === 'output')))
    const showOutputState = outputRequired && result && !sessions.length && !coverage?.unreadable && !coverage?.limited
    const widerScope = showOutputState ? recoverScope() : null
    const outputSettings = outputOff && h('button', {
      type: 'button', className: showOutputState && !widerScope ? 'dsh-cg-submit dsh-cg-recover' : 'dsh-cg-link',
      'aria-controls': capInputId + '-output', disabled: indexBusy || indexStatus === null,
      onClick: () => {
        setIndexOpen(true)
        requestAnimationFrame(() => {
          outputToggleRef.current?.focus({ preventScroll: true })
          outputToggleRef.current?.scrollIntoView({ block: 'nearest' })
        })
      },
    }, t('global.outputSettings'))

    let body
    if (composing) {
      body = h('div', { className: 'dsh-cg-state', role: 'status' }, t('global.composing'))
    } else if (scopeFields.length === 0) {
      body = h('div', { className: 'dsh-cg-state', role: 'status' },
        h('strong', null, t('scope.noneHint')), recoverScope())
    } else if (status === 'idle') {
      body = h(
        'div',
        { className: 'dsh-cg-state' },
        h('strong', null, t('global.idle')),
        buildBar,
        recent.length === 0
          ? null
          : h(
              'div',
              { className: 'dsh-cg-recent' },
              h('span', { className: 'dsh-cg-recent-label' }, t('global.recent')),
              recent.map((entry) =>
                h('button', { type: 'button', className: 'dsh-cg-recent-item', key: entry, onClick: () => pickRecent(entry) }, entry),
              ),
            ),
      )
    } else if (status === 'error' && result === null) {
      body = h(
        'div',
        { className: 'dsh-cg-state', role: 'alert' },
        h('strong', null, t('global.error')),
        h('span', { className: 'dsh-cg-error-text' }, error),
        h('button', { type: 'button', className: 'dsh-cg-submit', onClick: submit }, t('global.retry')),
      )
    } else if (result === null) {
      body = h(
        'div',
        { className: 'dsh-cg-state', role: 'status', 'aria-live': 'polite' },
        h('div', { className: 'dsh-cg-state dsh-cg-state--row' }, spinner(), h('span', null, t(waitingForOutput ? 'indexSaving' : 'global.loading'))),
        buildBar,
      )
    } else if (showOutputState) {
      body = h('div', { className: 'dsh-cg-state', role: 'status' },
        h('strong', null, t('global.outputOff')),
        h('span', null, t('global.outputTip')),
        widerScope,
        outputSettings)
    } else if (sessions.length === 0 && (coverage?.unreadable > 0 || coverage?.limited > 0)) {
      const canRetry = coverage.unreadable > 0 && !isIndexFull(indexStatus)
      body = h('div', { className: 'dsh-cg-state', role: 'status' },
        h('strong', null, t('global.partialEmpty')),
        h('span', null, t(coverage.unreadable > 0 ? 'global.partialBody' : 'global.limitedBody')),
        canRetry ? h('button', {
          type: 'button', className: 'dsh-cg-submit dsh-cg-recover',
          disabled: building || indexBusy || indexStatus === null,
          onClick: handleManualUpdate,
        }, t(building || startingUpdate ? 'indexUpdating' : 'global.partialRetry')) : null)
    } else if (sessions.length === 0) {
      body = h(
        'div',
        { className: 'dsh-cg-state', role: 'status' },
        h('strong', null, t('global.empty')),
        h('span', null, t('global.emptyBody')),
        recoverScope(),
      )
    } else {
      body = h(
        'div',
        { className: 'dsh-cg-tree', 'data-loading': status === 'loading' ? 'true' : 'false' },
        status === 'error' && error !== ''
          ? h(
              'div',
              { className: 'dsh-cg-inline-err', role: 'alert' },
              h('span', null, t('global.error') + '：' + error),
              h('button', { type: 'button', onClick: submit }, t('global.retry')),
            )
          : null,
        tree,
        pagerBar,
      )
    }

    const indexBytes = indexStatus && typeof indexStatus.dbBytes === 'number' ? indexStatus.dbBytes : null
    const sessionBytes = storageStats && typeof storageStats.totalBytes === 'number' ? storageStats.totalBytes : null
    const combinedBytes = indexBytes !== null && sessionBytes !== null ? indexBytes + sessionBytes : null
    const indexUsagePct = indexStatus && typeof indexStatus.maxBytes === 'number' && indexStatus.maxBytes > 0 && indexBytes !== null
      ? Math.min(100, Math.round((indexBytes / indexStatus.maxBytes) * 100))
      : null
    const topWorkspaces = storageStats && Array.isArray(storageStats.workspaces) ? storageStats.workspaces.slice(0, 5) : []
    const selectedFields = scopeFields.join() === DEFAULT_GLOBAL_FIELD_IDS.join()
      ? t('global.defaultFields')
      : GLOBAL_SCOPE_FIELDS.filter(option => scopeFields.includes(option.id)).map(option => t(option.label)).join(' · ')
    const periods = filterPeriods(t, {
      ...filters, since: parsedInput.since || filters.since, until: parsedInput.until || filters.until,
    })
    const optionSummary = [
      supportsSurfaces && surface !== 'all' && t('global.' + surface),
      order !== 'time' && t('global.' + order),
      includeInactive && t('global.includeInactive'),
      includeDeleted && t('global.includeDeleted'),
    ].filter(Boolean)
    const syntaxExamples = [
      { code: '"exact phrase"', desc: '精确短语' },
      { code: '发布 AND 回滚', desc: '同时包含' },
      { code: '超时 OR 断开', desc: '任一命中' },
      { code: '-草稿', desc: '排除' },
      { code: '问题：部署 回复：成功', desc: '同一会话' },
      { code: 'file:host.js', desc: '按改动/涉及文件' },
      { code: 'error:timeout', desc: '按报错信息' },
      { code: 'summary:部署', desc: t('global.field.summary') },
      { code: 'output:warning', desc: t('global.field.output') },
      { code: 'note:复核', desc: t('global.field.note') },
      { code: 'tag:项目', desc: t('global.field.tag') },
      { code: 'is:side', desc: '仅侧聊' },
      { code: 'title:搜索', desc: '按会话标题' },
      { code: 'q:输入', desc: '按用户输入' },
      { code: 'reply:输出', desc: '按输出段落' },
      { code: 'in:workbench', desc: '按工作区路径' },
      { code: 'after:' + localDateValue(new Date()), desc: '起始日期' },
      { code: 'before:' + localDateValue(new Date()), desc: '结束日期' },
    ]

    return h(
      'div',
      { className: 'dsh-cg-page', ref: pageRef },
      !readyNotice || indexDot !== 'ready' || typeof indexStatus?.sessions !== 'number'
        ? null
        : h('div', { className: 'dsh-cg-toast', role: 'status', 'aria-live': 'polite' },
            t('global.ready', { count: coverage?.indexed ?? indexStatus.sessions })),
      h(
        'div',
        { className: 'dsh-cg-head' },
        h(
          'div',
          { className: 'dsh-cg-head-text' },
          h('h1', { className: 'dsh-cg-title' }, t('global.title')),
          h('p', { className: 'dsh-cg-sub' }, t('global.subtitle')),
        ),
        h('button', {
          type: 'button', className: 'dsh-cg-compact dsh-cg-index-toggle',
          'aria-expanded': indexOpen, 'aria-controls': capInputId + '-settings',
          'aria-label': t('global.indexSettings') + ' · ' + t(indexLabel),
          onClick: () => setIndexOpen(open => !open),
        },
        h('span', { className: 'dsh-cg-index-dot dsh-cg-index-dot--' + indexDot, 'aria-hidden': 'true' }),
        t(indexLabel),
        h(IconCaret, { className: 'dsh-cg-caret', open: indexOpen })),
      ),
      !indexOpen && (capError || capNotice)
        ? h('div', {
            className: 'dsh-cg-compact dsh-cg-index-msg dsh-cg-index-msg--' + (capError ? 'err' : 'ok'),
            role: capError ? 'alert' : 'status',
          }, capError || capNotice)
        : null,
      h(
        'section',
        { className: 'dsh-cg-storage-wrap', id: capInputId + '-settings', 'data-folded': !indexOpen, 'aria-label': t('spacePanelTitle') },
        h(
          'div',
          { className: 'dsh-cg-storage-bar' },
          h(
            'div',
            { className: 'dsh-cg-storage-summary' },
            h(
              'span',
              { className: 'dsh-cg-storage-chip' },
              h('span', {
                className: 'dsh-cg-index-dot ' + (indexDot ? 'dsh-cg-index-dot--' + indexDot : ''),
                'aria-hidden': 'true',
              }),
              h('span', { className: 'dsh-cg-index-stat' }, t(indexLabel)),
              h('span', { className: 'dsh-cg-index-size' }, indexStatus ? (formatIndexBytes(indexStatus.dbBytes) + ' / ' + (indexStatus.maxBytes === null ? t('indexUnlimited') : formatIndexBytes(indexStatus.maxBytes))) : '—'),
            ),
            h('span', { className: 'dsh-cg-storage-sep', 'aria-hidden': 'true' }, '·'),
            h(
              'span',
              { className: 'dsh-cg-storage-chip' },
              h('span', { className: 'dsh-cg-index-label' }, t('spaceSessionsTitle')),
              h('span', { className: 'dsh-cg-index-stat' }, sessionBytes !== null ? formatIndexBytes(sessionBytes) : '—'),
              storageStats && typeof storageStats.sessionCount === 'number'
                ? h('span', { className: 'dsh-cg-index-size' }, '(' + t('spaceSessionsCount', { count: storageStats.sessionCount }) + ')')
                : null,
            ),
            h('span', { className: 'dsh-cg-storage-sep', 'aria-hidden': 'true' }, '·'),
            h(
              'span',
              { className: 'dsh-cg-storage-chip' },
              h('span', { className: 'dsh-cg-index-label' }, t('spaceTotalLabel')),
              h('span', { className: 'dsh-cg-index-stat' }, combinedBytes !== null ? formatIndexBytes(combinedBytes) : '—'),
            ),
            capError ? h('span', { className: 'dsh-cg-index-msg dsh-cg-index-msg--err', role: 'alert' }, capError) : capNotice ? h('span', { className: 'dsh-cg-index-msg dsh-cg-index-msg--ok', role: 'status' }, capNotice) : null,
          ),
          h(
            'div',
            { className: 'dsh-cg-index-actions' },
            h(
              'label',
              { className: 'dsh-cg-tools-toggle', title: t('indexToolsToggleTip') },
              h('input', {
                type: 'checkbox',
                checked: savingOption?.output === false ? savingOption.enabled : toolsEnabled,
                disabled: indexBusy || indexStatus === null,
                onChange: handleToggleTools,
              }),
              h('span', null, t('indexToolsToggle')),
            ),
            h('label', { className: 'dsh-cg-tools-toggle', title: t('global.outputTip') },
              h('input', {
                type: 'checkbox', id: capInputId + '-output', ref: outputToggleRef,
                checked: savingOption?.output === true ? savingOption.enabled : outputsEnabled,
                disabled: indexBusy || indexStatus === null,
                'aria-description': t('global.outputTip'),
                onChange: event => handleToggleTools(event, true),
              }),
              h('span', null, t('global.outputIndex')),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-cg-index-btn',
                'aria-expanded': storageOpen,
                onClick: () => setStorageOpen((open) => !open),
              },
              t(storageOpen ? 'spaceCollapse' : 'spaceExpand'),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-cg-index-btn dsh-cg-index-btn--primary',
                disabled: building || indexBusy || indexStatus === null,
                onClick: () => { handleManualUpdate(); refreshStorageStats() },
              },
              t('indexUpdate'),
            ),
          ),
        ),
        storageOpen
          ? h(
              'div',
              { className: 'dsh-cg-storage-panel' },
              h(
                'div',
                { className: 'dsh-cg-storage-grid' },
                h(
                  'div',
                  { className: 'dsh-cg-storage-card' },
                  h(
                    'div',
                    { className: 'dsh-cg-storage-card-head' },
                    h('span', { className: 'dsh-cg-storage-card-title' }, t('spaceIndexTitle')),
                    indexStatus && typeof indexStatus.sessions === 'number'
                      ? h('span', { className: 'dsh-cg-storage-sub' }, t('spaceSessionsCount', { count: indexStatus.sessions }))
                      : null,
                  ),
                  h(
                    'div',
                    { className: 'dsh-cg-storage-metric' },
                    indexStatus
                      ? formatIndexBytes(indexStatus.dbBytes) + ' / ' + (indexStatus.maxBytes === null ? t('indexUnlimited') : formatIndexBytes(indexStatus.maxBytes))
                      : '—',
                  ),
                  indexUsagePct !== null
                    ? h(
                        'div',
                        { className: 'dsh-cg-storage-meter', role: 'progressbar', 'aria-valuenow': indexUsagePct, 'aria-valuemin': 0, 'aria-valuemax': 100 },
                        h('div', {
                          className: indexUsagePct >= 85 ? 'dsh-cg-storage-meter-fill dsh-cg-storage-meter-fill--warn' : 'dsh-cg-storage-meter-fill',
                          style: { width: indexUsagePct + '%' },
                        }),
                      )
                    : null,
                  h(
                    'form',
                    { className: 'dsh-cg-index-actions', onSubmit: handleSaveCapacity },
                    h('label', { className: 'dsh-cg-index-label', htmlFor: capInputId }, t('indexLimitLabel')),
                    h(
                      'span',
                      { className: 'dsh-cg-index-field' },
                      h('input', {
                        id: capInputId, className: 'dsh-cg-index-input', type: 'number', inputMode: 'numeric', min: 1, step: 'any',
                        value: capInput, placeholder: t('indexBlankHint'), title: t('indexBlankHint'),
                        'aria-label': t('indexLimitAria'), disabled: indexBusy || building,
                        onChange: (e) => { capDirtyRef.current = true; setCapError(''); setCapNotice(''); setCapInput(e.target.value) },
                      }),
                      h('span', { className: 'dsh-cg-index-unit', 'aria-hidden': 'true' }, 'MiB'),
                    ),
                    h('button', { type: 'submit', className: 'dsh-cg-index-btn', disabled: building || indexBusy || indexStatus === null }, t(savingCap ? 'indexSaving' : 'indexSave')),
                  ),
                ),
                h(
                  'div',
                  { className: 'dsh-cg-storage-card' },
                  h(
                    'div',
                    { className: 'dsh-cg-storage-card-head' },
                    h('span', { className: 'dsh-cg-storage-card-title' }, t('spaceSessionsTitle')),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'dsh-cg-index-btn',
                        disabled: storageLoading,
                        onClick: () => refreshStorageStats(),
                      },
                      t(storageLoading ? 'spaceLoading' : 'spaceRefresh'),
                    ),
                  ),
                  h(
                    'div',
                    { className: 'dsh-cg-storage-metric' },
                    sessionBytes !== null ? formatIndexBytes(sessionBytes) : (storageLoading ? t('spaceLoading') : '—'),
                  ),
                  storageStats
                    ? h(
                        'div',
                        { className: 'dsh-cg-storage-sub' },
                        t('spaceSessionsCount', { count: storageStats.sessionCount || 0 }),
                        storageStats.unknownSessions > 0 ? t('spaceUnknownCount', { count: storageStats.unknownSessions }) : '',
                      )
                    : h('div', { className: 'dsh-cg-storage-sub' }, t('spaceUnavailable')),
                  topWorkspaces.length > 0
                    ? h(
                        'div',
                        { className: 'dsh-cg-storage-ws-list' },
                        topWorkspaces.map((ws) => {
                          const wsLabel = ws.title || (ws.path ? displayPath(ws.path) : t('spaceUngrouped'))
                          const pct = typeof ws.share === 'number' ? Math.max(2, Math.round(ws.share * 100)) : 0
                          return h(
                            'div',
                            { className: 'dsh-cg-storage-ws-row', key: ws.key, title: ws.path || wsLabel },
                            h('span', { className: 'dsh-cg-storage-ws-name' }, wsLabel),
                            h('span', { className: 'dsh-cg-storage-ws-bar', 'aria-hidden': 'true' }, h('span', { style: { width: pct + '%' } })),
                            h('span', { className: 'dsh-cg-storage-ws-val' }, formatIndexBytes(ws.bytes)),
                          )
                        }),
                      )
                    : null,
                ),
              ),
            )
          : null,
      ),
      h(
        'div',
        { className: 'dsh-cg-bar', 'data-folded': !filtersOpen },
        h(
          'div',
          { className: 'dsh-cg-row' },
          h(
            'div',
            { className: 'dsh-cg-field' },
            h(IconSearch, null),
            h('input', {
              ref: inputRef,
              className: 'dsh-cg-input',
              ...field,
              placeholder: t('global.placeholder'),
              spellCheck: false,
              autoComplete: 'off',
              autoFocus: !resume.current,
              'aria-label': t('global.placeholder'),
              disabled: false,
              onBlur: () => { focusFirstResult.current = null },
              onKeyDown,
            }),
            query === ''
              ? null
              : h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-cg-clear',
                    title: t('clear'),
                    'aria-label': t('clear'),
                    onClick: () => {
                      setQuery('')
                      globalMemory.query = ''
                      resetPage()
                      const input = inputRef.current
                      if (input !== null && typeof input.focus === 'function') input.focus()
                    },
                  },
                  h(IconClose, null),
                ),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-cg-submit',
              disabled: firstBuild || composing || status === 'loading' || scopeFields.length === 0,
              onClick: submit,
            },
            h(IconSearch, { size: 14 }),
            h('span', null, t('global.search')),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-cg-syntax-btn',
              title: t('global.syntax.tip'),
              'aria-expanded': syntaxOpen,
              onClick: () => setSyntaxOpen((open) => !open),
            },
            '? ' + t('global.syntax.btn'),
          ),
        ),
        syntaxOpen
          ? h(
              'div',
              { className: 'dsh-cg-syntax-box' },
              h('div', { className: 'dsh-cg-syntax-title' }, t('global.syntax.title')),
              h(
                'div',
                { className: 'dsh-cg-syntax-chips' },
                syntaxExamples.map((item) =>
                  h(
                    'button',
                    {
                      type: 'button',
                      key: item.code,
                      className: 'dsh-cg-syntax-chip',
                      title: item.desc + '：' + item.code,
                      onClick: () => insertSyntaxExample(item.code),
                    },
                    h('code', null, item.code),
                    h('span', null, item.desc),
                  ),
                ),
              ),
            )
          : null,
        h('button', {
          type: 'button', className: 'dsh-cg-compact dsh-cg-filter-toggle',
          'aria-expanded': filtersOpen, onClick: () => setFiltersOpen(open => !open),
        },
        h('span', { className: 'dsh-cg-compact-label' }, t('filters.label')),
        h('span', { className: 'dsh-cg-compact-summary' }, selectedFields || t('scope.none'),
          periods.map(part => h('span', { key: part, className: 'dsh-cg-period' }, ' · ' + part)),
          h('span', { className: 'dsh-cg-summary-options' },
            optionSummary.map(part => h('span', { key: part, className: 'dsh-cg-period' }, ' · ' + part)))),
        h(IconCaret, { className: 'dsh-cg-caret', open: filtersOpen })),
        h(
          'div',
          { className: 'dsh-cg-scopes', role: 'group', 'aria-label': t('global.scope.label') },
          h('span', { className: 'dsh-cg-scope-label' }, t('global.scope.label')),
          GLOBAL_SCOPE_FIELDS.map((option) => {
            const checked = scopeFields.includes(option.id)
            return h(
              'label',
              {
                key: option.id,
                className: 'dsh-cg-scope-check',
                'data-checked': checked ? 'true' : 'false',
                title: t(option.tip),
              },
              h('input', {
                type: 'checkbox',
                checked,
                onChange: () => toggleScopeField(option.id),
              }),
              h('span', null, t(option.label)),
            )
          }),
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-cg-scope-act',
              title: t('scope.selectAllTip'),
              onClick: selectAllScopes,
            },
            t('scope.selectAll'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-cg-scope-act',
              title: t('scope.invertTip'),
              onClick: invertScopes,
            },
            t('scope.invert'),
          ),
          scopeFields.length === 0
            ? h('span', { className: 'dsh-cg-scope-warn', role: 'status' }, t('scope.noneHint'))
            : null,
        ),
        filterBarWide(t, filters, applyFilters),
        h('div', { className: 'dsh-cg-options' },
          supportsSurfaces && h('select', { 'aria-label': t('global.surface'), value: surface, onChange: event => {
            globalMemory.surface = event.target.value
            setSurface(event.target.value)
            resetPage()
          } }, ['all', 'current', 'shadowed', 'log-only'].map(id => h('option', { key: id, value: id }, t('global.' + id)))),
          h('select', { 'aria-label': t('global.order'), value: order, onChange: event => {
            globalMemory.order = event.target.value
            setOrder(event.target.value)
            resetPage()
          } }, ['time', 'relevance'].map(id => h('option', { key: id, value: id }, t('global.' + id)))),
          h('label', { className: 'dsh-cg-scope-label' },
            h('input', { type: 'checkbox', checked: includeInactive, onChange: event => {
              globalMemory.includeInactive = event.target.checked
              setIncludeInactive(event.target.checked)
              resetPage()
            } }), ' ', t('global.includeInactive')),
          h('label', { className: 'dsh-cg-scope-label' },
            h('input', { type: 'checkbox', checked: includeDeleted, onChange: (event) => {
              savedFilters.current = true
              setIncludeDeleted(event.target.checked)
              resetPage()
              saveFilters({ ...filters, includeDeleted: event.target.checked })
            } }),
            ' ', t('global.includeDeleted')),
          outputOff && !showOutputState
            ? h('span', { className: 'dsh-cg-scope-warn', role: 'status' }, t('global.outputOff'), outputSettings)
            : null,
        ),
      ),
      h(
        'div',
        { className: 'dsh-cg-body', ref: bodyRef, onKeyDown: onListKeyDown },
        stageBars,
        stats === null && coverageBadge === null
          ? null
          : h(
              'div',
              { className: 'dsh-cg-stats', 'aria-live': 'polite' },
              pageRestarted ? h('span', { className: 'dsh-cg-coverage-flag', role: 'status' }, t('global.pageRestarted')) : null,
              stats === null
                ? null
                : h(
                    'span',
                    { className: 'dsh-cg-stats-text' },
                    t('global.stats', {
                      sessions: totalMatches,
                      questions: stats.questions,
                      paragraphs: stats.paragraphs,
                      ms: stats.tookMs,
                    }),
                  ),
              coverageBadge !== null
                ? coverageBadge
                : stats !== null
                  ? h('span', { className: 'dsh-cg-stats-text' }, t('global.indexed', { count: stats.indexed }))
                  : null,
              /* Debug only: the numbers the next performance round has to move. */
              debugEnabled() && stats !== null
                ? h('span', { className: 'dsh-cg-stats-text' }, `build ${stats.buildMs || 0}ms · match ${stats.matchMs || 0}ms · jump ${jumpTiming.lastMs}ms`)
                : null,
              h('span', { className: 'dsh-cg-stats-text' }, t('global.scopeHint.' + (!parsedInput.empty && !parsedInput.clauses.length ? 'filterOnly' : scope))),
              h('span', { className: 'dsh-cg-stats-text dsh-cg-active-window' }, periods.join(' · ')),
              status === 'loading' && !refreshing
                ? h('span', { className: 'dsh-cg-pulse' }, spinner('sm'), t('global.loading'))
                : null,
              stats !== null && stats.truncated && !showPager
                ? h('span', { className: 'dsh-cg-stats-text' }, t('global.truncated', { count: stats.sessions }))
                : null,
              contentCount === 0
                ? null
                : h(
                    'span',
                    { className: 'dsh-cg-stats-actions' },
                    h('button', { type: 'button', className: 'dsh-cg-link', onClick: expandAll }, t('expandAll')),
                    h('button', { type: 'button', className: 'dsh-cg-link', onClick: collapseAll }, t('collapseAll')),
                  ),
            ),
        stats === null || contentCount === 0 ? null : h('div', { className: 'dsh-cg-legend' }, t('global.legend')),
        versionError && h('div', { className: 'dsh-cg-state', role: 'alert' }, versionError),
        indexError
          ? h('div', { className: 'dsh-cg-state', role: 'alert' },
              h('strong', null, t('global.error')),
              h('span', { className: 'dsh-cg-error-text' }, indexError),
              h('button', { type: 'button', className: 'dsh-cg-submit', onClick: () => setIndexAttempt(attempt => attempt + 1) }, t('global.retry')),
            )
          : firstBuild ? progressBlock : body,
      ),
    )
  }

  /** The frame-wide transition mask shown while a chosen Session opens. */
  function OpeningMask(props) {
    const t = props.t
    const [state, setState] = useState(openingSnapshot)

    useEffect(() => onOpeningChange((next) => setState(next)), [])

    if (state.failure) return h('div', { className: 'dsh-cg-jump', role: 'alert' }, t(state.failure === true ? 'global.jumpFailed' : state.failure))
    if (!state.active) return null
    const heading = state.turn === null ? t('opening.title') : t('jump.title', { turn: state.turn })
    return h(
      'div',
      { className: 'dsh-cg-jump', role: 'status', 'aria-live': 'polite' },
      spinner(),
      h(
        'div',
        { className: 'dsh-cg-mask-text' },
        h('strong', null, heading),
        h('span', { className: 'dsh-cg-mask-sub', title: state.title }, state.title === '' ? t('jump.hint') : state.title),
      ),
    )
  }

  /** Ends the transition once the Session it announced is actually open. */
  function OpeningWatcher(props) {
    const sessionId = props.sessionId
    const useSession = props.useSession
    const openState = useSession((snapshot) => snapshot.openState)
    const [token, setToken] = useState(0)

    useEffect(() => onOpeningChange(() => setToken((value) => value + 1)), [])

    useEffect(() => {
      if (!isOpening(sessionId)) return
      if (openState === 'error') {
        finishJump(sessionId, false)
        return
      }
      /* A jump owns the mask until it lands: the Session opening is only half the trip. */
      if (openState === 'open' && !pendingJumps.has(sessionId)) endOpening()
    }, [sessionId, openState, token])

    return null
  }

  /**
   * Opens the search panel once the Session a jump asked for is actually open.
   *
   * `openSearchTab` is called right after `openSession`, but a cross-Session switch can remount
   * the sidebar after that call and drop the tab; this seat re-issues the request at the moment
   * the target Session reports `open`.
   */
  function PanelOpener(props) {
    const sessionId = props.sessionId
    const useSession = props.useSession
    const openPanel = props.openPanel
    const openState = useSession((snapshot) => snapshot.openState)

    useEffect(() => {
      if (openState !== 'open') return
      const until = panelOpenWanted(sessionId)
      if (until === 0) return
      openPanel(until)
    }, [sessionId, openState, openPanel])

    return null
  }

  /** Drives one pending cross-Session jump once its Session finishes loading. */
  function JumpRunner(props) {
    const sessionId = props.sessionId
    const requestThroughSeq = props.requestThrough
    const useChat = props.useChat
    const useSession = props.useSession
    const order = useChat((snapshot) => snapshot.order)
    const nodes = useChat((snapshot) => snapshot.nodes)
    const openState = useSession(snapshot => snapshot.openState)
    const historyStatus = useSession(snapshot => snapshot.historyLoadStatus)
    const [request, setRequest] = useState(0)
    const latest = useRef(null)
    latest.current = { order, nodes, openState, historyStatus }

    useEffect(() => onJumpRequest(target => {
      if (target === sessionId) setRequest(value => value + 1)
    }), [sessionId])

    useEffect(() => {
      const pending = pendingJumps.get(sessionId)
      if (!pending) return
      let cancelled = false
      let timer
      const current = () => !cancelled && pendingJumps.get(sessionId) === pending
      const tick = async () => {
        if (!current()) return
        const state = latest.current
        if (state.openState === 'error' || Date.now() - pending.at >= OPENING_TIMEOUT_MS) {
          finishJump(sessionId, false)
          return
        }
        if (state.openState === 'open') {
          const target = resolveJump(state.order, state.nodes, pending)
          if (target && jumpToNode(sessionId, target, pending.words)) {
            finishJump(sessionId, true)
            return
          }
          if (!target && state.historyStatus !== 'loading' && pending.tries % 6 === 0) {
            try {
              await requestThroughSeq(pending.seq)
            } catch (error) {
              if (current()) finishJump(sessionId, false)
              return
            }
            if (!current()) return
          }
          if (!target && state.historyStatus === 'error') {
            finishJump(sessionId, false)
            return
          }
          pending.tries++
        }
        timer = setTimeout(run, pending.tries <= 3 ? 50 : 140)
      }
      const run = () => tick().catch(error => {
        console.error('[conversation-search] jump failed', error)
        if (current()) finishJump(sessionId, false)
      })
      run()
      return () => { cancelled = true; clearTimeout(timer) }
    }, [sessionId, requestThroughSeq, request])
    return null
  }

  // #endregion

  /** Package-owned stylesheet, removed with the plugin run. */
  function insertStyles() {
    /* A hot reload replaces this module but not the DOM: drop a box layer a previous run left. */
    try {
      for (const stale of document.querySelectorAll('.dsh-csearch-highlight-layer')) stale.remove()
    } catch (error) {
      /* No document to sweep. */
    }
    const tag = document.createElement('style')
    tag.dataset.dshPlugin = TAB_ID
    tag.textContent = SEARCH_CSS + '\n' + CSS_RESULTS + '\n' + INDEX_CSS
    document.head.appendChild(tag)
    return () => tag.remove()
  }

  function apply(ctx, history) {
    ctx.effect(() => {
      const invalidate = () => {
        globalMemory.editsChanged = true
        globalMemory.response = null
        globalMemory.offset = 0
      }
      window.addEventListener?.(VERSION_CHANGE, invalidate)
      return () => window.removeEventListener?.(VERSION_CHANGE, invalidate)
    })
    navigation = history
    const t = ctx.locale.bind(NS)

    ctx.effect(() => ctx.locale.register(NS, { zh: { ...zh, ...INDEX_I18N.zh }, en: { ...en, ...INDEX_I18N.en } }), 'conversation-search: dictionaries')
    ctx.effect(() => insertStyles(), 'conversation-search: styles')
    ctx.inject(['sessions'], scope => {
      let latest
      scope.effect(() => installSidebarSearch(scope.get('sessions'), postGlobal, (query, targets) => {
        latest = { query: query.trim(), targets }
      }), 'conversation-search: sidebar content')
      scope.effect(() => navigation?.onSidebarHit((query, sessionId) => {
        const item = latest?.query === query && latest.targets.get(sessionId)
        if (!item) return
        const side = item.origin === 'side'
        const jump = { ...item.target, side, words: [query.toLowerCase()] }
        if (side) return openSideTarget(ctx, item.sessionId, item, jump, item.snippet)
        cancelPendingJump()
        navigation.showChat(sessionId)
        beginOpening(item.sessionId, item.snippet, jump)
        requestJump(item.sessionId, jump)
      }), 'conversation-search: sidebar jump')
    })
    ctx.effect(() => {
      const panels = ctx.get('layout')?.panelInfo
      const dispose = panels?.subscribe(() => {
        if (panels.getSnapshot().activePanelId) { cancelPendingJump(); clearHighlight() }
      })
      return () => { dispose?.(); cancelPendingJump(); clearHighlight() }
    }, 'conversation-search: dispose jumps')
    ctx.effect(() => installProbe(), 'conversation-search: probe')
    /* A reader scrolling right after a jump takes over: the landing replays stop moving the view. */
    ctx.effect(() => registerUserScrollWatch(), 'conversation-search: scroll watch')
    ctx.effect(() => registerFindShortcut(ctx, t, () => openSearchTab(ctx, null)), 'conversation-search: find shortcut')

    ctx.effect(
      () =>
        ctx.slots.inject('conversation.session.header.utilities', () =>
          ctx.slots.register(
            {
              name: 'conversation.session.header.utilities',
              id: TAB_KIND,
              order: 15,
              locale: NS,
              inject: (sessionId) => ({ openSearch: () => openSearchTab(ctx, sessionId) }),
            },
            SearchButton,
          ),
        ),
      'conversation-search: header button',
    )

    /* The left rail entry and the page it opens: the icon's id addresses the `main` key. */
    ctx.effect(
      () =>
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: 5,
              label: () => t('global.title'),
              locale: NS,
            },
            GlobalSearchIcon,
          ),
        ),
      'conversation-search: global panel icon',
    )

    ctx.effect(
      () =>
        ctx.slots.inject('main', () =>
          ctx.slots.register(
            {
              name: 'main',
              key: PANEL_ID,
              locale: NS,
              inject: () => ({ openTarget: (sessionId, jump, title, session) => openSearchTarget(ctx, sessionId, jump, title, session) }),
            },
            GlobalSearchPage,
          ),
        ),
      'conversation-search: global panel',
    )

    /* The frame-wide transition mask: it must outlive the page it was started from. */
    ctx.effect(
      () =>
        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register({ name: 'shell.overlay', id: 'conversation-search:opening', locale: NS }, OpeningMask),
        ),
      'conversation-search: opening mask',
    )

    /* A headless seat that performs one pending jump after its Session has loaded. */
    ctx.effect(
      () =>
        ctx.slots.inject('conversation.session.header.utilities', () =>
          ctx.slots.register(
            {
              name: 'conversation.session.header.utilities',
              id: TAB_ID + ':jump',
              order: 900,
              inject: (sessionId) => ({ requestThrough: (seq) => requestThrough(ctx, sessionId, seq) }),
            },
            JumpRunner,
          ),
        ),
      'conversation-search: jump runner',
    )

    // A side conversation has its own Chat projection and no main session header.
    ctx.effect(() => ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
      name: 'conversation.input.right', id: TAB_ID + ':side-jump',
      inject: sessionId => ({ sessionId, requestThrough: seq => requestThrough(ctx, sessionId, seq) }),
    }, props => ctx.get('sessions')?.list?.getSnapshot?.().byId[props.sessionId]?.origin === 'side'
      ? h(JumpRunner, props) : null)), 'conversation-search: side conversation jump')

    /* Ends the opening transition for the Session that was asked for. */
    ctx.effect(
      () =>
        ctx.slots.inject('conversation.session.header.utilities', () =>
          ctx.slots.register(
            { name: 'conversation.session.header.utilities', id: TAB_ID + ':open', order: 901 },
            OpeningWatcher,
          ),
        ),
      'conversation-search: opening watcher',
    )

    /* Re-issues a jump-requested panel open once the target Session is actually open. */
    ctx.effect(
      () =>
        ctx.slots.inject('conversation.session.header.utilities', () =>
          ctx.slots.register(
            {
              name: 'conversation.session.header.utilities',
              id: TAB_ID + ':panel',
              order: 902,
              inject: (sessionId) => ({ openPanel: (until) => openSearchTab(ctx, sessionId, { focus: false, until }) }),
            },
            PanelOpener,
          ),
        ),
      'conversation-search: panel opener',
    )

    /* Wait for the tab registry itself: the right sidebar declares its slot before it provides
       the registry, and a slot-triggered registration would read it as missing for good. */
    ctx.effect(() => {
      const seat = ctx.inject(['sidebarRightTabs'], (injected) => {
        const tabs = injected.get('sidebarRightTabs')
        if (!tabs || typeof tabs.register !== 'function') return
        ctx.effect(() => {
          const disposers = []
          try {
            disposers.push(
              tabs.register({
                id: TAB_ID,
                kind: TAB_KIND,
                priority: 'extension',
                title: () => t('tab.title'),
                /* Start-page capsule: the host's guide (and Better Sidebar's guide catalog) lists
                   every registered type that contributes one, and picking it opens this tab. */
                guide: [
                  {
                    id: TAB_ID,
                    order: 30,
                    title: () => t('tab.title'),
                    description: () => t('tab.guideDesc'),
                    icon: GuideSearchIcon,
                  },
                ],
              }),
            )
            disposers.push(
              ctx.slots.inject('sidebar.right.pane.tab', () =>
                ctx.slots.register(
                  {
                    name: 'sidebar.right.pane.tab',
                    key: TAB_ID,
                    locale: NS,
                    inject: (sessionId) => ({
                      requestOlder: () => loadOlderPage(ctx, sessionId),
                    }),
                  },
                  SearchPanel,
                ),
              ),
            )
            disposers.push(
              ctx.slots.inject('sidebar.right.pane.tab.title', () =>
                ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: TAB_ID, locale: NS }, SearchTitle),
              ),
            )
          } catch (error) {
            console.error('[conversation-search] registering the sidebar tab failed', error)
            for (const dispose of disposers.reverse()) {
              try {
                dispose()
              } catch (releaseError) {
                console.error('[conversation-search] releasing a registration failed', releaseError)
              }
            }
            return
          }
          return () => {
            for (const dispose of disposers.reverse()) {
              try {
                dispose()
              } catch (error) {
                console.error('[conversation-search] releasing a registration failed', error)
              }
            }
          }
        }, 'conversation-search: sidebar tab')
      })
      return () => {
        try {
          seat.dispose()
        } catch (error) {
          console.error('[conversation-search] disposing the tab seat failed', error)
        }
      }
    }, 'conversation-search: tab type')
  }

  return {
    inject: ['slots', 'locale'],
    openSideTarget,
    landTreeTurn,
    apply,
    build: BUILD,
    highlight: HIGHLIGHT,
  }
}
