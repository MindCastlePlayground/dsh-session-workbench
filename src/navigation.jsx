import React, { useLayoutEffect, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { activeSidechatId } from './sidechat/navigation.js'
import { createHistory, sidebarSearchHistory } from './navigation.js'

const CSS = `
.dswb-nav{display:inline-flex;align-items:center;flex:none;gap:2px;-webkit-app-region:no-drag}
.dswb-nav button{appearance:none;display:grid;place-items:center;width:28px;height:28px;padding:0;border:0;border-radius:var(--dsw-radius-sm,7px);color:var(--dsw-alias-label-primary);background:transparent;cursor:pointer;-webkit-app-region:no-drag}
.dswb-nav button:disabled{opacity:.32;cursor:default}
.dswb-nav button:enabled:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dswb-nav button:enabled:active{background:var(--dsw-alias-interactive-bg-active)}
.dswb-nav button:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:-2px}
.dswb-nav--strip{order:-1;align-self:center;margin-right:4px}
[data-window-drag]:has(> .dswb-nav--logo) > [data-sidebar-toggle]{order:1}
html:not([data-windows-titlebar]) [data-sidebar-collapsed]:not([data-sidebar-drawer]) [data-window-drag]:has(> .dswb-nav--logo){flex-direction:column;height:auto;gap:4px}
[data-sidebar-collapsed]:not([data-sidebar-drawer]) [data-window-drag]:has(> .dswb-nav--logo) > [data-sidebar-toggle]{order:0}
html:not([data-windows-titlebar]) [data-sidebar-collapsed]:not([data-sidebar-drawer]) .dswb-nav--logo{flex-direction:column}
/* Windows collapses the sidebar to zero and moves its two native actions into the caption. */
html[data-windows-titlebar]:has([data-sidebar-collapsed]:not([data-sidebar-drawer]) .dswb-nav--logo){--dsh-windows-menu-start:150px}
[data-windows-titlebar] [data-sidebar-collapsed]:not([data-sidebar-drawer]) .dswb-nav--logo{position:fixed;left:84px;top:calc((var(--dsh-windows-titlebar-height) - 28px)/2);z-index:30}
`

// The brand slots are inside the host's New Session button. Mount a sibling
// in the same drag row so a history click cannot start a session.
function logoRow() {
  const bar = document.querySelector('[data-slot="sidebar"]')
  const brand = bar?.querySelector('[data-slot="sidebar.brand.name"]') ?? bar?.querySelector('[data-sidebar-toggle]')
  return brand?.closest('[data-window-drag]') ?? bar?.querySelector('[data-window-drag]')
}
function watchLogo(notify) {
  const observer = new MutationObserver(() => { observe(); notify() })
  function observe() {
    observer.disconnect()
    const row = logoRow()
    if (!row) {
      observer.observe(document.querySelector('[data-slot="sidebar"]') ?? document.body, { childList: true, subtree: true })
      return
    }
    // Only observe the mounting path. Streaming messages and hover changes
    // inside the session list do not change the navigation target.
    for (let node = row.parentElement; node; node = node.parentElement) observer.observe(node, { childList: true })
  }
  observe()
  return () => observer.disconnect()
}

export function installNavigation(ctx) {
  const key = Symbol.for('dsh-session-workbench.navigation')
  const history = createHistory(window[key] ??= { stack: [], future: [] })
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
  const navigate = direction => {
    const leavingSidebar = history.current?.search
    const archived = ctx.get('workspaces')?.list?.getSnapshot?.().archivedSessionIds
    const dest = history[direction](route =>
      (!route.panel || entries('main').some(entry => entry.options.key === route.panel)) &&
      (!route.sessionId || !archived?.includes(route.sessionId)) && (route.settings == null || settings?.actions))
    if (!dest) { publish(); return false }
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
  const back = () => navigate('back')
  const forward = () => navigate('forward')
  const getPrevious = () => history.previous
  const getNext = () => history.next
  const getCurrent = () => history.current
  function Navigation({ place }) {
    const previous = useSyncExternalStore(subscribe, getPrevious)
    const next = useSyncExternalStore(subscribe, getNext)
    const label = previous?.panel === 'global-search' || previous?.search ? '返回搜索结果'
      : previous?.view === 'dswb-fork-family-tree' && !previous.settings ? '返回分支树'
      : previous?.tab?.kind === 'conversation-search' ? '返回会话搜索' : '返回'
    return <div className={'dswb-nav dswb-nav--' + place} role="group" aria-label="浏览记录" data-window-drag-exclude="true">
      <button type="button" className="dswb-back" disabled={!previous} title={label + ' (Alt + ←)'} aria-label={label}
        aria-keyshortcuts="Alt+ArrowLeft" onClick={back}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M7.3 3 2.4 8l4.9 5M3 8h10.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </button>
      <button type="button" className="dswb-forward" disabled={!next} title="前进 (Alt + →)" aria-label="前进"
        aria-keyshortcuts="Alt+ArrowRight" onClick={forward}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8.7 3l4.9 5-4.9 5M13 8H2.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </button>
    </div>
  }
  function Frame({ usePanelInfo, useSessions }) {
    const active = usePanelInfo(s => s.activePanelId)
    const main = useSessions(s => Object.keys(s.byId).find(id => s.byId[id]?.retainedBy?.mainView))
    const current = useSyncExternalStore(subscribe, getCurrent)
    const logo = useSyncExternalStore(watchLogo, logoRow)
    useLayoutEffect(schedule, [active, main])
    // The native fullscreen right pane is above shell.overlay. Join its tab
    // strip so Back stays clickable and never covers the last search result.
    const strip = current?.fullscreen && !current.settings &&
      document.querySelector('[data-sidebar-right-panel="fullscreen"] [data-dockkit-strip]')
    const target = strip || logo
    return <><style>{CSS}</style>{target && current?.settings == null &&
      createPortal(<Navigation place={strip ? 'strip' : 'logo'} />, target)}</>
  }
  let lastSessionId
  function View({ sessionId, useStore, selectView }) {
    const view = useStore(state => state.view) ?? 'chat'
    useLayoutEffect(() => {
      const switched = lastSessionId && lastSessionId !== sessionId
      lastSessionId = sessionId
      if (view === 'dswb-fork-family-tree' && switched && !pending) {
        selectView('chat')
        return
      }
      const seat = { id: sessionId, select: selectView, view }
      session = seat
      schedule()
      return () => { if (session === seat) session = undefined }
    }, [sessionId, view, selectView])
    return null
  }
  function Right({ sessionId, useStore }) {
    const surface = useStore(state => state.bySession[sessionId]?.layout)
    useLayoutEffect(() => {
      schedule()
      window.dispatchEvent(new Event('dswb:sidebar-selection'))
    }, [surface])
    return null
  }
  function Settings({ useStore, actions }) {
    const state = useStore(s => s)
    useLayoutEffect(() => { settings = { ...state, actions }; schedule() }, [state, actions])
    return null
  }
  const register = (name, id, Component, options = {}) => slots.register({ name, id: 'dswb-back-' + id, order: -100, ...options }, Component)
  ctx.effect(() => slots.inject('shell.overlay', () => register('shell.overlay', 'frame', Frame)), 'workbench: navigation')
  // Reuse the host's mounted store handles. This also covers unpinned views
  // that have no visible tab button, and leaves draft persistence to DSH.
  const utilities = 'conversation.session.header.utilities'
  ctx.effect(() => slots.inject(utilities, () => {
    const owner = entries('conversation.session.header')[0]
    if (!owner?.store || !owner.inject) return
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
    const button = register('settings.action', 'settings', () => <Navigation place="settings" />)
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
    const shortcut = (event, direction) => {
      const dialog = document.querySelectorAll('[role="dialog"][aria-modal="true"]:not([inert])')
      const top = dialog[dialog.length - 1]
      if (top && !top.matches('[data-shortcut-modal="settings"],[data-shortcut-modal="sidebar"]')) {
        if (direction === 'back') {
          event.preventDefault()
          top.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }))
        }
      } else if (navigate(direction)) event.preventDefault()
    }
    const keydown = event => {
      if (event.defaultPrevented || event.isComposing || !event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return
      if (event.key === 'ArrowLeft') shortcut(event, 'back')
      if (event.key === 'ArrowRight') shortcut(event, 'forward')
    }
    // A single side-button gesture produces down, up and auxclick. Consume
    // the browser navigation default but move only on the initial press.
    const sideButton = event => {
      if (event.defaultPrevented || (event.button !== 3 && event.button !== 4)) return
      event.preventDefault()
      if (event.type === 'mousedown') shortcut(event, event.button === 3 ? 'back' : 'forward')
    }
    const mouseEvents = ['mousedown', 'mouseup', 'auxclick']
    for (const name of mouseEvents) document.addEventListener(name, sideButton, true)
    document.addEventListener('keydown', keydown)
    const dispose = right()?.mounted?.subscribe(schedule)
    return () => {
      dispose?.()
      sidebar.dispose()
      for (const name of mouseEvents) document.removeEventListener(name, sideButton, true)
      document.removeEventListener('keydown', keydown)
      cancelAnimationFrame(frame)
      cancelAnimationFrame(restoreFrame)
    }
  }, 'workbench: back shortcut')
  return {
    back, forward,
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
