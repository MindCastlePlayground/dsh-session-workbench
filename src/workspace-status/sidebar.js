// Follow sidebar replacement (including its ancestors) without subscribing
// to thousands of child mutations when either transcript opens.
export function watchSidebarRows(schedule, options, accepts) {
  let sidebar
  const observer = new MutationObserver(records => {
    if (!sidebar?.isConnected) attach()
    else if (!records.some(record => sidebar.contains(record.target) && (!accepts || accepts(record)))) return
    schedule()
  })
  function attach() {
    observer.disconnect()
    sidebar = document.querySelector('[data-slot="sidebar"]')
    observer.observe(sidebar ?? document.body, options)
    for (let parent = sidebar?.parentElement; parent; parent = parent.parentElement) {
      observer.observe(parent, { childList: true })
    }
  }
  attach()
  return observer
}
