import React, { useState } from 'react'

const fmt = n => n.toLocaleString()

export function TrajectoryPanel({ mode, data, busy, execute, refresh, history }) {
  const { runs, emergency, result } = data
  const auto = mode === 'emergency'
  const [index, setIndex] = useState(runs.length - 1)
  const [anchor, setAnchor] = useState(null)
  const [end, setEnd] = useState(null)
  const [method, setMethod] = useState('local')
  const run = auto ? runs.find(r => r.steps.some(step => step.start === emergency?.start)) : runs[index]
  const steps = run?.steps || []
  const startIndex = auto ? steps.findIndex(step => step.start === emergency?.start)
    : anchor === null ? -1 : Math.min(anchor, end ?? anchor)
  const endIndex = auto ? steps.findIndex(step => step.end === emergency?.end)
    : Math.max(anchor, end ?? anchor)
  const selected = startIndex < 0 ? [] : steps.slice(startIndex, endIndex + 1)
  const tokens = selected.reduce((n, step) => n + step.tokens, 0)
  const peak = Math.max(1, ...steps.map(step => step.tokens))
  function choose(i) {
    if (anchor === null || end !== null) {
      setAnchor(i)
      setEnd(null)
    } else if (anchor === i) setAnchor(null)
    else setEnd(i)
  }
  if (result) return <>
    <div className="wc-scroll wc-trace wc-trace-done" role="status">
      <h3>{auto ? '紧急' : '部分'}压缩已完成</h3>
      <p>已将 {result.count} 步轨迹替换为摘要，其他消息保持原样。</p>
      <div className="wc-trace-delta">{fmt(result.before)} → {fmt(result.after)} <small>Token</small></div>
      <p className="wc-muted">所选区间预计减少 {fmt(result.before - result.after)} Token，当前上下文约 {fmt(data.total)} Token。</p>
      <div className="wc-text">{result.preview}</div>
      <button className="wc-link" onClick={history}>查看摘要与原文 ›</button>
    </div>
    <footer><button className="wc-primary" onClick={refresh}>继续选择</button></footer>
  </>
  if (!run) return <div className="wc-scroll wc-trace">
    <div className="wc-empty">{data.busy ? '当前任务尚未结束' : auto ? '没有可进一步缩小的完整轨迹' : '当前上下文中暂无完整调用或助手回复'}
      <div><button className="wc-link" onClick={refresh}>刷新</button></div>
    </div>
  </div>
  return <>
    <div className="wc-scroll wc-trace" aria-busy={busy}>
      <div className="wc-trace-heading">
        {auto ? <strong>第 {run.turn} 轮 · 建议压缩 {selected.length} 步</strong> :
          <select aria-label="选择轨迹" disabled={busy} value={index} onChange={e => {
            setIndex(Number(e.target.value)); setAnchor(null); setEnd(null)
          }}>
            {runs.map((r, i) => <option value={i} key={r.steps[0].start}>
              第 {r.turn} 轮 · {r.steps.length} 步 · #{r.steps[0].start}–{r.steps.at(-1).end}
            </option>).reverse()}
          </select>}
        <small>上下文约 {fmt(data.total)} Token</small>
      </div>
      <p className="wc-muted">{auto
        ? '本地摘录调用参数和结果的首尾，优先保留最后一步。原文可在压缩历史中查看。'
        : '点一步单独压缩，再点另一步选中连续区间。每步包括本次回复和配套的工具结果。'}</p>
      {auto ? <details className="wc-trace-preview">
        <summary>预览本地摘录 <strong>预计减少 {fmt(emergency.before - emergency.after)} Token</strong></summary>
        <div className="wc-text">{emergency.preview}</div>
      </details> : <div className="wc-trace-method">
        <button disabled={busy} aria-pressed={method === 'local'} onClick={() => setMethod('local')}>本地摘录</button>
        <button disabled={busy} aria-pressed={method === 'model'} onClick={() => setMethod('model')}>模型摘要</button>
        <small>{method === 'local' ? '保留首尾片段，不调用模型' : '仅发送所选轨迹的文字和调用参数'}</small>
      </div>}
      <div className="wc-trace-list">
        {steps.map((step, i) => {
          const active = i >= startIndex && i <= endIndex && startIndex >= 0
          const Row = auto ? 'div' : 'button'
          return <Row key={step.start} className={'wc-trace-row' + (active ? ' is-selected' : '')}
            {...(!auto && { disabled: busy, 'aria-pressed': active, onClick: () => choose(i) })}>
            <span className="wc-trace-point">{i + 1}</span>
            <span className="wc-trace-info">
              <strong>{step.name}</strong><span className="wc-preview">{step.preview}</span>
            </span>
            <span className="wc-trace-size">{fmt(step.tokens)}<small> Token</small>
              <span><i style={{ width: Math.max(2, step.tokens * 100 / peak) + '%' }} /></span>
            </span>
          </Row>
        })}
      </div>
    </div>
    <footer className="wc-trace-footer">
      {data.busy ? <button onClick={refresh}>任务结束后刷新</button> : <span aria-live="polite">
        {selected.length ? `已选 ${selected.length} 步 · 约 ${fmt(tokens)} Token` : '请选择压缩范围'}
      </span>}
      <button className="wc-primary" disabled={busy || data.busy || !selected.length}
        onClick={() => execute(auto ? {} : { start: selected[0].start, end: selected.at(-1).end, method })}>
        {busy ? '正在压缩…' : auto ? '紧急压缩' : '压缩选中部分'}
      </button>
    </footer>
  </>
}

export const trajectoryStyles = `
.dswb-context .wc-trace{font-variant-numeric:tabular-nums}
.dswb-context .wc-trace-heading,.dswb-context .wc-trace-method{display:flex;align-items:center;flex-wrap:wrap;gap:6px}
.dswb-context .wc-trace-heading{padding-top:9px;justify-content:space-between}
.dswb-context .wc-trace select{max-width:100%;padding:6px 9px;color:inherit;font:inherit;font-weight:600;background:var(--dsw-alias-bg-layer-1,Canvas);border:1px solid var(--wc-line);border-radius:8px}
.dswb-context .wc-trace-method,.dswb-context .wc-trace-preview{padding:6px;background:var(--wc-fill);border-radius:10px}
.dswb-context .wc-trace-preview{padding:10px 12px;font-size:13px}
.dswb-context .wc-trace-preview strong{float:right;color:var(--wc-accent);font-weight:500}
.dswb-context .wc-trace-list{margin:14px 0}
.dswb-context .wc-trace .wc-trace-row{position:relative;display:flex;align-items:center;gap:12px;width:100%;min-height:62px;height:auto;padding:9px 12px;text-align:left;font-size:13px;line-height:1.5;color:inherit;border-radius:0}
.dswb-context .wc-trace .wc-trace-row.is-selected{background:color-mix(in srgb,var(--wc-accent) 9%,transparent)}
.dswb-context .wc-trace-row.is-selected:is(:first-child,.wc-trace-row:not(.is-selected)+*){border-radius:10px 10px 0 0}
.dswb-context .wc-trace-row.is-selected:not(:has(+.is-selected)){border-end-start-radius:10px;border-end-end-radius:10px}
.dswb-context .wc-trace-point{display:grid;place-items:center;flex:none;width:24px;height:24px;border:1px solid var(--wc-line);border-radius:50%;font-size:12px;color:var(--wc-muted)}
.dswb-context .is-selected>.wc-trace-point{background:var(--wc-accent);color:var(--dsw-alias-label-primary-foreground,#fff);border-color:transparent}
.dswb-context .is-selected+.is-selected>.wc-trace-point:before{content:"";position:absolute;top:calc(-50% + 12px);height:calc(100% - 24px);width:2px;background:var(--wc-accent)}
.dswb-context .wc-trace-info{flex:1;min-width:0}
.dswb-context .wc-trace-info strong{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}
.dswb-context .wc-trace-info .wc-preview{color:var(--wc-muted);font-size:12px;font-weight:400}
.dswb-context .wc-trace-size{min-width:90px;text-align:right;font-size:12px}
.dswb-context .wc-trace-size>span{display:block;margin-top:6px;background:var(--wc-line);border-radius:4px}
.dswb-context .wc-trace-size i{display:block;height:4px;border-radius:4px;background:var(--wc-muted)}
.dswb-context .is-selected .wc-trace-size i{background:var(--wc-accent)}
.dswb-context .wc-trace-footer{font-size:13px;font-variant-numeric:tabular-nums}
.dswb-context .wc-trace-done{text-align:center}
.dswb-context .wc-trace-done .wc-text{text-align:left;margin:18px 0;font-size:13px}
.dswb-context .wc-trace-delta{font-size:26px;color:var(--wc-accent);font-weight:600}
.dswb-context .wc-trace :focus-visible{outline:2px solid var(--wc-accent);outline-offset:-2px}
@media(max-width:540px){.dswb-context .wc-trace .wc-trace-row{gap:8px;padding:9px 7px}.dswb-context .wc-trace-size{min-width:54px}.dswb-context .wc-trace-size small{display:none}.dswb-context .wc-trace-method small{width:100%;padding-left:6px}.dswb-context .wc-trace-footer{font-size:12px}.dswb-context .wc-trace-preview strong{float:none;display:block}}
`
