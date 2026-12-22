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
  assert.ok(
    baseCtx.slots.getAll(permissionControl.PERMISSION_SLOT).some(
      (entry) => entry.id === permissionControl.PERMISSION_ENTRY_ID,
    ),
  )

  // Triggering catalog-changed refreshes via remote.permissionPresets.catalog again.
  eventHandlers.get('permission-presets/catalog-changed')()
  assert.equal(catalogCalls, 2)
})
