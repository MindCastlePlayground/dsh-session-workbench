// Unpatched DSH returns the teardown handle when an agent is created or
// resumed, but a later registry lookup only returns the agent itself.
export function trackAgentHandles(registry, handles) {
  if (typeof registry.withSessionRelocation === 'function') return

  const restore = []
  // DSH 0.3 creates native forks from the child's SessionData.
  for (const method of ['create', 'resume', 'createFromData']) {
    // Read the original descriptor so Cordis can still bind the wrapped
    // method to each caller's context when the host invokes it.
    const own = Object.getOwnPropertyDescriptor(registry, method)
    let descriptor = own
    for (let prototype = Object.getPrototypeOf(registry); !descriptor && prototype; prototype = Object.getPrototypeOf(prototype)) {
      descriptor = Object.getOwnPropertyDescriptor(prototype, method)
    }
    const original = descriptor?.value
    if (typeof original !== 'function') continue

    const wrapped = async function (...args) {
      const handle = await Reflect.apply(original, this, args)
      if (handle?.agent && typeof handle.dispose === 'function') handles.set(handle.agent, handle)
      return handle
    }
    Object.defineProperty(registry, method, { ...descriptor, value: wrapped })
    restore.push(() => {
      if (Object.getOwnPropertyDescriptor(registry, method)?.value !== wrapped) return
      if (own) Object.defineProperty(registry, method, own)
      else delete registry[method]
    })
  }
  return () => { for (const undo of restore) undo() }
}
