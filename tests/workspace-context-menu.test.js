import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'react') {
      return { url: 'virtual:react-ws-menu', shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url === 'virtual:react-ws-menu') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          export function createElement(type, props, ...children) {
            const merged = { ...(props || {}) }
            if (children.length > 0) merged.children = children
            return { type, props: merged }
          }
          export default { createElement }
        `,
      }
    }
    return nextLoad(url, context)
  },
})

const {
  WORKSPACE_MENU_ICONS,
  WORKSPACE_MENU_IDS,
  WORKSPACE_MENU_ORDERS,
  activeWorkspaceMenuLanguage,
  canCreateSessionInWorkspace,
  copyTextToClipboard,
  installWorkspaceMenuIcons,
  registerWorkspaceContextMenus,
  resolveWorkspaceFolderPath,
} = await import('../src/manager/client/workspace-menus.jsx')

function makeObservable(initial) {
  let value = initial
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    subscribe: (fn) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    set: (next) => {
      value = next
      for (const fn of listeners) fn()
    },
  }
}

function createHarness({
  locale = 'zh-CN',
  allowCreate = true,
  workspaces = [{ workspaceId: 'ws-1', path: '/srv/projects/alpha', title: 'Alpha' }],
  withStartSession = true,
  withOpenWorkspace = true,
} = {}) {
  const registered = []
  const effects = []
  const slotIcons = []
  const started = []
  const opened = []
  const svcNotices = []
  const fallbackNotices = []

  const localeStore = makeObservable({ active: locale })
  const accessStore = makeObservable(allowCreate)
  const workspacesStore = makeObservable({ items: workspaces })

  const services = {
    locale: localeStore,
    remoteAccess: {
      source: (kind, id, endpoint) => {
        if (kind === 'workspace' && endpoint === 'session/create') return accessStore
        return makeObservable(true)
      },
    },
    uiWorkspace: {
      ...(withStartSession ? { startSession: (wsId) => started.push(wsId) } : {}),
      ...(withOpenWorkspace ? { openWorkspace: async (wsId) => opened.push(wsId) } : {}),
    },
    workspaces: { list: workspacesStore },
  }

  const ctx = {
    get: (name) => services[name] ?? null,
    effect: (fn, label) => {
      const cleanup = fn()
      effects.push({ label, cleanup })
      return cleanup
    },
    slots: {
      inject: (_slot, factory) => {
        const gen = factory()
        if (gen && typeof gen[Symbol.iterator] === 'function') {
          for (const item of gen) slotIcons.push(item)
        }
      },
      register: (meta, component) => ({ meta, component }),
    },
  }

  const svc = {
    register: (contribution) => {
      registered.push(contribution)
      return () => {}
    },
    notify: (text, success) => {
      svcNotices.push({ text, success })
    },
  }

  registerWorkspaceContextMenus(ctx, svc, {
    notify: (text, kind) => fallbackNotices.push({ text, kind }),
  })
  installWorkspaceMenuIcons(ctx)

  const resolveAll = (target) => {
    const sorted = [...registered]
      .filter((p) => p.target === 'workspace')
      .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
    return sorted.flatMap((p) => p.resolve(target, new AbortController().signal))
  }

  return {
    registered,
    effects,
    slotIcons,
    started,
    opened,
    svcNotices,
    fallbackNotices,
    localeStore,
    accessStore,
    workspacesStore,
    resolveAll,
  }
}

test('new session item is ordered first ahead of rename, copy path, and delete', () => {
  const h = createHarness()
  // Simulate DSH built-in workspace menu contributions alongside ours.
  const combined = [
    ...h.registered,
    { id: 'workspace.rename', target: 'workspace', order: 100, resolve: () => [{ id: 'rename', label: '重命名' }] },
    { id: 'workspace.delete', target: 'workspace', order: 300, resolve: () => [{ id: 'delete', label: '删除工作区', danger: true }] },
  ].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))

  const target = { workspaceId: 'ws-1', path: '/srv/projects/alpha', displayTitle: 'Alpha' }
  const items = combined.flatMap((p) => p.resolve(target, new AbortController().signal))

  assert.equal(items[0].id, 'new-session')
  assert.equal(items[0].label, '新会话')
  assert.deepEqual(items.map((x) => x.id), ['new-session', 'rename', 'copy-path', 'delete'])
  assert.equal(items[2].label, '复制文件夹路径')
  assert.ok(WORKSPACE_MENU_ORDERS.NEW_SESSION < 100)
  assert.ok(WORKSPACE_MENU_ORDERS.COPY_PATH > 100 && WORKSPACE_MENU_ORDERS.COPY_PATH < 300)
})

test('new session invokes uiWorkspace.startSession and falls back to openWorkspace', async () => {
  const h1 = createHarness()
  const target = { workspaceId: 'ws-1', path: '/srv/projects/alpha', displayTitle: 'Alpha' }
  const items1 = h1.resolveAll(target)
  await items1[0].run()
  assert.deepEqual(h1.started, ['ws-1'])

  const h2 = createHarness({ withStartSession: false, withOpenWorkspace: true })
  const items2 = h2.resolveAll(target)
  await items2[0].run()
  assert.deepEqual(h2.opened, ['ws-1'])
})

test('new session respects session/create permission and missing uiWorkspace', () => {
  const denied = createHarness({ allowCreate: false })
  const target = { workspaceId: 'ws-1', path: '/srv/projects/alpha', displayTitle: 'Alpha' }
  assert.deepEqual(denied.resolveAll(target).map((x) => x.id), ['copy-path'])

  const noUi = createHarness({ withStartSession: false, withOpenWorkspace: false })
  const first = noUi.resolveAll(target)[0]
  assert.equal(first.id, 'new-session')
  assert.equal(first.disabled, true)
  assert.equal(canCreateSessionInWorkspace(null, 'ws-1'), true)
})

test('copy folder path copies target path or falls back to workspaces list and notifies', async () => {
  const h = createHarness({
    workspaces: [{ workspaceId: 'ws-2', path: '/home/dev/beta', title: 'Beta' }],
  })
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const copiedValues = []
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      clipboard: {
        writeText: async (txt) => {
          copiedValues.push(txt)
        },
      },
    },
  })
  try {
    const copyFromTarget = h.resolveAll({ workspaceId: 'ws-1', path: '/srv/projects/alpha', displayTitle: 'Alpha' })[1]
    await copyFromTarget.run()
    assert.deepEqual(copiedValues, ['/srv/projects/alpha'])
    assert.deepEqual(h.svcNotices, [{ text: '已复制文件夹路径', success: true }])

    const copyFromList = h.resolveAll({ workspaceId: 'ws-2', displayTitle: 'Beta' })[1]
    await copyFromList.run()
    assert.deepEqual(copiedValues, ['/srv/projects/alpha', '/home/dev/beta'])
  } finally {
    if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav)
    else delete globalThis.navigator
  }
})

test('copyTextToClipboard falls back to document.execCommand and reports failure cleanly', async () => {
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document')

  const appended = []
  let execResult = true
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      clipboard: {
        writeText: async () => { throw new Error('denied') },
      },
    },
  })
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      body: {
        appendChild: (el) => appended.push(el),
      },
      createElement: () => ({
        value: '',
        style: {},
        setAttribute: () => {},
        select: () => {},
        remove: () => {},
      }),
      execCommand: () => execResult,
    },
  })

  try {
    assert.equal(await copyTextToClipboard('/tmp/proj'), true)
    assert.equal(appended.length, 1)
    assert.equal(appended[0].value, '/tmp/proj')

    execResult = false
    assert.equal(await copyTextToClipboard('/tmp/proj'), false)
    assert.equal(await copyTextToClipboard(''), false)
  } finally {
    if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav)
    else delete globalThis.navigator
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc)
    else delete globalThis.document
  }
})

test('english locale switches labels and icon slot registers both menu icons', () => {
  const h = createHarness({ locale: 'en' })
  const target = { workspaceId: 'ws-1', path: '/srv/projects/alpha', displayTitle: 'Alpha' }
  const items = h.resolveAll(target)
  assert.equal(items[0].label, 'New Session')
  assert.equal(items[1].label, 'Copy folder path')
  assert.equal(activeWorkspaceMenuLanguage({ getSnapshot: () => ({ active: 'zh-CN' }) }), 'zh')
  assert.equal(activeWorkspaceMenuLanguage({ getSnapshot: () => ({ active: 'en' }) }), 'en')

  assert.equal(h.slotIcons.length, 2)
  assert.deepEqual(
    h.slotIcons.map((entry) => entry.meta.key),
    [WORKSPACE_MENU_ICONS.NEW_SESSION, WORKSPACE_MENU_ICONS.COPY_PATH],
  )
  for (const entry of h.slotIcons) {
    const svg = entry.component()
    assert.equal(svg.type, 'svg')
  }
  assert.equal(resolveWorkspaceFolderPath({}, null), '')
  assert.equal(
    h.registered.some((r) => r.id === WORKSPACE_MENU_IDS.NEW_SESSION && r.target === 'workspace'),
    true,
  )
  assert.equal(
    h.registered.some((r) => r.id === WORKSPACE_MENU_IDS.COPY_PATH && r.target === 'workspace'),
    true,
  )
})

test('built client bundle includes workspace context menu labels', () => {
  let lib
  try { lib = readFileSync(join(import.meta.dirname, '../lib/client.js'), 'utf8') } catch { return }
  const esc = (s) => [...s].map((c) => c.codePointAt(0) > 127 ? '\\u' + c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0') : c).join('')
  assert.ok(lib.includes(WORKSPACE_MENU_IDS.NEW_SESSION), 'lib/client.js missing workspace new-session id')
  assert.ok(lib.includes(WORKSPACE_MENU_IDS.COPY_PATH), 'lib/client.js missing workspace copy-path id')
  assert.ok(lib.includes(esc('复制文件夹路径')), 'lib/client.js missing 复制文件夹路径')
})
