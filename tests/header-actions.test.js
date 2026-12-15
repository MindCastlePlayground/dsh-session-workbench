import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { registerHooks } from 'node:module'
import { transformSync } from 'esbuild'

// Lightweight stateful React + DOM harness for HeaderActionsSeat.
const reactRuntime = {
  states: [],
  refs: [],
  memos: [],
  effects: [],
  layoutEffects: [],
  stateIdx: 0,
  refIdx: 0,
  memoIdx: 0,
  effectIdx: 0,
  layoutEffectIdx: 0,
  onStateChange: null,
  resetAll() {
    this.states = []
    this.refs = []
    this.memos = []
    this.effects = []
    this.layoutEffects = []
    this.stateIdx = 0
    this.refIdx = 0
    this.memoIdx = 0
    this.effectIdx = 0
    this.layoutEffectIdx = 0
    this.onStateChange = null
  },
  beginRender() {
    this.stateIdx = 0
    this.refIdx = 0
    this.memoIdx = 0
    this.effectIdx = 0
    this.layoutEffectIdx = 0
  },
  flushEffects() {
    for (const item of this.layoutEffects) {
      if (item && item.pending) {
        item.pending = false
        if (typeof item.cleanup === 'function') item.cleanup()
        item.cleanup = item.fn()
      }
    }
    for (const item of this.effects) {
      if (item && item.pending) {
        item.pending = false
        if (typeof item.cleanup === 'function') item.cleanup()
        item.cleanup = item.fn()
      }
    }
  },
}

function depsChanged(prev, next) {
  if (!prev || !next) return true
  if (prev.length !== next.length) return true
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true
  }
  return false
}

globalThis.__DSM_TEST_REACT__ = {
  createElement(type, props, ...children) {
    const merged = { ...(props || {}) }
    if (children.length === 1) merged.children = children[0]
    else if (children.length > 1) merged.children = children
    return { type, props: merged, key: merged.key === undefined ? null : merged.key }
  },
  jsx(type, props, key) {
    return { type, props: props || {}, key: key === undefined ? null : key }
  },
  jsxs(type, props, key) {
    return { type, props: props || {}, key: key === undefined ? null : key }
  },
  Fragment: Symbol('Fragment'),
  useState(init) {
    const idx = reactRuntime.stateIdx++
    if (!(idx in reactRuntime.states)) {
      reactRuntime.states[idx] = typeof init === 'function' ? init() : init
    }
    const setState = (updater) => {
      const prev = reactRuntime.states[idx]
      const next = typeof updater === 'function' ? updater(prev) : updater
      if (!Object.is(prev, next)) {
        reactRuntime.states[idx] = next
        if (typeof reactRuntime.onStateChange === 'function') reactRuntime.onStateChange()
      }
    }
    return [reactRuntime.states[idx], setState]
  },
  useRef(init) {
    const idx = reactRuntime.refIdx++
    if (!(idx in reactRuntime.refs)) reactRuntime.refs[idx] = { current: init }
    return reactRuntime.refs[idx]
  },
  useCallback(fn, deps) {
    const idx = reactRuntime.memoIdx++
    const prev = reactRuntime.memos[idx]
    if (!prev || depsChanged(prev.deps, deps)) {
      reactRuntime.memos[idx] = { value: fn, deps }
    }
    return reactRuntime.memos[idx].value
  },
  useMemo(fn, deps) {
    const idx = reactRuntime.memoIdx++
    const prev = reactRuntime.memos[idx]
    if (!prev || depsChanged(prev.deps, deps)) {
      reactRuntime.memos[idx] = { value: fn(), deps }
    }
    return reactRuntime.memos[idx].value
  },
  useEffect(fn, deps) {
    const idx = reactRuntime.effectIdx++
    const prev = reactRuntime.effects[idx]
    if (!prev || depsChanged(prev.deps, deps)) {
      reactRuntime.effects[idx] = { fn, deps, cleanup: prev?.cleanup, pending: true }
    }
  },
  useLayoutEffect(fn, deps) {
    const idx = reactRuntime.layoutEffectIdx++
    const prev = reactRuntime.layoutEffects[idx]
    if (!prev || depsChanged(prev.deps, deps)) {
      reactRuntime.layoutEffects[idx] = { fn, deps, cleanup: prev?.cleanup, pending: true }
    }
  },
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'react' || specifier === 'react/jsx-runtime' || specifier === 'react-dom') {
      return { url: `virtual:${specifier}`, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url === 'virtual:react') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          const R = globalThis.__DSM_TEST_REACT__
          export const createElement = R.createElement
          export const Fragment = R.Fragment
          export const useState = R.useState
          export const useEffect = R.useEffect
          export const useLayoutEffect = R.useLayoutEffect
          export const useRef = R.useRef
          export const useMemo = R.useMemo
          export const useCallback = R.useCallback
          export default R
        `,
      }
    }
    if (url === 'virtual:react/jsx-runtime') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          const R = globalThis.__DSM_TEST_REACT__
          export const jsx = R.jsx
          export const jsxs = R.jsxs
          export const Fragment = R.Fragment
        `,
      }
    }
    if (url === 'virtual:react-dom') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          export function createPortal(el, target) { return { portal: true, el, target } }
          export default { createPortal }
        `,
      }
    }
    if (url.endsWith('.jsx')) {
      const code = readFileSync(fileURLToPath(url), 'utf8')
      const transformed = transformSync(code, { loader: 'jsx', jsx: 'automatic', format: 'esm' })
      return { format: 'module', shortCircuit: true, source: transformed.code }
    }
    return nextLoad(url, context)
  },
})

function makeEl(tagName, text = '') {
  const listeners = new Map()
  const attrs = new Map()
  const el = {
    tagName: tagName.toUpperCase(),
    textContent: text,
    children: [],
    parentElement: null,
    parentNode: null,
    nextSibling: null,
    nextElementSibling: null,
    isConnected: true,
    dataset: {},
    className: '',
    style: {},
    getBoundingClientRect: () => ({ top: 0, left: 0, bottom: 24, right: 96, width: 96, height: 24 }),
    setAttribute(k, v) { attrs.set(k, String(v)) },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null },
    hasAttribute(k) { return attrs.has(k) },
    removeAttribute(k) { attrs.delete(k) },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn)
    },
    dispatchEvent(evt) {
      const event = { stopPropagation() {}, preventDefault() {}, ...evt, target: el, currentTarget: el }
      for (const fn of listeners.get(event.type) || []) fn(event)
    },
    appendChild(child) {
      return el.insertBefore(child, null)
    },
    insertBefore(child, refNode) {
      if (child.parentElement) child.parentElement.removeChild(child)
      const idx = refNode ? el.children.indexOf(refNode) : -1
      if (idx >= 0) el.children.splice(idx, 0, child)
      else el.children.push(child)
      child.parentElement = el
      child.parentNode = el
      syncSiblings(el)
      return child
    },
    removeChild(child) {
      const idx = el.children.indexOf(child)
      if (idx >= 0) el.children.splice(idx, 1)
      child.parentElement = null
      child.parentNode = null
      child.nextSibling = null
      child.nextElementSibling = null
      syncSiblings(el)
      return child
    },
    remove() {
      if (el.parentElement) el.parentElement.removeChild(el)
    },
    querySelectorAll() { return [] },
    querySelector() { return null },
    contains(other) {
      let cur = other
      while (cur) {
        if (cur === el) return true
        cur = cur.parentElement
      }
      return false
    },
  }
  return el
}

function syncSiblings(parent) {
  for (let i = 0; i < parent.children.length; i += 1) {
    const next = parent.children[i + 1] || null
    parent.children[i].nextSibling = next
    parent.children[i].nextElementSibling = next
  }
}

function collectNodes(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) collectNodes(child, predicate, out)
    return out
  }
  if (node.portal) {
    collectNodes(node.el, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  const children = node.props?.children
  if (children !== undefined) collectNodes(children, predicate, out)
  return out
}

function collectText(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(collectText).join('')
  if (typeof node === 'object') {
    if (node.portal) return collectText(node.el)
    if (typeof node.type === 'function') return collectText(node.type(node.props))
    return collectText(node.props?.children)
  }
  return ''
}

const { installHeaderActionsIntegration } = await import('../src/manager/client/header-actions.jsx')

test('header rename controls use icon-only buttons with tooltips and never push trailing UI on hover', async () => {
  const prevDoc = globalThis.document
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevMut = globalThis.MutationObserver

  const head = makeEl('head')
  const body = makeEl('body')
  const titleCluster = makeEl('div')
  const nav = makeEl('nav')
  const crumbCurrent = makeEl('span')
  crumbCurrent.className = 'crumbCurrent'
  const titleSpan = makeEl('span', 'Initial Session Title')
  crumbCurrent.appendChild(titleSpan)
  nav.appendChild(crumbCurrent)
  const slotWrapper = makeEl('div')
  const toolbar = makeEl('div')
  slotWrapper.appendChild(toolbar)
  titleCluster.appendChild(nav)
  titleCluster.appendChild(slotWrapper)
  body.appendChild(titleCluster)

  globalThis.document = {
    documentElement: { lang: 'zh-CN' },
    head,
    body,
    createElement: (tag) => makeEl(tag),
    querySelector: () => null,
  }
  globalThis.requestAnimationFrame = (cb) => {
    cb()
    return 1
  }
  globalThis.cancelAnimationFrame = () => {}
  globalThis.MutationObserver = class {
    observe() {}
    disconnect() {}
  }

  try {
    reactRuntime.resetAll()
    const effects = []
    let registeredSeat = null
    const renamedCalls = []

    const ctx = {
      effect(fn) {
        effects.push(fn())
      },
      slots: {
        register(_opts, Comp) {
          registeredSeat = Comp
          return Comp
        },
        inject(_name, factory) {
          factory()
          return () => {}
        },
      },
      get(key) {
        if (key === 'sessions') {
          return {
            using: async (sid, _opts, fn) => {
              const value = await fn({
                binding: {
                  session: {
                    rename: async (nextTitle) => {
                      renamedCalls.push({ sid, nextTitle })
                      return { ok: true, value: { title: nextTitle } }
                    },
                  },
                },
              })
              return value
            },
          }
        }
        return null
      },
    }

    installHeaderActionsIntegration(ctx, {
      getSessionSizeBytes: () => 2048,
      getAuthoritativeTitle: () => 'Initial Session Title',
      setAuthoritativeTitle: () => {},
    })

    assert.equal(typeof registeredSeat, 'function')
    const styleEl = head.children.find((el) => el.dataset.dsm === 'header-actions')
    assert.ok(styleEl, 'header-actions style element should be mounted')

    // CSS guarantees: match 28px header controls, with 26px buttons inside the inline editor.
    assert.match(styleEl.textContent, /\[data-dsm-hdr-rename-host\]\{[^}]*flex:0 0 auto/)
    assert.match(styleEl.textContent, /\.dsm-hdr-pin\{[^}]*width:28px;height:28px/)
    assert.match(styleEl.textContent, /\.dsm-hdr-rename-trigger\{[^}]*width:28px;height:28px/)
    assert.match(styleEl.textContent, /\.dsm-hdr-rename-btn\{[^}]*width:26px;height:26px/)
    assert.match(styleEl.textContent, /\.dsm-hdr-rename-cancel\{[^}]*width:26px;height:26px/)
    assert.match(styleEl.textContent, /\.dsm-hdr-acts\{[^}]*height:32px/)
    assert.match(styleEl.textContent, /\.dsm-hdr-act\{[^}]*width:28px;height:28px/)

    const seatProps = {
      sessionId: 'sess-1234567890',
      useWorkspaces: () => ({ archivedSessionIds: [], pinnedSessionIds: [] }),
      useSession: () => ({ title: 'Initial Session Title', blank: false }),
      useSessions: () => ({ title: 'Initial Session Title', blank: false }),
      useAccess: () => true,
    }

    let tree = null
    const render = () => {
      reactRuntime.beginRender()
      tree = registeredSeat(seatProps)
      // Connect ref for the stable inline toggle so useLayoutEffect finds titleCluster/navEl.
      const toolbarVNode = collectNodes(tree, (n) => n.props?.className?.includes('dsm-hdr-toggle'))[0]
      if (toolbarVNode?.props?.ref) toolbarVNode.props.ref.current = toolbar
      reactRuntime.flushEffects()
    }
    reactRuntime.onStateChange = render

    render()
    // Re-render once portals settle after useLayoutEffect attached pinHost & renameHost.
    render()

    const renameHost = crumbCurrent.children.find((el) => el.getAttribute('data-dsm-hdr-rename-host') === 'true')
    assert.ok(renameHost, 'renameHost should be mounted adjacent to titleSpan')
    assert.equal(titleSpan.getAttribute('data-dsm-title-editable'), 'true')

    // Compact headers relocate each shortcut once and keep inline rename on the title.
    const toggle = () => collectNodes(tree, (n) => n.props?.className?.includes('dsm-hdr-toggle'))[0]
    const actionsIn = (root) => collectNodes(root, (n) => n.props?.['data-dsm-hdr-act'])
      .map((n) => n.props['data-dsm-hdr-act']).sort()
    const initialActions = actionsIn(tree)
    assert.equal(toggle().props['aria-expanded'], false)
    toggle().props.onClick()
    assert.equal(toggle().props['aria-expanded'], true)
    const quickPanel = collectNodes(tree, (n) => n.props?.toolbar === true)[0]
    assert.deepEqual(actionsIn(quickPanel), initialActions.filter((name) => name !== 'rename'))
    assert.deepEqual(actionsIn(tree), initialActions)
    quickPanel.props.onClose()
    assert.equal(toggle().props['aria-expanded'], false)
    assert.deepEqual(actionsIn(tree), initialActions)

    const findRenamePortal = () => collectNodes(tree, (n) => n?.type === 'button' || n?.type === 'span' || n?.type === 'input')
    void findRenamePortal

    const getRenamePortalRoot = () => {
      const portals = []
      const walk = (n) => {
        if (!n || typeof n !== 'object') return
        if (Array.isArray(n)) return n.forEach(walk)
        if (n.portal) {
          portals.push(n)
          return
        }
        if (n.props?.children) walk(n.props.children)
      }
      walk(tree)
      return portals.find((p) => p.target === renameHost)?.el || null
    }

    // 1) Idle state: icon-only rename trigger with tooltip, NO "重命名" text, title NOT hidden.
    let renameNode = getRenamePortalRoot()
    assert.ok(renameNode)
    assert.equal(renameNode.type, 'button')
    assert.equal(renameNode.props['data-dsm-hdr-act'], 'rename')
    assert.equal(collectText(renameNode), '')
    assert.match(renameNode.props.title, /重命名会话/)
    assert.equal(renameNode.props['aria-label'], renameNode.props.title)
    assert.equal(titleSpan.getAttribute('data-dsm-title-hidden'), null)

    // 2) Hover state: STILL icon-only trigger (no <input> expansion!), title NOT hidden, zero layout push.
    crumbCurrent.dispatchEvent({ type: 'mouseenter' })
    renameNode = getRenamePortalRoot()
    assert.equal(renameNode.type, 'button')
    assert.match(renameNode.props.className, /dsm-hdr-rename-trigger--hover/)
    assert.equal(collectText(renameNode), '')
    assert.equal(titleSpan.getAttribute('data-dsm-title-hidden'), null)
    assert.equal(collectNodes(renameNode, (n) => n.type === 'input').length, 0)

    crumbCurrent.dispatchEvent({ type: 'mouseleave' })

    // 3) Click titleSpan to enter edit mode: title hides, input + icon-only Save (disabled) + icon-only Cancel.
    titleSpan.dispatchEvent({ type: 'click' })
    renameNode = getRenamePortalRoot()
    assert.equal(renameNode.type, 'span')
    assert.equal(titleSpan.getAttribute('data-dsm-title-hidden'), 'true')
    assert.equal(renameHost.getAttribute('data-dsm-editing'), 'true')

    let inputNode = collectNodes(renameNode, (n) => n.type === 'input')[0]
    let saveBtn = collectNodes(renameNode, (n) => n.type === 'button' && n.props['data-dsm-hdr-act'] === 'rename')[0]
    let cancelBtn = collectNodes(renameNode, (n) => n.type === 'button' && n.props['data-dsm-hdr-act'] === 'rename-cancel')[0]
    assert.ok(inputNode && saveBtn && cancelBtn)
    assert.equal(saveBtn.props.disabled, true)
    assert.equal(collectText(saveBtn), '')
    assert.equal(collectText(cancelBtn), '')
    assert.equal(collectNodes(cancelBtn, (n) => typeof n.type === 'function').length, 1)
    assert.match(cancelBtn.props.title, /取消重命名/)

    // 4) Edit draft: Save button lights up (--save), stays icon-only with tooltip, no text.
    inputNode.props.onChange({ target: { value: 'Renamed Session Title' } })
    renameNode = getRenamePortalRoot()
    saveBtn = collectNodes(renameNode, (n) => n.type === 'button' && n.props['data-dsm-hdr-act'] === 'rename')[0]
    assert.equal(saveBtn.props.disabled, false)
    assert.match(saveBtn.props.className, /dsm-hdr-rename-btn--save/)
    assert.equal(collectText(saveBtn), '')
    assert.match(saveBtn.props.title, /保存重命名/)

    // 5) Cancel button restores original displayTitle and exits edit mode.
    cancelBtn = collectNodes(renameNode, (n) => n.type === 'button' && n.props['data-dsm-hdr-act'] === 'rename-cancel')[0]
    cancelBtn.props.onClick({ stopPropagation() {} })
    renameNode = getRenamePortalRoot()
    assert.equal(renameNode.type, 'button')
    assert.equal(titleSpan.getAttribute('data-dsm-title-hidden'), null)
    assert.equal(renameHost.getAttribute('data-dsm-editing'), null)

    // 6) Trigger button click -> edit -> Save click submits rename.
    renameNode.props.onClick({ stopPropagation() {} })
    renameNode = getRenamePortalRoot()
    inputNode = collectNodes(renameNode, (n) => n.type === 'input')[0]
    inputNode.props.onChange({ target: { value: 'Final Title' } })
    renameNode = getRenamePortalRoot()
    saveBtn = collectNodes(renameNode, (n) => n.type === 'button' && n.props['data-dsm-hdr-act'] === 'rename')[0]
    await saveBtn.props.onClick({ stopPropagation() {} })
    assert.deepEqual(renamedCalls, [{ sid: 'sess-1234567890', nextTitle: 'Final Title' }])
    renameNode = getRenamePortalRoot()
    assert.equal(renameNode.type, 'button')
    assert.equal(titleSpan.getAttribute('data-dsm-title-hidden'), null)

    for (const cleanup of effects) {
      if (typeof cleanup === 'function') cleanup()
    }
  } finally {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame
    else globalThis.requestAnimationFrame = prevRaf
    if (prevCaf === undefined) delete globalThis.cancelAnimationFrame
    else globalThis.cancelAnimationFrame = prevCaf
    if (prevMut === undefined) delete globalThis.MutationObserver
    else globalThis.MutationObserver = prevMut
  }
})

test('header title removes width caps for widescreen display, syncs tooltip, expands rename input, and cleans up', async () => {
  const prevDoc = globalThis.document
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevMut = globalThis.MutationObserver

  const longTitle = '这是一个非常长的会话标题用于在宽屏模式下验证标题可以完整显示而不再只显示一部分'
  const head = makeEl('head')
  const body = makeEl('body')
  const header = makeEl('header')
  const leftWrapper = makeEl('div')
  const titleCluster = makeEl('div')
  const nav = makeEl('nav')
  const crumbCurrent = makeEl('span')
  crumbCurrent.className = 'crumbCurrent'
  const titleSpan = makeEl('span', longTitle)
  titleSpan.getBoundingClientRect = () => ({ top: 0, left: 0, bottom: 24, right: 480, width: 480, height: 24 })
  crumbCurrent.appendChild(titleSpan)
  nav.appendChild(crumbCurrent)
  const slotWrapper = makeEl('div')
  slotWrapper.setAttribute('data-slot', 'conversation.session.header.actions')
  const toolbar = makeEl('div')
  slotWrapper.appendChild(toolbar)
  titleCluster.appendChild(nav)
  titleCluster.appendChild(slotWrapper)
  leftWrapper.appendChild(titleCluster)
  header.appendChild(leftWrapper)
  body.appendChild(header)

  globalThis.document = {
    documentElement: { lang: 'zh-CN' },
    head,
    body,
    createElement: (tag) => makeEl(tag),
    querySelector: () => null,
  }
  globalThis.requestAnimationFrame = (cb) => {
    cb()
    return 1
  }
  globalThis.cancelAnimationFrame = () => {}
  globalThis.MutationObserver = class {
    observe() {}
    disconnect() {}
  }

  try {
    reactRuntime.resetAll()
    const effects = []
    let registeredSeat = null

    const ctx = {
      effect(fn) {
        effects.push(fn())
      },
      slots: {
        register(_opts, Comp) {
          registeredSeat = Comp
          return Comp
        },
        inject(_name, factory) {
          factory()
          return () => {}
        },
      },
      get(key) {
        if (key === 'sessions') {
          return {
            using: async (_sid, _opts, fn) => fn({
              binding: {
                session: {
                  rename: async (nextTitle) => ({ ok: true, value: { title: nextTitle } }),
                },
              },
            }),
          }
        }
        return null
      },
    }

    installHeaderActionsIntegration(ctx, {
      getSessionSizeBytes: () => 1024,
      getAuthoritativeTitle: () => longTitle,
      setAuthoritativeTitle: () => {},
    })

    const styleEl = head.children.find((el) => el.dataset.dsm === 'header-actions')
    assert.ok(styleEl, 'header-actions style element should be injected')
    assert.match(styleEl.textContent, /\[data-dsm-hdr-cluster="true"\]\{min-width:0!important;max-width:none!important\}/)
    assert.match(styleEl.textContent, /\[data-dsm-hdr-nav="true"\]\{flex:0 1 auto!important;min-width:0!important;max-width:none!important\}/)
    assert.match(styleEl.textContent, /\[data-dsm-hdr-title="true"\]\{flex:0 1 auto!important;min-width:0!important;max-width:none!important;overflow:hidden;text-overflow:ellipsis;white-space:nowrap\}/)
    assert.match(styleEl.textContent, /\.dsm-hdr-rename-input\{[^}]*max-width:min\(680px,56vw\)/)

    const seatProps = {
      sessionId: 'sess-widescreen-1',
      useWorkspaces: () => ({ archivedSessionIds: [], pinnedSessionIds: [] }),
      useSession: () => ({ title: longTitle, blank: false }),
      useSessions: () => ({ title: longTitle, blank: false }),
      useAccess: () => true,
    }

    let tree = null
    const render = () => {
      reactRuntime.beginRender()
      tree = registeredSeat(seatProps)
      const toolbarNode = collectNodes(tree, (n) => n?.props?.className?.includes('dsm-hdr-toggle'))[0]
      if (toolbarNode?.props?.ref && !toolbarNode.props.ref.current) {
        toolbarNode.props.ref.current = toolbar
      }
      reactRuntime.flushEffects()
    }
    reactRuntime.onStateChange = render
    render()

    assert.equal(leftWrapper.getAttribute('data-dsm-hdr-cluster-ancestor'), 'true')
    assert.equal(header.getAttribute('data-dsm-hdr-cluster-ancestor'), null)
    assert.equal(titleCluster.getAttribute('data-dsm-hdr-cluster'), 'true')
    assert.equal(nav.getAttribute('data-dsm-hdr-nav'), 'true')
    assert.equal(slotWrapper.getAttribute('data-dsm-hdr-slot-host'), 'true')
    assert.equal(crumbCurrent.getAttribute('data-dsm-title-scope'), 'true')
    assert.equal(titleSpan.getAttribute('data-dsm-hdr-title'), 'true')
    assert.equal(titleSpan.getAttribute('title'), longTitle)

    // Session ID chip and storage size sit in standalone .dsm-hdr-meta outside .dsm-hdr-acts.
    const metaNode = collectNodes(tree, (n) => n?.props?.className === 'dsm-hdr-meta')[0]
    const actsNode = collectNodes(tree, (n) => n?.props?.className === 'dsm-hdr-acts')[0]
    assert.ok(metaNode && actsNode, 'both .dsm-hdr-meta and .dsm-hdr-acts should render')
    assert.equal(collectNodes(metaNode, (n) => n?.props?.['data-dsm-hdr-act'] === 'session-id').length, 1)
    assert.equal(collectNodes(metaNode, (n) => n?.props?.['data-dsm-hdr-meta'] === 'size').length, 1)
    assert.equal(collectNodes(actsNode, (n) => n?.props?.['data-dsm-hdr-act'] === 'session-id').length, 0)
    assert.equal(collectNodes(actsNode, (n) => n?.props?.['data-dsm-hdr-meta'] === 'size').length, 0)
    assert.equal(collectNodes(actsNode, (n) => n?.props?.['data-dsm-hdr-act'] === 'refresh-title').length, 1)

    // CSS contract: session ID and storage size are borderless & transparent at rest; ID gets background only on hover;
    // dark mode save button uses --dsw-alias-label-on-color instead of inverted foreground.
    assert.match(styleEl.textContent, /\.dsm-hdr-idchip\{[^}]*border:0;[^}]*background:transparent/)
    assert.match(styleEl.textContent, /\.dsm-hdr-idchip:hover,\.dsm-hdr-idchip:focus-visible\{background:var\(--dsw-alias-interactive-bg-hover\)/)
    assert.match(styleEl.textContent, /\.dsm-hdr-size\{[^}]*border:0;[^}]*background:transparent/)
    assert.match(styleEl.textContent, /\.dsm-hdr-rename-btn--save\{[^}]*color:var\(--dsw-alias-label-on-color,#fff\)/)

    // Clicking titleSpan enters inline rename with expanded widescreen input width (> 220px).
    titleSpan.dispatchEvent({ type: 'click' })
    const renameHost = crumbCurrent.children.find((el) => el.getAttribute('data-dsm-hdr-rename-host') === 'true')
    const portals = []
    const walk = (n) => {
      if (!n || typeof n !== 'object') return
      if (Array.isArray(n)) return n.forEach(walk)
      if (n.portal) {
        portals.push(n)
        return
      }
      if (n.props?.children) walk(n.props.children)
    }
    walk(tree)
    const renameNode = portals.find((p) => p.target === renameHost)?.el || null
    const inputNode = collectNodes(renameNode, (n) => n.type === 'input')[0]
    assert.ok(inputNode, 'rename input should render on click')
    assert.equal(inputNode.props.style.width, '484px')

    // Cleanup removes all layout attributes and managed tooltip.
    for (const item of reactRuntime.layoutEffects) {
      if (typeof item?.cleanup === 'function') item.cleanup()
    }
    for (const cleanup of effects) {
      if (typeof cleanup === 'function') cleanup()
    }
    assert.equal(leftWrapper.getAttribute('data-dsm-hdr-cluster-ancestor'), null)
    assert.equal(titleCluster.getAttribute('data-dsm-hdr-cluster'), null)
    assert.equal(nav.getAttribute('data-dsm-hdr-nav'), null)
    assert.equal(slotWrapper.getAttribute('data-dsm-hdr-slot-host'), null)
    assert.equal(crumbCurrent.getAttribute('data-dsm-title-scope'), null)
    assert.equal(titleSpan.getAttribute('data-dsm-hdr-title'), null)
    assert.equal(titleSpan.getAttribute('title'), null)
  } finally {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame
    else globalThis.requestAnimationFrame = prevRaf
    if (prevCaf === undefined) delete globalThis.cancelAnimationFrame
    else globalThis.cancelAnimationFrame = prevCaf
    if (prevMut === undefined) delete globalThis.MutationObserver
    else globalThis.MutationObserver = prevMut
  }
})
