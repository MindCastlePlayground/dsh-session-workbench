/**
 * Workspace (project folder) context-menu contributions (`target: 'workspace'`):
 * - "新会话" / "New Session" at order 10 (always 1st, before built-in rename at 100)
 * - "复制文件夹路径" / "Copy folder path" at order 200 (between rename and delete at 300)
 */

import React from 'react'

const h = React.createElement

export const WORKSPACE_MENU_IDS = Object.freeze({
  NEW_SESSION: 'dsm.workspace-new-session',
  COPY_PATH: 'dsm.workspace-copy-path',
})

export const WORKSPACE_MENU_ORDERS = Object.freeze({
  NEW_SESSION: 10,
  COPY_PATH: 200,
})

export const WORKSPACE_MENU_ICONS = Object.freeze({
  NEW_SESSION: 'dsm.newSession',
  COPY_PATH: 'dsm.copyPath',
})

const COPY = Object.freeze({
  zh: {
    newSession: '新会话',
    newSessionFailed: '新建会话失败',
    copyFolderPath: '复制文件夹路径',
    folderPathCopied: '已复制文件夹路径',
    copyFolderPathFailed: '复制文件夹路径失败',
    copyFolderPathFailedPrefix: '复制失败，路径：',
  },
  en: {
    newSession: 'New Session',
    newSessionFailed: 'Failed to start session',
    copyFolderPath: 'Copy folder path',
    folderPathCopied: 'Folder path copied',
    copyFolderPathFailed: 'Failed to copy folder path',
    copyFolderPathFailedPrefix: 'Copy failed, path: ',
  },
})

export function activeWorkspaceMenuLanguage(localeSvc) {
  try {
    const active = localeSvc?.getSnapshot?.()?.active
    if (typeof active === 'string' && active) return /^zh/i.test(active) ? 'zh' : 'en'
  } catch (e) { /* fall back to document/navigator */ }
  if (typeof document !== 'undefined') {
    const lang = document.documentElement?.lang
    if (typeof lang === 'string' && lang) return /^zh/i.test(lang) ? 'zh' : 'en'
  }
  if (typeof navigator !== 'undefined' && typeof navigator.language === 'string') {
    return /^zh/i.test(navigator.language) ? 'zh' : 'en'
  }
  return 'zh'
}

export function resolveWorkspaceFolderPath(target, workspacesSvc) {
  if (target && typeof target.path === 'string' && target.path) return target.path
  const wsId = target && target.workspaceId != null ? String(target.workspaceId) : ''
  if (!wsId) return ''
  try {
    const items = workspacesSvc?.list?.getSnapshot?.()?.items
    if (!Array.isArray(items)) return ''
    const hit = items.find((item) => item && String(item.workspaceId) === wsId)
    return hit && typeof hit.path === 'string' ? hit.path : ''
  } catch (e) {
    return ''
  }
}

export function canCreateSessionInWorkspace(remoteAccessSvc, workspaceId) {
  if (!remoteAccessSvc || typeof remoteAccessSvc.source !== 'function') return true
  try {
    const source = remoteAccessSvc.source('workspace', workspaceId, 'session/create')
    if (!source || typeof source.getSnapshot !== 'function') return true
    return Boolean(source.getSnapshot())
  } catch (e) {
    return true
  }
}

export async function copyTextToClipboard(text) {
  const str = String(text == null ? '' : text)
  if (!str) return false
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(str)
      return true
    }
  } catch (e) { /* fall through to textarea copy */ }
  if (typeof document === 'undefined' || !document.body) return false
  try {
    const ta = document.createElement('textarea')
    ta.value = str
    ta.setAttribute('readonly', '')
    ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0'
    document.body.appendChild(ta)
    ta.select()
    const ok = typeof document.execCommand === 'function' && document.execCommand('copy')
    ta.remove()
    return Boolean(ok)
  } catch (e) {
    return false
  }
}

function NewSessionMenuIcon() {
  return h(
    'svg',
    { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true', focusable: 'false' },
    h('path', {
      d: 'M8.5 2.5H4.2A1.7 1.7 0 0 0 2.5 4.2v7.6a1.7 1.7 0 0 0 1.7 1.7h7.6a1.7 1.7 0 0 0 1.7-1.7V7.5',
      stroke: 'currentColor',
      strokeWidth: '1.35',
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    }),
    h('path', {
      d: 'M11.6 2.2a1.25 1.25 0 0 1 1.77 1.77L8.1 9.24l-2.3.53.53-2.3 5.27-5.27z',
      stroke: 'currentColor',
      strokeWidth: '1.35',
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    }),
  )
}

function CopyPathMenuIcon() {
  return h(
    'svg',
    { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true', focusable: 'false' },
    h('rect', {
      x: 5.5,
      y: 5.5,
      width: 8,
      height: 8,
      rx: 1.5,
      stroke: 'currentColor',
      strokeWidth: '1.35',
    }),
    h('path', {
      d: 'M10.5 5.5V4A1.5 1.5 0 0 0 9 2.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5',
      stroke: 'currentColor',
      strokeWidth: '1.35',
      strokeLinecap: 'round',
    }),
  )
}

export function installWorkspaceMenuIcons(ctx) {
  if (!ctx || !ctx.slots || typeof ctx.slots.inject !== 'function' || typeof ctx.slots.register !== 'function') {
    return
  }
  ctx.slots.inject('contextMenu.icon', function* () {
    yield ctx.slots.register({ name: 'contextMenu.icon', key: WORKSPACE_MENU_ICONS.NEW_SESSION }, NewSessionMenuIcon)
    yield ctx.slots.register({ name: 'contextMenu.icon', key: WORKSPACE_MENU_ICONS.COPY_PATH }, CopyPathMenuIcon)
  })
}

export function registerWorkspaceContextMenus(ctx, svc, { notify } = {}) {
  if (!ctx || !svc || typeof svc.register !== 'function' || typeof ctx.effect !== 'function') {
    return false
  }
  const safeGet = (name) => {
    try { return typeof ctx.get === 'function' ? ctx.get(name) || null : null } catch (e) { return null }
  }
  const copyFor = () => COPY[activeWorkspaceMenuLanguage(safeGet('locale'))]
  const isObservable = (s) => Boolean(s && typeof s.getSnapshot === 'function' && typeof s.subscribe === 'function')
  const notifyFeedback = (text, success) => {
    if (typeof svc.notify === 'function') {
      try {
        svc.notify(text, Boolean(success))
        return
      } catch (e) { /* fall back to floating toast */ }
    }
    if (typeof notify === 'function') notify(text, success ? 'ok' : 'err')
  }

  ctx.effect(() => svc.register({
    id: WORKSPACE_MENU_IDS.NEW_SESSION,
    target: 'workspace',
    order: WORKSPACE_MENU_ORDERS.NEW_SESSION,
    observe: (target) => {
      const sources = []
      const locale = safeGet('locale')
      if (isObservable(locale)) sources.push(locale)
      const remoteAccess = safeGet('remoteAccess')
      if (target && target.workspaceId != null && remoteAccess && typeof remoteAccess.source === 'function') {
        try {
          const src = remoteAccess.source('workspace', target.workspaceId, 'session/create')
          if (isObservable(src)) sources.push(src)
        } catch (e) { /* optional access source */ }
      }
      return sources
    },
    resolve: (target) => {
      const wsId = target && target.workspaceId != null ? target.workspaceId : ''
      if (wsId === '') return []
      if (!canCreateSessionInWorkspace(safeGet('remoteAccess'), wsId)) return []
      const copy = copyFor()
      const uiWorkspace = safeGet('uiWorkspace')
      const canStart = Boolean(
        uiWorkspace && (typeof uiWorkspace.startSession === 'function' || typeof uiWorkspace.openWorkspace === 'function'),
      )
      if (!canStart) {
        return [{
          id: 'new-session',
          label: copy.newSession,
          icon: { key: WORKSPACE_MENU_ICONS.NEW_SESSION },
          disabled: true,
        }]
      }
      return [{
        id: 'new-session',
        label: copy.newSession,
        icon: { key: WORKSPACE_MENU_ICONS.NEW_SESSION },
        failureLabel: copy.newSessionFailed,
        run: () => {
          const ui = safeGet('uiWorkspace')
          if (ui && typeof ui.startSession === 'function') {
            ui.startSession(wsId)
            return
          }
          if (ui && typeof ui.openWorkspace === 'function') {
            return ui.openWorkspace(wsId)
          }
          throw new Error('uiWorkspace unavailable')
        },
      }]
    },
  }), 'dsm: workspace new session menu')

  ctx.effect(() => svc.register({
    id: WORKSPACE_MENU_IDS.COPY_PATH,
    target: 'workspace',
    order: WORKSPACE_MENU_ORDERS.COPY_PATH,
    observe: () => {
      const sources = []
      const locale = safeGet('locale')
      if (isObservable(locale)) sources.push(locale)
      const workspaces = safeGet('workspaces')
      if (workspaces && isObservable(workspaces.list)) sources.push(workspaces.list)
      return sources
    },
    resolve: (target) => {
      const copy = copyFor()
      const folderPath = resolveWorkspaceFolderPath(target, safeGet('workspaces'))
      if (!folderPath) {
        return [{
          id: 'copy-path',
          label: copy.copyFolderPath,
          icon: { key: WORKSPACE_MENU_ICONS.COPY_PATH },
          disabled: true,
        }]
      }
      return [{
        id: 'copy-path',
        label: copy.copyFolderPath,
        icon: { key: WORKSPACE_MENU_ICONS.COPY_PATH },
        failureLabel: copy.copyFolderPathFailed,
        run: async () => {
          const ok = await copyTextToClipboard(folderPath)
          if (!ok) {
            notifyFeedback(copy.copyFolderPathFailedPrefix + folderPath, false)
            return
          }
          notifyFeedback(copy.folderPathCopied, true)
        },
      }]
    },
  }), 'dsm: workspace copy path menu')

  return true
}
