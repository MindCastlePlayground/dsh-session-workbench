#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CORDIS_FIBER_PATH,
  CORDIS_FIBER_PATTERN,
  DEFAULT_RELEASE,
  PATCHED_FILES,
  PATCHED_PACKAGES,
  RELEASES,
  RELOCATION_CONTRACT,
} from './manifest.js'

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/
const DECL_ANCHOR_RE = /\b(?:export\s+)?(?:abstract\s+)?(?:class|interface|type|enum|function)\s+([A-Za-z_$][\w$]*)/

/**
 * Parse a unified git diff into per-file sections and hunks, verifying hunk line counts.
 */
export function parseUnifiedDiff(diffText) {
  const lines = diffText.replace(/\r\n/g, '\n').split('\n')
  const files = []
  let currentFile = null
  let currentHunk = null

  const flushHunk = () => {
    if (!currentHunk || !currentFile) return
    currentHunk.countMismatch =
      currentHunk.seenOld !== currentHunk.oldCount || currentHunk.seenNew !== currentHunk.newCount
    currentFile.hunks.push(currentHunk)
    currentHunk = null
  }

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      flushHunk()
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line)
      currentFile = {
        oldPath: match?.[1] ?? '',
        newPath: match?.[2] ?? '',
        hunks: [],
      }
      files.push(currentFile)
      continue
    }
    if (!currentFile) continue

    const hunkMatch = HUNK_HEADER_RE.exec(line)
    if (hunkMatch) {
      flushHunk()
      currentHunk = {
        oldStart: Number(hunkMatch[1]),
        oldCount: hunkMatch[2] === undefined ? 1 : Number(hunkMatch[2]),
        newStart: Number(hunkMatch[3]),
        newCount: hunkMatch[4] === undefined ? 1 : Number(hunkMatch[4]),
        heading: hunkMatch[5].trim(),
        preLines: [],
        postLines: [],
        addedLines: [],
        removedLines: [],
        seenOld: 0,
        seenNew: 0,
        countMismatch: false,
      }
      continue
    }

    if (!currentHunk) continue
    if (line.startsWith('\\')) continue

    const tag = line[0]
    const body = line.slice(1)
    if (tag === ' ') {
      currentHunk.preLines.push(body)
      currentHunk.postLines.push(body)
      currentHunk.seenOld += 1
      currentHunk.seenNew += 1
    } else if (tag === '-') {
      currentHunk.preLines.push(body)
      currentHunk.removedLines.push(body)
      currentHunk.seenOld += 1
    } else if (tag === '+') {
      currentHunk.postLines.push(body)
      currentHunk.addedLines.push(body)
      currentHunk.seenNew += 1
    }
  }
  flushHunk()
  return files
}

/**
 * Verify all checked-in relocation patches and their workbench contract anchors offline.
 */
export function verifyPatchIntegrity({
  patchesDir = dirname(fileURLToPath(import.meta.url)),
  rootDir = resolve(patchesDir, '..'),
} = {}) {
  const issues = []
  const releases = []

  for (const [version, entry] of RELEASES) {
    const expectedFiles = [...PATCHED_FILES, ...(entry.additionalFiles ?? [])]
    const allowedFiles = new Set(expectedFiles)
    const patchPath = join(patchesDir, entry.patch)
    if (!existsSync(patchPath)) {
      issues.push(`Missing patch file for ${version}: ${entry.patch}`)
      releases.push({ version, patch: entry.patch, ok: false, files: 0, hunks: 0 })
      continue
    }

    const parsed = parseUnifiedDiff(readFileSync(patchPath, 'utf8'))
    let hunkCount = 0
    const byFile = new Map()

    for (const file of parsed) {
      byFile.set(file.newPath, file)
      if (!allowedFiles.has(file.newPath)) {
        issues.push(`${entry.patch}: unexpected patched file "${file.newPath}"`)
      }
      for (const hunk of file.hunks) {
        hunkCount += 1
        if (hunk.countMismatch) {
          issues.push(
            `${entry.patch}: hunk line-count mismatch in ${file.newPath} at -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} (saw -${hunk.seenOld} +${hunk.seenNew})`,
          )
        }
      }
    }

    for (const expectedFile of expectedFiles) {
      if (!byFile.has(expectedFile)) {
        issues.push(`${entry.patch}: missing expected patched file "${expectedFile}"`)
      }
    }

    for (const contract of RELOCATION_CONTRACT) {
      const target = byFile.get(contract.file)
      const found = target?.hunks.some((hunk) => hunk.addedLines.some((line) => line.includes(contract.symbol)))
      if (!found) {
        issues.push(`${entry.patch}: contract symbol "${contract.symbol}" not added in ${contract.file}`)
      }
    }

    releases.push({
      version,
      patch: entry.patch,
      ok: issues.length === 0,
      files: parsed.length,
      hunks: hunkCount,
    })
  }

  for (const contract of RELOCATION_CONTRACT) {
    for (const relFile of contract.usedIn) {
      const absFile = join(rootDir, relFile)
      if (!existsSync(absFile)) {
        issues.push(`Workbench contract consumer missing: ${relFile}`)
        continue
      }
      const source = readFileSync(absFile, 'utf8')
      if (!source.includes(contract.symbol)) {
        issues.push(`Workbench file ${relFile} no longer references contract symbol "${contract.symbol}"`)
      }
    }
  }

  return { ok: issues.length === 0, releases, issues }
}

function findSequenceAt(lines, needle, startIndex) {
  if (needle.length === 0) return true
  if (startIndex < 0 || startIndex + needle.length > lines.length) return false
  for (let i = 0; i < needle.length; i += 1) {
    if (lines[startIndex + i] !== needle[i]) return false
  }
  return true
}

function findRelocatedSequence(lines, needle) {
  if (needle.length === 0) return null
  const first = needle[0]
  for (let i = 0; i <= lines.length - needle.length; i += 1) {
    if (lines[i] === first && findSequenceAt(lines, needle, i)) return i + 1
  }
  return null
}

function extractAnchorTokens(hunk) {
  const tokens = []
  const decl = DECL_ANCHOR_RE.exec(hunk.heading)
  if (decl) tokens.push(decl[1])
  for (const line of hunk.preLines) {
    const trimmed = line.trim()
    if (trimmed.length >= 12 && !/^[\s{}()[\];,]+$/.test(trimmed)) {
      tokens.push(trimmed)
      if (tokens.length >= 4) break
    }
  }
  return tokens
}

function classifyHunk(sourceLines, sourceText, hunk) {
  const expectedStart = Math.max(0, hunk.oldStart - 1)
  if (findSequenceAt(sourceLines, hunk.preLines, expectedStart)) {
    return { status: 'exact', line: hunk.oldStart, heading: hunk.heading }
  }
  const shiftedLine = findRelocatedSequence(sourceLines, hunk.preLines)
  if (shiftedLine !== null) {
    return { status: 'shifted', line: shiftedLine, expectedLine: hunk.oldStart, heading: hunk.heading }
  }
  const tokens = extractAnchorTokens(hunk)
  const matchedTokens = tokens.filter((token) => sourceText.includes(token))
  if (matchedTokens.length > 0 && matchedTokens.length >= Math.ceil(tokens.length / 2)) {
    return {
      status: 'anchor-only',
      expectedLine: hunk.oldStart,
      heading: hunk.heading,
      matchedTokens,
    }
  }
  return {
    status: 'missing',
    expectedLine: hunk.oldStart,
    heading: hunk.heading,
    missingTokens: tokens.filter((token) => !sourceText.includes(token)),
  }
}

/**
 * Probe an upstream deepseek-harness checkout for Cordis enum anchors,
 * structural hunk anchors, and optional `git apply --check`.
 */
export function verifyUpstreamCompatibility(sourceDir, {
  patchesDir = dirname(fileURLToPath(import.meta.url)),
  release = DEFAULT_RELEASE,
  patchPath,
  runGitCheck = true,
} = {}) {
  const resolvedSource = resolve(sourceDir)
  const releaseEntry = RELEASES.get(release)
  if (!patchPath && !releaseEntry) {
    throw new Error(`Unknown release "${release}". Known releases: ${[...RELEASES.keys()].join(', ')}`)
  }
  const resolvedPatch = patchPath ? resolve(patchPath) : join(patchesDir, releaseEntry.patch)
  const parsed = parseUnifiedDiff(readFileSync(resolvedPatch, 'utf8'))

  const cordisFile = join(resolvedSource, CORDIS_FIBER_PATH)
  const cordisFiberOk = existsSync(cordisFile) && CORDIS_FIBER_PATTERN.test(readFileSync(cordisFile, 'utf8'))

  const packageEntryMissing = Object.values(PATCHED_PACKAGES).filter(
    (entryPath) => !existsSync(join(resolvedSource, entryPath)),
  )

  const summary = { exact: 0, shifted: 0, 'anchor-only': 0, missing: 0, missingFiles: 0 }
  const files = []

  for (const file of parsed) {
    const absPath = join(resolvedSource, file.newPath)
    if (!existsSync(absPath)) {
      summary.missingFiles += 1
      summary.missing += file.hunks.length
      files.push({ path: file.newPath, exists: false, hunks: [] })
      continue
    }
    const sourceText = readFileSync(absPath, 'utf8').replace(/\r\n/g, '\n')
    const sourceLines = sourceText.split('\n')
    const hunks = file.hunks.map((hunk) => {
      const result = classifyHunk(sourceLines, sourceText, hunk)
      summary[result.status] += 1
      return result
    })
    files.push({ path: file.newPath, exists: true, hunks })
  }

  let gitApplyOk = null
  let gitApplyError = null
  if (runGitCheck) {
    const check = spawnSync('git', ['-C', resolvedSource, 'apply', '--check', resolvedPatch], { encoding: 'utf8' })
    gitApplyOk = check.status === 0
    if (!gitApplyOk) {
      gitApplyError = (check.stderr || check.stdout || `git apply exited with ${check.status}`).trim()
    }
  }

  const ok =
    cordisFiberOk &&
    packageEntryMissing.length === 0 &&
    summary.missingFiles === 0 &&
    summary.missing === 0 &&
    summary['anchor-only'] === 0 &&
    (gitApplyOk === null || gitApplyOk)

  return {
    ok,
    patch: resolvedPatch,
    sourceDir: resolvedSource,
    cordisFiberOk,
    packageEntryMissing,
    gitApplyOk,
    gitApplyError,
    summary,
    files,
  }
}

function parseCliArgs(argv) {
  const options = { json: false, runGitCheck: true, release: DEFAULT_RELEASE }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') options.json = true
    else if (arg === '--no-git') options.runGitCheck = false
    else if (arg === '--patch' && argv[i + 1]) options.patchPath = argv[++i]
    else if (arg === '--release' && argv[i + 1]) options.release = argv[++i]
    else if (!arg.startsWith('-') && !options.sourceDir) options.sourceDir = arg
    else throw new Error(`Unexpected argument: ${arg}`)
  }
  return options
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const options = parseCliArgs(process.argv.slice(2))
  const integrity = verifyPatchIntegrity()
  const upstream = options.sourceDir
    ? verifyUpstreamCompatibility(options.sourceDir, {
        release: options.release,
        patchPath: options.patchPath,
        runGitCheck: options.runGitCheck,
      })
    : null

  const ok = integrity.ok && (upstream ? upstream.ok : true)
  if (options.json) {
    console.log(JSON.stringify({ ok, integrity, upstream }, null, 2))
  } else {
    console.log(`Patch integrity (${integrity.releases.length} releases): ${integrity.ok ? 'OK' : 'FAILED'}`)
    for (const issue of integrity.issues) console.error(`  - ${issue}`)
    if (upstream) {
      const s = upstream.summary
      console.log(
        `Upstream check (${upstream.sourceDir}): ${upstream.ok ? 'OK' : 'DRIFT DETECTED'} ` +
          `[exact=${s.exact}, shifted=${s.shifted}, anchor-only=${s['anchor-only']}, missing=${s.missing}, ` +
          `cordisFiber=${upstream.cordisFiberOk}, gitApply=${upstream.gitApplyOk}]`,
      )
      if (!upstream.cordisFiberOk) console.error(`  - Cordis FiberState enum missing/changed in ${CORDIS_FIBER_PATH}`)
      for (const pkg of upstream.packageEntryMissing) console.error(`  - Missing package entry: ${pkg}`)
      if (upstream.gitApplyError) console.error(`  - git apply --check failed:\n${upstream.gitApplyError}`)
      for (const file of upstream.files) {
        if (!file.exists) {
          console.error(`  - Missing patched file: ${file.path}`)
          continue
        }
        for (const hunk of file.hunks) {
          if (hunk.status === 'anchor-only' || hunk.status === 'missing') {
            console.error(`  - ${file.path}:${hunk.expectedLine} (${hunk.status}) ${hunk.heading}`)
          }
        }
      }
    }
  }
  if (!ok) process.exitCode = 1
}
