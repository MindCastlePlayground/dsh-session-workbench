import React, { useCallback, useEffect, useRef, useState } from 'react'
import { TrajectoryPanel, trajectoryStyles } from './trajectory-panel.jsx'

const tabs = { pins: '固定上下文', tools: '工具调用', history: '压缩历史', trim: '裁剪上下文' }
const trajectoryTabs = { trace: '轨迹与压缩', history: '压缩历史' }
const roles = { user: '提问', assistant: '回复', 'tool-call': '工具调用', tool: '工具结果', checkpoint: '上次压缩' }
const toolModes = { original: '原始', edit: '已改写', omit: '已排除' }
const TOOL_LIMIT = 32000
const PAGE_SIZE = 20
const date = time => new Date(time).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
const fmt = n => Number(n || 0).toLocaleString()

function matchTool(item, query) {
  const q = query.trim().toLowerCase()
  if (!q) return true
  const turn = q.replace(/^第\s*(\d+)\s*轮?$/, '$1')
  return String(item.turn) === turn ||
    (item.name || '').toLowerCase().includes(q) ||
    (item.args || '').toLowerCase().includes(q) ||
    (item.preview || '').toLowerCase().includes(q)
}

function toolSizeText(item) {
  const chars = item.chars || 0
  const eff = item.effectiveChars ?? chars
  const saved = chars - eff
  if (item.mode === 'omit') return `0 / ${fmt(chars)} 字符 · 已省 ${fmt(chars)}`
  if (item.mode === 'edit') {
    if (saved > 0) return `${fmt(eff)} / ${fmt(chars)} 字符 · 已省 ${fmt(saved)}`
    if (saved < 0) return `${fmt(eff)} / ${fmt(chars)} 字符 · +${fmt(-saved)}`
    return `${fmt(eff)} 字符`
  }
  return `${fmt(chars)} 字符`
}

function validateArgsDraft(args, original) {
  if (args === original) return ''
  if (args.length > TOOL_LIMIT) {
    return `改写参数最多 ${fmt(TOOL_LIMIT)} 字符，当前为 ${fmt(args.length)} 字符`
  }
  let parsed
  try {
    parsed = JSON.parse(args)
  } catch {
    return '改写参数必须解析为有效的 JSON 对象（当前 JSON 语法有误）'
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return '改写参数必须解析为 JSON 对象（例如 {"key":"value"} 或 {}）'
  }
  return ''
}

function validateTextDraft(text, original, editable) {
  if (!editable || text === original) return ''
  if (!text.trim()) {
    return '改写结果不能为空；若不想发给模型，请使用「排除此条」'
  }
  if (text.length > TOOL_LIMIT) {
    return `改写结果最多 ${fmt(TOOL_LIMIT)} 字符，当前为 ${fmt(text.length)} 字符`
  }
  return ''
}

export async function request(sessionId, action, args, signal) {
  const res = await fetch('/dswb-context', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, action, ...args }), signal,
  })
  const result = await res.json().catch(() => { throw new Error('上下文服务暂不可用') })
  if (!res.ok) throw new Error(result.error || '操作失败')
  return result
}

function historyLabel(item) {
  return item.operation || (item.manual ? '手动压缩' : '自动压缩')
}

function History({ history, node, load, back }) {
  if (!history.length) return <p className="wc-empty">此会话还没有压缩记录</p>
  if (node) {
    const ratio = node.beforeChars > 0 ? node.afterChars / node.beforeChars * 100 : null
    return <>
      <button className="wc-link" onClick={back}>‹ 返回压缩历史</button>
      <h3>{date(node.time)} · {historyLabel(node)}</h3>
      <p className="wc-muted">{node.count} 个来源节点{node.tokens != null && ' · 原文 ' + node.tokens.toLocaleString() + ' Token'}
        {node.model && ' · ' + node.model}</p>
      <h4>压缩摘要</h4>
      <div className="wc-summary">{node.summary || '未记录摘要正文'}</div>
      <h4>压缩前的内容</h4>
      <p className="wc-muted">可见正文 {node.beforeChars.toLocaleString()} 字符，摘要 {node.afterChars.toLocaleString()} 字符
        {ratio !== null && !node.missing && (ratio > 0 && ratio < 0.1
          ? '，不足原文的 0.1%' : '，约为原文的 ' + Number(ratio.toFixed(1)) + '%')}</p>
      {node.missing > 0 && <p role="alert">有 {node.missing} 个来源节点无法读取</p>}
      {node.originals.map((item, i) => <details key={`${node.seq}:${item.seq}:${i}`} className="wc-original">
        <summary><span>{roles[item.role]}</span><span>{item.text.slice(0, 140)}</span></summary>
        <div className="wc-text">{item.text}</div>
        {item.role === 'checkpoint' && <button className="wc-link" onClick={() => load(item.seq)}>查看上次压缩 ›</button>}
      </details>)}
      {!node.originals.length && <p className="wc-muted">没有可展示的原文</p>}
    </>
  }
  return history.map((item, i) => <button key={item.seq} className="wc-record" onClick={() => load(item.seq)}>
    <span className="wc-index">{history.length - i}</span>
    <span><strong>{date(item.time)} · {historyLabel(item)}</strong>
      <span className="wc-muted">{item.count} 个来源节点{item.tokens != null && ' · ' + item.tokens.toLocaleString() + ' Token'}</span>
      <span className="wc-preview">{item.preview}</span></span>
    <span>›</span>
  </button>)
}

function ToolDetail({
  item, detail, draft, argsOpen, setArgsOpen, onArgsChange, onTextChange, busy, onBack,
}) {
  const argsRef = useRef(null)
  const editorRef = useRef(null)
  const mode = item?.mode || 'original'
  const argsDraft = draft.args
  const textDraft = draft.text
  const argsLen = argsDraft.length
  const argsChanged = argsDraft !== detail.args
  const argsError = validateArgsDraft(argsDraft, detail.args)
  const argsCountText = !argsChanged
    ? `${fmt(argsLen)} 字符 · 未修改`
    : argsLen > TOOL_LIMIT
      ? `${fmt(argsLen)} / ${fmt(TOOL_LIMIT)} 字符（超出 ${fmt(argsLen - TOOL_LIMIT)}）`
      : argsError
        ? `${fmt(argsLen)} / ${fmt(TOOL_LIMIT)} 字符（需 JSON 对象）`
        : `${fmt(argsLen)} / ${fmt(TOOL_LIMIT)} 字符`

  const textEditable = detail.textEditable !== false
  const textLen = textDraft.length
  const textChanged = textEditable && textDraft !== detail.text
  const textError = validateTextDraft(textDraft, detail.text, textEditable)
  const textCountText = !textChanged
    ? `${fmt(textLen)} 字符 · 未修改`
    : textLen > TOOL_LIMIT
      ? `${fmt(textLen)} / ${fmt(TOOL_LIMIT)} 字符（超出 ${fmt(textLen - TOOL_LIMIT)}）`
      : !textDraft.trim()
        ? `${fmt(textLen)} / ${fmt(TOOL_LIMIT)} 字符（不能为空）`
        : `${fmt(textLen)} / ${fmt(TOOL_LIMIT)} 字符`

  return <div className="wc-tool-detail">
    <div className="wc-tool-dhead">
      <button type="button" className="wc-link" disabled={busy} onClick={onBack}>‹ 返回工具列表</button>
      <span className={`wc-tool-badge wc-tool-badge--${mode}`}>{toolModes[mode] || toolModes.original}</span>
    </div>
    <h3>{item?.name || '工具调用'}</h3>
    <p className="wc-muted">
      {item ? `第 ${item.turn} 轮 · ` : ''}序号 #{detail.seq}
      {item ? ` · 原文 ${fmt(item.chars)} 字符 · 当前发给模型 ${fmt(item.effectiveChars ?? item.chars)} 字符` : ''}
      {' · 仅影响模型看到的上下文历史，不会重新执行工具，也不会修改工具名称、ID 或原记录'}
    </p>
    {mode === 'omit' && (
      <div className="wc-tool-note">当前已排除此条（后续请求会成对移除调用与结果）。保存改写后将转为「已改写」并重新参与后续请求。</div>
    )}
    <div className={`wc-tool-sec wc-tool-card${argsOpen ? ' is-open' : ''}${argsError ? ' is-invalid' : ''}`}>
      <div className="wc-tool-card-head">
        <button
          type="button"
          className="wc-tool-toggle"
          aria-expanded={argsOpen}
          aria-controls="wc-tool-args-body"
          onClick={() => setArgsOpen(v => !v)}
        >
          <span className="wc-tool-toggle-left">
            <span className="wc-tool-chevron" aria-hidden="true">›</span>
            <span className="wc-tool-sec-title">调用参数</span>
            <span className="wc-tool-tag">JSON 对象</span>
            {argsChanged && <span className="wc-tool-badge wc-tool-badge--edit">已修改</span>}
          </span>
          <span className="wc-tool-toggle-right">
            <span className={`wc-tool-count${argsError ? ' is-invalid' : ''}`}>{argsCountText}</span>
            <span className="wc-tool-toggle-label">{argsOpen ? '收起' : '展开编辑'}</span>
          </span>
        </button>
      </div>
      {!argsOpen && (
        <div className="wc-tool-args-preview" title={argsDraft || undefined}>
          {argsDraft || '（无调用参数）'}
        </div>
      )}
      {argsOpen && (
        <div id="wc-tool-args-body" className="wc-tool-card-body">
          <p className="wc-tool-hint">
            可删减过长的调用参数，保存时须解析为 JSON 对象（最多 {fmt(TOOL_LIMIT)} 字符）；未修改时不受长度或格式限制。
          </p>
          <label className="wc-sr-only" htmlFor="wc-tool-args-editor">调用参数 JSON</label>
          <textarea
            id="wc-tool-args-editor"
            ref={argsRef}
            className={`wc-tool-textarea wc-tool-textarea--compact${argsError ? ' is-invalid' : ''}`}
            value={argsDraft}
            disabled={busy}
            rows={6}
            spellCheck={false}
            placeholder='输入 JSON 对象（如 {"path":"..."} 或 {}，最多 32,000 字符）'
            onChange={e => onArgsChange(e.target.value)}
          />
          {argsError && <div className="wc-tool-field-err" role="status">{argsError}</div>}
          <div className="wc-tool-editor-bar">
            <button
              type="button"
              className="wc-tool-mini"
              disabled={busy || argsDraft === '{}'}
              onClick={() => { onArgsChange('{}'); argsRef.current?.focus() }}
            >
              置为 {'{}'}
            </button>
            <button
              type="button"
              className="wc-tool-mini"
              disabled={busy || !argsChanged}
              onClick={() => { onArgsChange(detail.args); argsRef.current?.focus() }}
            >
              重置参数
            </button>
          </div>
        </div>
      )}
    </div>
    <div className={`wc-tool-sec wc-tool-card${textError ? ' is-invalid' : ''}`}>
      <div className="wc-tool-sec-head">
        {textEditable ? (
          <label htmlFor="wc-tool-editor" className="wc-tool-sec-title">
            <span>工具结果（送给模型的文本，可改写为摘要）</span>
            {textChanged && <span className="wc-tool-badge wc-tool-badge--edit">已修改</span>}
          </label>
        ) : (
          <span className="wc-tool-sec-title">
            <span>工具结果</span>
            <span className="wc-tool-tag">含非文本块 · 只读</span>
          </span>
        )}
        <span className={`wc-tool-count${textError ? ' is-invalid' : ''}`}>
          {textEditable ? textCountText : `${fmt(detail.text.length)} 字符 · 只读`}
        </span>
      </div>
      {textEditable ? <>
        <textarea
          id="wc-tool-editor"
          ref={editorRef}
          className={`wc-tool-textarea${textError ? ' is-invalid' : ''}`}
          value={textDraft}
          disabled={busy}
          rows={9}
          placeholder="输入改写后的工具结果或精简摘要（1 ~ 32,000 字符）"
          onChange={e => onTextChange(e.target.value)}
        />
        {textError && <div className="wc-tool-field-err" role="status">{textError}</div>}
        <div className="wc-tool-editor-bar">
          <button type="button" className="wc-tool-mini" disabled={busy || !textDraft}
            onClick={() => { onTextChange(''); editorRef.current?.focus() }}>清空重写</button>
          <button type="button" className="wc-tool-mini" disabled={busy || !textChanged}
            onClick={() => { onTextChange(detail.text); editorRef.current?.focus() }}>重置编辑</button>
        </div>
      </> : <>
        <p className="wc-tool-hint">
          此工具结果包含非文本块，不支持改写结果文本；仅可改写上方调用参数，或使用下方「排除此条」整组移除。
        </p>
        <pre className="wc-tool-args">{detail.text || '（无文本输出）'}</pre>
      </>}
    </div>
  </div>
}

function Tools({
  items, detail, draft, argsOpen, setArgsOpen, onArgsChange, onTextChange, query, setQuery,
  largeFirst, setLargeFirst, selected, setSelected, page, setPage, busy, onInspect, onBack, onUpdate, scrollRef,
}) {
  const allRef = useRef(null)
  const filtered = items.filter(i => matchTool(i, query))
  const sorted = [...filtered].sort((a, b) =>
    largeFirst ? ((b.chars || 0) - (a.chars || 0) || a.seq - b.seq) : (a.seq - b.seq))
  const pages = Math.ceil(sorted.length / PAGE_SIZE)
  const safePage = pages ? Math.min(page, pages - 1) : 0
  const visible = sorted.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE)

  const filteredSelected = filtered.filter(i => selected.has(i.seq)).length
  const allFiltered = filtered.length > 0 && filteredSelected === filtered.length
  const someFiltered = filteredSelected > 0 && !allFiltered

  useEffect(() => {
    if (allRef.current) allRef.current.indeterminate = someFiltered
  }, [someFiltered])

  if (detail) {
    const currentItem = items.find(i => i.seq === detail.seq)
    return <ToolDetail
      item={currentItem}
      detail={detail}
      draft={draft}
      argsOpen={argsOpen}
      setArgsOpen={setArgsOpen}
      onArgsChange={onArgsChange}
      onTextChange={onTextChange}
      busy={busy}
      onBack={onBack}
    />
  }

  const totalChars = items.reduce((n, i) => n + (i.chars || 0), 0)
  const effectiveChars = items.reduce((n, i) => n + (i.effectiveChars ?? i.chars ?? 0), 0)
  const savedChars = totalChars - effectiveChars
  const omittedCount = items.filter(i => i.mode === 'omit').length
  const editedCount = items.filter(i => i.mode === 'edit').length

  const selectedItems = items.filter(i => selected.has(i.seq))
  const selectedSavable = selectedItems.reduce((n, i) => n + (i.mode === 'omit' ? 0 : (i.effectiveChars ?? i.chars ?? 0)), 0)
  const omitSeqs = selectedItems.filter(i => i.mode !== 'omit').map(i => i.seq)
  const restoreSeqs = selectedItems.filter(i => i.mode !== 'original').map(i => i.seq)

  function toggleAllFiltered() {
    const next = new Set(selected)
    if (allFiltered) {
      for (const item of filtered) next.delete(item.seq)
    } else {
      for (const item of filtered) next.add(item.seq)
    }
    setSelected(next)
  }

  function toggleOne(seq) {
    const next = new Set(selected)
    if (!next.delete(seq)) next.add(seq)
    setSelected(next)
  }

  return <>
    <p className="wc-muted">仅影响本会话后续发给模型的请求，不会删除或修改原始记录。「排除」会成对移除该次调用与结果。</p>
    {!items.length ? <p className="wc-empty">当前会话还没有可管理的工具调用</p> : <>
      <div className="wc-tools-overview">
        <span>
          共 {items.length} 条
          {editedCount > 0 && ` · 已改写 ${editedCount}`}
          {omittedCount > 0 && ` · 已排除 ${omittedCount}`}
        </span>
        <span className="wc-tools-vol">
          <span>发给模型 {fmt(effectiveChars)} / {fmt(totalChars)} 字符</span>
          {savedChars > 0 && <strong className="wc-tools-saved">已省 {fmt(savedChars)}</strong>}
          {savedChars < 0 && <span className="wc-tools-added">+{fmt(-savedChars)}</span>}
        </span>
      </div>
      <div className="wc-tools-controls">
        <div className="wc-tools-bar">
          <input
            type="search"
            aria-label="筛选工具名、参数、结果或轮次"
            placeholder="工具名、参数、结果或轮次"
            value={query}
            onChange={e => { setQuery(e.target.value); setPage(0) }}
          />
          <button
            type="button"
            className="wc-tools-sort"
            aria-pressed={largeFirst}
            onClick={() => { setLargeFirst(v => !v); setPage(0) }}
          >
            大结果优先
          </button>
        </div>
        <div className="wc-tools-batch">
          <div className="wc-tools-batch-left">
            <label
              className="wc-tools-all"
              title={query.trim() ? `仅全选当前筛选匹配的 ${filtered.length} 条结果` : `全选当前列表中的 ${filtered.length} 条工具调用`}
            >
              <input
                ref={allRef}
                type="checkbox"
                aria-label={query.trim() ? `全选筛选匹配的 ${filtered.length} 条结果` : `全选全部 ${filtered.length} 条`}
                disabled={busy || !filtered.length}
                checked={allFiltered}
                onChange={toggleAllFiltered}
              />
              <span>全选 ({filtered.length})</span>
            </label>
            <span className="wc-tools-selmeta">
              {selectedItems.length
                ? `已选 ${selectedItems.length} 条${selectedSavable > 0 ? ` · 可省 ${fmt(selectedSavable)} 字符` : ''}`
                : '未选择'}
            </span>
          </div>
          <div className="wc-tools-batch-acts">
            <button
              type="button"
              disabled={busy || !omitSeqs.length}
              onClick={() => onUpdate(omitSeqs, 'omit', undefined, { clearSelection: true })}
            >
              批量排除
            </button>
            <button
              type="button"
              disabled={busy || !restoreSeqs.length}
              onClick={() => onUpdate(restoreSeqs, 'original', undefined, { clearSelection: true })}
            >
              批量恢复
            </button>
          </div>
        </div>
      </div>
      {!filtered.length ? <p className="wc-empty">没有匹配的工具调用</p> : (
        <div className="wc-tools-list">
          {visible.map(item => (
            <div
              key={item.seq}
              className={`wc-tool-row${selected.has(item.seq) ? ' is-selected' : ''}${item.mode === 'omit' ? ' is-omitted' : ''}`}
            >
              <input
                type="checkbox"
                aria-label={`选择第 ${item.turn} 轮 ${item.name}`}
                disabled={busy}
                checked={selected.has(item.seq)}
                onChange={() => toggleOne(item.seq)}
              />
              <div className="wc-tool-main">
                <div className="wc-tool-head">
                  <div className="wc-tool-title">
                    <strong className="wc-tool-name">{item.name}</strong>
                    <span className="wc-tool-turn">第 {item.turn} 轮</span>
                    {item.mode !== 'original' && (
                      <span className={`wc-tool-badge wc-tool-badge--${item.mode}`}>{toolModes[item.mode]}</span>
                    )}
                  </div>
                  <span className="wc-tool-size">{toolSizeText(item)}</span>
                </div>
                {item.args && <div className="wc-tool-args-line">{item.args}</div>}
                <div className="wc-tool-preview">{item.preview || '（无文本输出）'}</div>
                <div className="wc-tool-acts">
                  <span className="wc-tool-seq">#{item.seq}</span>
                  <div className="wc-tool-btns">
                    <button type="button" disabled={busy} onClick={() => onInspect(item.seq)}>查看 / 编辑</button>
                    {item.mode !== 'original' && (
                      <button type="button" disabled={busy} onClick={() => onUpdate([item.seq], 'original')}>恢复</button>
                    )}
                    {item.mode !== 'omit' && (
                      <button type="button" disabled={busy} onClick={() => onUpdate([item.seq], 'omit')}>排除</button>
                    )}
                  </div>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
      {pages > 1 && <div className="wc-pages">
        <button type="button" disabled={!safePage} onClick={() => { setPage(safePage - 1); if (scrollRef.current) scrollRef.current.scrollTop = 0 }}>上一页</button>
        {safePage + 1} / {pages}
        <button type="button" disabled={safePage >= pages - 1} onClick={() => { setPage(safePage + 1); if (scrollRef.current) scrollRef.current.scrollTop = 0 }}>下一页</button>
      </div>}
    </>}
  </>
}

export function ContextPanel({ sessionId, ctx, initial, onClose, acp }) {
  const ref = useRef(null)
  const scroll = useRef(null)
  const detailAbort = useRef(null)
  const [tab, setTab] = useState(initial.tab)
  const isTrace = tab === 'trace'
  const panelTabs = initial.tab === 'trace' ? trajectoryTabs : tabs
  const [target, setTarget] = useState(initial.target)
  const [retry, setRetry] = useState(0)
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [selected, setSelected] = useState(new Set())
  const [created, setCreated] = useState(null)
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const [node, setNode] = useState(null)
  const [toolDetail, setToolDetail] = useState(null)
  const [toolDraft, setToolDraft] = useState({ args: '', text: '' })
  const [toolArgsOpen, setToolArgsOpen] = useState(false)
  const [toolSelected, setToolSelected] = useState(new Set())
  const [largeFirst, setLargeFirst] = useState(true)
  useEffect(() => {
    const dialog = ref.current
    dialog.showModal()
    return () => dialog.close()
  }, [])
  useEffect(() => {
    detailAbort.current?.abort()
    const controller = new AbortController()
    const { signal } = controller
    setData(null)
    setError('')
    setBusy(false)
    setNode(null)
    setToolDetail(null)
    setToolDraft({ args: '', text: '' })
    setToolArgsOpen(false)
    setToolSelected(new Set())
    setPage(0)
    setQuery('')
    async function read() {
      const action = isTrace ? 'trajectory' : tab === 'history' ? 'history' : tab === 'tools' ? 'tools' : 'list'
      const result = await request(sessionId, action, {}, signal)
      if (signal.aborted) return
      if ((target?.key || target?.seq != null) && tab === 'history') {
        const item = result.history.find(h => target.seq != null ? h.seq === target.seq :
          target.key === (h.manual ? '7:command' + h.commandId : '10:compaction' + h.id))
        if (item) {
          const detail = await request(sessionId, 'detail', { seq: item.seq }, signal)
          if (signal.aborted) return
          setNode(detail.node)
        } else setError('此节点尚无可读取的压缩摘要')
      }
      setData(result)
      if (scroll.current) scroll.current.scrollTop = 0
    }
    read().catch(e => { if (!signal.aborted) setError(e.message) })
    return () => {
      controller.abort()
      detailAbort.current?.abort()
    }
  }, [tab, retry, target, sessionId])
  async function act(action, args) {
    setBusy(true)
    setError('')
    try {
      const result = await request(sessionId, action, args)
      if (action === 'detail') {
        setNode(result.node)
        if (scroll.current) scroll.current.scrollTop = 0
      } else if (action === 'trim') {
        setCreated(result)
        if (scroll.current) scroll.current.scrollTop = 0
      } else setData(prev => ({ ...prev, ...result }))
    } catch (e) {
      setError(e.message)
    } finally {
      setBusy(false)
    }
  }
  async function loadToolDetail(seq) {
    detailAbort.current?.abort()
    const controller = new AbortController()
    detailAbort.current = controller
    setBusy(true)
    setError('')
    try {
      const result = await request(sessionId, 'tool-detail', { seq }, controller.signal)
      if (controller.signal.aborted) return
      const args = typeof result.args === 'string' ? result.args : ''
      const text = typeof result.text === 'string' ? result.text : ''
      const textEditable = result.textEditable !== false
      setToolDetail({ seq, args, text, textEditable })
      setToolDraft({ args, text })
      setToolArgsOpen(!textEditable)
      if (scroll.current) scroll.current.scrollTop = 0
    } catch (e) {
      if (!controller.signal.aborted) setError(e.message)
    } finally {
      if (!controller.signal.aborted) setBusy(false)
    }
  }
  async function updateTools(seqs, mode, editFields, opts = {}) {
    setBusy(true)
    setError('')
    try {
      const payload = mode === 'edit' ? { seqs, mode, ...editFields } : { seqs, mode }
      const result = await request(sessionId, 'tool-update', payload)
      setData(prev => ({ ...prev, ...result }))
      const valid = new Set((result.items || []).map(i => i.seq))
      if (opts.clearSelection) {
        setToolSelected(new Set())
      } else {
        setToolSelected(prev => {
          const next = new Set()
          for (const s of prev) if (valid.has(s)) next.add(s)
          return next
        })
      }
      if (opts.closeDetail) {
        setToolDetail(null)
        setToolDraft({ args: '', text: '' })
        setToolArgsOpen(false)
        if (scroll.current) scroll.current.scrollTop = 0
      }
    } catch (e) {
      setError(e.message)
    } finally {
      setBusy(false)
    }
  }
  function saveToolEdit() {
    if (!toolDetail) return
    const argsChanged = toolDraft.args !== toolDetail.args
    const textChanged = toolDetail.textEditable && toolDraft.text !== toolDetail.text
    if (!argsChanged && !textChanged) {
      setError('请至少修改调用参数或工具结果中的一项')
      return
    }
    const argsErr = validateArgsDraft(toolDraft.args, toolDetail.args)
    if (argsErr) {
      setToolArgsOpen(true)
      setError(argsErr)
      return
    }
    const textErr = validateTextDraft(toolDraft.text, toolDetail.text, toolDetail.textEditable)
    if (textErr) {
      setError(textErr)
      return
    }
    const patch = {}
    if (argsChanged) patch.args = toolDraft.args
    if (textChanged) patch.text = toolDraft.text
    updateTools([toolDetail.seq], 'edit', patch, { closeDetail: true })
  }
  async function openNew() {
    setBusy(true)
    setError('')
    try {
      // openSession retains an existing entry in the client session catalog.
      await Promise.all([ctx.sessions.refresh(), ctx.get('workspaces')?.refresh?.()])
      const ui = ctx.get('uiWorkspace')
      if (!ui?.openSession) throw new Error('请在工作区打开新会话')
      await ui.openSession(created.sessionId)
      onClose()
    } catch (e) {
      setError('会话已创建，打开失败。' + e.message)
    } finally {
      setBusy(false)
    }
  }
  function changeTab(key, nextTarget = null) {
    if (key === tab) return
    detailAbort.current?.abort()
    setTarget(nextTarget)
    setData(null)
    setError('')
    setToolDetail(null)
    setToolDraft({ args: '', text: '' })
    setToolArgsOpen(false)
    setTab(key)
  }
  const pinMode = tab === 'pins'
  const toolItems = Array.isArray(data?.items) ? data.items : []
  const currentTool = toolDetail ? toolItems.find(i => i.seq === toolDetail.seq) : null
  const toolHasChanges = Boolean(toolDetail) && (
    toolDraft.args !== toolDetail.args ||
    (toolDetail.textEditable && toolDraft.text !== toolDetail.text)
  )
  const turns = data?.turns?.filter(t => t.messages.length > 0) || []
  const pins = data?.pins || []
  const pinIds = new Set(pins.map(p => p.seq))
  const filtered = turns.filter(t => !query || String(t.turn) === query ||
    t.messages.some(m => m.text.toLowerCase().includes(query.toLowerCase())))
  const pages = Math.ceil(filtered.length / 20)
  function toggle(seq) {
    const next = new Set(selected)
    if (!next.delete(seq)) next.add(seq)
    setSelected(next)
  }
  const revision = data?.revision
  const previewRange = useCallback((args, signal) =>
    request(sessionId, 'trajectory-preview', { ...args, revision }, signal), [sessionId, revision])
  return <dialog ref={ref} className={'dswb-context' + (isTrace ? ' wc-wide' : '')} aria-label="会话上下文"
    onCancel={e => { e.preventDefault(); if (!busy) onClose() }}
    onClick={e => { if (e.target === ref.current && !busy) onClose() }}>
    <div className="wc-panel">
      <header>{Object.entries(panelTabs).map(([key, title]) =>
        <button key={key} aria-pressed={tab === key} disabled={busy} onClick={() => changeTab(key)}>{title}</button>)}
        <button className="wc-close" aria-label="关闭" disabled={busy} onClick={onClose}>×</button>
      </header>
      {error && <div className="wc-error" role="alert">{error}
        {(!data || isTrace) && <button disabled={busy} onClick={() => setRetry(i => i + 1)}>{data ? '刷新' : '重试'}</button>}</div>}
      {isTrace && data ? <TrajectoryPanel data={data} busy={busy} acp={acp}
        previewRange={previewRange} onClose={onClose}
        detail={(args, signal) => request(sessionId, 'trajectory-detail', { ...args, revision: data.revision }, signal)}
        execute={(action, args) => act(action, { ...args, revision: data.revision })}
        refresh={() => setRetry(i => i + 1)} history={() => changeTab('history', { seq: data.result.seq })} /> :
      <div className="wc-scroll" ref={scroll} aria-busy={busy}>
        {!data ? !error && <p className="wc-empty">正在读取会话…</p> : tab === 'history' ?
          <History history={data.history} node={node} load={seq => !busy && act('detail', { seq })}
            back={() => { setNode(null); if (scroll.current) scroll.current.scrollTop = 0 }} /> :
          tab === 'tools' ?
            <Tools
              items={toolItems}
              detail={toolDetail}
              draft={toolDraft}
              argsOpen={toolArgsOpen}
              setArgsOpen={setToolArgsOpen}
              onArgsChange={args => { setToolDraft(prev => ({ ...prev, args })); if (error) setError('') }}
              onTextChange={text => { setToolDraft(prev => ({ ...prev, text })); if (error) setError('') }}
              query={query}
              setQuery={setQuery}
              largeFirst={largeFirst}
              setLargeFirst={setLargeFirst}
              selected={toolSelected}
              setSelected={setToolSelected}
              page={page}
              setPage={setPage}
              busy={busy}
              onInspect={loadToolDetail}
              onBack={() => { setToolDetail(null); setToolDraft({ args: '', text: '' }); setToolArgsOpen(false); setError(''); if (scroll.current) scroll.current.scrollTop = 0 }}
              onUpdate={updateTools}
              scrollRef={scroll}
            /> :
            tab === 'trim' && created ? <div className="wc-empty">
              <h3>已创建「{created.title}」</h3>
              <button className="wc-primary" disabled={busy} onClick={openNew}>{busy ? '正在打开…' : '打开新会话'}</button>
            </div> : <>
              {pinMode ? <>
                <p className="wc-muted">{data.supported ? '固定原文随本会话后续请求发送给模型，压缩后仍保留。取消固定不会删除已发送的历史。' : '当前 DSH 未提供运行时上下文接口。'}</p>
                <h4>已固定 · {pins.length}<small>{pins.reduce((n, m) => n + m.text.length, data.inactiveChars || 0)} / {data.limit} 字符</small></h4>
                {data.inactiveChars > 0 && <p className="wc-muted">其他编辑版本的固定内容占用 {data.inactiveChars} 字符，已暂停发送。切回对应版本可管理。</p>}
                {pins.map(m => <div key={m.seq} className="wc-pinned">
                  <span>第 {m.turn} 轮 · {roles[m.role]}</span>
                  <button disabled={busy} onClick={() => act('unpin', { seq: m.seq })}>取消固定</button>
                  <div className="wc-text">{m.text}</div>
                </div>)}
              </> : <p className="wc-muted">将勾选轮次的提问和回复正文复制到本工作区的新会话，原会话保持不变。仅复制已完成的问答，不含附件、工具记录、压缩摘要和固定设置。</p>}
              {turns.length ? <input type="search" aria-label="筛选轮次" placeholder="搜索提问、回复或轮次" value={query}
                onChange={e => { setQuery(e.target.value); setPage(0) }} /> : <p className="wc-empty">暂无已结束的问答</p>}
              {turns.length > 0 && !filtered.length && <p className="wc-empty">没有匹配的轮次</p>}
              {filtered.slice(page * 20, page * 20 + 20).map(t => <section key={t.seq}>
                {pinMode ? <>
                  <h4>第 {t.turn} 轮</h4>
                  {t.messages.map(m => <div key={m.seq} className="wc-row">
                    <span>{roles[m.role]}</span>
                    <details><summary>{m.text.slice(0, 120)}</summary><div className="wc-text">{m.text}</div></details>
                    <button disabled={busy || !data.supported || pinIds.has(m.seq)} onClick={() => act('pin', { seq: m.seq })}>
                      {pinIds.has(m.seq) ? '已固定' : '固定'}</button>
                  </div>)}
                </> : <label className="wc-select">
                  <input type="checkbox" disabled={busy || !t.canTrim} checked={selected.has(t.seq)} onChange={() => toggle(t.seq)} />
                  <span>第 {t.turn} 轮</span><span className="wc-preview">{t.messages[0]?.text}</span>
                  {!t.canTrim && <small>问答不完整</small>}
                </label>}
              </section>)}
              {pages > 1 && <div className="wc-pages">
                <button disabled={!page} onClick={() => { setPage(page - 1); scroll.current.scrollTop = 0 }}>上一页</button>
                {page + 1} / {pages}
                <button disabled={page >= pages - 1} onClick={() => { setPage(page + 1); scroll.current.scrollTop = 0 }}>下一页</button>
              </div>}
            </>}
      </div>}
      {tab === 'trim' && data && !created && <footer>
        <span>已选 {selected.size} 轮</span>
        <button disabled={busy || !selected.size} onClick={() => setSelected(new Set())}>清空</button>
        <button className="wc-primary" disabled={busy || !selected.size} onClick={() => act('trim', { selected: [...selected] })}>
          {busy ? '正在创建…' : '创建精简会话'}</button>
      </footer>}
      {tab === 'tools' && data && toolDetail && <footer className="wc-tools-footer">
        <div className="wc-tools-footer-left">
          {currentTool?.mode !== 'original' && (
            <button type="button" disabled={busy} onClick={() => updateTools([toolDetail.seq], 'original', undefined, { closeDetail: true })}>
              恢复原记录
            </button>
          )}
          {currentTool?.mode !== 'omit' && (
            <button type="button" disabled={busy} onClick={() => updateTools([toolDetail.seq], 'omit', undefined, { closeDetail: true })}>
              排除此条
            </button>
          )}
        </div>
        <button type="button" className="wc-primary" disabled={busy || !toolHasChanges} onClick={saveToolEdit}>
          {busy ? '正在保存…' : '保存改写'}
        </button>
      </footer>}
    </div>
  </dialog>
}

export const contextStyles = `
${trajectoryStyles}
.dswb-cp-modes{display:grid;grid-template-columns:1fr 1fr;gap:4px;padding:2px 0}
.dswb-cp-modes button{justify-content:center;padding:6px 8px;font-size:12px;line-height:18px;font-weight:500}
.dswb-context{--wc-accent:var(--dsw-alias-state-business-primary,#4564ce);--wc-muted:var(--dsw-alias-label-secondary,#717b8e);--wc-line:var(--dsw-alias-border-l2,#8996ad38);--wc-fill:var(--dsw-alias-interactive-bg-hover,#8996ad15);--wc-active:var(--dsw-alias-interactive-bg-active,var(--wc-fill));margin:auto;padding:0;width:min(670px,calc(100vw - 28px));max-width:none;max-height:none;border:0;border-radius:16px;background:var(--dsw-alias-bg-layer-1,Canvas);color:var(--dsw-alias-label-primary,CanvasText);font-size:14px;line-height:1.6;box-shadow:var(--dsw-elevation-panel,0 12px 55px #0002),inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3,var(--wc-line));overflow:hidden}
.dswb-context::backdrop{background:rgba(20,28,44,.28)}
.dswb-context *{box-sizing:border-box}
.dswb-context .wc-panel{display:flex;flex-direction:column;height:min(680px,85dvh)}
.dswb-context :is(header,footer,.wc-pages,.wc-select,.wc-row,.wc-record,.wc-original summary){display:flex;align-items:center;gap:10px}
.dswb-context :is(header,footer){padding:12px 18px;flex:none}
.dswb-context header{border-bottom:1px solid var(--wc-line)}
.dswb-context footer{border-top:1px solid var(--wc-line)}
.dswb-context button{appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:4px;cursor:pointer;font:inherit;font-size:12px;line-height:18px;font-weight:500;color:inherit;background:transparent;border:0;border-radius:var(--dsw-radius-sm,8px);height:28px;padding:0 10px;flex:none;transition:background-color .14s ease,color .14s ease,box-shadow .14s ease}
@media (hover:hover){.dswb-context button:hover:not(:disabled),.dswb-context .wc-select:hover{background:var(--wc-fill)}}
.dswb-context button:active:not(:disabled){background:var(--wc-active)}
.dswb-context button:disabled{cursor:not-allowed;opacity:.4}
.dswb-context header button:where(:not(.wc-close)){font-size:12.5px;color:var(--wc-muted);white-space:nowrap}
.dswb-context button[aria-pressed=true]{background:color-mix(in srgb,var(--wc-accent) 12%,transparent);color:var(--wc-accent);font-weight:600}
.dswb-context .wc-index,.dswb-context .wc-summary,.dswb-context .wc-pinned{background:color-mix(in srgb,var(--wc-accent) 8%,transparent);border-radius:10px}
.dswb-context .wc-index,.dswb-context .wc-link,.dswb-context .wc-row button,.dswb-context .wc-pinned button{color:var(--wc-accent);font-weight:500}
.dswb-context .wc-row button,.dswb-context .wc-pinned button,.dswb-context .wc-pages button,.dswb-context .wc-error button{box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3,var(--wc-line))}
.dswb-context footer button:not(.wc-primary){height:36px;padding:0 14px;border-radius:var(--dsw-radius-md,10px);font-size:14px;line-height:22px;box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3,var(--wc-line))}
.dswb-context .wc-primary{margin-left:auto;height:36px;padding:0 14px;border-radius:var(--dsw-radius-md,10px);font-size:14px;line-height:22px;font-weight:500;background:var(--dsw-alias-button-primary-fill,var(--wc-accent));color:var(--dsw-alias-label-primary-foreground,#fff)}
@media (hover:hover){.dswb-context .wc-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,var(--wc-accent))}}
.dswb-context .wc-primary:active:not(:disabled){background:var(--dsw-alias-button-primary-active,var(--dsw-alias-button-primary-hover,var(--wc-accent)))}
.dswb-context .wc-close{margin-left:auto;width:28px;height:28px;padding:0;color:var(--dsw-alias-label-tertiary,var(--wc-muted));font-size:18px;line-height:1}
.dswb-context .wc-scroll{overflow:auto;overscroll-behavior:contain;padding:8px 22px 22px;flex:1;min-height:0}
.dswb-context .wc-empty{text-align:center;margin:16% auto;color:var(--wc-muted)}
.dswb-context :is(.wc-muted,small,.wc-row>span,.wc-select>span:first-of-type,.wc-original summary span:first-child){font-size:12px;color:var(--wc-muted);font-weight:400}
.dswb-context .wc-muted{display:block;margin:8px 0 12px}
.dswb-context .wc-error{color:var(--dsw-alias-state-error,#bd4545);padding:8px 16px;font-size:13px;overflow-wrap:anywhere;display:flex;align-items:center;flex-wrap:wrap;gap:8px}
.dswb-context h3{margin:10px 0 6px;font-size:17px}
.dswb-context h4{display:flex;align-items:center;justify-content:space-between;margin:15px 0 5px;font-size:14px}
.dswb-context .wc-pinned,.dswb-context .wc-summary{margin:6px 0;padding:12px 15px}
.dswb-context .wc-pinned>span{font-size:12px;color:var(--wc-accent)}
.dswb-context .wc-pinned button{float:right;height:24px;padding:0 8px}
.dswb-context .wc-text,.dswb-context .wc-summary{white-space:pre-wrap;overflow-wrap:anywhere;user-select:text;font-size:13px;line-height:1.75}
.dswb-context .wc-text{margin-top:6px;max-height:14em;overflow:auto;clear:both}
.dswb-context .wc-original,.dswb-context section,.dswb-context .wc-record{border-bottom:1px solid var(--wc-line);padding:7px 0}
.dswb-context .wc-record{width:100%;height:auto;justify-content:flex-start;text-align:left;padding:14px 8px;border-radius:var(--dsw-radius-sm,8px);gap:14px;font-size:13px;line-height:1.5;font-weight:400}
.dswb-context .wc-record .wc-muted{margin:3px 0}
.dswb-context .wc-index{width:30px;height:30px;display:grid;place-items:center;flex:none}
.dswb-context .wc-record>span:nth-child(2),.dswb-context .wc-row details,.dswb-context .wc-preview{flex:1;min-width:0}
.dswb-context summary,.dswb-context .wc-select{cursor:pointer;padding:5px 0}
.dswb-context summary,.dswb-context .wc-preview,.dswb-context .wc-original summary span:last-child{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dswb-context .wc-original summary{display:flex;padding:8px 0}
.dswb-context .wc-original summary span:first-child,.dswb-context .wc-select span:first-of-type,.dswb-context .wc-row>span{flex:none}
.dswb-context summary:before{content:'›';display:inline-block;margin-right:8px;color:var(--wc-muted)}
.dswb-context details[open] summary:before{transform:rotate(90deg)}
.dswb-context details[open] summary{font-size:0}
.dswb-context details[open] summary:before{font-size:14px}
.dswb-context .wc-select{padding:8px;border-radius:var(--dsw-radius-sm,8px);font-size:13px}
.dswb-context input[type=search]{width:100%;margin:10px 0 0;font:inherit;font-size:13px;padding:9px 12px;border-radius:9px;background:transparent;color:inherit;border:1px solid var(--wc-line)}
.dswb-context input[type=checkbox]{width:16px;height:16px;accent-color:var(--wc-accent);flex:none}
.dswb-context :focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--wc-accent));outline-offset:1px}
.dswb-context .wc-pages{justify-content:center;margin-top:16px;font-size:13px}
.dswb-context .wc-tools-overview{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px 12px;padding:9px 12px;margin:0 0 10px;border-radius:var(--dsw-radius-md,10px);background:var(--dsw-alias-bg-layer-2,var(--wc-fill));box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3,var(--wc-line));font-size:12px;color:var(--wc-muted);font-variant-numeric:tabular-nums}
.dswb-context .wc-tools-vol{display:inline-flex;align-items:center;gap:4px 8px;flex-wrap:wrap}
.dswb-context .wc-tools-saved{color:var(--wc-accent);font-weight:600}
.dswb-context .wc-tools-added{color:var(--dsw-alias-state-warn-primary,#b45309);font-weight:600}
.dswb-context .wc-tools-controls{display:flex;flex-direction:column;gap:8px;padding:0 0 12px;border-bottom:1px solid var(--wc-line)}
.dswb-context .wc-tools-bar{display:flex;align-items:stretch;gap:8px}
.dswb-context .wc-tools-bar input[type=search]{margin:0;width:auto;flex:1;min-width:0;height:32px;padding:0 11px;border-radius:var(--dsw-radius-sm,8px);font-size:13px;line-height:20px}
.dswb-context .wc-tools-sort{height:32px;padding:0 11px;border-radius:var(--dsw-radius-sm,8px);box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3,var(--wc-line));font-size:12px;white-space:nowrap}
.dswb-context .wc-tools-sort[aria-pressed=true]{box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) color-mix(in srgb,var(--wc-accent) 45%,transparent)}
.dswb-context .wc-tools-batch{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px}
.dswb-context .wc-tools-batch-left{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.dswb-context .wc-tools-all{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 9px;border-radius:var(--dsw-radius-sm,8px);cursor:pointer;font-size:12px;font-weight:500;box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3,var(--wc-line));user-select:none;transition:background-color .14s ease}
@media (hover:hover){.dswb-context .wc-tools-all:hover{background:var(--wc-fill)}}
.dswb-context .wc-tools-selmeta{font-size:12px;color:var(--wc-muted);font-variant-numeric:tabular-nums}
.dswb-context .wc-tools-batch-acts{display:inline-flex;align-items:center;gap:6px;margin-left:auto}
.dswb-context .wc-tools-batch-acts button,.dswb-context .wc-tool-btns button,.dswb-context .wc-tool-mini{height:28px;padding:0 10px;border-radius:var(--dsw-radius-sm,8px);box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3,var(--wc-line));font-size:12px}
.dswb-context .wc-tools-list{display:flex;flex-direction:column}
.dswb-context .wc-tool-row{display:flex;align-items:flex-start;gap:10px;padding:12px 8px;border-bottom:1px solid var(--wc-line);border-radius:var(--dsw-radius-sm,8px);transition:background-color .14s ease}
@media (hover:hover){.dswb-context .wc-tool-row:hover{background:var(--wc-fill)}}
.dswb-context .wc-tool-row.is-selected{background:color-mix(in srgb,var(--wc-accent) 7%,transparent)}
.dswb-context .wc-tool-row input[type=checkbox]{margin-top:3px}
.dswb-context .wc-tool-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:4px}
.dswb-context .wc-tool-head{display:flex;align-items:baseline;justify-content:space-between;flex-wrap:wrap;gap:4px 10px}
.dswb-context .wc-tool-title{display:inline-flex;align-items:center;flex-wrap:wrap;gap:6px;min-width:0}
.dswb-context .wc-tool-name{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px;font-weight:600;word-break:break-all}
.dswb-context .wc-tool-turn{font-size:11.5px;color:var(--wc-muted);font-variant-numeric:tabular-nums}
.dswb-context .wc-tool-badge{display:inline-flex;align-items:center;height:18px;padding:0 6px;border-radius:999px;font-size:11px;font-weight:600;line-height:1}
.dswb-context .wc-tool-badge--edit{background:color-mix(in srgb,var(--wc-accent) 14%,transparent);color:var(--wc-accent)}
.dswb-context .wc-tool-badge--omit{background:color-mix(in srgb,var(--dsw-alias-state-error,#bd4545) 12%,transparent);color:var(--dsw-alias-state-error,#bd4545)}
.dswb-context .wc-tool-badge--original{background:var(--dsw-alias-bg-layer-2,var(--wc-fill));color:var(--wc-muted)}
.dswb-context .wc-tool-size{font-size:12px;color:var(--wc-muted);font-variant-numeric:tabular-nums;white-space:nowrap}
.dswb-context .wc-tool-row.is-omitted .wc-tool-name,.dswb-context .wc-tool-row.is-omitted .wc-tool-preview{opacity:.62}
.dswb-context .wc-tool-args-line{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;color:var(--dsw-alias-label-tertiary,var(--wc-muted));white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dswb-context .wc-tool-preview{font-size:12.5px;line-height:1.5;color:var(--wc-muted);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.dswb-context .wc-tool-acts{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:4px}
.dswb-context .wc-tool-seq{font-size:11px;color:var(--dsw-alias-label-tertiary,var(--wc-muted));font-variant-numeric:tabular-nums}
.dswb-context .wc-tool-btns{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;margin-left:auto}
.dswb-context .wc-tool-btns button{height:26px;padding:0 9px}
.dswb-context .wc-tool-detail{display:flex;flex-direction:column}
.dswb-context .wc-tool-dhead{display:flex;align-items:center;justify-content:space-between;gap:10px;padding-top:4px}
.dswb-context .wc-tool-note{margin:0 0 10px;padding:9px 12px;border-radius:var(--dsw-radius-sm,8px);font-size:12px;line-height:1.5;background:color-mix(in srgb,var(--dsw-alias-state-error,#bd4545) 8%,transparent);color:var(--dsw-alias-state-error,#bd4545)}
.dswb-context .wc-tool-sec{margin-top:12px;display:flex;flex-direction:column;gap:8px}
.dswb-context .wc-tool-card{padding:10px 12px;border-radius:var(--dsw-radius-md,10px);background:var(--dsw-alias-bg-layer-2,var(--wc-fill));box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3,var(--wc-line));transition:box-shadow .14s ease}
.dswb-context .wc-tool-card.is-invalid{box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsw-alias-state-error,#bd4545) 55%,transparent)}
.dswb-context .wc-tool-card-head{display:block}
.dswb-context .wc-tool-toggle{width:calc(100% + 12px);margin:-4px -6px;height:auto;min-height:30px;padding:4px 6px;justify-content:space-between;flex-wrap:wrap;gap:6px 10px;border-radius:var(--dsw-radius-sm,8px);text-align:left}
.dswb-context .wc-tool-toggle-left,.dswb-context .wc-tool-toggle-right{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}
.dswb-context .wc-tool-toggle-right{margin-left:auto}
.dswb-context .wc-tool-chevron{display:inline-block;font-size:14px;line-height:1;color:var(--wc-muted);transition:transform .14s ease}
.dswb-context .wc-tool-card.is-open .wc-tool-chevron{transform:rotate(90deg)}
.dswb-context .wc-tool-sec-head{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px;font-size:12.5px;font-weight:600}
.dswb-context .wc-tool-sec-title{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12.5px;font-weight:600;min-width:0}
.dswb-context .wc-tool-tag{display:inline-flex;align-items:center;height:18px;padding:0 6px;border-radius:999px;font-size:11px;font-weight:500;color:var(--wc-muted);background:var(--dsw-alias-bg-layer-1,transparent);box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3,var(--wc-line))}
.dswb-context .wc-tool-toggle-label{font-size:12px;font-weight:500;color:var(--wc-accent);white-space:nowrap}
.dswb-context .wc-tool-args-preview{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;line-height:1.5;color:var(--wc-muted);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere;user-select:text}
.dswb-context .wc-tool-card-body{display:flex;flex-direction:column;gap:8px;padding-top:2px}
.dswb-context .wc-tool-hint{margin:0;font-size:12px;line-height:1.5;color:var(--wc-muted)}
.dswb-context .wc-tool-count{font-size:12px;font-weight:500;color:var(--wc-muted);font-variant-numeric:tabular-nums}
.dswb-context .wc-tool-count.is-invalid{color:var(--dsw-alias-state-error,#bd4545)}
.dswb-context .wc-tool-args{margin:0;padding:10px 12px;max-height:10em;overflow:auto;border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-layer-2,var(--wc-fill));box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3,var(--wc-line));font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;line-height:1.6;white-space:pre-wrap;overflow-wrap:anywhere;user-select:text}
.dswb-context .wc-tool-card .wc-tool-args{background:var(--dsw-alias-bg-layer-1,transparent)}
.dswb-context .wc-tool-textarea{width:100%;min-height:160px;padding:10px 12px;border-radius:var(--dsw-radius-sm,8px);border:1px solid var(--wc-line);background:var(--dsw-alias-bg-layer-1,transparent);color:inherit;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px;line-height:1.6;resize:vertical;transition:border-color .14s ease}
.dswb-context .wc-tool-textarea--compact{min-height:112px;font-size:12px;line-height:1.55}
.dswb-context .wc-tool-textarea.is-invalid{border-color:var(--dsw-alias-state-error,#bd4545)}
.dswb-context .wc-tool-textarea:disabled{opacity:.6;cursor:not-allowed}
.dswb-context .wc-tool-field-err{font-size:12px;line-height:1.45;color:var(--dsw-alias-state-error,#bd4545)}
.dswb-context .wc-tool-editor-bar{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.dswb-context .wc-sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
.dswb-context .wc-tools-footer{flex-wrap:wrap;gap:8px}
.dswb-context .wc-tools-footer-left{display:inline-flex;align-items:center;gap:8px;flex-wrap:wrap}
@media(max-width:540px){.dswb-context header{gap:4px;padding:10px 8px;overflow-x:auto;scrollbar-width:none}.dswb-context header button:not(.wc-close){font-size:12px;padding:0 8px;height:30px}.dswb-context .wc-scroll{padding:5px 14px 14px}.dswb-context footer{padding:10px}.dswb-context .wc-panel{height:88dvh}.dswb-context .wc-tools-bar{flex-wrap:wrap}.dswb-context .wc-tools-bar input[type=search]{flex:1 1 180px}.dswb-context .wc-tools-batch-acts{margin-left:0}.dswb-context .wc-tool-row{padding:10px 4px;gap:8px}.dswb-context .wc-tool-card{padding:10px}}
@media (prefers-reduced-motion:reduce){.dswb-context button,.dswb-context .wc-tool-row,.dswb-context .wc-tools-all,.dswb-context .wc-tool-card,.dswb-context .wc-tool-chevron,.dswb-context .wc-tool-textarea{transition:none}}
`
