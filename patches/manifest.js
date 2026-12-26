export const RELEASES = new Map([
  ['0.2.1-rc.5', {
    commit: 'b830ec950faba0a46dda564be3e2d854afed94f1',
    patch: 'dsh-session-relocation-0.2.1-rc.5.patch',
  }],
  ['0.2.2-rc.5', {
    commit: '9c2670d3bce5275e0d1610272958121af87787bb',
    patch: 'dsh-session-relocation-0.2.2-rc.5.patch',
  }],
  ['0.2.3-alpha.2', {
    commit: '4b399c39a6d1479cd84ca591b4d7c88e24d38a96',
    patch: 'dsh-session-relocation.patch',
  }],
  ['0.3.0-rc.1', {
    commit: 'bb6cdc38265d7e445b9ae6e18ff025cc918a9b87',
    patch: 'dsh-session-relocation-0.3.0-rc.1.patch',
  }],
  ['0.3.0-rc.4', {
    commit: '22a53e17f6b4c38096bfa655da76c46f2f9887b3',
    patch: 'dsh-session-relocation-0.3.0-rc.4.patch',
  }],
  ['0.3.0-rc.5', {
    commit: '42235f1263a2e7bd2e07617d27f498dcbb77a261',
    patch: 'dsh-session-relocation-0.3.0-rc.5.patch',
  }],
  ['0.4.0-alpha.1', {
    commit: 'e018ed8b99eca2bef24dcd5299146e4e9ab002c4',
    patch: 'dsh-session-relocation-0.4.0-alpha.1.patch',
    additionalFiles: ['packages/session/session-persistence-jsonl/src/deletion.ts'],
  }],
])

export const DEFAULT_RELEASE = '0.3.0-rc.1'

export const PATCHED_PACKAGES = Object.freeze({
  'dsh-agent': 'packages/core/agent/src/index.ts',
  'dsh-agent-loop': 'packages/core/agent-loop/src/index.ts',
  'dsh-session-persistence-jsonl': 'packages/session/session-persistence-jsonl/src/index.ts',
  'dsh-api-session-controller': 'packages/api/session-controller/src/index.ts',
})

export const CORDIS_FIBER_PATH = 'vendor/cordis/src/fiber.ts'
export const CORDIS_FIBER_PATTERN = /export const enum FiberState \{[^}]*\}/

export const PATCHED_FILES = Object.freeze([
  'packages/api/session-controller/src/agent.ts',
  'packages/api/session-controller/src/commands.ts',
  'packages/api/session-controller/src/index.ts',
  'packages/core/agent-loop/src/agent.ts',
  'packages/core/agent-loop/src/index.ts',
  'packages/core/agent/src/index.ts',
  'packages/core/agent/src/runtime-types.ts',
  'packages/session/session-persistence-jsonl/src/index.ts',
  'packages/session/session-persistence-jsonl/src/lease.ts',
  'packages/session/session-persistence-jsonl/src/storage.ts',
])

// Workbench host code depends on these patched upstream extension hooks.
export const RELOCATION_CONTRACT = Object.freeze([
  { symbol: 'withSessionAdmission', file: 'packages/core/agent/src/index.ts', usedIn: ['src/coordination/index.js'] },
  { symbol: 'supportsHotSessionRelocation', file: 'packages/core/agent/src/index.ts', usedIn: ['src/projects/hot-relocation.js'] },
  { symbol: 'scheduleSessionRelocation', file: 'packages/core/agent/src/index.ts', usedIn: ['src/projects/hot-relocation.js'] },
  { symbol: 'withSessionRelocation', file: 'packages/core/agent/src/index.ts', usedIn: ['src/projects/hot-relocation.js'] },
  { symbol: 'queueSessionRelocation', file: 'packages/core/agent-loop/src/agent.ts', usedIn: ['src/projects/hot-relocation.js'] },
  { symbol: 'wakeSessionInbox', file: 'packages/core/agent-loop/src/agent.ts', usedIn: ['src/projects/hot-relocation.js'] },
  { symbol: 'withSessionRelocationLease', file: 'packages/session/session-persistence-jsonl/src/index.ts', usedIn: ['src/projects/hot-relocation.js'] },
])
