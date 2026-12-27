import React, { useLayoutEffect, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { activeSidechatId } from './sidechat/navigation.js'
import { createHistory, sidebarSearchHistory } from './navigation.js'

const CSS = `
.dswb-back{appearance:none;display:inline-flex;align-items:center;justify-content:center;flex:none;gap:6px;min-width:28px;height:28px;padding:0 6px;border:0;border-radius:var(--dsw-radius-sm,7px);font:inherit;font-size:13px;white-space:nowrap;color:var(--dsw-alias-label-primary);background:transparent;cursor:pointer;-webkit-app-region:no-drag}
.dswb-back svg{width:16px;height:16px;flex:none}
.dswb-back:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dswb-back:active{background:var(--dsw-alias-interactive-bg-active)}
.dswb-back:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:-2px}
/* The slot uses display:contents. Its flex parent must fit other full-width actions too. */
div:has(> [data-slot="sidebar.footer.action"] .dswb-back){flex-wrap:wrap;max-width:100%}
.dswb-back--sidebar{width:100%;height:34px;justify-content:flex-start;gap:9px;padding:0 9px}
.dswb-back kbd{margin-left:auto;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px}
.dswb-back--result{color:var(--dsw-alias-state-business-primary);background:color-mix(in srgb,currentColor 8%,transparent)}
.dswb-back--strip{order:-1;align-self:center;margin-right:4px}
.dswb-back .dswb-back-short{display:none}
@media(max-width:900px){
  .dswb-back .dswb-back-long{display:none}
  .dswb-back .dswb-back-short{display:inline}
  .dswb-back:has(.dswb-back-short){gap:2px;font-size:12px;padding:0 4px}
}
`

export function installNavigation(ctx) {
  const history = createHistory()
  const listeners = new Set()
  const subscribe = fn => { listeners.add(fn); return () => listeners.delete(fn) }
  const publish = () => { for (const fn of listeners) fn() }
  const slots = ctx.slots
  const entries = name => slots.entries(name)
  const layout = () => ctx.get('layout')
  const right = () => ctx.get('sidebarRight')
  const workspace = () => ctx.get('uiWorkspace')
  let frame, session, settings, pending, sidebar, restoreFrame, mirroredSession, fromSearch
  let sidebarQuery, openSidebarHit
  const panel = () => layout()?.panelInfo?.getSnapshot()?.activePanelId ?? null
  const selected = () => right()?.mounted?.getSnapshot() ?? workspace()?.selection?.getSnapshot()?.sessionId
  const read = () => {
    const id = panel()
    const section = settings?.open ? settings.activeId ?? '' : undefined
    if (id) return { panel: id, settings: section }
    const sessionId = selected()
    const tab = right()?.isExpanded?.() && right().active?.()
    return {
      sessionId, view: session?.id === sessionId ? session?.view : 'chat', settings: section,
      tab: tab ? { id: tab.id, kind: tab.kind, address: tab.address } : undefined,
      fullscreen: Boolean(tab && right().isFullscreen?.()),
    }
  }
  const commit = () => {
    frame = undefined
    if (pending) return
    const route = read()
    if (sidebarQuery && route.sessionId) {
      const query = sidebarQuery
      sidebarQuery = undefined
      openSidebarHit?.(query, route.sessionId)
      if (pending) return
    }
    const automatic = history.previous?.panel === 'global-search' && route.sessionId === mirroredSession &&
      route.tab?.kind === 'conversation-search' && history.current?.sessionId === route.sessionId && !route.settings
    if (route.tab?.kind === 'conversation-search' || route.panel || route.sessionId !== mirroredSession) mirroredSession = undefined
    if (history.visit(route, automatic, fromSearch)) publish()
    fromSearch = false
  }
  const schedule = () => { if (!frame) frame = requestAnimationFrame(commit) }
  const restoreSession = () => {
    if (!pending || pending.sessionId !== selected() || panel()) return
    if (session && session.id !== pending.sessionId) return
    if (!session && pending.view !== 'chat') return
    const { view, tab, fullscreen, search, chatOnly, fromPanel, side } = pending
    if (chatOnly && !session) return
    if (session?.id === pending.sessionId && session.view !== view && entries('conversation.view').some(e => e.options.id === view)) {
      session.select(view)
    }
    const bar = right()
    if (bar && bar.mounted?.getSnapshot() === pending.sessionId) {
      if (side && activeSidechatId(bar) !== side) return
      // DSH 0.2.2 has a right pane without the fullscreen API.
      if (chatOnly && !side && bar.isFullscreen?.()) {
        if (fromPanel) fromSearch = true
        bar.toggleExpanded()
      }
      if (!chatOnly) {
        if (tab) {
          bar.focus(tab.id)
          if (!bar.isExpanded()) bar.toggleExpanded()
          if (fullscreen && !bar.isFullscreen?.()) bar.enterFullscreen?.()
          if (!fullscreen && bar.isFullscreen?.()) bar.exitFullscreen?.()
        } else if (bar.isExpanded()) bar.toggleExpanded()
      }
    }
    pending = undefined
    if (search) sidebar.reopen(search)
    schedule()
  }
  const settle = target => {
    pending = target
    cancelAnimationFrame(restoreFrame)
    const deadline = performance.now() + 1600
    const run = () => {
      if (pending !== target) return
      if (performance.now() > deadline) {
        pending = undefined
        schedule()
        return
      }
      restoreSession()
      if (pending) restoreFrame = requestAnimationFrame(run)
    }
    restoreFrame = requestAnimationFrame(run)
  }
  const back = () => {
    let dest
    const leavingSidebar = history.current?.search
    const archived = ctx.get('workspaces')?.list?.getSnapshot?.().archivedSessionIds
    do {
      dest = history.back()
      if (!dest) { publish(); return false }
    } while ((dest.panel && !entries('main').some(entry => entry.options.key === dest.panel)) ||
      (dest.sessionId && archived?.includes(dest.sessionId)))
    pending = undefined
    fromSearch = false
    sidebarQuery = undefined
    if (leavingSidebar) sidebar.close()
    if (dest.settings != null) {
      if (dest.settings) settings.actions.openSection(dest.settings)
      else { settings.actions.close(); settings.actions.open() }
    } else {
      if (settings?.open) settings.actions.close()
      if (dest.panel) {
        layout().selectPanel(dest.panel)
        if (dest.search) sidebar.reopen(dest.search)
      } else if (dest.sessionId) {
        if (panel() || dest.sessionId !== selected()) workspace().openSession(dest.sessionId)
        settle(dest)
      } else layout().selectPanel(null)
    }
    publish()
    return true
  }
  const getPrevious = () => history.previous
  const getCurrent = () => history.current
  function BackButton({ wide, place = 'header' }) {
    const previous = useSyncExternalStore(subscribe, getPrevious)
    if (!previous) return null
    const toResults = previous.panel === 'global-search' || Boolean(previous.search)
    const toFind = previous.tab?.kind === 'conversation-search'
    const label = toResults ? '返回搜索结果' : previous.view === 'dswb-fork-family-tree' && !previous.settings
      ? '返回分支树' : toFind ? '返回会话搜索' : '返回'
    const sidebarWide = place === 'sidebar' && wide
    const compact = (toResults || toFind) && place === 'header'
    return <button type="button" data-window-drag-exclude="true" className={'dswb-back' + (toResults || compact ? ' dswb-back--result' : '') +
      (sidebarWide ? ' dswb-back--sidebar' : place === 'strip' ? ' dswb-back--strip' : '')}
      title={label + ' (Alt + ←)'} aria-label={label} aria-keyshortcuts="Alt+ArrowLeft" onClick={back}>
      <svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M7.3 3 2.4 8l4.9 5M3 8h10.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
      {compact && <><span className="dswb-back-long">{label}</span><span className="dswb-back-short">{toResults ? '结果' : '搜索'}</span></>}
      {sidebarWide && <><span>{label}</span><kbd>Alt ←</kbd></>}
    </button>
  }
  function Frame({ usePanelInfo, useSessions }) {
    const active = usePanelInfo(s => s.activePanelId)
    const main = useSessions(s => Object.keys(s.byId).find(id => s.byId[id]?.retainedBy?.mainView))
    const current = useSyncExternalStore(subscribe, getCurrent)
    useLayoutEffect(schedule, [active, main])
    // The native fullscreen right pane is above shell.overlay. Join its tab
    // strip so Back stays clickable and never covers the last search result.
    const strip = current?.fullscreen && !current.settings &&
      document.querySelector('[data-sidebar-right-panel="fullscreen"] [data-dockkit-strip]')
    return <><style>{CSS}</style>{strip && createPortal(<BackButton place="strip" />, strip)}</>
  }
  function View({ sessionId, useStore, selectView }) {
    const view = useStore(state => state.view) ?? 'chat'
    useLayoutEffect(() => {
      const seat = { id: sessionId, select: selectView, view }
      session = seat
      schedule()
      return () => { if (session === seat) session = undefined }
    }, [sessionId, view, selectView])
    return <BackButton />
  }
  function Right({ sessionId, useStore }) {
    const surface = useStore(state => state.bySession[sessionId]?.layout)
    useLayoutEffect(schedule, [surface])
    return null
  }
  function Settings({ useStore, actions }) {
    const state = useStore(s => s)
    useLayoutEffect(() => { settings = { ...state, actions }; schedule() }, [state, actions])
    return null
  }
  const register = (name, id, Component, options = {}) => slots.register({ name, id: 'dswb-back-' + id, order: -100, ...options }, Component)
  ctx.effect(() => slots.inject('shell.overlay', () => register('shell.overlay', 'frame', Frame)), 'workbench: navigation')
  ctx.effect(() => slots.inject('sidebar.footer.action', () => register('sidebar.footer.action', 'sidebar',
    props => <BackButton wide={props.wide} place="sidebar" />)), 'workbench: sidebar back')
  // Reuse the host's mounted store handles. This also covers unpinned views
  // that have no visible tab button, and leaves draft persistence to DSH.
  const utilities = 'conversation.session.header.utilities'
  ctx.effect(() => slots.inject(utilities, () => {
    const owner = entries('conversation.session.header')[0]
    if (!owner?.store || !owner.inject) return register(utilities, 'button', BackButton)
    return register(utilities, 'view', View, {
      store: owner.store,
      inject: (id, actions) => ({ selectView: owner.inject(id, actions).selectView }),
    })
  }), 'workbench: conversation history')
  ctx.effect(() => slots.inject(utilities, () => slots.inject('sidebar.right.pane.tab', () => {
    const store = entries('rightbar.session')[0]?.store
    if (store) return register(utilities, 'right', Right, { store })
  })), 'workbench: right pane history')
  ctx.effect(() => slots.inject('settings.action', () => {
    const store = entries('sidebar.settings')[0]?.store
    if (!store) return
    const seat = register('shell.overlay', 'settings', Settings, { store })
    const button = register('settings.action', 'settings', () => <BackButton place="settings" />)
    return () => { seat(); button(); settings = undefined }
  }), 'workbench: settings history')
  ctx.effect(() => {
    sidebar = sidebarSearchHistory(layout(), search => {
      history.visit({ ...read(), search }, Boolean(history.current?.search))
      sidebarQuery = search.query.trim()
      fromSearch = true
      publish()
      schedule()
    }, () => {
      if (history.dismissSearch()) publish()
    })
    const keydown = event => {
      if (event.defaultPrevented || event.isComposing || event.key !== 'ArrowLeft' ||
        !event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return
      const dialog = document.querySelectorAll('[role="dialog"][aria-modal="true"]:not([inert])')
      const top = dialog[dialog.length - 1]
      if (top && !top.matches('[data-shortcut-modal="settings"],[data-shortcut-modal="sidebar"]')) {
        event.preventDefault()
        top.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }))
      } else if (history.previous && back()) event.preventDefault()
    }
    document.addEventListener('keydown', keydown)
    const dispose = right()?.mounted?.subscribe(schedule)
    return () => {
      dispose?.()
      sidebar.dispose()
      document.removeEventListener('keydown', keydown)
      cancelAnimationFrame(frame)
      cancelAnimationFrame(restoreFrame)
    }
  }, 'workbench: back shortcut')
  return {
    BackButton, back,
    onSidebarHit(handler) {
      openSidebarHit = handler
      return () => { openSidebarHit = undefined }
    },
    showChat(sessionId, fromPanel = false, fromGlobal = false) {
      if (fromGlobal) mirroredSession = sessionId
      settle({ sessionId, view: 'chat', chatOnly: true, fromPanel })
    },
    onRouteChange(fn) {
      return subscribe(() => fn(history.current))
    },
    showSideSource(sessionId, side) {
      settle({ sessionId, view: 'chat', chatOnly: true, side })
    },
  }
}
