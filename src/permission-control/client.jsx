import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { PRESET_ORDER, resolvePermissionSegments } from './model.js'

export { PRESET_ORDER, resolvePermissionSegments }
export const PERMISSION_SLOT = 'conversation.input.permission'
export const PERMISSION_ENTRY_ID = 'dswb-permission-segmented'
export const PERMISSION_PRIORITY = -10
const STYLE_ID = 'dswb-permission-segmented-css'

const SEGMENTED_CSS = `
[data-dswb-perm-seg]{display:inline-flex;align-items:center;padding:2px;border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.12));box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l2,rgba(128,128,128,.24));gap:2px;flex:none;box-sizing:border-box}
[data-dswb-perm-seg] ~ button:not([data-dswb-perm-btn]),
:has(> [data-dswb-perm-seg]) > button:not([data-dswb-perm-btn]){display:none!important}
.dswb-perm-btn{appearance:none;border:0;margin:0;height:24px;padding:0 8px;border-radius:var(--dsw-radius-xs,6px);background:transparent;color:var(--dsw-alias-label-secondary,#8b95a7);font:inherit;font-size:11.5px;font-weight:500;line-height:1;display:inline-flex;align-items:center;justify-content:center;gap:3px;cursor:pointer;white-space:nowrap;transition:background-color .14s ease,color .14s ease,box-shadow .14s ease}
@media (hover:hover){.dswb-perm-btn:hover:not(:disabled):not([aria-checked="true"]){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14));color:var(--dsw-alias-label-primary,inherit)}}
.dswb-perm-btn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4f6ef7));outline-offset:1px}
.dswb-perm-btn:disabled{opacity:.45;cursor:default}
.dswb-perm-btn[aria-checked="true"][data-tone="ro"]{background:color-mix(in srgb,var(--dsw-alias-label-secondary,#94a3b8) 20%,var(--dsw-alias-bg-layer-1,Canvas));color:var(--dsw-alias-label-primary,inherit);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.1)}
.dswb-perm-btn[aria-checked="true"][data-tone="ask"]{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4f6ef7) 20%,transparent);color:var(--dsw-alias-state-business-primary,#5b7cfa);font-weight:600}
.dswb-perm-btn[aria-checked="true"][data-tone="auto"]{background:color-mix(in srgb,#10b981 20%,transparent);color:color-mix(in srgb,#10b981 82%,var(--dsw-alias-label-primary,inherit));font-weight:600}
.dswb-perm-btn[aria-checked="true"][data-tone="full"]{background:color-mix(in srgb,#f59e0b 20%,transparent);color:color-mix(in srgb,#f59e0b 84%,var(--dsw-alias-label-primary,inherit));font-weight:600}
@container (max-width:460px){.dswb-perm-btn{padding:0 6px;font-size:11px}}
@media (prefers-reduced-motion:reduce){.dswb-perm-btn{transition:none}}
`

function PermissionSegmentedControl({ locked, sessionId, useProjection, catalog, select }) {
  const selection = typeof useProjection === 'function' ? useProjection('permissions') : undefined
  const [catalogState, setCatalogState] = useState(() => catalog.getSnapshot())
  const [pendingValue, setPendingValue] = useState(null)

  useEffect(() => {
    setCatalogState(catalog.getSnapshot())
    return catalog.subscribe(() => setCatalogState(catalog.getSnapshot()))
  }, [catalog])

  const segments = useMemo(
    () => resolvePermissionSegments(catalogState?.options),
    [catalogState],
  )

  const currentValue = pendingValue ?? selection?.currentValue ?? null

  const choose = useCallback((value) => {
    if (locked || !selection || !value || value === selection.currentValue || pendingValue !== null) return
    setPendingValue(value)
    Promise.resolve(select(sessionId, value))
      .catch(() => false)
      .finally(() => setPendingValue(null))
  }, [locked, selection, pendingValue, select, sessionId])

  const handleKeyDown = useCallback((ev, idx) => {
    if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return
    ev.preventDefault()
    const step = ev.key === 'ArrowRight' ? 1 : -1
    const nextIdx = (idx + step + segments.length) % segments.length
    const nextSeg = segments[nextIdx]
    if (nextSeg && nextSeg.available) choose(nextSeg.value)
  }, [segments, choose])

  if (selection === undefined || catalogState === null) return null

  return (
    <div
      data-dswb-perm-seg=""
      role="radiogroup"
      aria-label="会话权限模式"
      title={selection.currentValue === 'custom' ? '当前为自定义权限模式' : '切换当前会话权限模式'}
    >
      {segments.map((seg, idx) => {
        const active = currentValue === seg.value
        const disabled = Boolean(locked || !seg.available || (pendingValue !== null && pendingValue !== seg.value))
        return (
          <button
            key={seg.value}
            type="button"
            role="radio"
            data-dswb-perm-btn=""
            data-tone={seg.tone}
            className="dswb-perm-btn"
            aria-checked={active}
            disabled={disabled}
            title={seg.title}
            onClick={() => choose(seg.value)}
            onKeyDown={(ev) => handleKeyDown(ev, idx)}
          >
            {seg.shortLabel}
          </button>
        )
      })}
    </div>
  )
}

function createCatalogMirror(ctx) {
  let snapshot = null
  const listeners = new Set()
  let disposed = false

  const emit = () => {
    for (const fn of listeners) {
      try { fn() } catch { /* ignore */ }
    }
  }

  const refresh = () => {
    const read = ctx.remote?.permissionPresets?.catalog
    if (typeof read !== 'function') return
    Promise.resolve(read())
      .then((res) => {
        if (disposed) return
        if (res && res.ok && res.value) {
          snapshot = res.value
          emit()
        }
      })
      .catch(() => {})
  }

  const stopEvent = typeof ctx.remote?.$on === 'function'
    ? ctx.remote.$on('permission-presets/catalog-changed', () => refresh())
    : () => {}
  refresh()

  return {
    getSnapshot: () => snapshot,
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    dispose() {
      disposed = true
      try { stopEvent?.() } catch { /* ignore */ }
      listeners.clear()
    },
  }
}

export const inject = ['slots', 'remote', 'remote.permissionPresets', 'sessions']

export function apply(ctx) {
  if (!ctx?.slots?.inject || !ctx?.slots?.register) return

  ctx.effect(() => {
    if (typeof document === 'undefined') return undefined
    let tag = document.getElementById(STYLE_ID)
    if (!tag) {
      tag = document.createElement('style')
      tag.id = STYLE_ID
      tag.textContent = SEGMENTED_CSS
      document.head.appendChild(tag)
    }
    return () => {
      try { document.getElementById(STYLE_ID)?.remove() } catch { /* ignore */ }
    }
  }, 'dswb: permission segmented styles')

  const catalog = createCatalogMirror(ctx)
  ctx.effect(() => () => catalog.dispose(), 'dswb: permission catalog mirror')

  const select = async (sessionId, preset) => {
    const commandText = `/permission ${preset}`
    const live = ctx.sessions?.binding?.(sessionId)?.session
    if (live && typeof live.command === 'function') {
      const result = await live.command(commandText)
      return Boolean(result && result.ok)
    }
    if (ctx.sessions && typeof ctx.sessions.using === 'function') {
      const result = await ctx.sessions.using(
        sessionId,
        { source: 'workspaceOperation' },
        (ref) => ref?.binding?.session?.command?.(commandText),
      )
      return Boolean(result && result.ok)
    }
    const remoteCommands = typeof ctx.get === 'function' ? ctx.get('remote.commands') : null
    if (remoteCommands && typeof remoteCommands.execute === 'function') {
      const result = await remoteCommands.execute(sessionId, '/permission', [preset])
      return Boolean(result && result.ok)
    }
    return false
  }

  ctx.effect(
    () => ctx.slots.inject(PERMISSION_SLOT, () =>
      ctx.slots.register(
        {
          name: PERMISSION_SLOT,
          id: PERMISSION_ENTRY_ID,
          priority: PERMISSION_PRIORITY,
          order: -10,
          inject: (sessionId) => ({
            sessionId,
            catalog,
            select,
          }),
        },
        PermissionSegmentedControl,
      ),
    ),
    'dswb: permission segmented control',
  )
}
