// Adapted from Stijnus/dsh-workspace-status v0.3.2 (c3ca1a0). See LICENSE.
import { getHiddenSides, getSideUsage, subscribeSideUsage } from '../sidechat/visibility.js'
import { activeSidechatId, cancelSidechatOpen, openSidechat } from '../sidechat/navigation.js'
import React from 'react'
import { createPortal } from 'react-dom'
import { measureClientPerf } from '../perf/client.js'
import { createActivitySelection, projectActivity, syncLiveTimestamps } from './activity.js'
import { publishActivity } from './snapshot.js'
import { watchSidebarRows } from './sidebar.js'
import { getActiveDraftMap, getDraftSortMode, subscribeDraftSortMode, subscribeDraftState } from '../input-history/client.jsx'
import {
  BASE_WORKBENCH_CSS,
  CLS,
  DOM_ATTRS,
  LIMITS,
  SLOT_CONFIG,
  VIEW_MODE,
  rowFallbackCss,
} from './styles.js'
import {
  MessagesView,
  ViewSwitcher,
  WorkspaceRowTail,
  getMessage,
} from './messages-view.js'
import { createStickyProjectController, STICKY_ATTRS } from './sticky.js'

export const inject = ['slots']

const EMPTY_ITEMS = []
const EMPTY_SESSIONS = {}
const EMPTY_STATUSES = new Map()
const EMPTY_MAP = new Map()

function isFresh(updatedAt, now) {
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || updatedAt <= 0) return false
  return now - updatedAt <= LIMITS.FINISHED_WINDOW_MS
}

// The fallback dots, accessible summary and portaled badges use the same
// family counts. A background-only family still counts as active.
function workspaceMarks(projected, now) {
  const waiting = []
  const running = []
  const done = []
  for (const [key, entry] of projected.counts) {
    if (entry.waiting) waiting.push(key)
    else if (entry.running) running.push(key)
    else if (entry.unread && isFresh(projected.dimensions.get(key)?.latestDone, now)) done.push(key)
  }
  return { waiting, running, done }
}

function describe(projected, totals, titleMap) {
  const separator = getMessage('activity.listSeparator')
  const clauses = []
  for (const kind of ['waiting', 'running', 'unread', 'failed']) {
    if (totals[kind]) clauses.push(getMessage('activity.' + kind, { n: totals[kind] }))
  }
  const keys = new Set([...projected.counts.keys()])
  for (const [key, extra] of projected.workspaceExtras) if (extra.failed) keys.add(key)
  const names = [...keys].map(key => titleMap.get(key) || getMessage('activity.unnamed'))
  const listed = names.slice(0, LIMITS.MAX_NAMES)
  const rest = names.length - listed.length
  if (rest > 0) listed.push(getMessage('activity.more', { n: rest }))

  return getMessage('activity.summary', {
    clauses: clauses.join(separator),
    names: listed.join(separator),
  })
}

function useStandard(hook, selector, fallback) {
  return typeof hook === 'function' ? (hook(selector) ?? fallback) : fallback
}

function openNativeSession(ctx, sessionId) {
  if (openSidechat(ctx, sessionId, null, { reuseMounted: true })) return
  if (!ctx || typeof ctx.get !== 'function' || !sessionId) return
  cancelSidechatOpen(ctx)
  try {
    const uiWorkspace = ctx.get('uiWorkspace')
    if (uiWorkspace && typeof uiWorkspace.openSession === 'function') {
      uiWorkspace.openSession(sessionId)
      return
    }
  } catch { /* fall through to legacy sessions service */ }
  try {
    const sessions = ctx.get('sessions')
    if (sessions && typeof sessions.open === 'function') {
      sessions.open(sessionId)
    }
  } catch { /* host selection unavailable */ }
}

function findDirectChild(parent, attrName) {
  for (const child of parent.children) {
    if (child.hasAttribute && child.hasAttribute(attrName)) return child
  }
  return null
}

function isManagedNode(node) {
  if (!node || typeof node.closest !== 'function') return false
  return node.closest(
    `[${DOM_ATTRS.SWITCHER_HOST}],[${DOM_ATTRS.MESSAGES_HOST}],[${DOM_ATTRS.WS_HOST}]`,
  ) !== null
}

function isManagedMutation(mutation) {
  if (isManagedNode(mutation.target)) return true
  if (mutation.type !== 'childList') return false
  const changed = [...mutation.addedNodes, ...mutation.removedNodes]
  return changed.length > 0 && changed.every(node => isManagedNode(node))
}

function sameWorkspaceRows(a, b) {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].key !== b[i].key || a[i].hostEl !== b[i].hostEl) return false
  }
  return true
}

function readInitialCollapsed() {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(DOM_ATTRS.READ_COLLAPSED_KEY) === 'true'
  } catch {
    return false
  }
}

function clearInjectedNodes(scope = document) {
  if (typeof document === 'undefined') return
  for (const el of scope.querySelectorAll(`[${DOM_ATTRS.VIEW}]`)) {
    el.removeAttribute(DOM_ATTRS.VIEW)
  }
  for (const el of scope.querySelectorAll(`[${DOM_ATTRS.HEADER_HIDDEN}]`)) {
    el.removeAttribute(DOM_ATTRS.HEADER_HIDDEN)
  }
  for (const el of scope.querySelectorAll(`[${DOM_ATTRS.WS_ROW_FLAG}]`)) {
    el.removeAttribute(DOM_ATTRS.WS_ROW_FLAG)
  }
  for (const attr of Object.values(STICKY_ATTRS)) {
    for (const el of scope.querySelectorAll(`[${attr}]`)) {
      el.removeAttribute(attr)
    }
  }
  for (const el of scope.querySelectorAll(
    `[${DOM_ATTRS.SWITCHER_HOST}],[${DOM_ATTRS.MESSAGES_HOST}],[${DOM_ATTRS.WS_HOST}]`,
  )) {
    el.remove()
  }
}

export function WorkspaceStatus({
  wide,
  useWorkspaces,
  useSessions,
  useSessionStatus,
  usePanelInfo,
  openSession,
  sidebarRight,
  jobsState,
}) {
  const isWide = wide !== false
  const items = useStandard(useWorkspaces, state => state?.items, EMPTY_ITEMS)
  const archived = useStandard(useWorkspaces, state => state?.archivedSessionIds, EMPTY_ITEMS)
  const selectActivity = React.useMemo(createActivitySelection, [])
  const activity = useStandard(useSessions, selectActivity, null)
  const sessions = activity?.sessions ?? EMPTY_SESSIONS
  const projections = useStandard(useSessions, state => state?.projectionsBySession, EMPTY_SESSIONS)
  const statuses = useStandard(useSessionStatus, state => state, EMPTY_STATUSES)
  const activePanelId = useStandard(usePanelInfo, info => info?.activePanelId ?? null, null)
  const [sideId, setSideId] = React.useState(null)
  React.useEffect(() => {
    const sync = () => setSideId(activeSidechatId(sidebarRight))
    sync()
    const off = sidebarRight?.openTabs?.subscribe?.(sync)
    const unwatch = sidebarRight?.mounted?.subscribe?.(sync)
    window.addEventListener('dswb:sidebar-selection', sync)
    return () => { off?.(); unwatch?.(); window.removeEventListener('dswb:sidebar-selection', sync) }
  }, [sidebarRight])
  const currentId = activePanelId !== null ? undefined : sideId && sessions[sideId]?.parentId === activity?.currentId ? sideId : activity?.currentId

  const titleMap = React.useMemo(() => {
    const map = new Map()
    for (const workspace of Array.isArray(items) ? items : []) {
      if (!workspace || typeof workspace !== 'object') continue
      const key = typeof workspace.workspaceId === 'string' ? workspace.workspaceId : ''
      if (typeof workspace.title === 'string') map.set(key, workspace.title)
    }
    return map
  }, [items])

  const [clockNow, setClockNow] = React.useState(() => Date.now())
  const [liveJobs, setLiveJobs] = React.useState(EMPTY_MAP)
  React.useEffect(() => {
    if (!jobsState?.subscribe || !jobsState?.getSnapshot) return
    // Reuse rosters the host is already watching. Other sessions use the
    // persisted job events, without opening a stream per historical session.
    const sync = () => {
      const counts = new Map()
      for (const [owner, rows] of Object.entries(jobsState.getSnapshot()?.rows ?? {})) {
        const own = rows.filter(job => job.owner === owner)
        if (own.length) counts.set(owner, own.filter(job => job.status === 'running' || job.status === 'stopping').length)
      }
      setLiveJobs(prev => counts.size === prev.size && [...counts].every(([id, n]) => prev.get(id) === n) ? prev : counts)
    }
    sync()
    return jobsState.subscribe(sync)
  }, [jobsState])
  const liveTimestampsRef = React.useRef(undefined)
  if (liveTimestampsRef.current === undefined) liveTimestampsRef.current = new Map()

  const [draftTick, setDraftTick] = React.useState(0)
  React.useEffect(() => {
    const bump = () => setDraftTick((n) => n + 1)
    const u1 = subscribeDraftState(bump)
    const u2 = subscribeDraftSortMode(bump)
    const u3 = subscribeSideUsage(bump)
    return () => { u1(); u2(); u3() }
  }, [])

  const projected = React.useMemo(() => {
    const liveMap = syncLiveTimestamps(liveTimestampsRef.current, sessions, statuses, archived)
    const result = typeof projectActivity === 'function'
      ? projectActivity(items, sessions, statuses, archived, liveMap, {
        projections,
        sideUsage: getSideUsage(),
        hiddenSides: getHiddenSides(),
        bgJobsMap: liveJobs,
        draftMap: getActiveDraftMap(),
        draftSortMode: getDraftSortMode(),
      })
      : null
    return {
      counts: result?.counts instanceof Map ? result.counts : EMPTY_MAP,
      workspaceExtras: result?.workspaceExtras ?? EMPTY_MAP,
      dimensions: result?.dimensions ?? EMPTY_MAP,
      rows: Array.isArray(result?.rows) ? result.rows : EMPTY_ITEMS,
    }
  }, [items, sessions, projections, statuses, archived, draftTick, liveJobs])
  React.useEffect(() => publishActivity(projected.rows, getActiveDraftMap()), [projected.rows, draftTick])
  const marks = React.useMemo(() => workspaceMarks(projected, clockNow), [projected, clockNow])

  const totals = React.useMemo(() => {
    let running = 0
    let unread = 0
    let waiting = 0
    for (const entry of projected.counts.values()) {
      waiting += entry?.waiting ?? 0
      running += entry?.running ?? 0
      unread += entry?.unread ?? 0
    }
    let failed = 0
    for (const entry of projected.workspaceExtras.values()) failed += entry.failed
    return { running, unread, waiting, failed }
  }, [projected.counts, projected.workspaceExtras])

  const [mode, setMode] = React.useState(VIEW_MODE.WORKSPACES)
  const [activityView, setActivityView] = React.useState('grouped')
  const [visibleLimit, setVisibleLimit] = React.useState(LIMITS.INITIAL_PAGE_SIZE)
  const [readCollapsed, setReadCollapsed] = React.useState(readInitialCollapsed)
  const [anchors, setAnchors] = React.useState(() => ({
    switcherHost: null,
    messagesHost: null,
    listArea: null,
    header: null,
    workspaceRows: EMPTY_ITEMS,
  }))

  const modeRef = React.useRef(mode)
  modeRef.current = mode
  const anchorsRef = React.useRef(anchors)
  anchorsRef.current = anchors
  const tabRefs = React.useRef({ [VIEW_MODE.WORKSPACES]: null, [VIEW_MODE.MESSAGES]: null })
  const listContainerRef = React.useRef(null)
  const stickyRef = React.useRef(null)
  if (stickyRef.current === null && typeof createStickyProjectController === 'function') {
    stickyRef.current = createStickyProjectController()
  }
  const savedScrollRef = React.useRef({
    [VIEW_MODE.WORKSPACES]: 0,
    [VIEW_MODE.MESSAGES]: 0,
  })
  const switchingScrollRef = React.useRef(false)

  const handleModeChange = React.useCallback((nextMode) => {
    if (nextMode === modeRef.current) return
    const listArea = anchorsRef.current.listArea
    if (listArea) savedScrollRef.current[modeRef.current] = listArea.scrollTop
    switchingScrollRef.current = true
    setMode(nextMode)
  }, [])

  React.useEffect(() => {
    if (!isWide || typeof window === 'undefined') return undefined
    const onEnsureWorkspaces = () => {
      handleModeChange(VIEW_MODE.WORKSPACES)
    }
    window.addEventListener(DOM_ATTRS.ENSURE_WORKSPACES_EVENT, onEnsureWorkspaces)
    return () => {
      window.removeEventListener(DOM_ATTRS.ENSURE_WORKSPACES_EVENT, onEnsureWorkspaces)
    }
  }, [isWide, handleModeChange])

  const focusMessagesList = React.useCallback(() => {
    const firstRow = listContainerRef.current?.querySelector(`.${CLS.MSG_ROW}`)
    if (firstRow && typeof firstRow.focus === 'function') firstRow.focus()
  }, [])

  const returnToTabs = React.useCallback(() => {
    const tab = tabRefs.current[modeRef.current]
    if (tab && typeof tab.focus === 'function') tab.focus()
  }, [])

  const handleLoadMore = React.useCallback(() => {
    setVisibleLimit(limit => limit + LIMITS.PAGE_STEP)
  }, [])

  const handleToggleReadCollapsed = React.useCallback(() => {
    setReadCollapsed((prev) => {
      const next = !prev
      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(DOM_ATTRS.READ_COLLAPSED_KEY, next ? 'true' : 'false')
        }
      } catch { /* ignore storage errors */ }
      return next
    })
  }, [])

  // Expire recent completion highlights even in the workspace view.
  React.useEffect(() => {
    if (!isWide || (mode !== VIEW_MODE.MESSAGES && !marks.done.length) || typeof document === 'undefined') return undefined
    setClockNow(Date.now())
    const tick = () => {
      if (!document.hidden) setClockNow(Date.now())
    }
    const timer = setInterval(tick, LIMITS.TIME_TICK_MS)
    document.addEventListener('visibilitychange', tick)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [isWide, mode, marks.done.length])

  // Track active tab scroll position continuously while settled in that tab.
  React.useEffect(() => {
    const { listArea } = anchors
    if (!isWide || !listArea) return undefined
    const onListScroll = () => {
      if (switchingScrollRef.current) return
      savedScrollRef.current[modeRef.current] = listArea.scrollTop
    }
    listArea.addEventListener('scroll', onListScroll, { passive: true })
    return () => {
      listArea.removeEventListener('scroll', onListScroll)
    }
  }, [isWide, anchors.listArea])

  // Non-destructive view toggle: hides/reveals native tree rows and restores saved scroll offset per tab.
  React.useLayoutEffect(() => {
    const { listArea, header } = anchors
    if (!isWide) {
      if (listArea) listArea.removeAttribute(DOM_ATTRS.VIEW)
      if (header) header.removeAttribute(DOM_ATTRS.HEADER_HIDDEN)
      switchingScrollRef.current = false
      return undefined
    }

    if (header) {
      if (mode === VIEW_MODE.MESSAGES) header.setAttribute(DOM_ATTRS.HEADER_HIDDEN, 'true')
      else header.removeAttribute(DOM_ATTRS.HEADER_HIDDEN)
    }
    const targetTop = savedScrollRef.current[mode] ?? 0
    const suspended = []
    if (listArea) {
      if (mode === VIEW_MODE.MESSAGES) {
        // Native hover cards live outside the tree. DSH dismisses them when
        // their anchor's ancestors become inert, before the anchor disappears.
        for (const child of listArea.children) {
          if (child.hasAttribute(DOM_ATTRS.MESSAGES_HOST) || child.hasAttribute('inert')) continue
          child.setAttribute('inert', '')
          suspended.push(child)
        }
        listArea.setAttribute(DOM_ATTRS.VIEW, DOM_ATTRS.VIEW_MESSAGES)
      } else listArea.removeAttribute(DOM_ATTRS.VIEW)
      if (listArea.scrollTop !== targetTop) listArea.scrollTop = targetTop
    }
    stickyRef.current?.sync(listArea, isWide && mode === VIEW_MODE.WORKSPACES)

    let rafId = 0
    if (listArea && typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      rafId = window.requestAnimationFrame(() => {
        rafId = 0
        if (modeRef.current === mode && targetTop > 0 && listArea.scrollTop === 0 && listArea.scrollHeight > listArea.clientHeight) {
          listArea.scrollTop = targetTop
          stickyRef.current?.sync(listArea, mode === VIEW_MODE.WORKSPACES)
        }
        switchingScrollRef.current = false
      })
    } else {
      switchingScrollRef.current = false
    }

    return () => {
      for (const child of suspended) child.removeAttribute('inert')
      if (rafId !== 0 && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId)
      }
      switchingScrollRef.current = false
    }
  }, [isWide, mode, anchors.listArea, anchors.header])

  // Idempotent portal-host attachment + MutationObserver for native sidebar DOM nodes.
  React.useEffect(() => {
    if (typeof document === 'undefined') return undefined
    if (!isWide) {
      stickyRef.current?.dispose()
      clearInjectedNodes()
      setAnchors({
        switcherHost: null,
        messagesHost: null,
        listArea: null,
        header: null,
        workspaceRows: EMPTY_ITEMS,
      })
      return undefined
    }

    let rafId = 0
    let region = null

    const syncHosts = () => {
      const rootScope = document.querySelector(DOM_ATTRS.NATIVE_SCROLLPORT) || document
      const header = rootScope.querySelector(DOM_ATTRS.NATIVE_HEADER) || document.querySelector(DOM_ATTRS.NATIVE_HEADER)
      const listArea = rootScope.querySelector(DOM_ATTRS.NATIVE_LIST_AREA) || document.querySelector(DOM_ATTRS.NATIVE_LIST_AREA)
      region = rootScope === document ? (header ?? listArea)?.parentElement : rootScope

      let switcherHost = null
      if (header && header.parentElement) {
        switcherHost = findDirectChild(header.parentElement, DOM_ATTRS.SWITCHER_HOST)
        if (!switcherHost) {
          switcherHost = document.createElement('div')
          switcherHost.className = CLS.SWITCHER_HOST
          switcherHost.setAttribute(DOM_ATTRS.SWITCHER_HOST, '')
          header.parentElement.insertBefore(switcherHost, header)
        } else if (switcherHost.nextElementSibling !== header) {
          header.parentElement.insertBefore(switcherHost, header)
        }
      }

      let messagesHost = null
      if (listArea) {
        messagesHost = findDirectChild(listArea, DOM_ATTRS.MESSAGES_HOST)
        if (!messagesHost) {
          messagesHost = document.createElement('div')
          messagesHost.setAttribute(DOM_ATTRS.MESSAGES_HOST, '')
          listArea.appendChild(messagesHost)
        }
      }

      const workspaceRows = []
      if (listArea) {
        for (const row of listArea.querySelectorAll(DOM_ATTRS.NATIVE_WS_ROW)) {
          const rowKey = row.getAttribute('data-row-key') || ''
          if (!rowKey.startsWith(DOM_ATTRS.WS_ROW_PREFIX)) continue
          const key = rowKey.slice(DOM_ATTRS.WS_ROW_PREFIX.length)
          let hostEl = findDirectChild(row, DOM_ATTRS.WS_HOST)
          if (!hostEl) {
            hostEl = document.createElement('span')
            hostEl.setAttribute(DOM_ATTRS.WS_HOST, '')
            row.appendChild(hostEl)
          }
          if (row.getAttribute(DOM_ATTRS.WS_ROW_FLAG) !== 'true') {
            row.setAttribute(DOM_ATTRS.WS_ROW_FLAG, 'true')
          }
          workspaceRows.push({ key, hostEl })
        }
      }

      setAnchors((prev) => {
        if (
          prev.switcherHost === switcherHost
          && prev.messagesHost === messagesHost
          && prev.listArea === listArea
          && prev.header === header
          && sameWorkspaceRows(prev.workspaceRows, workspaceRows)
        ) {
          return prev
        }
        return { switcherHost, messagesHost, listArea, header, workspaceRows }
      })
      stickyRef.current?.sync(listArea, isWide && modeRef.current === VIEW_MODE.WORKSPACES)
    }

    const scheduleSync = () => {
      if (rafId !== 0) return
      rafId = window.requestAnimationFrame(() => {
        rafId = 0
        measureClientPerf('workspaceStatus.syncHosts', syncHosts)
      })
    }

    syncHosts()

    let observer = null
    if (document.body && typeof MutationObserver === 'function') {
      observer = watchSidebarRows(scheduleSync, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-row-key', 'aria-expanded'],
      }, mutation => (!region?.isConnected || region.contains(mutation.target)) && !isManagedMutation(mutation))
    }

    return () => {
      if (rafId !== 0) window.cancelAnimationFrame(rafId)
      if (observer) observer.disconnect()
      stickyRef.current?.dispose()
      clearInjectedNodes()
    }
  }, [isWide])

  const hasActivity = totals.failed > 0 || totals.waiting > 0 || totals.running > 0 || totals.unread > 0
  const canPortal = typeof createPortal === 'function'

  return React.createElement(
    React.Fragment,
    null,
    React.createElement(
      'style',
      { 'data-plugin-css': SLOT_CONFIG.STYLE_ID },
      BASE_WORKBENCH_CSS + rowFallbackCss(marks),
    ),
    hasActivity && React.createElement(
      'span',
      { className: CLS.SR },
      describe(projected, totals, titleMap),
    ),
    canPortal && isWide && anchors.switcherHost && createPortal(
      React.createElement(ViewSwitcher, {
        mode,
        onChange: handleModeChange,
        totalRunning: totals.running,
        totalUnread: totals.unread,
        totalWaiting: totals.waiting,
        tabRefs,
        onFocusMessagesList: focusMessagesList,
      }),
      anchors.switcherHost,
    ),
    canPortal && isWide && mode === VIEW_MODE.MESSAGES && anchors.messagesHost && createPortal(
      React.createElement(MessagesView, {
        rows: projected.rows,
        activityView,
        onActivityView: value => {
          setActivityView(value)
          setVisibleLimit(LIMITS.INITIAL_PAGE_SIZE)
          if (listContainerRef.current) listContainerRef.current.scrollTop = 0
        },
        sessions,
        statuses,
        currentId,
        now: clockNow,
        visibleLimit,
        readCollapsed,
        onToggleReadCollapsed: handleToggleReadCollapsed,
        onLoadMore: handleLoadMore,
        onSelectSession: openSession,
        listContainerRef,
        onReturnToTabs: returnToTabs,
      }),
      anchors.messagesHost,
    ),
    canPortal && isWide && mode === VIEW_MODE.WORKSPACES && anchors.workspaceRows.map((entry) => {
      const counts = projected.counts.get(entry.key)
      const extras = projected.workspaceExtras?.get(entry.key)
      const dimensions = projected.dimensions.get(entry.key)
      const bgWaiting = extras?.bgWaiting ?? 0
      const running = extras ? extras.selfRunning : (counts?.running ?? 0)
      const unread = counts?.unread ?? 0
      const waiting = counts?.waiting ?? 0
      const failed = extras?.failed ?? 0
      const recentDone = isFresh(dimensions?.latestDone, clockNow)
      if (running <= 0 && bgWaiting <= 0 && unread <= 0 && waiting <= 0 && failed <= 0 && !recentDone && !dimensions?.drafts) return null
      return createPortal(
        React.createElement(WorkspaceRowTail, {
          running,
          bgWaiting,
          dimensions,
          unread,
          waiting,
          failed,
          recentDone,
        }),
        entry.hostEl,
        entry.key || '__ungrouped__',
      )
    }),
  )
}

export function apply(ctx) {
  ctx.effect(() => () => cancelSidechatOpen(ctx), 'workbench: cancel pending side chat')
  ctx.slots.inject(SLOT_CONFIG.SLOT, () =>
    ctx.slots.register(
      {
        name: SLOT_CONFIG.SLOT,
        id: SLOT_CONFIG.ENTRY_ID,
        order: SLOT_CONFIG.ORDER,
        inject: () => ({
          openSession: sessionId => openNativeSession(ctx, sessionId),
          sidebarRight: ctx.get('sidebarRight'),
          jobsState: ctx.get?.('jobs')?.state,
        }),
      },
      WorkspaceStatus,
    ),
  )
}
