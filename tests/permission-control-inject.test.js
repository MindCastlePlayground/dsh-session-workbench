import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createFakeDomEnv, createMockDshClientCtx, createReactHarness } from './helpers/dsh-ui-harness.mjs'

const react = createReactHarness()
react.installGlobals()

const permissionControl = await import('../src/permission-control/client.jsx')
const clientEntry = await import('../src/client.js')

test('permission-control declares remote.permissionPresets in inject and works under strict Cordis proxy', async (t) => {
  assert.ok(permissionControl.inject.includes('slots'))
  assert.ok(permissionControl.inject.includes('remote'))
  assert.ok(permissionControl.inject.includes('remote.permissionPresets'))
  assert.ok(permissionControl.inject.includes('sessions'))

  // Top-level client inject must not hard-require remote.permissionPresets (backwards compatibility).
  assert.equal(clientEntry.inject.includes('remote.permissionPresets'), false)

  // src/client.js must mount permission-control via ctx.inject(permissionControlServices, applyPermissionControl).
  const clientSrc = readFileSync(join(import.meta.dirname, '../src/client.js'), 'utf8')
  assert.match(clientSrc, /ctx\.inject\(\s*permissionControlServices\s*,\s*applyPermissionControl\s*\)/)
  assert.doesNotMatch(clientSrc, /^\s*applyPermissionControl\s*\(\s*ctx\s*\)/m)

  const dom = createFakeDomEnv()
  const restore = dom.install()
  const baseCtx = createMockDshClientCtx()
  t.after(() => {
    baseCtx.dispose()
    restore()
  })

  let catalogCalls = 0
  const eventHandlers = new Map()
  const catalogValue = {
    options: [
      { value: 'read-only' },
      { value: 'workspace-write' },
      { value: 'danger-full-access' },
    ],
  }

  function makeStrictRemote(injectedSet) {
    return {
      $on(event, fn) {
        eventHandlers.set(event, fn)
        return () => eventHandlers.delete(event)
      },
      get permissionPresets() {
        if (!injectedSet.has('remote.permissionPresets')) {
          throw new Error('dsh-session-workbench cannot get property "remote.permissionPresets" without inject')
        }
        return {
          async catalog() {
            catalogCalls += 1
            return { ok: true, value: catalogValue }
          },
        }
      },
    }
  }

  // Without remote.permissionPresets in inject, strict Cordis proxy throws the issue #11 error.
  const uninjectedCtx = {
    ...baseCtx,
    remote: makeStrictRemote(new Set(['slots', 'remote', 'sessions'])),
  }
  assert.throws(
    () => permissionControl.apply(uninjectedCtx),
    /cannot get property "remote\.permissionPresets" without inject/,
  )

  // With permissionControl.inject satisfied via ctx.inject, it mounts cleanly without throwing.
  const injectedSet = new Set(permissionControl.inject)
  const injectedCtx = {
    ...baseCtx,
    remote: makeStrictRemote(injectedSet),
    sessions: {
      binding: () => ({ session: { command: async () => ({ ok: true }) } }),
    },
  }
  assert.doesNotThrow(() => {
    permissionControl.apply(injectedCtx)
  })

  assert.equal(catalogCalls, 1)
  assert.ok(eventHandlers.has('permission-presets/catalog-changed'))
  const registeredEntry = baseCtx.slots
    .getAll(permissionControl.PERMISSION_SLOT)
    .find((entry) => entry.id === permissionControl.PERMISSION_ENTRY_ID)
  assert.ok(registeredEntry)
  assert.equal(registeredEntry.priority, permissionControl.PERMISSION_PRIORITY)
  assert.ok(registeredEntry.priority < 0, 'single slot priority must be < 0 to shadow priority 0 without colliding')

  // Triggering catalog-changed refreshes via remote.permissionPresets.catalog again.
  eventHandlers.get('permission-presets/catalog-changed')()
  assert.equal(catalogCalls, 2)
})

test('permission-control shadows built-in priority 0 registration on single slot without collision (issue #12)', () => {
  const dom = createFakeDomEnv()
  const restore = dom.install()
  try {
    const registrations = []
    const effects = []
    const singleSlotCtx = {
      slots: {
        inject(_name, fn) {
          return fn()
        },
        register(meta, component) {
          const priority = meta.priority ?? 0
          if (registrations.some((r) => r.name === meta.name && r.priority === priority)) {
            throw new Error(
              `single slot "${meta.name}" already has a registration at priority ${priority} — register at a different priority to shadow it (lowest renders)`,
            )
          }
          const entry = { ...meta, priority, component }
          registrations.push(entry)
          return () => {
            const idx = registrations.indexOf(entry)
            if (idx >= 0) registrations.splice(idx, 1)
          }
        },
      },
      remote: {
        $on: () => () => {},
        permissionPresets: { catalog: async () => ({ ok: true, value: { options: [] } }) },
      },
      sessions: { binding: () => null },
      effect(fn) {
        const dispose = fn()
        if (typeof dispose === 'function') effects.push(dispose)
      },
    }

    // Order A: workbench registers first, then built-in @deepseek-ai/dsh-client-ui-permission-presets registers at default priority 0.
    assert.doesNotThrow(() => permissionControl.apply(singleSlotCtx))
    assert.doesNotThrow(() => {
      singleSlotCtx.slots.register({ name: permissionControl.PERMISSION_SLOT }, () => null)
    })

    // Lowest priority renders: workbench (-10) shadows built-in (0).
    const sorted = [...registrations].sort((a, b) => a.priority - b.priority)
    assert.equal(sorted[0].id, permissionControl.PERMISSION_ENTRY_ID)
    assert.equal(sorted[0].priority, -10)
    assert.equal(sorted[1].priority, 0)

    for (const d of effects.reverse()) d()
  } finally {
    restore()
  }
})
