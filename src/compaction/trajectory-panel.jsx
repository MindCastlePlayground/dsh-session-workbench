import React, { useEffect, useRef, useState } from 'react'

const fmt = n => n?.toLocaleString() ?? '—'
const elapsed = ms => ms == null ? null : ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(1) + ' s'
const labels = { assistant: '助手', user: '用户', checkpoint: '摘要', developer: '指令', tool: '工具', context: '环境', goal: '目标' }
const states = { error: '失败', ok: '完成', pending: '未返回' }

function Detail({ row, index, load, pick }) {
  const [value, setValue] = useState(null)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const call = row.calls[index]
  const [limit, setLimit] = useState(16000)
  const box = useRef(null)
  useEffect(() => {
    if (!box.current) return
    const viewport = box.current.closest('.wc-scroll')
    if (box.current.getBoundingClientRect().bottom > viewport.getBoundingClientRect().bottom) {
      box.current.previousElementSibling.scrollIntoView({ block: 'start' })
    }
  }, [value])
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    load({ seq: row.seq, index }, signal).then(data => {
      if (!signal.aborted) setValue(data)
    }).catch(e => { if (!signal.aborted) setError(e.message) })
    return () => controller.abort()
  }, [retry])
  if (error) return <div className="wc-error" role="alert">{error}<button onClick={() => { setError(''); setRetry(n => n + 1) }}>重试</button></div>
  if (!value) return <div className="wc-muted" role="status">正在读取原文…</div>
  return <div className="wt-detail" ref={box}>
    {call ? <>
      <div><b>调用参数</b><small>{call.id} · {elapsed(call.ms) ?? states[call.status]}</small>
        {pick && <button className="wc-link" onClick={pick}>{row.calls.length > 1 ? '选择整组调用' : '选择此步'}</button>}
      </div>
      <pre tabIndex={0}>{value.args}</pre>
      <div><b>工具返回 · {states[call.status]}</b><small>{call.resultSeq != null && '#' + call.resultSeq + ' · '}{fmt(value.text.length)} 字符</small></div>
    </> : <div><b>{labels[row.kind]}消息</b><small>#{row.seq}
      {row.input != null && ' · 输入 ' + fmt(row.input) + ' / 输出 ' + fmt(row.output) + ' Token'}</small></div>}
    <pre tabIndex={0}>{value.text.slice(0, limit) || (call?.status === 'pending' ? '尚未收到工具返回' : '无文本内容')}</pre>
    {value.text.length > limit && <button className="wc-link" onClick={() => setLimit(value.text.length)}>展开全部 {fmt(value.text.length)} 字符</button>}
    {value.original != null && <details><summary>裁剪前的返回 · {fmt(value.original.length)} 字符</summary>
      <pre tabIndex={0}>{value.original}</pre>
    </details>}
  </div>
}

function Entry({ row, index, detail, peak, pick }) {
  const [open, setOpen] = useState(false)
  const call = row.calls[index]
  const kind = call ? 'tool' : row.kind
  const expandable = !!(call || row.preview || row.input != null || row.output != null)
  const size = call ? call.tokens : row.tokens
  const duration = elapsed(call ? call.ms : row.ms)
  return <>
    <button className={'wt-entry wt-' + kind} aria-expanded={expandable ? open : undefined}
      data-result={call?.resultSeq} disabled={!expandable} onClick={() => setOpen(!open)}>
      <span className="wt-badge">{labels[kind]}</span>
      <span className="wt-main">
        {call ? <>
          <b>{call.name}</b>
          {call.status !== 'ok' && <em>{states[call.status]}</em>}
          {call.edited && <small>已改写</small>}{call.pruned && <small>已裁剪</small>}
          <code>{call.args}</code>
          <span className="wt-output">{call.preview || (call.status === 'pending' ? '等待返回' : '无文本返回')}</span>
        </> : <span>{row.preview || (row.calls.length > 1 ? row.calls.length + ' 次并行调用' : '仅工具调用')}</span>}
      </span>
      <small className="wt-time">{duration}</small>
      <span className="wt-price">{fmt(size)}
        {size != null && <span><i style={{ width: Math.max(2, size * 100 / peak) + '%' }} /></span>}
      </span>
      <span className="wt-chevron" aria-hidden="true">{expandable && '›'}</span>
    </button>
    {open && <Detail row={row} index={index} load={detail} pick={pick} />}
  </>
}

function Done({ data, refresh, history, onClose }) {
  const { result, nativeTarget, toolCount } = data
  const saved = (result.before - result.after) / result.before * 100
  return <>
    <div className="wc-scroll wc-trace wc-trace-done" role="status">
      <h3>{result.mode === 'emergency' ? '紧急' : '部分'}压缩已完成</h3>
      <p>已用{result.method === 'model' ? '模型摘要' : '本地摘录'}替换 {result.count} 步轨迹，选区外的消息保持原样。</p>
      {result.method === 'model' && <p className="wc-muted wt-model">{result.provider} / {result.model}
        {result.parts > 1 && ' · 已合并 ' + result.parts + ' 段摘要'}</p>}
      <div className="wc-trace-delta">{fmt(result.before)} → {fmt(result.after)} <small>Token</small></div>
      <p className="wc-muted">选区约减少 {fmt(result.before - result.after)} Token（{saved > 99.9 ? '>99.9' : saved.toFixed(1)}%），当前上下文约 {fmt(data.total)} Token。</p>
      <div className="wt-summary">
        <div><strong>{result.truncated ? '摘要节选' : '写入的摘要'}</strong><button className="wc-link" onClick={history}>查看摘要与原文 ›</button></div>
        <div className="wc-text" tabIndex={0}>{result.preview}</div>
      </div>
      <div className="wt-note">{nativeTarget
        ? <>原生压缩保留最近一步，可替换约 {fmt(nativeTarget.tokens)} Token。
          {nativeTarget.hasSteps ? <>摘要请求还需为压缩指令{toolCount ? '、' + toolCount + ' 个工具定义' : ''}和输出预留空间。</>
            : '这部分已没有助手步骤，可直接继续对话。再次生成的摘要如果更长，DSH 会保留原文。'}</>
        : '保留最近一步后，已无可供原生压缩的历史。可直接继续对话。'}</div>
    </div>
    <footer><button onClick={refresh}>返回轨迹</button><button className="wc-primary" onClick={onClose}>继续对话</button></footer>
  </>
}

function matches(row, query, filter) {
  if (filter === 'tools' && !row.calls.length) return false
  if (filter === 'error' && !row.calls.some(c => c.status === 'error')) return false
  return !query || row.preview.toLowerCase().includes(query) ||
    row.calls.some(c => [c.name, c.id, c.args, c.preview].some(s => s?.toLowerCase().includes(query)))
}

function Overview({ rows, scroll }) {
  const buckets = [
    ['user', '输入', 0], ['assistant', '助手', 0], ['tool', '工具返回', 0],
  ]
  let largest
  for (const row of rows) {
    buckets[row.kind === 'assistant' ? 1 : 0][2] += row.tokens ?? 0
    for (const call of row.calls) {
      buckets[2][2] += call.tokens ?? 0
      if (call.tokens > (largest?.tokens ?? 0)) largest = call
    }
  }
  if (!largest) return null
  function locate() {
    const entry = scroll.current.querySelector('[data-result="' + largest.resultSeq + '"]')
    entry?.scrollIntoView({ block: 'center' })
    entry?.focus({ preventScroll: true })
  }
  return <div className="wt-overview">
    <div className="wt-meter" aria-hidden="true">{buckets.map(([kind, , n]) => n > 0 &&
      <i key={kind} className={'wt-' + kind} style={{ flexGrow: n }} />)}</div>
    <div className="wt-legend">
      {buckets.map(([kind, label, n]) => <span key={kind} className={'wt-' + kind}>{label} {fmt(n)}</span>)}
      <small>Token</small>
      <button className="wc-link" onClick={locate} title={largest.name + ' · ' + fmt(largest.tokens) + ' Token'}>定位最大返回 ↓</button>
    </div>
  </div>
}

function useLocalPlan(range, load) {
  const [plan, setPlan] = useState(null)
  const start = range?.[0]?.start
  const end = range?.at(-1)?.end
  useEffect(() => {
    setPlan(null)
    if (start == null) return
    const controller = new AbortController()
    const { signal } = controller
    load({ start, end }, signal).then(
      result => { if (!signal.aborted) setPlan(result) },
      error => { if (!signal.aborted) setPlan({ start, end, error: error.message }) },
    )
    return () => controller.abort()
  }, [start, end, load])
  return plan?.start === start && plan?.end === end ? plan : null
}

export function TrajectoryPanel({ data, busy, execute, refresh, history, detail, previewRange, acp, onClose }) {
  const { timeline, runs, summaryRoute } = data
  const [scope, setScope] = useState(data.modelTargets?.largest ? 'largest' : 'range')
  const [preview, setPreview] = useState(false)
  const turns = [...new Set(timeline.map(r => r.turn))].sort((a, b) => b - a)
  const [turn, setTurn] = useState(turns.length > 1 ? 'all' : turns[0])
  const [anchor, setAnchor] = useState(null)
  const [range, setRange] = useState([])
  const [auto, setAuto] = useState(false)
  const [method, setMethod] = useState('model')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('all')
  const [notice, setNotice] = useState('')
  const scroll = useRef(null)
  const local = method === 'local'
  const localTargets = { largest: data.largest, range: data.emergency }
  const targets = local ? localTargets : data.modelTargets
  const emergency = targets?.[scope]
  const partial = useLocalPlan(!acp && !data.result && !auto && local ? range : null, previewRange)
  const plan = auto ? emergency : partial
  useEffect(() => {
    if (auto) scroll.current?.querySelector('.is-selected')?.scrollIntoView({ block: 'nearest' })
  }, [auto, scope, method])
  if (data.result) return <Done data={data} refresh={refresh} history={history} onClose={onClose} />
  if (!timeline.length) return <div className="wc-scroll wc-empty">暂无可查看的轨迹
    <div><button className="wc-link" onClick={refresh}>刷新</button></div>
  </div>
  const rows = turn === 'all' ? timeline : timeline.filter(row => row.turn === turn)
  const calls = rows.flatMap(row => row.calls)
  const errors = calls.filter(c => c.status === 'error').length
  const peak = Math.max(1, ...rows.map(r => r.tokens ?? 0), ...calls.map(c => c.tokens ?? 0))
  const steps = rows.filter(row => row.kind === 'assistant')
  const search = query.trim().toLowerCase()
  const shown = rows.filter(row => matches(row, search, filter))
  const selected = new Set(range.map(step => step.start))
  const selection = rows.filter(row => selected.has(row.seq))
  const first = selection[0]
  const last = selection.at(-1)
  const stepNumber = row => row.step ?? runs[row.run]?.steps.findIndex(step => step.start === row.seq) + 1
  const span = first && `第 ${first.turn} 轮 · 第 ${stepNumber(first)}${first === last ? '' : '–' + stepNumber(last)} 步`
  const tokens = range.reduce((n, step) => n + step.tokens, 0)
  function reset() {
    setAuto(false)
    setPreview(false)
    setRange([])
    setAnchor(null)
    setNotice('')
  }
  function choose(row) {
    const run = runs[row.run]
    const i = run.steps.findIndex(step => step.start === row.seq)
    setNotice('')
    setAuto(false)
    setPreview(false)
    if (!anchor || anchor.run !== row.run) {
      if (anchor) setNotice('已从此步重新选择。选区限同一轮，不能跨越提问、指令或摘要。')
      setAnchor({ run: row.run, i })
      setRange([run.steps[i]])
    } else {
      setRange(anchor.i === i ? [] : run.steps.slice(Math.min(i, anchor.i), Math.max(i, anchor.i) + 1))
      setAnchor(null)
    }
    if (query || filter !== 'all') { setQuery(''); setFilter('all') }
  }
  function changeMethod(next) {
    const available = next === 'local' ? localTargets : data.modelTargets
    const nextScope = available?.largest && (!auto || scope === 'largest') ? 'largest' : 'range'
    setMethod(next)
    setPreview(false)
    setScope(nextScope)
    if (!auto) return
    const plan = available?.[nextScope]
    if (!plan) {
      reset()
      setNotice('当前方式没有可自动压缩的步骤，可手动选取。')
      return
    }
    recommend(nextScope, plan)
    if (plan.start !== emergency.start || plan.end !== emergency.end) setNotice('已按新方式重新选取范围，请核对高亮步骤。')
  }
  function recommend(next, plan = targets[next]) {
    const run = runs.find(r => r.steps.some(s => s.start === plan.start))
    setPreview(false)
    setScope(next)
    setTurn(run.turn)
    setQuery('')
    setFilter('all')
    setRange(run.steps.slice(run.steps.findIndex(s => s.start === plan.start), run.steps.findIndex(s => s.end === plan.end) + 1))
    setAuto(true)
    setAnchor(null)
    setNotice('')
  }
  return <>
    <div className="wt-controls">
      <select aria-label="选择轮次" disabled={busy} value={turn} onChange={e => {
        setTurn(e.target.value === 'all' ? 'all' : Number(e.target.value))
        reset(); setQuery(''); setFilter('all'); scroll.current.scrollTop = 0
      }}>
        {turns.length > 1 && <option value="all">全部轮次</option>}
        {turns.map(t => <option value={t} key={t}>第 {t} 轮</option>)}
      </select>
      <div className="wt-tabs">{[['all','全部'],['tools','工具'],['error','失败']].map(([id, label]) =>
        <button key={id} aria-pressed={filter === id} disabled={busy} onClick={() => { setFilter(id); reset() }}>{label}</button>)}</div>
      <input type="search" aria-label="搜索轨迹" placeholder="搜索工具、参数或消息预览" value={query} disabled={busy}
        onChange={e => { setQuery(e.target.value); reset() }} />
      <button className="wc-link" disabled={busy} onClick={refresh}>刷新</button>
    </div>
    <div className="wt-stats">
      <span>{turn === 'all' ? turns.length + ' 轮' : '本轮'} <b>{steps.length}</b> 步</span><span>工具 <b>{calls.length}</b> 次</span>
      <span className={errors ? 'wt-failed' : ''}>失败 <b>{errors}</b> 次</span>
      <span>上下文约 <b>{fmt(data.total)}</b> Token</span>
    </div>
    <Overview rows={shown} scroll={scroll} />
    {!acp && data.issue && <div className="wt-note">上次压缩 · {data.issue}</div>}
    <div className="wc-scroll wc-trace" ref={scroll} aria-busy={busy}>
      {!shown.length && <div className="wc-empty">没有符合条件的轨迹
        <div><button className="wc-link" onClick={() => { setQuery(''); setFilter('all') }}>显示全部</button></div>
      </div>}
      {shown.map((row, i) => {
        const active = selected.has(row.seq)
        const number = stepNumber(row)
        return <React.Fragment key={row.seq}>
          {turn === 'all' && shown[i - 1]?.turn !== row.turn && <div className="wt-turn">第 {row.turn} 轮</div>}
          <section className={'wt-group' + (active ? ' is-selected' : '')}>
            {row.selectable && !acp ? <button className="wt-pick" aria-pressed={active} disabled={busy}
              title={'选择第 ' + number + ' 步及配套工具结果'} aria-label={'选择第 ' + row.turn + ' 轮第 ' + number + ' 步'} onClick={() => choose(row)}>
              {active ? '✓' : number}</button> : <small className="wt-lock">{row.tokens == null ? '历史' : row.kind === 'assistant' || row.kind === 'tool' ? '只读' : '·'}</small>}
            <div>
              {row.kind !== 'tool' && <Entry row={row} detail={detail} peak={peak} />}
              {row.calls.map((call, index) => <Entry key={index} row={row} index={index} detail={detail} peak={peak}
                pick={!acp && !busy && row.selectable && !active ? () => choose(row) : null} />)}
            </div>
          </section>
        </React.Fragment>
      })}
    </div>
    {acp ? <div className="wt-note">这里显示 DSH 记录的轨迹。请在输入栏点击「ACP 压缩」，由 AAA 压缩后端会话。</div> : <>
    <div className="wt-actions">
      <div className="wt-tabs">
        <button aria-pressed={!auto} disabled={busy} onClick={() => auto && reset()}>部分压缩</button>
        <button aria-pressed={auto} disabled={busy || !emergency} title={emergency ? '自动选择可缩减的步骤' : '暂无能缩小上下文的完整步骤'} onClick={() => recommend(scope)}>紧急压缩</button>
      </div>
      {auto && targets.largest && <select aria-label="紧急压缩范围" value={scope} disabled={busy} onChange={e => recommend(e.target.value)}>
          <option value="largest">最大一步</option><option value="range">连续整段</option>
      </select>}
      <select aria-label="摘要方式" value={method} disabled={busy} onChange={e => changeMethod(e.target.value)}>
        <option value="model">模型摘要</option><option value="local">本地摘录</option>
      </select>
      <small aria-live="polite">{data.busy ? '当前任务尚未结束，停止后请刷新。'
        : !rows.some(r => r.selectable) ? '暂无可压缩的完整步骤。'
        : !local && summaryRoute === null ? '当前会话没有可用的摘要模型。请选好模型后刷新，或切换到本地摘录。'
        : notice || (!range.length ? '点步号选一步，再点另一端选连续多步。点工具行查看参数与结果。'
        : local ? '在本机摘录选区，不调用模型。可先预览摘录。'
        : <>仅将选中步骤的回复、工具参数和结果发给 {summaryRoute ? <b>{summaryRoute.provider} / {summaryRoute.model}</b> : '摘要模型'}。超出窗口时会分段请求。</>)}</small>
      {!!range.length && local && <div className="wt-plan" aria-live="polite">
        {plan?.error ? <span role="alert">{plan.error}</span>
          : !plan ? '正在估算摘录大小…'
          : <>
            <span>{fmt(plan.before)} → {fmt(plan.after)} Token · {plan.after < plan.before
              ? <strong>预计减少 {fmt(plan.before - plan.after)}</strong>
              : '无法缩小，请扩大选区'}</span>
            <button className="wc-link wt-preview-toggle" aria-expanded={preview} onClick={() => setPreview(!preview)}>
              {preview ? '收起摘录' : '预览本地摘录'}
            </button>
            {preview && <div tabIndex={0} className="wc-text wt-preview">{plan.preview}</div>}
          </>}
      </div>}
    </div>
    <footer className="wc-trace-footer">
      <span aria-live="polite">{range.length ? span + (local ? '' : ' · 约 ' + fmt(tokens) + ' Token') : '未选择步骤'}</span>
      {!!range.length && <button className="wc-link" disabled={busy} onClick={reset}>清空</button>}
      <button className="wc-primary" disabled={busy || data.busy || !range.length || (local ? !plan || !!plan.error || plan.after >= plan.before : summaryRoute === null)}
        onClick={() => auto ? execute('emergency', { scope, method }) : execute('partial', { start: range[0].start, end: range.at(-1).end, method })}>
        {busy ? local ? '正在压缩…' : '正在生成摘要…' : auto ? '执行紧急压缩' : '压缩选中部分'}
      </button>
    </footer>
    </>}
  </>
}

export const trajectoryStyles = `
.dswb-context.wc-wide{width:min(940px,calc(100vw - 28px));font-variant-numeric:tabular-nums}
.dswb-context.wc-wide .wc-panel{height:min(820px,90dvh)}
.wc-wide :is(.wt-controls,.wt-stats,.wt-actions,.wt-tabs){display:flex;align-items:center;gap:10px}
.wc-wide .wt-controls{padding:14px 22px 8px}
.wc-wide :is(select,input[type=search]){border:1px solid var(--wc-line);border-radius:8px;background:var(--dsw-alias-bg-layer-1,Canvas);color:inherit;font:inherit;font-size:13px;padding:6px 10px;line-height:18px}
.wc-wide select{cursor:pointer;font-weight:500}
.wc-wide .wt-controls input[type=search]{margin:0 0 0 auto;width:min(280px,40%);min-width:0;padding:6px 10px}
.wc-wide .wt-tabs{flex:none;gap:1px;padding:3px;border-radius:10px;background:var(--wc-fill)}
.wc-wide .wt-stats{padding:4px 22px 8px;gap:18px;font-size:12px;color:var(--wc-muted)}
.wc-wide .wt-overview{padding:0 22px 6px;border-bottom:1px solid var(--wc-line)}
.wt-meter,.wt-legend{display:flex;align-items:center;gap:2px}
.wt-meter i{height:6px;min-width:3px;border-radius:2px;background:var(--role)}
.wt-legend{gap:16px;font-size:12px;color:var(--wc-muted);margin-top:2px}
.wt-legend span:before{content:"";display:inline-block;width:7px;height:7px;background:var(--role);margin-right:6px;border-radius:2px}
.wc-wide .wt-legend button{margin-left:auto;padding:0 2px}
.wc-wide .wt-stats b{font-weight:600;font-size:14px;color:var(--dsw-alias-label-primary,CanvasText)}
.wc-wide .wt-stats span:last-child{margin-left:auto}
.wc-wide .wt-failed,.wc-wide .wt-failed b,.wt-main em{color:var(--dsw-alias-state-error,#c93838);font-style:normal}
.wc-wide .wt-note{font-size:13px;line-height:1.65;background:var(--wc-fill);padding:10px 14px;border-radius:10px;text-align:left;margin:8px 20px}
.wc-wide .wc-scroll.wc-trace{padding:0 14px 12px;scroll-padding-block:12px}
.wc-wide .wt-turn{font-size:12px;font-weight:600;padding:8px 12px 4px;color:var(--wc-muted)}
.wc-wide .wt-group{display:grid;grid-template-columns:46px minmax(0,1fr);align-items:start;padding:5px 4px;border-bottom:1px solid var(--wc-line)}
.wc-wide .wt-group.is-selected{background:color-mix(in srgb,var(--wc-accent) 7%,transparent);box-shadow:inset 3px 0 var(--wc-accent)}
.wc-wide .wt-group .wt-pick,.wt-group .wt-lock{margin:4px auto 0;display:grid;place-items:center;min-width:26px;height:26px;font-size:11px}
.wc-wide .wt-group .wt-pick{padding:0 4px;border:1px solid var(--wc-line);border-radius:8px}
.wc-wide .wt-group .wt-pick[aria-pressed=true]{background:var(--wc-accent);color:var(--dsw-alias-label-primary-foreground,#fff)}
.wc-wide .wt-group .wt-entry{display:flex;align-items:center;width:100%;min-height:34px;height:auto;text-align:left;gap:10px;padding:6px;font-size:13px;line-height:20px;font-weight:400}
.wc-wide .wt-group .wt-entry:disabled{cursor:default;opacity:1}
.wt-assistant{--role:#9571c0}.wt-user,.wt-goal{--role:#5683ee}.wt-tool{--role:#dd8720}.wt-checkpoint,.wt-developer,.wt-context{--role:#209087}
.wt-entry .wt-badge{flex:none;font-size:11px;font-weight:600;line-height:19px;padding:0 6px;color:color-mix(in srgb,var(--role) 72%,currentColor);background:color-mix(in srgb,var(--role) 12%,transparent);border-radius:4px}
.wt-entry .wt-main{flex:1;display:flex;align-items:baseline;gap:8px;min-width:0}
.wt-main :is(b,code,span){display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wt-main b,.wt-main code,.wt-detail pre{font:12px/1.6 ui-monospace,Consolas,monospace}
.wt-main b{font-weight:600;flex-shrink:0;max-width:38%}
.wt-main code{color:var(--wc-muted);max-width:39%;min-width:28px}
.wt-main em,.wt-main small{flex:none;font-size:11px}
.wt-main .wt-output{flex:1;min-width:0}
.wt-main .wt-output:before{content:"→";color:var(--wc-muted);margin-right:8px}
.wt-entry .wt-time{width:62px;text-align:right;font-size:11px}
.wt-entry .wt-price{width:66px;text-align:right;font-size:12px;line-height:16px}
.wt-price>span{display:block;border-radius:3px;background:var(--wc-line);margin-top:3px}
.wt-price i{display:block;height:3px;border-radius:3px;background:var(--role)}
.wt-entry .wt-chevron{width:12px;font-size:17px;color:var(--wc-muted);text-align:center}
.wt-entry[aria-expanded=true] .wt-chevron{transform:rotate(90deg)}
.wc-wide .wt-detail{background:var(--wc-fill);border-radius:9px;padding:12px 14px;margin:4px 6px 10px;user-select:text}
.wt-detail div{display:flex;gap:6px 12px;align-items:center;flex-wrap:wrap;font-size:12px;overflow-wrap:anywhere}
.wt-detail pre{max-height:24dvh;white-space:pre-wrap;overflow:auto;overscroll-behavior:contain;overflow-wrap:anywhere;margin:6px 0 12px;user-select:text}
.wt-detail pre:last-child{margin-bottom:0}
.wc-wide .wt-actions{border-top:1px solid var(--wc-line);padding:12px 20px;flex-wrap:wrap;gap:6px 12px}
.wc-wide .wt-actions>small{flex:1 1 270px;line-height:1.5;overflow-wrap:anywhere}
.wc-wide .wt-plan{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;flex:1 0 100%;gap:2px 8px;font-size:12px}
.wc-wide .wt-plan strong{color:var(--wc-accent);font-weight:600}
.wc-wide .wt-plan [role=alert]{color:var(--dsw-alias-state-error,#c93838)}
.wc-wide .wt-actions .wt-preview-toggle{padding:0 3px}
.wc-wide .wt-actions .wt-preview{flex:1 0 100%;max-height:18dvh;overflow:auto;overscroll-behavior:contain;padding:8px;background:var(--wc-fill);border-radius:6px;font-size:12px}
.wc-wide .wc-trace-footer{font-size:13px}
.wc-wide .wc-trace-done{padding-top:22px;text-align:center}
.wc-wide .wt-model{overflow-wrap:anywhere;font-size:13px}
.wc-wide .wt-summary{margin:20px 20px 14px;text-align:left;font-size:13px}
.wc-wide .wt-summary>div:first-child{display:flex;align-items:center;justify-content:space-between}
.wc-wide .wt-summary .wc-text{padding:12px;border-radius:9px;border:1px solid var(--wc-line);line-height:1.8}
.wc-wide :is(.wt-summary .wc-text,.wt-preview){white-space:pre-wrap;overflow-wrap:anywhere;user-select:text}
.wc-wide .wc-trace-delta{font-size:26px;color:var(--wc-accent);font-weight:600}
.wc-wide :focus-visible{outline:2px solid var(--wc-accent);outline-offset:-2px}
@media(max-width:700px){
.dswb-context.wc-wide{width:calc(100vw - 12px);border-radius:12px}
.dswb-context.wc-wide .wc-panel{height:95dvh}
.wc-wide .wt-controls{padding:8px 12px;flex-wrap:wrap;gap:6px}
.wc-wide :is(select,input[type=search]){padding:5px 7px;font-size:12px}
.wc-wide .wt-controls input[type=search]{order:4;width:100%}
.wc-wide .wt-overview{padding:0 12px 2px}
.wc-wide .wt-legend,.wc-wide .wt-legend button{gap:9px;font-size:10px}
.wt-legend span:before{margin-right:3px;width:5px;height:5px}
.wt-legend small{display:none}
.wc-wide .wt-controls .wc-link{margin-left:auto;padding-inline:4px}
.wc-wide .wt-stats{padding:0 12px 7px;gap:4px 10px;font-size:11px;flex-wrap:wrap}
.wc-wide .wt-stats b{font-size:12px}
.wc-wide .wc-scroll.wc-trace{padding-inline:5px}
.wc-wide .wt-group{grid-template-columns:32px minmax(0,1fr);padding-inline:1px}
.wc-wide .wt-group .wt-entry{gap:6px;padding-inline:4px}
.wt-entry .wt-main{display:block;font-size:12px}
.wt-entry .wt-main b{display:inline-block;max-width:78%;vertical-align:bottom;margin-right:6px}
.wt-entry .wt-main code{max-width:100%;font-size:11px}
.wt-entry .wt-time{display:none}
.wt-entry .wt-price{width:45px;font-size:11px}
.wt-entry .wt-chevron{width:7px}
.wc-wide .wt-actions{padding:8px 12px;gap:5px 8px}
.wc-wide .wt-actions>small{font-size:11px}
.wc-wide .wt-summary{margin:10px 4px}
.wc-wide .wt-note{margin:5px 12px;padding:6px 10px;font-size:12px}
.wc-wide .wc-trace-footer{font-size:12px;gap:5px;padding:9px 10px}
.wc-wide .wc-trace-footer button{font-size:12px;padding:0 9px}
.wc-wide .wt-detail{margin-inline:0;padding:9px}
}
`
