const restorers = new WeakMap()

// Reopening a collapsed side from Messages keeps the parent mounted. The
// intermediate column widths can otherwise make Chat lose its tail anchor.
export function restoreMountedLayout(mounted) {
  restorers.get(mounted)?.()
}

export function followSessionLayout(mounted, view = window) {
  let previous = mounted.getSnapshot()
  let frame, grid
  function release() {
    view.cancelAnimationFrame(frame)
    grid?.removeAttribute('data-dswb-opening')
    grid = null
    view.removeEventListener('pointerdown', release, true)
    view.removeEventListener('keydown', release, true)
  }
  function restore() {
    release()
    const nextGrid = view.document.querySelector('[data-rightbar-col]')?.parentElement
    if (!nextGrid || nextGrid.hasAttribute('data-dragging')) return
    grid = nextGrid
    grid.setAttribute('data-dswb-opening', '')
    view.addEventListener('pointerdown', release, true)
    view.addEventListener('keydown', release, true)
    frame = view.requestAnimationFrame(() => { frame = view.requestAnimationFrame(release) })
  }
  restorers.set(mounted, restore)
  // The mounted store publishes the next session before React commits the columns.
  const unsubscribe = mounted.subscribe(() => {
    const next = mounted.getSnapshot()
    if (previous === next) return
    previous = next
    if (next) restore()
    else release()
  })
  return () => {
    if (restorers.get(mounted) === restore) restorers.delete(mounted)
    unsubscribe()
    release()
  }
}
