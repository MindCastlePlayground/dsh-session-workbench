import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const SIGNATURE_VERSION = 3
const BATCH_SIZE = 32
const SCAN_BATCH_SIZE = 32
const STAGE_CORE = 1
const STAGE_EXTRAS = 2
const STAGE_TOOLS = 3
export const MIN_INDEX_BYTES = 1024 * 1024
const CAPACITY_FILE = 'index-capacity.json'
const OPTIONS_FILE = 'index-options.json'
const ErrorCode = {
  full: 'index-full',
  failed: 'index-failed',
  busy: 'index-busy',
  invalid: 'index-capacity-invalid',
  belowSize: 'index-capacity-below-size',
}

function indexError(code, message) {
  return Object.assign(new Error(message), { code })
}

function capacityError() {
  return indexError(ErrorCode.full, 'The search index has reached its storage limit.')
}

async function existingSize(filename) {
  try {
    return (await stat(filename)).size
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return 0
  }
}

function searchableText(entry) {
  const parts = [entry.title]
  for (const question of entry.questions) {
    for (const part of question.parts) parts.push(part.text, ...part.files)
    for (const paragraph of question.paragraphs) {
      parts.push(paragraph.text, ...paragraph.files)
      if (Array.isArray(paragraph.filePaths) && paragraph.filePaths.length > 0) {
        parts.push(...paragraph.filePaths)
      }
    }
  }
  return parts.join('\n').toLowerCase().replaceAll('\0', '\n')
}

function stableHeader(header) {
  if (!header || typeof header !== 'object') return ['', '', 0]
  return [
    String(header.id ?? ''),
    typeof header.cwd === 'string' ? header.cwd : '',
    typeof header.createdAt === 'number' && Number.isFinite(header.createdAt) ? header.createdAt : 0,
    typeof header.origin === 'string' ? header.origin : '',
    typeof header.parentSession === 'string' ? header.parentSession : '',
  ]
}

function persistedStamp(record) {
  const hasSize = typeof record.sizeBytes === 'number' && Number.isFinite(record.sizeBytes) && record.sizeBytes >= 0
  const hasEvents = Number.isSafeInteger(record.eventCount) && record.eventCount >= 0
  if (hasSize || hasEvents) {
    return ['sz', hasSize ? record.sizeBytes : null, hasEvents ? record.eventCount : null]
  }
  if (typeof record.mtimeMs === 'number' && Number.isFinite(record.mtimeMs) && record.mtimeMs > 0) {
    return ['mt', Math.floor(record.mtimeMs)]
  }
  if (record.updatedAt != null) {
    return ['ut', record.updatedAt]
  }
  // Last-resort fallback for runtimes/mocks that only provide revision (never preferred
  // over sizeBytes/eventCount because handle-era revision is an in-process opaque token).
  if (record.revision != null) {
    return ['rev', record.revision]
  }
  return null
}

function sessionSignature(header, record, liveStamp, contentVersion = 0, options = { includeTools: false, includeOutputs: false }) {
  const persisted = persistedStamp(record)
  const versionSuffix = []
  if (contentVersion !== 0) versionSuffix.push(['contentVersion', contentVersion])
  if (options.includeTools || options.includeOutputs) {
    versionSuffix.push(['options', options.includeTools, options.includeOutputs])
  }
  if (persisted !== null) {
    return JSON.stringify([SIGNATURE_VERSION, stableHeader(header), persisted, ...versionSuffix])
  }
  if (liveStamp !== null) {
    return JSON.stringify([SIGNATURE_VERSION, stableHeader(header), ['live', liveStamp], ...versionSuffix])
  }
  return null
}

function parseSignatureMeta(raw) {
  if (typeof raw !== 'string' || raw === '') return null
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed) || parsed.length < 3 || typeof parsed[0] !== 'number') return null
    const version = parsed[0]
    if (version < SIGNATURE_VERSION) {
      const oldHeader = parsed[1] && typeof parsed[1] === 'object' ? parsed[1] : null
      return {
        version,
        cwd: oldHeader && typeof oldHeader.cwd === 'string' ? oldHeader.cwd : '',
        persisted: parsed[2],
      }
    }
    const hdr = Array.isArray(parsed[1]) ? parsed[1] : null
    return {
      version,
      cwd: hdr && typeof hdr[1] === 'string' ? hdr[1] : '',
      persisted: parsed[2],
    }
  } catch {
    return null
  }
}

function compatibleContentVersion(raw, header, record, liveKey, options, targetVersion) {
  if (typeof raw !== 'string' || !Number.isSafeInteger(targetVersion)) return null
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed) || parsed[0] !== SIGNATURE_VERSION) return null
    const version = parsed.slice(3).find(part => Array.isArray(part) && part[0] === 'contentVersion')?.[1]
    if (!Number.isSafeInteger(version) || version <= 0 || version >= targetVersion) return null
    // Only a persisted size stamp can establish that a cold-start record is unchanged.
    const stamp = persistedStamp(record)
    if (stamp?.[0] !== 'sz' || stamp[1] === null) return null
    const expected = sessionSignature(header, record, liveKey, version, options)
    if (raw === expected) return version
    // Content version 1 shipped with the first three stable header fields only.
    if (version === 1 && Array.isArray(parsed[1]) && parsed[1].length === 3 && expected) {
      const legacy = JSON.parse(expected)
      legacy[1] = legacy[1].slice(0, 3)
      if (raw === JSON.stringify(legacy)) return version
    }
  } catch { /* An unknown signature must be rebuilt normally. */ }
  return null
}

function canMigrateLegacyRecord(oldMeta, record) {
  if (!oldMeta || oldMeta.version >= SIGNATURE_VERSION || oldMeta.version < 1) return false
  // If old signature clearly stored sizeBytes (no revision) and sizeBytes changed,
  // skip migration so the normal update pass re-reads the modified log.
  if (
    record.revision == null
    && typeof record.sizeBytes === 'number'
    && Number.isFinite(record.sizeBytes)
    && typeof oldMeta.persisted === 'number'
    && oldMeta.persisted !== record.sizeBytes
  ) {
    return false
  }
  if (
    record.sizeBytes == null
    && record.eventCount == null
    && record.revision != null
    && oldMeta.persisted !== record.revision
  ) {
    return false
  }
  return true
}

function makeStage(extra = {}) {
  return { status: 'idle', active: false, done: 0, total: 0, completedAt: 0, ...extra }
}

export function createDiskIndex({ filename, catalog, read, readStage, readLive, reportError, contentVersion = 0, canReuseContent }) {
  let building = null
  let coreBuilding = null
  let revision = 0
  // The response cache lives in this process. A batch can commit before
  // the stage publishes its revision, even while progress is still zero.
  let cacheEpoch = 0
  let buildMs = 0
  let size = 0
  let unreadable = 0
  let dbBytes = 0
  let error = null
  let blockedAt = 0
  let progress = { active: false, done: 0, total: 0, stage: 'idle' }
  let stages = {
    migrate: makeStage(),
    backfill: makeStage(),
    core: makeStage(),
    extras: makeStage(),
    tools: makeStage({ enabled: false }),
  }
  let settings
  let optionsPromise
  let includeTools = false
  let includeOutputs = false
  let optionSaving = Promise.resolve()
  let optionsChanged = false
  let saving
  let inspected = false
  let readable = false
  let coreReady = false
  let needsContentRefresh = false
  let ready
  const liveStamps = new Map()
  const liveRevisionKey = (record, events) => {
    const last = events?.at(-1)
    const liveStamp = events ? [events.length, last?.seq, last?.time] : null
    if (liveStamp === null && record.revision == null) return null
    return JSON.stringify([liveStamp, record.revision ?? null])
  }
  const capacityFile = join(dirname(filename), CAPACITY_FILE)
  const optionsFile = join(dirname(filename), OPTIONS_FILE)

  function loadOptions() {
    optionsPromise ??= readFile(optionsFile, 'utf8').then(text => {
      const parsed = JSON.parse(text)
      includeTools = parsed?.includeTools === true
      includeOutputs = parsed?.includeOutputs === true
      stages.tools.enabled = includeTools || includeOutputs
      return { includeTools, includeOutputs }
    }).catch(err => {
      if (err.code === 'ENOENT') {
        includeTools = false
        includeOutputs = false
        stages.tools.enabled = false
        return { includeTools: false, includeOutputs: false }
      }
      optionsPromise = undefined
      includeTools = false
      includeOutputs = false
      stages.tools.enabled = false
      return { includeTools: false, includeOutputs: false }
    })
    return optionsPromise
  }

  function capacity() {
    settings ??= readFile(capacityFile, 'utf8').then(text => {
      const { maxBytes } = JSON.parse(text)
      validateCapacity(maxBytes)
      return maxBytes
    }).catch(error => {
      if (error.code === 'ENOENT') return null
      settings = undefined
      throw error
    })
    return settings
  }

  function validateCapacity(maxBytes) {
    if (maxBytes !== null && (!Number.isSafeInteger(maxBytes) || maxBytes < MIN_INDEX_BYTES)) {
      throw indexError(ErrorCode.invalid, 'Index capacity must be at least 1 MiB or unlimited.')
    }
  }

  function usage(db) {
    return db.prepare('PRAGMA page_count').get().page_count * db.prepare('PRAGMA page_size').get().page_size
  }

  async function inspect() {
    await loadOptions()
    if (inspected || building) return
    if (await existingSize(filename) > 0 && !building) {
      const db = await open({ readOnly: true })
      try {
        if (building) return
        dbBytes = usage(db)
        size = db.prepare('SELECT count(*) AS count FROM sessions').get().count
        revision = db.prepare("SELECT value FROM metadata WHERE key='revision'").get()?.value || 0
        unreadable = Number(db.prepare("SELECT value FROM metadata WHERE key='unreadable'").get()?.value || 0)
        const storedVersion = db.prepare("SELECT value FROM metadata WHERE key='content_version'").get()?.value ?? 0
        needsContentRefresh = contentVersion !== 0 && storedVersion !== contentVersion
        blockedAt = db.prepare("SELECT value FROM metadata WHERE key='limited_capacity'").get()?.value || 0
        readable = true
        if (revision > 0) {
          coreReady = true
          if (stages.core.status === 'idle') {
            stages.core = { status: 'done', active: false, done: size, total: size, completedAt: revision }
          }
        }
      } finally {
        db.close()
      }
    }
    if (!building) inspected = true
  }

  function snapshotStages() {
    return {
      migrate: { ...stages.migrate },
      backfill: { ...stages.backfill },
      core: { ...stages.core },
      extras: { ...stages.extras },
      tools: { ...stages.tools, enabled: includeTools || includeOutputs },
    }
  }

  function activity() {
    return {
      progress: { ...progress },
      stages: snapshotStages(),
      coreReady,
      toolsEnabled: includeTools,
      outputsEnabled: includeOutputs,
      error,
    }
  }

  async function status() {
    const maxBytes = await capacity()
    await inspect()
    if (!progress.active && !error && blockedAt === maxBytes) {
      error = { code: ErrorCode.full, message: capacityError().message }
    }
    return { sessions: size, unreadable, builtAt: revision, buildMs, dbBytes, maxBytes, ...activity() }
  }

  async function open({ readOnly = false } = {}) {
    const { DatabaseSync } = await import('node:sqlite')
    if (!readOnly) await mkdir(dirname(filename), { recursive: true, mode: 0o700 })
    const db = new DatabaseSync(filename, { readOnly })
    try {
      if (readOnly) {
        db.exec('PRAGMA busy_timeout=5000')
        return db
      }
      db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA cache_size=-65536; PRAGMA temp_store=MEMORY')
      db.exec([
        'CREATE TABLE IF NOT EXISTS sessions (id TEXT NOT NULL UNIQUE, created INTEGER NOT NULL, signature TEXT, payload TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, stage INTEGER NOT NULL DEFAULT 0)',
        'CREATE VIRTUAL TABLE IF NOT EXISTS body USING fts5(text, tokenize="trigram case_sensitive 1")',
        'CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value INTEGER NOT NULL)',
      ].join(';'))
      const columns = db.prepare('PRAGMA table_info(sessions)').all()
      if (!columns.some(col => col.name === 'stage')) {
        db.exec('ALTER TABLE sessions ADD COLUMN stage INTEGER NOT NULL DEFAULT 0')
      }
      return db
    } catch (error) {
      db.close()
      throw error
    }
  }

  function transaction(db, write) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const changed = write()
      db.exec('COMMIT')
      if (changed !== false) cacheEpoch++
    } catch (error) {
      try { db.exec('ROLLBACK') } catch { /* SQLite can already have rolled back. */ }
      throw error
    }
  }

  async function rebuild(force, markReadable, markCoreReady, { toolsOnly = false } = {}) {
    const started = Date.now()
    let db
    try {
      if (saving) await saving
      await optionSaving
      await loadOptions()
      const buildOptions = { includeTools, includeOutputs }
      optionsChanged = false
      const maxBytes = await capacity()
      const records = await catalog()
      db = await open()
      dbBytes = usage(db)
      const previous = new Map(
        db.prepare('SELECT id, signature, stage FROM sessions').all().map(row => [row.id, { signature: row.signature, stage: Number(row.stage) || 0 }]),
      )
      const existingRev = Number(db.prepare("SELECT value FROM metadata WHERE key='revision'").get()?.value || 0)
      const storedVersion = Number(db.prepare("SELECT value FROM metadata WHERE key='content_version'").get()?.value || 0)
      needsContentRefresh = contentVersion !== 0 && storedVersion !== contentVersion
      if (existingRev > 0) {
        if (revision === 0) revision = existingRev
        size = previous.size
        blockedAt = Number(db.prepare("SELECT value FROM metadata WHERE key='limited_capacity'").get()?.value || 0)
        coreReady = !needsContentRefresh
        if (coreReady) markCoreReady()
      }
      const getPayload = db.prepare('SELECT payload FROM sessions WHERE id=?')
      const put = db.prepare([
        'INSERT INTO sessions (id,created,signature,payload,stage) VALUES (?,?,?,?,?)',
        'ON CONFLICT(id) DO UPDATE SET created=excluded.created, signature=excluded.signature, payload=excluded.payload, stage=excluded.stage',
        'RETURNING rowid',
      ].join(' '))
      const getBody = db.prepare('SELECT text FROM body WHERE rowid=?')
      const removeText = db.prepare('DELETE FROM body WHERE rowid=?')
      const putText = db.prepare('INSERT INTO body (rowid,text) VALUES (?,?)')
      const writeEntry = ({ entry, signature, stage, isNew }) => {
        const { rowid } = put.get(entry.id, entry.createdAt, signature, JSON.stringify(entry), stage)
        const nextText = searchableText(entry)
        if (isNew) {
          putText.run(rowid, nextText)
        } else {
          const prevRow = getBody.get(rowid)
          if (!prevRow || prevRow.text !== nextText) {
            if (prevRow) removeText.run(rowid)
            putText.run(rowid, nextText)
          }
        }
      }
      const failed = new Set()
      const retryCore = new Set()
      unreadable = Number(db.prepare("SELECT value FROM metadata WHERE key='unreadable'").get()?.value || 0)
      let retainedCount = Number(db.prepare("SELECT value FROM metadata WHERE key='unreadable_retained'").get()?.value || 0)
      const retainedFailures = () => [...failed].filter(id => previous.has(id)).length
      const markFailed = (id, reason) => {
        failed.add(id)
        reportError?.(id, reason)
      }
      const bumpMetadata = fullErr => {
        const retained = retainedFailures()
        transaction(db, () => {
          // Keep the last usable payload, but never bless a failed forced
          // read on the next warm just because the byte count stayed equal.
          if (retryCore.size) {
            const invalidate = db.prepare('UPDATE sessions SET signature=NULL WHERE id=? AND signature=?')
            for (const id of retryCore) invalidate.run(id, previous.get(id).signature)
          }
          const putMeta = db.prepare('INSERT INTO metadata VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
          const lastRevision = Number(db.prepare("SELECT value FROM metadata WHERE key='revision'").get()?.value || 0)
          revision = Math.max(Date.now(), revision + 1, lastRevision + 1)
          buildMs = Date.now() - started
          putMeta.run('revision', revision)
          putMeta.run('unreadable', failed.size)
          putMeta.run('unreadable_retained', retained)
          putMeta.run('limited_capacity', fullErr ? maxBytes : 0)
          size = Number(db.prepare('SELECT count(*) AS count FROM sessions').get().count)
        })
        retryCore.clear()
        unreadable = failed.size
        retainedCount = retained
        dbBytes = usage(db)
      }

      let full = null
      let deletionChanged = false

      // Update deletion flags even when the capacity prevents adding new content.
      transaction(db, () => {
        db.exec('CREATE TEMP TABLE known_sessions (id TEXT PRIMARY KEY, deleted INTEGER NOT NULL)')
        const addKnown = db.prepare('INSERT INTO known_sessions VALUES (?,?)')
        for (const record of records) addKnown.run(record.header.id, Number(record.deleted === true))
        const updateDeleted = db.prepare([
          'UPDATE sessions SET deleted=COALESCE((SELECT k.deleted FROM known_sessions k WHERE k.id=sessions.id),1)',
          'WHERE deleted<>COALESCE((SELECT k.deleted FROM known_sessions k WHERE k.id=sessions.id),1)',
        ].join(' ')).run()
        deletionChanged = updateDeleted.changes > 0
        db.exec("INSERT OR IGNORE INTO metadata VALUES ('revision',0),('unreadable',0),('limited_capacity',0)")
        return deletionChanged
      })
      readable = true
      markReadable()

      const use = db.prepare('PRAGMA page_count')
      const pageSize = db.prepare('PRAGMA page_size').get().page_size
      const fits = () => maxBytes === null || use.get().page_count * pageSize <= maxBytes
      if (!fits()) full = capacityError()

      const commitBatch = (items) => {
        if (items.length === 0) return []
        if (maxBytes === null) {
          transaction(db, () => {
            for (const item of items) writeEntry(item)
          })
          dbBytes = use.get().page_count * pageSize
          return items
        }
        try {
          transaction(db, () => {
            for (const item of items) writeEntry(item)
            if (!fits()) throw capacityError()
          })
          dbBytes = use.get().page_count * pageSize
          return items
        } catch (err) {
          if (err.code !== ErrorCode.full) throw err
        }
        const committed = []
        for (const item of items) {
          try {
            transaction(db, () => {
              writeEntry(item)
              if (!fits()) throw capacityError()
            })
            dbBytes = use.get().page_count * pageSize
            committed.push(item)
          } catch (err) {
            if (err.code !== ErrorCode.full) throw err
            full = err
            break
          }
        }
        return committed
      }

      const activeRecords = records.filter(r => !r.deleted)
      const isStaged = typeof readStage === 'function'
      // Cache lightweight pre-extracted extras from stage 1 so stage 2 avoids re-reading disk logs.
      const preloadedExtras = new Map()
      const MAX_PRELOADED_EXTRAS = 5000

      // --- UPGRADE PHASE 0A: MIGRATE LEGACY SIGNATURES IN PLACE ---
      // When upgrading from SIGNATURE_VERSION 1 or 2, migrate unchanged sessions' signatures
      // and stage markers directly in SQLite (zero log decompression, zero FTS5 rebuild) so
      // existing history becomes searchable immediately.
      const backfillTargets = []
      if (!force && !toolsOnly && !full) {
        const legacyTargets = []
        for (const record of activeRecords) {
          const prev = previous.get(record.header.id)
          if (!prev) continue
          const oldMeta = parseSignatureMeta(prev.signature)
          if (contentVersion === 0 && !buildOptions.includeTools && !buildOptions.includeOutputs && canMigrateLegacyRecord(oldMeta, record)) {
            legacyTargets.push({ record, oldMeta })
          }
        }
        if (legacyTargets.length > 0) {
          progress = { active: true, done: 0, total: legacyTargets.length, stage: 'migrate' }
          stages.migrate = { status: 'running', active: true, done: 0, total: legacyTargets.length, completedAt: stages.migrate.completedAt }
          const updateSig = db.prepare('UPDATE sessions SET signature=?, stage=? WHERE id=?')
          const updateSigAndPayload = db.prepare('UPDATE sessions SET signature=?, stage=?, payload=? WHERE id=?')
          const MIGRATE_BATCH = BATCH_SIZE * 4
          let migratedCount = 0

          for (let offset = 0; offset < legacyTargets.length; offset += MIGRATE_BATCH) {
            const batch = legacyTargets.slice(offset, offset + MIGRATE_BATCH)
            transaction(db, () => {
              for (const { record, oldMeta } of batch) {
                const { header } = record
                const events = readLive(header.id)
                const liveKey = liveRevisionKey(record, events)
                const nextSig = sessionSignature(header, record, liveKey, contentVersion, buildOptions)
                if (nextSig === null) continue
                // v2 rows already contain core + extras + tools; v1 rows contain core and need backfill.
                const migratedStage = (!isStaged || oldMeta.version >= 2) ? STAGE_TOOLS : STAGE_CORE
                const nextCwd = typeof header.cwd === 'string' ? header.cwd : ''
                if (oldMeta.cwd !== nextCwd) {
                  const row = getPayload.get(header.id)
                  if (row) {
                    const parsed = JSON.parse(row.payload)
                    parsed.cwd = nextCwd
                    updateSigAndPayload.run(nextSig, migratedStage, JSON.stringify(parsed), header.id)
                  } else {
                    updateSig.run(nextSig, migratedStage, header.id)
                  }
                } else {
                  updateSig.run(nextSig, migratedStage, header.id)
                }
                previous.set(header.id, { signature: nextSig, stage: migratedStage })
                if (liveKey !== null) liveStamps.set(header.id, liveKey)
                migratedCount++
                if (isStaged && (migratedStage < STAGE_EXTRAS || ((buildOptions.includeTools || buildOptions.includeOutputs) && migratedStage < STAGE_TOOLS))) {
                  backfillTargets.push(record)
                }
              }
            })
            progress.done = Math.min(legacyTargets.length, offset + batch.length)
            stages.migrate.done = progress.done
            await new Promise(resolve => setImmediate(resolve))
          }

          if (migratedCount > 0) {
            bumpMetadata(full)
            coreReady = true
            markCoreReady()
          }
          stages.migrate = {
            status: 'done',
            active: false,
            done: legacyTargets.length,
            total: legacyTargets.length,
            completedAt: Date.now(),
          }
        }
      }

      // --- UPGRADE PHASE 0B: MIGRATION BACKFILL ---
      // Backfill newly introduced fields (extras, and tools if enabled) for records migrated
      // from older index versions before proceeding to normal incremental updates.
      if (isStaged && backfillTargets.length > 0 && !full) {
        progress = { active: true, done: 0, total: backfillTargets.length, stage: 'backfill' }
        stages.backfill = { status: 'running', active: true, done: 0, total: backfillTargets.length, completedAt: stages.backfill.completedAt }
        let backfillChanged = false

        for (let offset = 0; offset < backfillTargets.length; offset += BATCH_SIZE) {
          if (full) break
          const batch = backfillTargets.slice(offset, offset + BATCH_SIZE)
          const items = await Promise.all(batch.map(async record => {
            const { header } = record
            try {
              const prev = previous.get(header.id)
              if (!prev) return null
              const row = getPayload.get(header.id)
              let nextEntry = row ? JSON.parse(row.payload) : null
              let nextStage = prev.stage
              const events = readLive(header.id)
              if (nextStage < STAGE_EXTRAS) {
                const res = await readStage(record, events, 'extras', nextEntry)
                nextEntry = res.entry
                nextStage = STAGE_EXTRAS
              }
              if ((buildOptions.includeTools || buildOptions.includeOutputs) && nextStage < STAGE_TOOLS) {
                const res = await readStage(record, events, 'tools', nextEntry, undefined, buildOptions)
                nextEntry = res.entry
                nextStage = STAGE_TOOLS
              }
              if (!nextEntry || nextStage === prev.stage) return null
              return { entry: nextEntry, signature: prev.signature, stage: nextStage, isNew: false }
            } catch (err) {
              reportError?.(header.id, err)
              return null
            }
          }))

          const toWrite = items.filter(Boolean)
          if (toWrite.length > 0) {
            const committed = commitBatch(toWrite)
            if (committed.length > 0) backfillChanged = true
            for (const item of committed) {
              previous.set(item.entry.id, { signature: item.signature, stage: item.stage })
            }
          }
          progress.done = Math.min(backfillTargets.length, offset + batch.length)
          stages.backfill.done = progress.done
          await new Promise(resolve => setImmediate(resolve))
        }

        if (backfillChanged || full) {
          bumpMetadata(full)
        }
        stages.backfill = {
          status: full ? 'error' : 'done',
          active: false,
          done: stages.backfill.done,
          total: backfillTargets.length,
          completedAt: Date.now(),
        }
      }

      // --- NORMAL UPDATE STAGE 1: CORE (titles + inputs + outputs) ---
      if (!toolsOnly) {
        const minStage = isStaged ? STAGE_CORE : STAGE_TOOLS
        const coreTargets = []
        const reusable = []
        for (const record of activeRecords) {
          const { header } = record
          const events = readLive(header.id)
          const liveKey = liveRevisionKey(record, events)
          const signature = sessionSignature(header, record, liveKey, contentVersion, buildOptions)
          const prev = previous.get(header.id)
          const sigMatches = signature !== null && prev?.signature === signature
          let liveMatches = true
          if (liveKey !== null) {
            if (!liveStamps.has(header.id)) {
              if (sigMatches && persistedStamp(record) !== null) {
                // Cold-start with matching persisted signature: seed live stamp instead of forcing re-read.
                liveStamps.set(header.id, liveKey)
              } else {
                liveMatches = false
              }
            } else {
              liveMatches = liveStamps.get(header.id) === liveKey
            }
          }
          if (!force && sigMatches && liveMatches && prev.stage >= minStage) continue
          if (!force && !full && typeof canReuseContent === 'function'
            && prev && prev.stage >= minStage && prev.stage <= STAGE_TOOLS
            && (!liveStamps.has(header.id) || liveStamps.get(header.id) === liveKey)) {
            const fromVersion = compatibleContentVersion(prev.signature, header, record, liveKey, buildOptions, contentVersion)
            if (fromVersion !== null) {
              let entry
              try {
                const row = getPayload.get(header.id)
                if (row) entry = JSON.parse(row.payload)
              } catch { /* Rebuild unreadable payloads normally. */ }
              if (entry && canReuseContent({ fromVersion, toVersion: contentVersion, record, entry }) === true) {
                reusable.push({ id: header.id, signature, stage: prev.stage, liveKey })
                continue
              }
            }
          }
          coreTargets.push({ record, events, signature, prev, liveKey })
        }

        let coreChanged = false
        if (reusable.length > 0) {
          const update = db.prepare('UPDATE sessions SET signature=? WHERE id=?')
          for (let offset = 0; offset < reusable.length; offset += BATCH_SIZE * 4) {
            const batch = reusable.slice(offset, offset + BATCH_SIZE * 4)
            transaction(db, () => {
              for (const item of batch) update.run(item.signature, item.id)
            })
            for (const item of batch) {
              previous.set(item.id, { signature: item.signature, stage: item.stage })
              if (item.liveKey !== null) liveStamps.set(item.id, item.liveKey)
            }
            await new Promise(resolve => setImmediate(resolve))
          }
          coreChanged = true
        }
        if (coreTargets.length > 0) {
          progress = { active: true, done: 0, total: coreTargets.length, stage: 'core' }
          stages.core = { status: 'running', active: true, done: 0, total: coreTargets.length, completedAt: stages.core.completedAt }

          for (let offset = 0; offset < coreTargets.length; offset += BATCH_SIZE) {
            if (full) break
            const batch = coreTargets.slice(offset, offset + BATCH_SIZE)
            const items = await Promise.all(batch.map(async ({ record, events, signature, prev, liveKey }) => {
              const { header } = record
              try {
                if (isStaged) {
                  const res = await readStage(record, events, 'core', null)
                  if (res.extras && preloadedExtras.size < MAX_PRELOADED_EXTRAS) {
                    preloadedExtras.set(header.id, res.extras)
                  }
                  return { entry: res.entry, signature, stage: STAGE_CORE, isNew: !prev, liveKey }
                }
                const entry = await read(record, events)
                return { entry, signature, stage: STAGE_TOOLS, isNew: !prev, liveKey }
              } catch (err) {
                if (prev?.signature) retryCore.add(header.id)
                markFailed(header.id, err)
                return null
              }
            }))

            const toWrite = items.filter(Boolean)
            if (toWrite.length > 0) {
              const committed = commitBatch(toWrite)
              if (committed.length > 0) coreChanged = true
              for (const item of committed) {
                previous.set(item.entry.id, { signature: item.signature, stage: item.stage })
                if (item.liveKey !== null) liveStamps.set(item.entry.id, item.liveKey)
              }
            }
            progress.done = Math.min(coreTargets.length, offset + batch.length)
            stages.core.done = progress.done
            await new Promise(resolve => setImmediate(resolve))
          }
        }

        if (coreChanged || deletionChanged || revision === 0 || full || retryCore.size || failed.size > unreadable) {
          bumpMetadata(full)
        }
        coreReady = true
        if (!full) {
          db.prepare("INSERT INTO metadata VALUES ('content_version',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(contentVersion)
          needsContentRefresh = false
        }
        stages.core = {
          status: full || failed.size ? 'error' : 'done',
          active: false,
          done: coreTargets.length > 0 ? stages.core.done : activeRecords.length,
          total: coreTargets.length > 0 ? coreTargets.length : activeRecords.length,
          completedAt: coreTargets.length > 0 ? Date.now() : (stages.core.completedAt || revision || Date.now()),
        }
        markCoreReady()
      }

      // --- STAGE 2: EXTRAS (errors + attachments) ---
      if (isStaged && !toolsOnly && !full) {
        const extrasTargets = activeRecords.filter(record => {
          const prev = previous.get(record.header.id)
          return prev && prev.stage < STAGE_EXTRAS && !failed.has(record.header.id)
        })
        if (extrasTargets.length > 0) {
          const beforeExtras = failed.size
          progress = { active: true, done: 0, total: extrasTargets.length, stage: 'extras' }
          stages.extras = { status: 'running', active: true, done: 0, total: extrasTargets.length, completedAt: stages.extras.completedAt }
          let extrasChanged = false

          for (let offset = 0; offset < extrasTargets.length; offset += BATCH_SIZE) {
            if (full) break
            const batch = extrasTargets.slice(offset, offset + BATCH_SIZE)
            const items = await Promise.all(batch.map(async record => {
              const { header } = record
              try {
                const prev = previous.get(header.id)
                const row = getPayload.get(header.id)
                const baseEntry = row ? JSON.parse(row.payload) : null
                const events = readLive(header.id)
                const liveKey = liveRevisionKey(record, events)
                const signature = prev?.signature ?? sessionSignature(header, record, liveKey, contentVersion, buildOptions)
                const cachedExtras = preloadedExtras.get(header.id)
                preloadedExtras.delete(header.id)
                const res = await readStage(record, events, 'extras', baseEntry, cachedExtras)
                return { entry: res.entry, signature, stage: STAGE_EXTRAS, isNew: !prev, liveKey }
              } catch (err) {
                markFailed(header.id, err)
                return null
              }
            }))

            const toWrite = items.filter(Boolean)
            if (toWrite.length > 0) {
              const committed = commitBatch(toWrite)
              if (committed.length > 0) extrasChanged = true
              for (const item of committed) {
                previous.set(item.entry.id, { signature: item.signature, stage: item.stage })
                if (item.liveKey !== null) liveStamps.set(item.entry.id, item.liveKey)
              }
            }
            progress.done = Math.min(extrasTargets.length, offset + batch.length)
            stages.extras.done = progress.done
            await new Promise(resolve => setImmediate(resolve))
          }

          if (extrasChanged || full || failed.size > unreadable) {
            bumpMetadata(full)
          }
          stages.extras = {
            status: full || failed.size !== beforeExtras ? 'error' : 'done',
            active: false,
            done: stages.extras.done,
            total: extrasTargets.length,
            completedAt: Date.now(),
          }
        } else {
          stages.extras = {
            status: 'done',
            active: false,
            done: activeRecords.length,
            total: activeRecords.length,
            completedAt: stages.extras.completedAt || revision || Date.now(),
          }
        }
      }

      // --- STAGE 3: TOOLS (opt-in, default off) ---
      if (isStaged && (buildOptions.includeTools || buildOptions.includeOutputs) && !full) {
        const toolsTargets = activeRecords.filter(record => {
          const prev = previous.get(record.header.id)
          // A failed attachment read must remain eligible on the next warm.
          return prev?.stage === STAGE_EXTRAS && !failed.has(record.header.id)
        })
        if (toolsTargets.length > 0) {
          const beforeTools = failed.size
          progress = { active: true, done: 0, total: toolsTargets.length, stage: 'tools' }
          stages.tools = { enabled: true, status: 'running', active: true, done: 0, total: toolsTargets.length, completedAt: stages.tools.completedAt }
          let toolsChanged = false

          for (let offset = 0; offset < toolsTargets.length; offset += BATCH_SIZE) {
            if (full) break
            const batch = toolsTargets.slice(offset, offset + BATCH_SIZE)
            const items = await Promise.all(batch.map(async record => {
              const { header } = record
              try {
                const prev = previous.get(header.id)
                const row = getPayload.get(header.id)
                const baseEntry = row ? JSON.parse(row.payload) : null
                const events = readLive(header.id)
                const liveKey = liveRevisionKey(record, events)
                const signature = prev?.signature ?? sessionSignature(header, record, liveKey, contentVersion, buildOptions)
                const res = await readStage(record, events, 'tools', baseEntry, undefined, buildOptions)
                return { entry: res.entry, signature, stage: STAGE_TOOLS, isNew: !prev, liveKey }
              } catch (err) {
                markFailed(header.id, err)
                return null
              }
            }))

            const toWrite = items.filter(Boolean)
            if (toWrite.length > 0) {
              const committed = commitBatch(toWrite)
              if (committed.length > 0) toolsChanged = true
              for (const item of committed) {
                previous.set(item.entry.id, { signature: item.signature, stage: item.stage })
                if (item.liveKey !== null) liveStamps.set(item.entry.id, item.liveKey)
              }
            }
            progress.done = Math.min(toolsTargets.length, offset + batch.length)
            stages.tools.done = progress.done
            await new Promise(resolve => setImmediate(resolve))
          }

          if (toolsChanged || full || failed.size > unreadable) {
            bumpMetadata(full)
          }
          stages.tools = {
            enabled: includeTools || includeOutputs,
            status: full || failed.size !== beforeTools ? 'error' : ((buildOptions.includeTools || buildOptions.includeOutputs) ? 'done' : 'idle'),
            active: false,
            done: stages.tools.done,
            total: toolsTargets.length,
            completedAt: (buildOptions.includeTools || buildOptions.includeOutputs) ? Date.now() : stages.tools.completedAt,
          }
        } else {
          stages.tools = {
            enabled: includeTools || includeOutputs,
            status: 'done',
            active: false,
            done: activeRecords.length,
            total: activeRecords.length,
            completedAt: stages.tools.completedAt || revision || Date.now(),
          }
        }
      } else if (isStaged && !buildOptions.includeTools) {
        stages.tools = { ...stages.tools, enabled: false, active: false }
      }

      if (toolsOnly) {
        markCoreReady()
      }

      // A repeated failure alone does not change the searchable data. Wait
      // for all stages before clearing a warning from an earlier attempt.
      if (!full && (unreadable !== failed.size || retainedCount !== retainedFailures())) bumpMetadata(full)
      dbBytes = usage(db)
      blockedAt = full ? maxBytes : 0
      inspected = true
      if (full) throw full
      return { size }
    } finally {
      progress = { ...progress, active: false }
      stages.migrate.active = false
      stages.backfill.active = false
      stages.core.active = false
      stages.extras.active = false
      stages.tools.active = false
      db?.close()
    }
  }

  async function* scan(words, includeDeleted, ids, metadataIds = [], metadataOnly = false) {
    const db = await open({ readOnly: true })
    // Use a single read snapshot and bounded payload batches. Only lightweight IDs
    // are materialized before hit verification and result shaping.
    try {
      db.exec('BEGIN')
      const direct = db.prepare('SELECT payload,deleted FROM sessions WHERE id=?')
      let found = ids
      if (found === undefined) {
        const clauseList = words === null
          ? [[]]
          : Array.isArray(words) && words.length > 0 && Array.isArray(words[0])
            ? words
            : [Array.isArray(words) ? words : []]
        const matches = []
        const seen = new Set()
        if (!metadataOnly) {
          for (const clauseWords of clauseList) {
            const args = []
            const where = includeDeleted ? [] : ['s.deleted=0']
            // SQLite replaces unpaired surrogates when binding UTF-8. Leave those
            // terms to the JS matcher, keeping even a branch with no usable terms.
            const long = []
            const short = []
            for (const word of clauseWords) {
              if (word.includes('\0') || !word.isWellFormed()) continue
              if (Array.from(word).length >= 3) long.push(word)
              else short.push(word)
            }
            if (long.length > 0) {
              where.push('body MATCH ?')
              args.push(long.map(word => '"' + word.replaceAll('"', '""') + '"').join(' AND '))
            }
            for (const word of short) {
              where.push('instr(body.text,?)>0')
              args.push(word)
            }
            const sql = [
              'SELECT s.id,s.created FROM body JOIN sessions s ON s.rowid=body.rowid',
              where.length ? 'WHERE ' + where.join(' AND ') : '',
              'ORDER BY s.created DESC, s.id',
            ].join(' ')
            for (const row of db.prepare(sql).all(...args)) {
              if (seen.has(row.id)) continue
              seen.add(row.id)
              matches.push(row)
            }
          }
        }
        if (metadataIds.length) {
          const lookup = db.prepare('SELECT id,created FROM sessions WHERE id=?' + (includeDeleted ? '' : ' AND deleted=0'))
          for (const id of metadataIds) {
            if (seen.has(id)) continue
            const row = lookup.get(id)
            if (row) {
              seen.add(row.id)
              matches.push(row)
            }
          }
        }
        if (clauseList.length > 1 || metadataIds.length) {
          matches.sort((a, b) => b.created - a.created || (a.id < b.id ? -1 : Number(a.id > b.id)))
        }
        found = matches.map(row => row.id)
      }
      const versions = new Map()
      const parent = db.prepare("SELECT json_extract(payload, '$.inactive') AS ranges FROM sessions WHERE id=? AND deleted=0")
      for (let offset = 0; offset < found.length; offset += SCAN_BATCH_SIZE) {
        for (const id of found.slice(offset, offset + SCAN_BATCH_SIZE)) {
          const row = direct.get(id)
          if (row && (includeDeleted || !row.deleted)) {
            const entry = JSON.parse(row.payload)
            if (entry.origin === 'side' && entry.parentSession && entry.sourceCut) {
              if (!versions.has(entry.parentSession)) {
                const raw = parent.get(entry.parentSession)?.ranges
                versions.set(entry.parentSession, raw ? JSON.parse(raw) : [])
              }
              entry.sourceInactive = versions.get(entry.parentSession)
            }
            yield { ...entry, deleted: Boolean(row.deleted) }
          }
        }
      }
    } finally {
      db.close()
    }
  }

  function startBuild(force = false, opts = {}) {
    if (building) return building
    progress = { active: true, done: 0, total: 0, stage: opts.toolsOnly ? 'tools' : 'core' }
    error = null
    const readiness = Promise.withResolvers()
    const coreDone = Promise.withResolvers()
    ready = readiness.promise
    coreBuilding = coreDone.promise
    // Callers awaiting warm() must see the final options, including a change
    // saved while a previous pass was reading events.
    async function run() {
      try {
        let result = await rebuild(force, readiness.resolve, coreDone.resolve, opts)
        while (optionsChanged) {
          progress = { active: true, done: 0, total: 0, stage: 'core' }
          result = await rebuild(false, readiness.resolve, coreDone.resolve)
        }
        return result
      } catch (failure) {
        error = {
          code: failure.code === ErrorCode.full ? ErrorCode.full : ErrorCode.failed,
          message: failure.message || String(failure),
        }
        inspected = false
        coreDone.reject(failure)
        throw failure
      } finally {
        building = null
        coreBuilding = null
      }
    }
    building = run()
    // Prevent unhandled rejection on coreDone when caller only awaits building.
    coreBuilding.catch(() => {})
    return building
  }

  async function updateIndexOption(name, enabled) {
    const save = optionSaving.then(async () => {
      await loadOptions()
      const options = { includeTools, includeOutputs }
      if (options[name] === Boolean(enabled)) return false
      options[name] = Boolean(enabled)
      await mkdir(dirname(filename), { recursive: true, mode: 0o700 })
      const pending = optionsFile + '.tmp'
      await writeFile(pending, JSON.stringify(options), { mode: 0o600 })
      await rename(pending, optionsFile)
      includeTools = options.includeTools
      includeOutputs = options.includeOutputs
      stages.tools.enabled = includeTools || includeOutputs
      optionsPromise = Promise.resolve(options)
      return true
    })
    optionSaving = save.catch(() => {})
    if (!await save) return status()
    if (building) optionsChanged = true
    else startBuild().catch(() => {})
    return status()
  }

  return {
    warm(force = false) {
      return startBuild(force, { toolsOnly: false })
    },
    start() {
      startBuild(false, { toolsOnly: false }).catch(() => {})
      return activity()
    },
    async setIncludeTools(enabled) {
      return updateIndexOption('includeTools', enabled)
    },
    async setIncludeOutputs(enabled) {
      return updateIndexOption('includeOutputs', enabled)
    },
    async setCapacity(maxBytes) {
      validateCapacity(maxBytes)
      if (building || saving) throw indexError(ErrorCode.busy, 'Wait for the current index operation to finish.')
      saving = (async () => {
        await inspect()
        if (maxBytes !== null && maxBytes < dbBytes) {
          throw indexError(ErrorCode.belowSize, 'Index capacity cannot be lower than its current size.')
        }
        await mkdir(dirname(filename), { recursive: true, mode: 0o700 })
        const pending = capacityFile + '.tmp'
        await writeFile(pending, JSON.stringify({ maxBytes }), { mode: 0o600 })
        await rename(pending, capacityFile)
        settings = Promise.resolve(maxBytes)
        if (error?.code === ErrorCode.full && maxBytes !== blockedAt) error = null
      })()
      try {
        await saving
      } finally {
        saving = undefined
      }
      return status()
    },
    async snapshot({ partial = false } = {}) {
      if (saving) await saving
      await inspect()
      if (needsContentRefresh) {
        if (!building) this.start()
        await (coreBuilding ?? building)
      }
      if ((building && !coreReady) || revision === 0) {
        try {
          const pending = building ?? this.warm()
          const waitTarget = coreBuilding ?? pending
          if (!partial) await waitTarget
          else if (!readable) await Promise.race([ready, pending])
        } catch (error) {
          if (!readable || (!partial && revision === 0)) throw error
        }
      }
      const db = await open({ readOnly: true })
      try {
        return {
          revision, cacheEpoch, buildMs, scan,
          indexed: Number(db.prepare('SELECT count(*) AS count FROM sessions').get().count),
          unreadable: Number(db.prepare("SELECT value FROM metadata WHERE key='unreadable'").get()?.value || 0),
          retained: Number(db.prepare("SELECT value FROM metadata WHERE key='unreadable_retained'").get()?.value || 0),
        }
      } finally {
        db.close()
      }
    },
    activity,
    status,
  }
}
