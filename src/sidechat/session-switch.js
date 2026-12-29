// The right sidebar publishes the incoming session before React commits the
// new columns, including navigation through search, back and keyboard.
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
  const unsubscribe = mounted.subscribe(() => {
    const next = mounted.getSnapshot()
    if (previous === next) return
    previous = next
    release()
    if (!next) return
    const nextGrid = view.document.querySelector('[data-rightbar-col]')?.parentElement
    if (!nextGrid || nextGrid.hasAttribute('data-dragging')) return
    grid = nextGrid
    grid.setAttribute('data-dswb-opening', '')
    view.addEventListener('pointerdown', release, true)
    view.addEventListener('keydown', release, true)
    frame = view.requestAnimationFrame(() => { frame = view.requestAnimationFrame(release) })
  })
  return () => { unsubscribe(); release() }
}
