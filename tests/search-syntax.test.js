import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  extractHighlightWords,
  ftsClauseWords,
  matchingSearchClauses,
  matchesTextForField,
  parseSearchQuery,
} from '../src/search/query-syntax.js'
import { apply as applySearch } from '../src/search/host.js'

test('parseSearchQuery parses phrases, OR, negation, field qualifiers, and Chinese aliases', () => {
  const parsed = parseSearchQuery('"exact match" -draft OR file:src/host.js error:timeout in:workbench after:2026-01-01 before:2026-12-31')
  assert.equal(parsed.hasSyntax, true)
  assert.equal(parsed.clauses.length, 2)
  assert.deepEqual(parsed.clauses[0].positives, [{ field: null, text: 'exact match', phrase: true }])
  assert.deepEqual(parsed.clauses[0].negatives, [{ field: null, text: 'draft', phrase: false }])
  assert.deepEqual(parsed.clauses[1].positives, [
    { field: 'file', text: 'src/host.js', phrase: false },
    { field: 'error', text: 'timeout', phrase: false },
  ])
  assert.deepEqual(parsed.workspaceTerms, ['workbench'])
  assert.equal(parsed.since, '2026-01-01')
  assert.equal(parsed.until, '2026-12-31')
  assert.deepEqual(extractHighlightWords('alpha OR "beta gamma" -skip'), ['alpha', 'beta gamma'])

  const zh = parseSearchQuery('标题:发布 | 报错:ECONNRESET 文件:index.js 工作区:demo')
  assert.equal(zh.clauses.length, 2)
  assert.equal(zh.clauses[0].positives[0].field, 'title')
  assert.equal(zh.clauses[1].positives[0].field, 'error')
  assert.equal(zh.clauses[1].positives[1].field, 'file')
  assert.deepEqual(zh.workspaceTerms, ['demo'])

  const fts = ftsClauseWords(zh)
  assert.deepEqual(fts, [['发布'], ['econnreset', 'index.js']])
})

test('matchesTextForField enforces positive, negative, OR, and field constraints', () => {
  const q = parseSearchQuery('sidebar -legacy OR error:timeout')
  assert.equal(matchesTextForField('Sidebar width updated', q, 'paragraph'), true)
  assert.equal(matchesTextForField('Sidebar legacy code', q, 'paragraph'), false)
  assert.equal(matchesTextForField('Request timeout after 30s', q, 'error'), true)
  assert.equal(matchesTextForField('Request timeout after 30s', q, 'paragraph'), false)
})

test('Chinese punctuation and explicit operators preserve paths and literal words', () => {
  const parsed = parseSearchQuery('标题： “修复 搜索” AND 文件： C:\\Work\\a.ts ｜ 问题：「超时」 NOT 错误： EACCES')
  assert.deepEqual(parsed.clauses, [
    { positives: [
      { field: 'title', text: '修复 搜索', phrase: true },
      { field: 'file', text: 'c:\\work\\a.ts', phrase: false },
    ], negatives: [] },
    { positives: [{ field: 'question', text: '超时', phrase: true }],
      negatives: [{ field: 'error', text: 'eacces', phrase: false }] },
  ])
  assert.deepEqual(parseSearchQuery("‘hello world’ AND 'another phrase' NOT skip").clauses[0], {
    positives: [{ field: null, text: 'hello world', phrase: true }, { field: null, text: 'another phrase', phrase: true }],
    negatives: [{ field: null, text: 'skip', phrase: false }],
  })
  assert.equal(parseSearchQuery('https://example.test/a C:\\Work\\a.ts foo:bar').clauses[0].positives.length, 3)
})

test('matching clauses intersect fields and apply exclusions only to their field', () => {
  const parsed = parseSearchQuery('title:alpha q:beta -error:bad OR file:gamma')
  const fields = { title: 'alpha', question: ['beta'], error: ['bad'], file: ['gamma'] }
  assert.deepEqual(matchingSearchClauses(fields, parsed), [parsed.clauses[1]])
  fields.error = ['other']
  assert.deepEqual(matchingSearchClauses(fields, parsed), parsed.clauses)
  fields.question = ['unrelated']
  fields.file = []
  assert.deepEqual(matchingSearchClauses(fields, parsed), [])

  const plain = parseSearchQuery('alpha beta')
  assert.deepEqual(matchingSearchClauses({ question: ['alpha', 'beta'] }, plain), [])
  assert.equal(matchingSearchClauses({ question: ['alpha beta'] }, plain).length, 1)
  assert.deepEqual(matchingSearchClauses({ error: ['alpha beta'] }, plain, { unqualifiedFields: ['question'] }), [])
})

test('host indexes edited file records, turn/end errors, tool/result errors, and supports syntax + fields checkboxes', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-search-syntax-'))
  try {
    const now = Date.now()
    const logs = [
      {
        header: { id: 's-edit', cwd: '/work/alpha-app', createdAt: now - 1000, title: '修复搜索索引' },
        events: [
          { seq: 0, time: now - 950, type: 'session/title', data: { title: '修复搜索索引' } },
          { seq: 1, time: now - 900, type: 'turn/start', data: { turn: 1 } },
          { seq: 2, time: now - 850, type: 'user/message', data: { content: [{ type: 'text', text: '帮我修改搜索逻辑并修复超时' }] } },
          {
            seq: 3,
            time: now - 800,
            type: 'tool/call',
            data: { turn: 1, name: 'edit_file', arguments: JSON.stringify({ path: 'src/search/query-syntax.js' }) },
          },
          {
            seq: 4,
            time: now - 750,
            type: 'assistant/message',
            data: {
              turn: 1,
              message: {
                content: [
                  { type: 'text', text: '已更新查询解析逻辑。' },
                  { type: 'tool-call', name: 'apply_patch', arguments: { patch: '*** Update File: src/search/host.js\n@@\n-a\n+b' } },
                ],
              },
            },
          },
          {
            seq: 5,
            time: now - 700,
            type: 'turn/end',
            data: { turn: 1, status: 'error', error: { code: 'ETIMEDOUT', message: 'Upstream model stream timeout' } },
          },
        ],
      },
      {
        header: { id: 's-tool-err', cwd: '/work/beta-app', createdAt: now - 500, title: '部署排查' },
        events: [
          { seq: 1, time: now - 450, type: 'turn/start', data: { turn: 1 } },
          { seq: 2, time: now - 400, type: 'user/message', data: { content: [{ type: 'text', text: '执行构建脚本 😀abc' }] } },
          {
            seq: 3,
            time: now - 350,
            type: 'tool/result',
            data: {
              turn: 1,
              isError: true,
              message: { content: [{ type: 'tool-result', content: [{ type: 'text', text: 'EACCES permission denied /var/log/app.log' }] }] },
            },
          },
        ],
      },
    ]

    const ctx = {
      get(key) {
        if (key === 'profileContext') return { dir }
        if (key === 'sessionQuery') {
          return {
            async listSessions() { return logs.map((l) => ({ header: l.header })) },
            async readSession(id) { return logs.find((l) => l.header.id === id) },
          }
        }
        return undefined
      },
      webServer: { register() { return () => {} } },
      effect() {},
    }

    const api = applySearch(ctx)
    await api.warm()

    // 0. Tool-call indexing is disabled by default
    const editResBefore = await api.search({ query: 'file:src/search/query-syntax.js', scope: 'all', fields: ['session', 'question', 'paragraph', 'file', 'error'] })
    assert.equal(editResBefore.sessions.length, 0)

    // Enable opt-in tool-call indexing and wait for stage 3 pass
    await api.setIncludeTools(true)
    await api.warm()

    // 1. Search edited file by full relative path with file: qualifier
    const editRes = await api.search({ query: 'file:src/search/query-syntax.js', scope: 'all', fields: ['session', 'question', 'paragraph', 'file', 'error'] })
    assert.equal(editRes.sessions.length, 1)
    assert.equal(editRes.sessions[0].id, 's-edit')
    const editedRow = editRes.sessions[0].questions[0].paragraphs.find((p) => p.kind === 'file')
    assert.ok(editedRow)
    assert.equal(editedRow.edited, true)
    assert.ok(editedRow.outputFiles.includes('query-syntax.js'))

    // 2. Search turn/end error with error: qualifier
    const errRes = await api.search({ query: 'error:ETIMEDOUT', scope: 'all', fields: ['session', 'question', 'paragraph', 'file', 'error'] })
    assert.equal(errRes.sessions.length, 1)
    assert.equal(errRes.sessions[0].id, 's-edit')
    const errRow = errRes.sessions[0].questions[0].paragraphs.find((p) => p.kind === 'error')
    assert.ok(errRow)
    assert.ok(errRow.text.includes('ETIMEDOUT'))

    // 3. Search tool/result error
    const toolErrRes = await api.search({ query: 'error:EACCES', scope: 'all', fields: ['error'] })
    assert.equal(toolErrRes.sessions.length, 1)
    assert.equal(toolErrRes.sessions[0].id, 's-tool-err')

    // 4. Checkbox fields exclusion: unchecking 'error' excludes turn/end error hits
    const noErrRes = await api.search({ query: 'ETIMEDOUT', scope: 'all', fields: ['session', 'question', 'paragraph', 'file'] })
    assert.equal(noErrRes.sessions.length, 0)

    // 5. OR + workspace syntax
    const orRes = await api.search({ query: 'ETIMEDOUT OR EACCES', scope: 'all' })
    assert.equal(orRes.sessions.length, 2)

    const wsRes = await api.search({ query: 'ETIMEDOUT OR EACCES in:beta-app', scope: 'all' })
    assert.equal(wsRes.sessions.length, 1)
    assert.equal(wsRes.sessions[0].id, 's-tool-err')

    // A workspace filter has no text to match, even in a metadata-only scope.
    for (const scope of ['note', 'tag']) {
      const filtered = await api.search({ query: 'in:beta-app', scope })
      assert.deepEqual(filtered.sessions.map(s => s.id), ['s-tool-err'])
    }

    // A UTF-16 slice can start or end inside an emoji. The final JS matcher
    // must see the original term, including in an OR branch without a safe word.
    for (const query of ['😀abc', '\ud83d', '\ude00a', '\ude00abc', '不存在 OR \ud83d']) {
      const sliced = await api.search({ query, scope: 'question' })
      assert.deepEqual(sliced.sessions.map(s => s.id), ['s-tool-err'], JSON.stringify(query))
    }
    const wrongHalf = await api.search({ query: '\ude01abc', scope: 'question' })
    assert.deepEqual(wrongHalf.sessions, [])

    // 6. Negation syntax
    const negRes = await api.search({ query: 'ETIMEDOUT -Upstream', scope: 'all' })
    assert.equal(negRes.sessions.length, 0)

    // Explicit fields override the default checkboxes for their own terms.
    const cross = await api.search({ query: '标题： 修复 AND 问题： 超时', fields: ['error'] })
    assert.deepEqual(cross.sessions.map(s => s.id), ['s-edit'])
    const mixed = await api.search({ query: '查询 question:超时', fields: ['paragraph'] })
    assert.deepEqual(mixed.sessions.map(s => s.id), ['s-edit'])
    assert.equal(mixed.sessions[0].questions[0].textMatched, true)
    assert.ok(mixed.sessions[0].questions[0].paragraphs.some(p => p.textMatched))
    const split = await api.search({ query: 'title:修复 question:构建', fields: ['error'] })
    assert.deepEqual(split.sessions, [])
    const directed = await api.search({ query: 'title:修复 -error:EACCES ｜ error:EACCES', fields: ['question'] })
    assert.deepEqual(new Set(directed.sessions.map(s => s.id)), new Set(['s-edit', 's-tool-err']))
    const excluded = await api.search({ query: 'title:修复 NOT error:ETIMEDOUT', fields: ['question'] })
    assert.deepEqual(excluded.sessions, [])
    const noOutput = await api.search({ query: 'output:EACCES', fields: ['question'] })
    assert.equal(noOutput.coverage.outputDisabled, true)
    assert.deepEqual(noOutput.sessions, [])
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('deletion and restore invalidate the search cache before the next batch completes', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-search-visibility-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const ids = ['a', 'b']
  const deleted = new Set()
  let waitForCatalog, waitForRead
  const sessionQuery = {
    async listSessions() {
      await waitForCatalog?.()
      return ids.map((id, i) => ({ header: { id, cwd: dir, createdAt: 100 - i }, eventCount: 1 }))
    },
    async readSession(id) {
      await waitForRead?.()
      const title = id === 'a' || id === 'b' ? '命中 ' + id : '其他'
      return { events: [{ seq: 0, time: 101, type: 'session/title', data: { title } }] }
    },
  }
  const api = applySearch({
    get: key => ({ profileContext: { dir }, sessionQuery })[key],
    effect() {},
  }, { deletedSessionIds: async () => deleted })
  await api.warm()
  const search = () => api.search({ agent: true, query: 'title:命中', filters: { turns: 0 } })
  for (const remove of [true, false]) {
    if (remove) deleted.add('b')
    else deleted.delete('b')
    ids.push('new-' + ids.length)
    const catalog = Promise.withResolvers(), resumeCatalog = Promise.withResolvers()
    const read = Promise.withResolvers(), resumeRead = Promise.withResolvers()
    waitForCatalog = () => { catalog.resolve(); return resumeCatalog.promise }
    waitForRead = () => { read.resolve(); return resumeRead.promise }
    const updating = api.warm()
    const wait = event => Promise.race([event.promise, updating.then(() => assert.fail('missing pause'))])
    try {
      await wait(catalog)
      const before = await search()
      assert.equal(before.totalMatches, remove ? 2 : 1)
      resumeCatalog.resolve()
      await wait(read)
      const after = await search()
      assert.equal(after.revision, before.revision)
      assert.equal(after.coverage.progress.done, before.coverage.progress.done)
      assert.deepEqual(after.sessions.map(row => row.id), remove ? ['a'] : ['a', 'b'])
      assert.equal(after.totalMatches, remove ? 1 : 2)
      assert.equal(after.stats.cached, false)
      assert.equal((await search()).stats.cached, true)
    } finally {
      resumeCatalog.resolve()
      resumeRead.resolve()
      await updating
    }
  }
  waitForCatalog = waitForRead = undefined
  await api.warm()
  await search()
  await api.warm()
  assert.equal((await search()).stats.cached, true)
})
