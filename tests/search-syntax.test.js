import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  extractHighlightWords,
  ftsClauseWords,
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

test('host indexes edited file records, turn/end errors, tool/result errors, and supports syntax + fields checkboxes', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-search-syntax-'))
  try {
    const now = Date.now()
    const logs = [
      {
        header: { id: 's-edit', cwd: '/work/alpha-app', createdAt: now - 1000, title: '修复搜索索引' },
        events: [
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
          { seq: 2, time: now - 400, type: 'user/message', data: { content: [{ type: 'text', text: '执行构建脚本' }] } },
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

    // 6. Negation syntax
    const negRes = await api.search({ query: 'ETIMEDOUT -Upstream', scope: 'all' })
    assert.equal(negRes.sessions.length, 0)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
