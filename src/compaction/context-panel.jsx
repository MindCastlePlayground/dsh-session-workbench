import React, { useEffect, useRef, useState } from 'react'

const tabs = { pins: '固定上下文', history: '压缩历史', trim: '裁剪上下文' }
const roles = { user: '提问', assistant: '回复', 'tool-call': '工具调用', tool: '工具结果', checkpoint: '上次压缩' }
const date = time => new Date(time).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })

async function request(sessionId, action, args, signal) {
  const res = await fetch('/dswb-context', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, action, ...args }), signal,
  })
  const result = await res.json().catch(() => { throw new Error('上下文服务暂不可用') })
  if (!res.ok) throw new Error(result.error || '操作失败')
  return result
}

function History({ history, node, load, back }) {
  if (!history.length) return <p className="wc-empty">此会话还没有压缩记录</p>
  if (node) {
    const ratio = node.beforeChars > 0 ? node.afterChars / node.beforeChars * 100 : null
    return <>
      <button className="wc-link" onClick={back}>‹ 返回压缩历史</button>
      <h3>{date(node.time)} · {node.manual ? '手动' : '自动'}压缩</h3>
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
    <span><strong>{date(item.time)} · {item.manual ? '手动压缩' : '自动压缩'}</strong>
      <span className="wc-muted">{item.count} 个来源节点{item.tokens != null && ' · ' + item.tokens.toLocaleString() + ' Token'}</span>
      <span className="wc-preview">{item.preview}</span></span>
    <span>›</span>
  </button>)
}

export function ContextPanel({ sessionId, ctx, initial, onClose }) {
  const ref = useRef(null)
  const scroll = useRef(null)
  const [tab, setTab] = useState(initial.tab)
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
  useEffect(() => {
    const dialog = ref.current
    dialog.showModal()
    return () => dialog.close()
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setData(null)
    setError('')
    setNode(null)
    setPage(0)
    setQuery('')
    async function read() {
      const result = await request(sessionId, tab === 'history' ? 'history' : 'list', {}, signal)
      if (signal.aborted) return
      if (target?.key) {
        const item = result.history.find(h => target.key === (h.manual ? '7:command' + h.commandId : '10:compaction' + h.id))
        if (item) {
          const detail = await request(sessionId, 'detail', { seq: item.seq }, signal)
          if (signal.aborted) return
          setNode(detail.node)
        } else setError('此节点尚无可读取的压缩摘要')
      }
      setData(result)
      scroll.current.scrollTop = 0
    }
    read().catch(e => { if (!signal.aborted) setError(e.message) })
    return () => controller.abort()
  }, [tab, retry, target, sessionId])
  async function act(action, args) {
    setBusy(true)
    setError('')
    try {
      const result = await request(sessionId, action, args)
      if (action === 'detail') {
        setNode(result.node)
        scroll.current.scrollTop = 0
      } else if (action === 'trim') {
        setCreated(result)
        scroll.current.scrollTop = 0
      } else setData(prev => ({ ...prev, ...result }))
    } catch (e) {
      setError(e.message)
    } finally {
      setBusy(false)
    }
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
  function changeTab(key) {
    if (key === tab) return
    setTarget(null)
    setData(null)
    setTab(key)
  }
  const pinMode = tab === 'pins'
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
  return <dialog ref={ref} className="dswb-context" aria-label="会话上下文"
    onCancel={e => { e.preventDefault(); if (!busy) onClose() }}
    onClick={e => { if (e.target === ref.current && !busy) onClose() }}>
    <div className="wc-panel">
      <header>{Object.entries(tabs).map(([key, title]) =>
        <button key={key} aria-pressed={tab === key} disabled={busy} onClick={() => changeTab(key)}>{title}</button>)}
        <button className="wc-close" aria-label="关闭" disabled={busy} onClick={onClose}>×</button>
      </header>
      {error && <div className="wc-error" role="alert">{error}
        {!data && <button onClick={() => setRetry(i => i + 1)}>重试</button>}</div>}
      <div className="wc-scroll" ref={scroll} aria-busy={busy}>
        {!data ? !error && <p className="wc-empty">正在读取会话…</p> : tab === 'history' ?
          <History history={data.history} node={node} load={seq => !busy && act('detail', { seq })}
            back={() => { setNode(null); scroll.current.scrollTop = 0 }} /> :
          !pinMode && created ? <div className="wc-empty">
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
      </div>
      {tab === 'trim' && data && !created && <footer>
        <span>已选 {selected.size} 轮</span>
        <button disabled={busy || !selected.size} onClick={() => setSelected(new Set())}>清空</button>
        <button className="wc-primary" disabled={busy || !selected.size} onClick={() => act('trim', { selected: [...selected] })}>
          {busy ? '正在创建…' : '创建精简会话'}</button>
      </footer>}
    </div>
  </dialog>
}

export const contextStyles = `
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
.dswb-context header button:where(:not(.wc-close)){font-size:12.5px;color:var(--wc-muted)}
.dswb-context button[aria-pressed=true]{background:color-mix(in srgb,var(--wc-accent) 12%,transparent);color:var(--wc-accent);font-weight:600}
.dswb-context .wc-index,.dswb-context .wc-summary,.dswb-context .wc-pinned{background:color-mix(in srgb,var(--wc-accent) 8%,transparent);border-radius:10px}
.dswb-context .wc-index,.dswb-context .wc-link,.dswb-context .wc-row button,.dswb-context .wc-pinned button{color:var(--wc-accent);font-weight:500}
.dswb-context .wc-row button,.dswb-context .wc-pinned button,.dswb-context .wc-pages button,.dswb-context .wc-error button{box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3,var(--wc-line))}
.dswb-context footer button:not(.wc-primary){height:36px;padding:0 14px;border-radius:var(--dsw-radius-md,10px);font-size:14px;line-height:22px;box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3,var(--wc-line))}
.dswb-context .wc-primary{margin-left:auto;height:36px;padding:0 14px;border-radius:var(--dsw-radius-md,10px);font-size:14px;line-height:22px;font-weight:500;background:var(--dsw-alias-button-primary-fill,var(--wc-accent));color:var(--dsw-alias-label-primary-foreground,#fff)}
@media (hover:hover){.dswb-context .wc-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,var(--wc-accent))}}
.dswb-context .wc-primary:active:not(:disabled){background:var(--dsw-alias-button-primary-active,var(--dsw-alias-button-primary-hover,var(--wc-accent)))}
.dswb-context .wc-close{margin-left:auto;width:28px;height:28px;padding:0;color:var(--dsw-alias-label-tertiary,var(--wc-muted));font-size:18px;line-height:1}
.dswb-context .wc-scroll{overflow:auto;overscroll-behavior:contain;padding:8px 22px 22px;flex:1}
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
@media(max-width:540px){.dswb-context header{gap:4px;padding:10px 8px}.dswb-context header button:not(.wc-close){font-size:12px;padding:0 8px;height:30px}.dswb-context .wc-scroll{padding:5px 14px 14px}.dswb-context footer{padding:10px}.dswb-context .wc-panel{height:88dvh}}
@media (prefers-reduced-motion:reduce){.dswb-context button{transition:none}}
`
