/**
 * Reusable zero-dependency UI test harness for DSH (DeepSeek Harness) client plugins.
 *
 * Provides:
 * - Node ESM JSX loader (`esbuild.transformSync` via `node:module` `registerHooks`)
 * - Stateful React hook runtime (`useState`, `useEffect`, `useInsertionEffect`, `useLayoutEffect`, `useRef`, `useMemo`, `useCallback`, `createPortal`)
 * - Lightweight DOM environment (`FakeElement`, `FakeDocument`, `FakeWindow`, `FakeMutationObserver`, rAF)
 * - Mock DSH Cordis client context (`createMockDshClientCtx`) with `slots`, `effect`, `inject`, `locale`, `uiSession`, `uiWorkspace`
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { registerHooks } from 'node:module'
import { transformSync } from 'esbuild'

let hooksRegistered = false

export function createReactHarness() {
  const instances = new Map()
  let active = null

  function getInstance(id) {
    let inst = instances.get(id)
    if (!inst) {
      inst = {
        id,
        states: [],
        refs: [],
        memos: [],
        effects: [],
        insertionEffects: [],
        layoutEffects: [],
        stateIdx: 0,
        refIdx: 0,
        memoIdx: 0,
        effectIdx: 0,
        insertionEffectIdx: 0,
        layoutEffectIdx: 0,
        onStateChange: null,
      }
      instances.set(id, inst)
    }
    return inst
  }

  function depsChanged(prev, next) {
    if (!prev || !next) return true
    if (prev.length !== next.length) return true
    for (let i = 0; i < prev.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true
    }
    return false
  }

  const react = {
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
      const inst = active
      const idx = inst.stateIdx++
      if (!(idx in inst.states)) {
        inst.states[idx] = typeof init === 'function' ? init() : init
      }
      const setState = (next) => {
        const prev = inst.states[idx]
        const val = typeof next === 'function' ? next(prev) : next
        if (!Object.is(prev, val)) {
          inst.states[idx] = val
          if (typeof inst.onStateChange === 'function') inst.onStateChange()
        }
      }
      return [inst.states[idx], setState]
    },
    useRef(init) {
      const inst = active
      const idx = inst.refIdx++
      if (!(idx in inst.refs)) inst.refs[idx] = { current: init }
      return inst.refs[idx]
    },
    useMemo(factory, deps) {
      const inst = active
      const idx = inst.memoIdx++
      const prev = inst.memos[idx]
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory()
        inst.memos[idx] = { value, deps }
        return value
      }
      return prev.value
    },
    useCallback(fn, deps) {
      return react.useMemo(() => fn, deps)
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const [, setValue] = react.useState(getSnapshot)
      react.useLayoutEffect(() => {
        const update = () => setValue(() => getSnapshot())
        const unsubscribe = subscribe(update)
        update()
        return unsubscribe
      }, [subscribe, getSnapshot])
      return getSnapshot()
    },
    useEffect(fn, deps) {
      const inst = active
      const idx = inst.effectIdx++
      const prev = inst.effects[idx]
      if (!prev || depsChanged(prev.deps, deps)) {
        inst.effects[idx] = { fn, deps, cleanup: prev ? prev.cleanup : null, pending: true }
      }
    },
    useInsertionEffect(fn, deps) {
      const inst = active
      const idx = inst.insertionEffectIdx++
      const prev = inst.insertionEffects[idx]
      if (!prev || depsChanged(prev.deps, deps)) {
        inst.insertionEffects[idx] = { fn, deps, cleanup: prev ? prev.cleanup : null, pending: true }
      }
    },
    useLayoutEffect(fn, deps) {
      const inst = active
      const idx = inst.layoutEffectIdx++
      const prev = inst.layoutEffects[idx]
      if (!prev || depsChanged(prev.deps, deps)) {
        inst.layoutEffects[idx] = { fn, deps, cleanup: prev ? prev.cleanup : null, pending: true }
      }
    },
  }

  const reactDom = {
    createPortal(node, target) {
      return { type: '__PORTAL__', props: { target, children: node }, key: null }
    },
  }

  function flushEffects(inst) {
    for (const item of [...inst.insertionEffects, ...inst.layoutEffects]) {
      if (item && item.pending) {
        item.pending = false
        if (typeof item.cleanup === 'function') item.cleanup()
        item.cleanup = item.fn()
      }
    }
    for (const item of inst.effects) {
      if (item && item.pending) {
        item.pending = false
        if (typeof item.cleanup === 'function') item.cleanup()
        item.cleanup = item.fn()
      }
    }
  }

  function mount(Component, initialProps = {}, id = `inst-${instances.size + 1}`) {
    const inst = getInstance(id)
    let currentProps = initialProps
    let tree = null
    let mounted = true

    const render = (props = currentProps) => {
      if (!mounted) return null
      currentProps = props
      inst.stateIdx = 0
      inst.refIdx = 0
      inst.memoIdx = 0
      inst.effectIdx = 0
      inst.insertionEffectIdx = 0
      inst.layoutEffectIdx = 0
      const prevActive = active
      active = inst
      try {
        tree = Component(currentProps)
      } finally {
        active = prevActive
      }
      flushEffects(inst)
      return tree
    }

    inst.onStateChange = () => {
      if (mounted) render(currentProps)
    }

    render(initialProps)

    return {
      get tree() { return tree },
      rerender(nextProps) { return render(nextProps) },
      unmount() {
        mounted = false
        inst.onStateChange = null
        for (const item of [...inst.insertionEffects, ...inst.layoutEffects, ...inst.effects]) {
          if (item && typeof item.cleanup === 'function') item.cleanup()
        }
        instances.delete(id)
      },
    }
  }

  function installGlobals() {
    globalThis.__DSH_UI_TEST_REACT__ = react
    globalThis.__DSH_UI_TEST_REACT_DOM__ = reactDom
    if (!hooksRegistered) {
      hooksRegistered = true
      registerHooks({
        resolve(specifier, context, nextResolve) {
          if (
            specifier === 'react'
            || specifier === 'react/jsx-runtime'
            || specifier === 'react/jsx-dev-runtime'
            || specifier === 'react-dom'
          ) {
            return { url: `virtual:dsh-ui:${specifier}`, shortCircuit: true }
          }
          return nextResolve(specifier, context)
        },
        load(url, context, nextLoad) {
          if (url === 'virtual:dsh-ui:react') {
            return {
              format: 'module',
              shortCircuit: true,
              source: `
                const R = globalThis.__DSH_UI_TEST_REACT__
                export const createElement = (...a) => R.createElement(...a)
                export const Fragment = R.Fragment
                export const useState = (...a) => R.useState(...a)
                export const useEffect = (...a) => R.useEffect(...a)
                export const useInsertionEffect = (...a) => R.useInsertionEffect(...a)
                export const useLayoutEffect = (...a) => R.useLayoutEffect(...a)
                export const useSyncExternalStore = (...a) => R.useSyncExternalStore(...a)
                export const useRef = (...a) => R.useRef(...a)
                export const useMemo = (...a) => R.useMemo(...a)
                export const useCallback = (...a) => R.useCallback(...a)
                export default new Proxy({}, { get: (_t, p) => globalThis.__DSH_UI_TEST_REACT__[p] })
              `,
            }
          }
          if (url === 'virtual:dsh-ui:react/jsx-runtime' || url === 'virtual:dsh-ui:react/jsx-dev-runtime') {
            return {
              format: 'module',
              shortCircuit: true,
              source: `
                export const jsx = (...a) => globalThis.__DSH_UI_TEST_REACT__.jsx(...a)
                export const jsxs = (...a) => globalThis.__DSH_UI_TEST_REACT__.jsxs(...a)
                export const jsxDEV = (...a) => globalThis.__DSH_UI_TEST_REACT__.jsx(...a)
                export const Fragment = globalThis.__DSH_UI_TEST_REACT__.Fragment
              `,
            }
          }
          if (url === 'virtual:dsh-ui:react-dom') {
            return {
              format: 'module',
              shortCircuit: true,
              source: `
                export const createPortal = (...a) => globalThis.__DSH_UI_TEST_REACT_DOM__.createPortal(...a)
                export default { createPortal }
              `,
            }
          }
          if (url.startsWith('file://') && url.split('?')[0].endsWith('.jsx')) {
            const filePath = fileURLToPath(url.split('?')[0])
            const source = readFileSync(filePath, 'utf8')
            const { code } = transformSync(source, {
              loader: 'jsx',
              jsx: 'automatic',
              format: 'esm',
              sourcefile: filePath,
            })
            return { format: 'module', shortCircuit: true, source: code }
          }
          return nextLoad(url, context)
        },
      })
    }
  }

  return { react, reactDom, mount, installGlobals }
}

export class FakeElement {
  constructor(tag = 'div', ownerDoc = null) {
    this.tagName = String(tag).toUpperCase()
    this.ownerDocument = ownerDoc
    this.children = []
    this.parentNode = null
    this.attrs = new Map()
    this.dataset = {}
    this.style = {}
    this.listeners = new Map()
    this.textContent = ''
    this.className = ''
    this.id = ''
  }

  get parentElement() { return this.parentNode }
  get nextSibling() {
    if (!this.parentNode) return null
    const idx = this.parentNode.children.indexOf(this)
    return idx >= 0 ? (this.parentNode.children[idx + 1] || null) : null
  }
  get nextElementSibling() { return this.nextSibling }
  get classList() {
    const self = this
    const tokens = () => String(self.className || '').split(/\s+/).filter(Boolean)
    return {
      add(...cls) {
        const set = new Set(tokens())
        for (const c of cls) set.add(c)
        self.className = [...set].join(' ')
      },
      remove(...cls) {
        const set = new Set(tokens())
        for (const c of cls) set.delete(c)
        self.className = [...set].join(' ')
      },
      contains(c) { return tokens().includes(c) },
    }
  }

  setAttribute(name, value) {
    const val = String(value)
    if (name === 'id') this.id = val
    if (name === 'class') this.className = val
    this.attrs.set(name, val)
  }
  getAttribute(name) {
    if (name === 'id' && this.id) return this.id
    if (name === 'class' && this.className) return this.className
    return this.attrs.has(name) ? this.attrs.get(name) : null
  }
  hasAttribute(name) { return this.getAttribute(name) !== null }
  removeAttribute(name) {
    if (name === 'id') this.id = ''
    if (name === 'class') this.className = ''
    this.attrs.delete(name)
  }

  appendChild(child) {
    if (child.parentNode) child.remove()
    child.parentNode = this
    this.children.push(child)
    return child
  }
  insertBefore(child, ref) {
    if (child.parentNode) child.remove()
    child.parentNode = this
    const idx = ref ? this.children.indexOf(ref) : -1
    if (idx === -1) this.children.push(child)
    else this.children.splice(idx, 0, child)
    return child
  }
  remove() {
    if (!this.parentNode) return
    const idx = this.parentNode.children.indexOf(this)
    if (idx >= 0) this.parentNode.children.splice(idx, 1)
    this.parentNode = null
  }
  contains(node) {
    let cur = node
    while (cur) {
      if (cur === this) return true
      cur = cur.parentNode
    }
    return false
  }
  matches(selector) {
    for (const part of selector.split(',').map((s) => s.trim()).filter(Boolean)) {
      if (this._matchesSimple(part)) return true
    }
    return false
  }
  _matchesSimple(sel) {
    const attrEq = /^\[([^=\]]+)="([^"]*)"\]$/.exec(sel)
    if (attrEq) return this.getAttribute(attrEq[1]) === attrEq[2]
    const attrHas = /^\[([^=\]]+)\]$/.exec(sel)
    if (attrHas) return this.hasAttribute(attrHas[1])
    if (sel.startsWith('.')) return this.classList.contains(sel.slice(1))
    if (sel.startsWith('#')) return this.id === sel.slice(1)
    return this.tagName === sel.toUpperCase()
  }
  closest(selector) {
    let cur = this
    while (cur) {
      if (typeof cur.matches === 'function' && cur.matches(selector)) return cur
      cur = cur.parentNode
    }
    return null
  }
  querySelectorAll(selector) {
    const out = []
    const walk = (el) => {
      for (const child of el.children) {
        if (child.matches(selector)) out.push(child)
        walk(child)
      }
    }
    walk(this)
    return out
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null }
  addEventListener(ev, fn) {
    let set = this.listeners.get(ev)
    if (!set) { set = new Set(); this.listeners.set(ev, set) }
    set.add(fn)
  }
  removeEventListener(ev, fn) { this.listeners.get(ev)?.delete(fn) }
  getBoundingClientRect() { return { left: 100, top: 40, right: 160, bottom: 70, width: 60, height: 30 } }
  scrollIntoView() {}
  focus() {}
}

export function createFakeDomEnv() {
  const docListeners = new Map()
  const winListeners = new Map()
  const observers = []

  const documentElement = new FakeElement('html')
  const head = new FakeElement('head')
  const body = new FakeElement('body')
  documentElement.appendChild(head)
  documentElement.appendChild(body)

  const doc = {
    documentElement,
    head,
    body,
    hidden: false,
    createElement(tag) { return new FakeElement(tag, doc) },
    getElementById(id) { return documentElement.querySelector(`#${id}`) },
    querySelector(sel) { return documentElement.querySelector(sel) },
    querySelectorAll(sel) { return documentElement.querySelectorAll(sel) },
    getElementsByTagName() { return documentElement.querySelectorAll('*') },
    addEventListener(ev, fn) {
      let set = docListeners.get(ev)
      if (!set) { set = new Set(); docListeners.set(ev, set) }
      set.add(fn)
    },
    removeEventListener(ev, fn) { docListeners.get(ev)?.delete(fn) },
    dispatchEvent(event) {
      for (const fn of docListeners.get(event.type) ?? []) fn(event)
    },
    listenerCount(ev) { return docListeners.get(ev)?.size || 0 },
  }

  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener(ev, fn) {
      let set = winListeners.get(ev)
      if (!set) { set = new Set(); winListeners.set(ev, set) }
      set.add(fn)
    },
    removeEventListener(ev, fn) { winListeners.get(ev)?.delete(fn) },
    listenerCount(ev) { return winListeners.get(ev)?.size || 0 },
    requestAnimationFrame(cb) { cb(); return 1 },
    cancelAnimationFrame() {},
  }

  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb
      this.target = null
      this.disconnected = false
      observers.push(this)
    }
    observe(target) {
      this.target = target
      this.disconnected = false
    }
    disconnect() {
      this.disconnected = true
      this.target = null
    }
    trigger() {
      if (!this.disconnected) this.cb([], this)
    }
  }

  return {
    document: doc,
    window: win,
    MutationObserver: FakeMutationObserver,
    observers,
    install() {
      const prev = {
        document: globalThis.document,
        window: globalThis.window,
        MutationObserver: globalThis.MutationObserver,
        requestAnimationFrame: globalThis.requestAnimationFrame,
        cancelAnimationFrame: globalThis.cancelAnimationFrame,
      }
      globalThis.document = doc
      globalThis.window = win
      globalThis.MutationObserver = FakeMutationObserver
      globalThis.requestAnimationFrame = win.requestAnimationFrame
      globalThis.cancelAnimationFrame = win.cancelAnimationFrame
      return () => {
        globalThis.document = prev.document
        globalThis.window = prev.window
        globalThis.MutationObserver = prev.MutationObserver
        globalThis.requestAnimationFrame = prev.requestAnimationFrame
        globalThis.cancelAnimationFrame = prev.cancelAnimationFrame
      }
    },
  }
}

export function createMockDshClientCtx({ language = 'zh-CN', workspaces = [] } = {}) {
  const slots = new Map()
  const effects = []
  const registerSlot = (nameOrMeta, entryOrComponent) => {
    const name = typeof nameOrMeta === 'string' ? nameOrMeta : nameOrMeta?.name
    const entry = typeof nameOrMeta === 'string'
      ? entryOrComponent
      : { ...nameOrMeta, component: entryOrComponent }
    let list = slots.get(name)
    if (!list) { list = []; slots.set(name, list) }
    list.push(entry)
    return () => {
      const arr = slots.get(name)
      if (!arr) return
      const idx = arr.indexOf(entry)
      if (idx >= 0) arr.splice(idx, 1)
    }
  }
  const ctx = {
    slots: {
      register: registerSlot,
      inject(_name, fn) {
        return typeof fn === 'function' ? fn() : () => {}
      },
      getAll(name) { return slots.get(name) || [] },
    },
    locale: { language },
    uiWorkspace: {
      list: () => workspaces,
      openSession: () => {},
      startSession: () => {},
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') effects.push(dispose)
    },
    inject(_deps, fn) {
      return fn(ctx)
    },
    dispose() {
      for (const d of effects.reverse()) d()
      effects.length = 0
    },
  }
  return ctx
}

export function collectVNodes(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) collectVNodes(child, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  const children = node.props?.children
  if (children !== undefined) collectVNodes(children, predicate, out)
  return out
}
