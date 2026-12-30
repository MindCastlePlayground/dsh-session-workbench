import React, { useEffect, useRef, useState } from 'react'
import { getHiddenSides, getSideUsage, subscribeSideUsage } from './visibility.js'
import { activeSidechatId, openSidechat, requestSidechat as request } from './navigation.js'

const style = `
.dswb-side-btn{display:inline-flex;align-items:center;gap:4px;height:30px;padding:0 6px;border:0;border-radius:8px;background:none;font:inherit;font-size:12px;color:var(--dsw-alias-label-secondary);cursor:pointer}
.dswb-side-btn:hover,.dswb-side-panel button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12))}
.dswb-side-panel{--side-muted:var(--dsw-alias-label-secondary,GrayText);--side-bg:var(--dsw-alias-bg-layer-2,Canvas);--side-line:color-mix(in srgb,currentColor 14%,transparent);--side-ink:var(--dsw-alias-label-primary,CanvasText);width:min(510px,calc(100vw - 28px));max-height:min(690px,88dvh);margin:auto;padding:0;border:1px solid var(--side-line);border-radius:18px;color:var(--side-ink);background:var(--dsw-alias-bg-layer-1,Canvas);box-shadow:0 20px 80px #0003;font-family:inherit;text-align:left;white-space:normal}
.dswb-side-panel[open]{display:flex;flex-direction:column;font-size:14px;line-height:1.55}
.dswb-side-panel::backdrop{background:rgb(12 18 30/.28)}
.dswb-side-panel :is(header,footer,.dswb-side-model){padding:14px 18px;display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.dswb-side-panel header{padding-bottom:0}.dswb-side-panel strong{font-size:16px;font-weight:600}
.dswb-side-panel button,.dswb-side-panel select{font:inherit;font-size:13px;line-height:1.4;border-radius:9px;padding:7px 10px;cursor:pointer;color:inherit;background:transparent;border:1px solid var(--side-line)}
.dswb-side-panel select{background:var(--side-bg);max-width:100%;min-width:0;flex:1}
.dswb-side-panel [disabled]{opacity:.5;cursor:default}
.dswb-side-panel .dswb-side-close{margin-left:auto;font-size:20px;border:none;line-height:1}
.dswb-side-panel footer{border-top:1px solid var(--side-line);justify-content:space-between}
.dswb-side-panel .dswb-side-primary{background:var(--side-ink);color:var(--side-bg)}
.dswb-side-panel .dswb-side-primary:hover:not(:disabled){background:color-mix(in srgb,var(--side-ink) 85%,var(--side-bg))}
.dswb-side-list{overflow:auto;overscroll-behavior:contain;min-height:60px;padding:0 10px 10px}
.dswb-side-list label{display:flex;align-items:start;padding:10px;border-radius:10px;gap:10px;cursor:pointer;overflow-wrap:anywhere;white-space:pre-wrap}
.dswb-side-list label:hover{background:var(--side-bg)}
.dswb-side-list label:has(input:checked){background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4386e1) 10%,transparent)}
.dswb-side-list input{margin:4px 0;width:16px;height:16px;flex:none}
.dswb-side-list small{display:block;color:var(--side-muted);font-size:12px;margin-bottom:3px}
.dswb-side-panel p{padding:8px 18px;margin:0;color:var(--side-muted);font-size:13px}
.dswb-side-panel [role=alert]{color:var(--dsw-alias-state-error,#c24136)}
.dswb-side-panel :focus-visible,.dswb-side-btn:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#4386e1);outline-offset:2px}
@media(max-width:780px){.dswb-side-btn span{display:none}.dswb-side-panel footer,.dswb-side-panel .dswb-side-model{padding:10px 12px;gap:6px}.dswb-side-panel footer button{flex:auto}}
`

function SideTools({ ctx, sessionId, parentId }) {
  const dialog = useRef(null)
  const [open, setOpen] = useState(false)
  const [items, setItems] = useState([])
  const [before, setBefore] = useState(null)
  const [selected, setSelected] = useState(new Set())
  const [models, setModels] = useState([])
  const [model, setModel] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const sessions = ctx.get('sessions')
  const parent = sessions.list.getSnapshot().byId[parentId]
  const archived = ctx.get('workspaces')?.list?.getSnapshot()?.archivedSessionIds ?? []
  const canQuote = parent && !archived.includes(parentId)
  useEffect(() => {
    if (!open) return
    const ac = new AbortController()
    const signal = ac.signal
    dialog.current.showModal()
    setSelected(new Set())
    setItems([])
    setBefore(null)
    setModel('')
    setError('')
    setNotice('')
    setBusy(true)
    request(sessionId, { action: 'messages' }, signal).then(result => {
      if (signal.aborted) return
      setItems(result.items)
      setBefore(result.before)
    }).catch(e => { if (!signal.aborted) setError(e.message) })
      .finally(() => { if (!signal.aborted) setBusy(false) })
    // Through 0.2.3-alpha.3 the catalog belonged to the Session service.
    const loadCatalog = async () => {
      const models = ctx.get('remote.models')
      if (typeof models?.catalog === 'function') return models.catalog()
      const session = ctx.get('remote.session')
      if (typeof session?.modelCatalog === 'function') return session.modelCatalog()
      throw new Error('当前客户端未提供模型目录')
    }
    loadCatalog().then(result => {
      if (signal.aborted) return
      if (!result.ok) throw result.error
      setModels(result.value.groups.flatMap(group => group.models.map(m => ({
        provider: group.id, model: m.id, label: group.name + ' · ' + m.name,
      }))))
    }).catch(e => { if (!signal.aborted) setNotice('模型列表加载失败，' + e.message) })
    return () => ac.abort()
  }, [open, sessionId])

  const run = async fn => {
    setBusy(true)
    setError('')
    try { await fn() } catch (e) { setError(e.message) } finally { setBusy(false) }
  }
  const quote = () => run(() => {
    const text = items.filter(m => selected.has(m.seq)).map(m => (m.answer ? '回复' : '提问') + '\n' + m.text).join('\n\n')
    if (!text) return
    const ui = ctx.get('uiWorkspace')
    const source = sessions.list.getSnapshot().byId[parentId]
    if (!source || ctx.get('workspaces')?.list?.getSnapshot()?.archivedSessionIds?.includes(parentId)) throw new Error('请先恢复来源会话')
    if (ctx.get('sidebarRight')?.mounted?.getSnapshot() !== parentId) ui.openSession(parentId)
    const binding = sessions.binding(parentId)
    if (!binding || !ctx.get('conversation').input.for(binding.ctx).insertQuote(text)) throw new Error('主对话输入框当前不可编辑，请先打开来源会话')
    const sidebar = ctx.get('sidebarRight')
    if (sidebar?.isFullscreen?.()) sidebar.exitFullscreen()
    dialog.current.close()
  })
  const branch = () => run(async () => {
    const child = await forkInPane(ctx, sessionId)
    dialog.current?.close()
    showChild(ctx, child)
  })
  const fork = () => run(async () => {
    const id = await sessions.fork({ sessionId })
    dialog.current.close()
    ctx.get('uiWorkspace').openSession(id)
  })
  return <>
    <button type="button" className="dswb-side-btn" data-dswb-side={sessionId} title="侧聊工具" aria-label="侧聊工具" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M7 13H3V3h14v5M6 7h6M9 10v7m0 0-3-3m3 3 3-3M15 13h3m-3 3h2"/>
      </svg><span>侧聊</span>
    </button>
    {open && <dialog ref={dialog} aria-label="侧聊工具" className="dswb-side-panel" onClose={() => setOpen(false)}>
      <header><strong>侧聊工具</strong><button className="dswb-side-close" type="button" aria-label="关闭" onClick={() => dialog.current.close()}>×</button></header>
      {models.length > 0 && <div className="dswb-side-model">
        <select aria-label="仅此侧聊使用的模型" value={model} onChange={e => setModel(e.target.value)}>
          <option value="">仅为此侧聊切换模型</option>
          {models.map((m,i) => <option key={i} value={i}>{m.label}</option>)}
        </select>
        <button type="button" disabled={busy || !model} onClick={() => run(async () => {
          const { provider, model: id, label } = models[model]
          await request(sessionId, { action: 'model', provider, model: id })
          setNotice('此侧聊已选用 ' + label)
          setModel('')
        })}>应用</button>
      </div>}
      {notice && <p role="status">{notice}</p>}
      <p>{canQuote ? '引用到「' + (parent.displayTitle || parent.title || '主对话') + '」的草稿' : '来源会话不可用，可以另存为独立会话'}</p>
      <div className="dswb-side-list" aria-busy={busy}>
        {before != null && <button type="button" disabled={busy} onClick={() => run(async () => {
          const result = await request(sessionId, { action: 'messages', before })
          setItems(prev => [...result.items, ...prev])
          setBefore(result.before)
        })}>加载更早的消息</button>}
        {items.map(m => <label key={m.seq}>
          <input type="checkbox" checked={selected.has(m.seq)} disabled={!canQuote} onChange={() => setSelected(prev => {
            const next = new Set(prev)
            if (next.has(m.seq)) next.delete(m.seq)
            else next.add(m.seq)
            return next
          })}/><span><small>{m.answer ? '回复' : '提问'}</small>{m.text}</span>
        </label>)}
        {!items.length && !error && <p role="status">{busy ? '正在读取侧聊…' : '发送消息后，可以在这里选择要引用的内容。'}</p>}
      </div>
      {error && <p role="alert">{error}</p>}
      <footer>
        <button type="button" disabled={busy || !items.length || !canQuote} onClick={branch}>分叉为侧聊</button>
        <button type="button" disabled={busy || !items.length || sessions.list.getSnapshot().byId[sessionId]?.running} title="复制到最近已完成的轮次，保留原侧聊" onClick={fork}>另存为独立会话</button>
        <button type="button" className="dswb-side-primary" disabled={busy || !canQuote || !selected.size} onClick={quote}>引用到主对话{selected.size ? ' (' + selected.size + ')' : ''}</button>
      </footer>
    </dialog>}
  </>
}

async function forkInPane(ctx, sessionId, atSeq) {
  const child = await request(sessionId, { action: 'fork', atSeq })
  const list = ctx.get('sessions').list
  if (!list.getSnapshot().byId[child.id]) {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off()
        reject(new Error('已创建侧聊，但未收到会话列表更新'))
      }, 10000)
      const check = () => {
        if (list.getSnapshot().byId[child.id]) { clearTimeout(timer); off(); resolve() }
      }
      const off = list.subscribe(check)
      check()
    })
  }
  return child
}

function showChild(ctx, child) {
  if (!openSidechat(ctx, child.id, { origin: 'side', parentSession: child.parentSession }, { reuseMounted: true })) {
    throw new Error('无法在来源会话中打开侧聊')
  }
}

// DSH's turn-tail action calls forkSession followed by openSession(child).
// Consume only that freshly created side id. Explicit independent saves use sessions.fork.
export function installSideFork(ctx) {
  const ui = ctx.get('uiWorkspace')
  if (!ui?.forkSession || !ui.openSession || !Object.isExtensible(ui)) return
  const fork = ui.forkSession, open = ui.openSession
  const previousFork = Object.getOwnPropertyDescriptor(ui, 'forkSession')
  const previousOpen = Object.getOwnPropertyDescriptor(ui, 'openSession')
  if ([previousFork, previousOpen].some(descriptor => descriptor && !descriptor.configurable)) return
  const children = new Map()
  const report = error => {
    window.dispatchEvent(new CustomEvent('dswb:side-fork-failed', { detail: error.message || '无法创建侧聊分支' }))
    throw error
  }
  const forkSession = async function (sid, onCreated, options) {
    if (ctx.get('sessions').list.getSnapshot().byId[sid]?.origin !== 'side') return fork.apply(this, arguments)
    const child = await forkInPane(ctx, sid, options?.atSeq).catch(report)
    children.set(child.id, child)
    setTimeout(() => children.delete(child.id), 1000)
    onCreated?.(child.id)
    return child.id
  }
  const openSession = function (target) {
    const child = children.get(target)
    if (!child) return open.apply(this, arguments)
    children.delete(target)
    try { showChild(ctx, child) } catch (error) { report(error) }
  }
  Object.defineProperties(ui, {
    forkSession: { value: forkSession, configurable: true, writable: true },
    openSession: { value: openSession, configurable: true, writable: true },
  })
  return () => {
    for (const [key, value, old] of [['forkSession', forkSession, previousFork], ['openSession', openSession, previousOpen]]) {
      if (ui[key] !== value) continue
      if (old) Object.defineProperty(ui, key, old)
      else delete ui[key]
    }
  }
}

function followVersions(ctx) {
  const sidebar = ctx.get('sidebarRight')
  const parked = new Map()
  const sync = () => {
    const hidden = getHiddenSides()
    for (const tab of sidebar.openTabs?.getSnapshot?.() ?? []) {
      if (!tab.contentId?.startsWith('dsh-resource://sidechat/session/')) continue
      const id = decodeURIComponent(tab.contentId.split('/').at(-1))
      if (!hidden.has(id)) continue
      const active = sidebar.mounted.getSnapshot() === tab.sessionId && activeSidechatId(sidebar) === id
      parked.set(id, { parent: tab.sessionId, active: active || parked.get(id)?.active })
      // Closing an unused official side archives it, including unsent drafts.
      if (getSideUsage().get(id)) sidebar.closeIn(tab.sessionId, tab.tabId)
      else if (active) sidebar.toggleExpanded()
    }
    for (const [id, old] of parked) {
      if (hidden.has(id)) continue
      parked.delete(id)
      if (!old.active || sidebar.mounted.getSnapshot() !== old.parent) continue
      if (ctx.get('sessions').list.getSnapshot().byId[id]) openSidechat(ctx, id, null, { reuseMounted: true })
    }
  }
  sync()
  return subscribeSideUsage(sync)
}

export function applySideTools(ctx) {
  ctx.effect(() => installSideFork(ctx))
  ctx.effect(() => followVersions(ctx))
  ctx.effect(() => {
    const css = document.createElement('style')
    css.textContent = style
    document.head.appendChild(css)
    return () => css.remove()
  })
  ctx.effect(() => ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'dswb-sidechat', order: 69,
    inject: sessionId => ({ sessionId }),
  }, ({ sessionId }) => {
    const row = ctx.get('sessions')?.list?.getSnapshot?.()?.byId[sessionId]
    return row?.origin === 'side' ? <SideTools key={sessionId} ctx={ctx} sessionId={sessionId} parentId={row.parentId} /> : null
  })))
}
