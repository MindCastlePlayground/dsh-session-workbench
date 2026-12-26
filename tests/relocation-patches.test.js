import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  CORDIS_FIBER_PATH,
  PATCHED_PACKAGES,
  RELEASES,
} from '../patches/manifest.js'
import {
  parseUnifiedDiff,
  verifyPatchIntegrity,
  verifyUpstreamCompatibility,
} from '../patches/verify-relocation-patches.mjs'

function createSyntheticUpstream(t, { patchText, fiberContent, mutate }) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-patch-verify-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  mkdirSync(join(dir, 'vendor/cordis/src'), { recursive: true })
  writeFileSync(join(dir, CORDIS_FIBER_PATH), fiberContent)
  for (const entryPath of Object.values(PATCHED_PACKAGES)) {
    mkdirSync(join(dir, entryPath, '..'), { recursive: true })
    writeFileSync(join(dir, entryPath), '// entry\n')
  }

  const parsed = parseUnifiedDiff(patchText)
  for (const file of parsed) {
    const abs = join(dir, file.newPath)
    mkdirSync(join(abs, '..'), { recursive: true })
    const lines = []
    let cursor = 1
    for (const hunk of file.hunks) {
      while (cursor < hunk.oldStart) {
        lines.push(`// filler ${cursor}`)
        cursor += 1
      }
      for (const pre of hunk.preLines) {
        lines.push(pre)
        cursor += 1
      }
    }
    const content = mutate ? mutate(file.newPath, lines.join('\n')) : lines.join('\n')
    writeFileSync(abs, content + '\n')
  }

  execFileSync('git', ['init', '-q'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir })
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['commit', '-q', '-m', 'base'], { cwd: dir })
  return dir
}

test('all checked-in relocation patches pass structural and contract integrity checks', () => {
  const report = verifyPatchIntegrity()
  assert.equal(report.ok, true, report.issues.join('\n'))
  assert.equal(report.releases.length, RELEASES.size)
  for (const rel of report.releases) {
    assert.equal(rel.ok, true)
    assert.equal(rel.files, 10 + (RELEASES.get(rel.version).additionalFiles?.length ?? 0))
    assert.ok(rel.hunks > 20)
  }
})

test('0.4.0-alpha.1 retains write ownership during relocation and deletion reservations', () => {
  const patchText = readFileSync(new URL('../patches/dsh-session-relocation-0.4.0-alpha.1.patch', import.meta.url), 'utf8')
  const files = new Map(parseUnifiedDiff(patchText).map(file => [file.newPath, file]))
  const additions = path => files.get(path).hunks.flatMap(hunk => hunk.addedLines).join('\n')
  assert.match(additions('packages/session/session-persistence-jsonl/src/index.ts'), /withSessionRelocationLease/)
  assert.match(additions('packages/session/session-persistence-jsonl/src/index.ts'), /writeOwnership\.acquire/)
  assert.match(additions('packages/session/session-persistence-jsonl/src/deletion.ts'), /WriteLease/)
  assert.match(additions('packages/session/session-persistence-jsonl/src/lease.ts'), /class JsonlWriteOwnership/)
})

test('0.3.0-rc.1 relocates forked agents and flushes their inbox via the session store', () => {
  const patchText = readFileSync(new URL('../patches/dsh-session-relocation-0.3.0-rc.1.patch', import.meta.url), 'utf8')
  const parsed = parseUnifiedDiff(patchText)
  const changed = new Map(parsed.map(file => [file.newPath, file]))
  assert.ok(changed.get('packages/api/session-controller/src/commands.ts')?.hunks
    .some(hunk => hunk.addedLines.includes('        allowSessionRelocation: true,')))
  assert.ok(changed.get('packages/core/agent/src/index.ts')?.hunks
    .some(hunk => hunk.addedLines.includes('  readonly allowSessionRelocation?: boolean')))
  assert.ok(changed.get('packages/core/agent/src/index.ts')?.hunks
    .some(hunk => hunk.addedLines.some(line => line.includes('this.openForSession(data.header.id, options.allowSessionRelocation'))))
  assert.ok(changed.get('packages/core/agent-loop/src/agent.ts')?.hunks
    .some(hunk => hunk.addedLines.some(line => line.includes('await this.loopCtx.sessions.flush(this.session)'))))
  assert.doesNotMatch(patchText, /stored\.handle\.flush/)
})

test('parseUnifiedDiff detects hunk line-count mismatches', () => {
  const badDiff = [
    'diff --git a/foo.ts b/foo.ts',
    '--- a/foo.ts',
    '+++ b/foo.ts',
    '@@ -1,3 +1,4 @@ export class Foo {',
    ' line1',
    '+added',
    ' line2',
  ].join('\n')
  const [file] = parseUnifiedDiff(badDiff)
  assert.equal(file.hunks.length, 1)
  assert.equal(file.hunks[0].countMismatch, true)
})

test('verifyUpstreamCompatibility passes on matching upstream tree and pinpoints anchor drift', (t) => {
  const miniPatch = [
    'diff --git a/packages/core/agent/src/index.ts b/packages/core/agent/src/index.ts',
    '--- a/packages/core/agent/src/index.ts',
    '+++ b/packages/core/agent/src/index.ts',
    '@@ -3,4 +3,5 @@ export class AgentRegistry extends Service {',
    ' export class AgentRegistry extends Service {',
    '   async openForSession(id: string) {',
    '+    // hook',
    '     return id',
    '   }',
    'diff --git a/packages/core/agent-loop/src/agent.ts b/packages/core/agent-loop/src/agent.ts',
    '--- a/packages/core/agent-loop/src/agent.ts',
    '+++ b/packages/core/agent-loop/src/agent.ts',
    '@@ -2,3 +2,4 @@ export class ReactLoopAgent implements Agent {',
    ' export class ReactLoopAgent implements Agent {',
    '+  wakeSessionInbox(): void {}',
    '   run() {}',
    ' }',
  ].join('\n')

  const patchFile = join(mkdtempSync(join(tmpdir(), 'dsh-patch-file-')), 'test.patch')
  t.after(() => rmSync(join(patchFile, '..'), { recursive: true, force: true }))
  writeFileSync(patchFile, miniPatch + '\n')

  const validFiber = 'export const enum FiberState { NEW = 0, ACTIVE = 1 }\n'
  const cleanDir = createSyntheticUpstream(t, { patchText: miniPatch, fiberContent: validFiber })
  const clean = verifyUpstreamCompatibility(cleanDir, { patchPath: patchFile })
  assert.equal(clean.ok, true)
  assert.equal(clean.cordisFiberOk, true)
  assert.equal(clean.gitApplyOk, true)
  assert.equal(clean.summary.exact, 2)

  // Drift: change AgentRegistry signature/method body and drop FiberState const enum.
  const driftedDir = createSyntheticUpstream(t, {
    patchText: miniPatch,
    fiberContent: 'export enum FiberState { NEW = 0 }\n',
    mutate: (filePath, text) => {
      if (filePath === 'packages/core/agent/src/index.ts') {
        return text.replace('async openForSession(id: string) {', 'async openSessionV2(id: string) {')
      }
      if (filePath === 'packages/core/agent-loop/src/agent.ts') {
        return '// shifted header\n// extra line\n' + text
      }
      return text
    },
  })
  const drifted = verifyUpstreamCompatibility(driftedDir, { patchPath: patchFile })
  assert.equal(drifted.ok, false)
  assert.equal(drifted.cordisFiberOk, false)
  assert.equal(drifted.summary['anchor-only'], 1)
  assert.equal(drifted.summary.shifted, 1)
})
