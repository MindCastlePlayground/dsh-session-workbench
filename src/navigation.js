// One DSH navigation can change the session, panel and sidebar in one render.
// Keep only committed destinations, never transcript data or draft text.
export function createHistory(state = { stack: [], future: [] }) {
  const { stack, future } = state
  const move = (from, to, valid) => {
    while (from.length) {
      const dest = from.pop()
      if (valid && !valid(dest)) continue
      to.push(state.current)
      state.current = dest
      return dest
    }
  }
  const same = (a, b) => a && b && a.panel === b.panel && a.sessionId === b.sessionId &&
    a.view === b.view && a.tab?.id === b.tab?.id && a.fullscreen === b.fullscreen &&
    a.settings === b.settings && a.search === b.search
  return {
    get current() { return state.current },
    get previous() { return stack.at(-1) },
    get next() { return future.at(-1) },
    visit(next, replace = false, fromSearch = false) {
      const { current } = state
      if (same(current, next)) return false
      if (current?.search && same({ ...current, search: undefined }, next) && !fromSearch) {
        // The workspace re-renders while its search field is being restored.
        return false
      }
      if (!replace && current) {
        future.length = 0
        if (current.settings != null && next.settings == null) {
          while (stack.at(-1)?.settings != null) stack.pop()
          if (same(stack.at(-1), next)) stack.pop()
        } else if (current.tab && !next.tab && same(stack.at(-1), next) && !fromSearch) {
          stack.pop()
        } else {
          stack.push(current)
          if (stack.length > 80) stack.shift()
        }
      }
      state.current = next
      return true
    },
    back(valid) { return move(stack, future, valid) },
    forward(valid) { return move(future, stack, valid) },
    dismissSearch() {
      if (!state.current?.search) return false
      state.current = { ...state.current, search: undefined }
      if (same(stack.at(-1), state.current)) stack.pop()
      return true
    },
  }
}

const header = '[data-sidebar-workspace-header]'
const results = '[data-sidebar-list-area] [role="tree"] [role="treeitem"]:not([data-row-key]):not([aria-description])'

// DSH keeps its sidebar query in WorkspaceBrowser's component state and clears
// it in openSearchResult. Save it before that click reaches the host.
export function sidebarSearchHistory(layout, remember, dismiss) {
  let restore
  const input = () => document.querySelector(header + ' input')
  const rows = () => [...document.querySelectorAll(results)]
  const capture = event => {
    if (event.target.closest(header + ' input + button')) dismiss()
    if (event.target.closest('button')) return
    const result = event.target.closest(results)
    const query = input()?.value
    if (!result || !query) return
    remember({ query, index: rows().indexOf(result), top: result.closest('[data-sidebar-list-area]').scrollTop })
  }
  const keydown = event => {
    if (event.target === input() && event.key === 'Escape') dismiss()
    if (event.defaultPrevented || event.isComposing || event.target !== input() || !event.target.value) return
    if (event.key === 'Enter' && !event.ctrlKey && !event.altKey && !event.metaKey) {
      const first = rows()[0]
      if (first) { event.preventDefault(); first.click() }
    }
  }
  document.addEventListener('click', capture, true)
  document.addEventListener('keydown', keydown)
  return {
    close() {
      cancelAnimationFrame(restore)
      input()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }))
    },
    reopen(search) {
      cancelAnimationFrame(restore)
      if (document.querySelector('[data-sidebar-collapsed]')) layout.toggleSidebar()
      const until = Date.now() + 3000
      let sent = false
      const reveal = () => {
        const field = input()
        if (field && !field.closest('[inert]') && !sent) {
          const toggle = field.parentElement.querySelector('button[aria-expanded]')
          if (toggle?.getAttribute('aria-expanded') === 'false') toggle.click()
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, search.query)
          field.dispatchEvent(new Event('input', { bubbles: true }))
          field.focus({ preventScroll: true })
          sent = true
        }
        if (sent && field?.value !== search.query) return
        const row = sent && rows()[search.index]
        if (row) {
          row.closest('[data-sidebar-list-area]').scrollTop = search.top
          row.scrollIntoView({ block: 'nearest' })
        } else if (Date.now() < until) restore = requestAnimationFrame(reveal)
      }
      restore = requestAnimationFrame(reveal)
    },
    dispose() {
      cancelAnimationFrame(restore)
      document.removeEventListener('click', capture, true)
      document.removeEventListener('keydown', keydown)
    },
  }
}
