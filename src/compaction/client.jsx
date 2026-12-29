import React, { useRef, useState, useEffect, useLayoutEffect } from 'react'
import { createPortal } from 'react-dom'
import { readingModes, readingStyles, useMessageFolding, useReadingTools } from './reading.js'
import { ContextPanel, contextStyles, request as contextRequest } from './context-panel.jsx'
import { inputSlot, runCompaction } from './aaa.js'
import { transcriptStyles, useTranscriptLayout } from '../sidechat/transcript.js'

export const COMPACTION_BETA_EVENT = 'dswb-compaction-beta-changed'

const choices = [
  ['native', '原生压缩', '使用 DSH 默认策略，适合常规会话'],
  ['focus', '精简摘要', '保留要求、进度和下一步，适合短窗口编码'],
  ['anchored', '指令保留', '逐句保留原话，适合反复改范围或有禁止项的任务'],
  ['extract', '本地抽取', '不调用摘要模型，适合指令少、日志多的任务'],
]
const styles = `
.dswb-cp,.dswb-cp-panel{--cp-accent:var(--dsw-alias-state-business-primary,#506bda);--cp-muted:var(--dsw-alias-label-secondary,#828896);--cp-hover:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));--cp-active:var(--dsw-alias-interactive-bg-active,var(--cp-hover))}
.dswb-cp{display:inline-flex;align-items:center;flex:none;gap:1px;border-radius:var(--dsw-radius-sm,8px);color:var(--cp-muted)}
div:has(> .dswb-cp,> [data-slot-item] > .dswb-cp) span:has(> button[data-aaa-compact-mode]){display:none!important}
.dswb-cp-feedback{position:fixed;z-index:2147483599;left:50%;top:max(16px,env(safe-area-inset-top));transform:translateX(-50%);pointer-events:none;width:max-content;max-width:calc(100vw - 52px);padding:10px 15px;border-radius:12px;background:var(--dsw-alias-bg-layer-2,Canvas);color:var(--dsw-alias-label-primary,CanvasText);box-shadow:var(--dsw-elevation-panel,0 4px 20px #0002);font-size:13px;line-height:1.5;overflow-wrap:anywhere}
.dswb-cp-feedback-err{color:var(--dsw-alias-state-error,#cf5454)}
.dswb-cp-beta-tag{display:inline-flex;align-items:center;padding:0 5px;margin-right:5px;border-radius:999px;font-size:10.5px;font-weight:600;line-height:16px;color:var(--cp-accent);background:color-mix(in srgb,var(--cp-accent) 14%,transparent);vertical-align:1px}
.dswb-cp button,.dswb-cp-panel button{appearance:none;box-sizing:border-box;border:0;color:inherit;background:transparent;font:inherit;cursor:pointer;border-radius:var(--dsw-radius-sm,8px);transition:background-color .14s ease,color .14s ease}
.dswb-cp button{display:inline-flex;align-items:center;justify-content:center;gap:4px;height:28px;padding:0 8px;font-size:12px;font-weight:500;line-height:18px;white-space:nowrap}
.dswb-cp .dswb-cp-trigger{width:24px;padding:0}
@media (hover:hover){.dswb-cp button:hover:not(:disabled),.dswb-cp-panel button:hover:not(:disabled){background:var(--cp-hover);color:var(--dsw-alias-label-primary)}}
.dswb-cp button:active:not(:disabled),.dswb-cp button[aria-expanded=true],.dswb-cp-panel button:active:not(:disabled){background:var(--cp-active);color:var(--dsw-alias-label-primary)}
.dswb-cp button:focus-visible,.dswb-cp-panel button:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--cp-accent));outline-offset:1px}
.dswb-cp-panel button:focus-visible{outline-offset:-2px}
.dswb-cp button:disabled,.dswb-cp-panel button:disabled{opacity:.4;cursor:not-allowed}
.dswb-cp-panel{position:fixed;z-index:2147483600;box-sizing:border-box;width:min(316px,calc(100vw - 20px));max-height:calc(100dvh - 20px);overflow:auto;overscroll-behavior:contain;border:0;border-radius:var(--dsw-radius-lg,12px);padding:6px;background:var(--dsw-menu-surface-fill,var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1,Canvas)));backdrop-filter:var(--dsw-menu-backdrop-filter,blur(20px) saturate(140%));color:var(--dsw-alias-label-primary,CanvasText);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent,var(--dsw-elevation-panel,0 8px 24px #0002));font-size:13px;line-height:1.45}
.dswb-cp-panel button{display:flex;align-items:center;text-align:left;justify-content:space-between;padding:8px 10px;gap:8px;width:100%}
.dswb-cp-panel button[aria-checked=true]{color:var(--cp-accent);background:color-mix(in srgb,var(--cp-accent) 10%,transparent)}
.dswb-cp-panel small{display:block;color:var(--cp-muted);font-size:11.5px;margin-top:2px;font-weight:400}
.dswb-cp-note{margin:5px 10px 8px;color:var(--cp-muted);font-size:12px}
.dswb-cp-panel hr{border:0;border-top:1px solid var(--dsw-alias-border-l2,#8883);margin:5px}
.dswb-cp-panel [role=alert]{color:var(--dsw-alias-state-error,#cf5454);padding:8px;overflow-wrap:anywhere}
.dswb-cp-toggle{width:28px;height:16px;flex:none;border-radius:20px;background:var(--dsw-alias-bg-layer-3,#969ba5);position:relative;transition:background-color .14s ease}
.dswb-cp-toggle:after{content:"";position:absolute;width:12px;height:12px;background:white;left:2px;top:2px;border-radius:50%;transition:left .14s ease}
.dswb-cp-panel [aria-checked=true] .dswb-cp-toggle{background:var(--cp-accent)}
.dswb-cp-panel [aria-checked=true] .dswb-cp-toggle:after{left:14px}
@media(max-width:800px){.dswb-cp .dswb-cp-label{display:none}.dswb-cp button{height:32px;min-width:28px;padding:0 6px}.dswb-cp .dswb-cp-trigger{width:28px;padding:0}.dswb-cp [data-acp]::after{content:"ACP";font-size:10px}}
@media (prefers-reduced-motion:reduce){.dswb-cp button,.dswb-cp-panel button,.dswb-cp-toggle,.dswb-cp-toggle:after{transition:none}}
`

async function betaSettings(signal) {
  const res = await fetch('/dswb-compaction/beta', { signal })
  const data = await res.json().catch(() => null)
  if (!res.ok || !data) return false
  return Boolean(data.enabled)
}

async function settings(id, choice, signal) {
  const res = await fetch('/dswb-compaction?sessionId=' + encodeURIComponent(id), {
    signal,
    ...(choice
      ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(choice) }
      : {}),
  })
  const data = await res.json().catch(() => {
    throw new Error('压缩服务未就绪，请重新读取')
  })
  if (!res.ok) throw Object.assign(new Error(data.error || '无法读取压缩设置'), { status: res.status })
  return data
}

// Reuse AAA's status updates without polling the backend a second time.
function useAaaStatus(root) {
  const [status, setStatus] = useState(null)
  useLayoutEffect(() => {
    // DSH 0.3 wraps each plugin in its own slot item.
    const parent = root.current.parentElement
    const toolbar = parent.hasAttribute('data-slot-item') ? parent.parentElement : parent
    function sync() {
      const button = toolbar.querySelector('button[data-aaa-compact-mode]')
      const next = button && { mode: button.dataset.aaaCompactMode, title: button.title, disabled: button.disabled }
      setStatus(prev => prev?.mode === next?.mode && prev?.title === next?.title &&
        prev?.disabled === next?.disabled ? prev : next)
    }
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(toolbar, {
      childList: true, subtree: true, attributeFilter: ['data-aaa-compact-mode', 'title', 'disabled'],
    })
    return () => observer.disconnect()
  }, [root])
  return status
}

function Picker({ sessionId, run, ctx }) {
  const [beta, setBeta] = useState(false)
  const [choice, setChoice] = useState(null)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [feedback, setFeedback] = useState(null)
  const root = useRef(null),
    panel = useRef(null),
    trigger = useRef(null)
  const aaa = useAaaStatus(root)
  const acp = aaa?.mode === 'acp'
  const label = acp ? 'ACP 压缩' : !beta ? '原生压缩' : choices.find(([key]) => choice?.algorithm === key)?.[1]
  const menuLabel = acp ? '压缩与会话工具 (Beta)' : '选择压缩算法 (Beta)'
  const [dialog, setDialog] = useState(null)
  function show(tab, target) {
    if (!beta) return
    setOpen(false)
    setFeedback(null)
    setDialog({ tab, target })
  }
  const folding = useMessageFolding()
  useTranscriptLayout(root, sessionId)
  const [view, changeView] = useReadingTools(root, sessionId, show, folding.enabled, beta)
  useEffect(() => {
    const controller = new AbortController()
    betaSettings(controller.signal).then(enabled => {
      if (!controller.signal.aborted) setBeta(enabled)
    }).catch(() => {})
    function onBetaChange(event) {
      setBeta(Boolean(event?.detail?.enabled))
    }
    window.addEventListener(COMPACTION_BETA_EVENT, onBetaChange)
    return () => {
      controller.abort()
      window.removeEventListener(COMPACTION_BETA_EVENT, onBetaChange)
    }
  }, [])
  useEffect(() => {
    if (!feedback) return
    const timer = setTimeout(() => setFeedback(null), feedback.error ? 5000 : 3200)
    return () => clearTimeout(timer)
  }, [feedback])
  useEffect(() => {
    setError('')
    setFeedback(null)
    if (!beta) {
      setOpen(false)
      setDialog(null)
      setChoice(null)
      return
    }
    if (acp) {
      setChoice(null)
      return
    }
    const controller = new AbortController()
    let timer
    // The input slot can mount before DSH has resumed the agent for a cold session.
    async function read(attempt = 0) {
      try {
        const value = await settings(sessionId, null, controller.signal)
        if (!controller.signal.aborted) setChoice(value)
      } catch (e) {
        if (controller.signal.aborted) return
        if ((e.status === 404 || e.status === 409) && attempt < 4) {
          timer = setTimeout(() => read(attempt + 1), 200 * 2 ** attempt)
        } else setError(e.message)
      }
    }
    read()
    return () => { clearTimeout(timer); controller.abort() }
  }, [sessionId, acp, beta])

  function close() {
    setOpen(false)
    trigger.current?.focus()
  }
  useLayoutEffect(() => {
    if (!open) return
    const menu = panel.current
    const position = () => {
      const box = root.current.getBoundingClientRect()
      const width = menu.offsetWidth,
        height = menu.offsetHeight
      menu.style.left = Math.max(10, Math.min(innerWidth - width - 10, box.right - width)) + 'px'
      menu.style.top =
        Math.max(
          10,
          Math.min(innerHeight - height - 10, box.top >= height + 12 ? box.top - height - 8 : box.bottom + 8),
        ) + 'px'
    }
    function outside(e) {
      if (!root.current.contains(e.target) && !menu.contains(e.target)) setOpen(false)
    }
    position()
    const observer = new ResizeObserver(position)
    observer.observe(menu)
    window.addEventListener('resize', position)
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('focusin', outside, true)
    ;(
      menu.querySelector('[role=menuitemradio][aria-checked=true]') ??
      menu.querySelector('button:not([disabled])')
    )?.focus()
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', position)
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('focusin', outside, true)
    }
  }, [open])

  function keys(e) {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      close()
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
    e.preventDefault()
    const list = Array.from(panel.current.querySelectorAll('button:not(:disabled)'))
    const index = list.indexOf(document.activeElement)
    list[
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? list.length - 1
          : (index + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length
    ]?.focus()
  }
  async function change(next) {
    setBusy(true)
    setError('')
    try {
      const saved = await settings(sessionId, next)
      setChoice(saved)
      if (next?.algorithm && next.algorithm !== choice?.algorithm) {
        setFeedback({ text: '已切换为' + choices.find(([key]) => key === saved.algorithm)[1] + '，点击主按钮执行压缩' })
      }
      close()
    } catch (e) {
      setError(e.message)
      setOpen(true)
    } finally {
      setBusy(false)
    }
  }
  async function compact() {
    setOpen(false)
    setBusy(true)
    setError('')
    setFeedback(null)
    try {
      const result = await runCompaction(ctx.slots, sessionId, run, !!aaa)
      setFeedback({ text: result.text || (result.noop ? '当前 ACP 会话尚无可压缩的上下文。' : '已完成上下文压缩') })
    } catch (e) {
      if (beta) {
        setError(e.message)
        setOpen(true)
      } else {
        setFeedback({ text: e.message || '压缩失败', error: true })
      }
    } finally {
      setBusy(false)
    }
  }
  return (
    <span className="dswb-cp" ref={root}>
      <button
        type="button"
        aria-label={acp ? 'ACP 压缩' : beta ? '立即压缩' : '原生压缩'}
        data-acp={acp || undefined}
        aria-busy={busy}
        title={busy ? '正在处理…' : acp ? aaa.title : beta ? '立即压缩 · ' + (label || '读取设置中') : '立即执行原生压缩'}
        disabled={busy || (acp ? aaa.disabled : beta && !choice)}
        onClick={compact}
      >
        <svg
          width="15"
          height="15"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M8 1v4m-3-3 3 3 3-3M3 8h10M8 15v-4m-3 3 3-3 3 3" />
        </svg>
        <span className="dswb-cp-label">{busy ? '处理中…' : label || '压缩'}</span>
      </button>
      {beta && (
        <button
          type="button"
          className="dswb-cp-trigger"
          ref={trigger}
          aria-label={menuLabel}
          title={menuLabel}
          aria-expanded={open}
          aria-haspopup="menu"
          disabled={busy}
          onClick={() => setOpen(!open)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault()
              setOpen(true)
            }
            if (e.key === 'Escape') setOpen(false)
          }}
        >
          <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden="true">
            <path d="m2 4 4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
        </button>
      )}
      {feedback && !open && createPortal(
        <div
          className={'dswb-cp-feedback' + (feedback.error ? ' dswb-cp-feedback-err' : '')}
          role={feedback.error ? 'alert' : 'status'}
        >
          {feedback.text}
        </div>,
        document.body,
      )}
      {beta && open &&
        createPortal(
          <div role="menu" aria-label={menuLabel} ref={panel} className="dswb-cp-panel" onKeyDown={keys}>
            <div className="dswb-cp-note">
              <span className="dswb-cp-beta-tag">Beta</span>
              {acp ? 'AAA · ' + aaa.title : '压缩扩展功能 · 选择算法后点击主按钮压缩，新会话沿用此设置。'}
            </div>
            {error && <div role="alert">{error}</div>}
            <button role="menuitem" onClick={() => show('trace')}><span>轨迹与压缩<small>{acp ? '查看本地轨迹与工具详情' : '工具详情 · 部分压缩 · 紧急压缩'}</small></span><span aria-hidden="true">›</span></button>
            <hr />
            {acp ? null : !choice ? (
              <button role="menuitem" disabled={busy} onClick={() => change(null)}>
                {error ? '重新读取' : '正在读取…'}
              </button>
            ) : (
              <>
                {choices.map(([algorithm, title, hint]) => (
                  <button
                    key={algorithm}
                    role="menuitemradio"
                    aria-checked={choice.algorithm === algorithm}
                    disabled={busy}
                    onClick={() => change({ ...choice, algorithm })}
                  >
                    <span>
                      {title}
                      <small>{hint}</small>
                    </span>
                    {choice.algorithm === algorithm && <span aria-hidden="true">✓</span>}
                  </button>
                ))}
                <hr />
                <button
                  role="menuitemcheckbox"
                  aria-checked={choice.recall}
                  disabled={busy}
                  onClick={() => change({ ...choice, recall: !choice.recall })}
                >
                  <span>
                    原文召回<small>允许模型按需查回本会话的原话和工具输出</small>
                  </span>
                  <span className="dswb-cp-toggle" aria-hidden="true" />
                </button>
              </>
            )}
            {!acp && <hr />}
            <button role="menuitem" onClick={() => show('pins')}><span>固定上下文</span><span aria-hidden="true">›</span></button>
            <button role="menuitem" onClick={() => show('tools')}><span>工具调用</span><span aria-hidden="true">›</span></button>
            <button role="menuitem" onClick={() => show('history')}><span>压缩历史</span><span aria-hidden="true">›</span></button>
            <button role="menuitem" onClick={() => show('trim')}><span>裁剪上下文</span><span aria-hidden="true">›</span></button>
            <hr />
            <button type="button" role="menuitemcheckbox" aria-checked={folding.enabled} onClick={folding.toggle}>
              <span>消息折叠<small>对当前浏览器的所有会话生效</small></span>
              <span className="dswb-cp-toggle" aria-hidden="true" />
            </button>
            {folding.unsaved && <div role="alert">浏览器无法保存设置，本次切换仅在当前会话中生效。</div>}
            {folding.enabled && (
              <div className="dswb-cp-modes">
                {readingModes.map(([value, title]) => <button key={value} role="menuitemradio"
                  aria-checked={view === value} onClick={() => { changeView(value); close() }}>{title}</button>)}
              </div>
            )}
          </div>,
          document.body,
        )}
      {beta && dialog && createPortal(<ContextPanel ctx={ctx} sessionId={sessionId} initial={dialog} acp={acp}
        onClose={() => { setDialog(null); trigger.current?.focus() }} />, document.body)}
    </span>
  )
}

export function applyCompactionClient(ctx) {
  async function run(sid) {
    const result = await ctx.remote.commands.execute(sid, '/compact', [])
    if (!result.ok) throw new Error(result.error.message)
    if (!result.value) throw new Error('当前会话无法执行 /compact')
    const { commandId, result: outcome } = result.value
    if (outcome.kind === 'error') {
      const detail = commandId && await contextRequest(sid, 'compaction-issue', { commandId }).catch(() => null)
      throw new Error(detail?.issue || outcome.text)
    }
    if (outcome.text === 'No compactable history yet.') throw new Error('保留最近一步后，没有可供原生压缩的历史。')
    const counts = /^Compacted (\d+) history items \(~(\d+) tokens\)\.$/.exec(outcome.text)
    return { text: counts
      ? `已压缩 ${counts[1]} 条历史记录，原文约 ${Number(counts[2]).toLocaleString()} Token`
      : outcome.text || '已完成上下文压缩' }
  }
  ctx.effect(() => {
    const style = document.createElement('style')
    style.textContent = styles + readingStyles + contextStyles + transcriptStyles
    document.head.appendChild(style)
    return () => style.remove()
  }, 'workbench: compression menu')
  ctx.effect(
    () =>
      ctx.slots.inject(inputSlot, () =>
        ctx.slots.register(
          {
            name: inputSlot,
            id: 'dswb-compaction',
            order: 70,
            inject: (sessionId) => ({
              sessionId,
              available: ctx.sessions.subagentAddress(sessionId) === undefined,
            }),
          },
          ({ sessionId, available }) =>
            available ? <Picker key={sessionId} sessionId={sessionId} run={run} ctx={ctx} /> : null,
        ),
      ),
    'workbench: compression picker',
  )
}
