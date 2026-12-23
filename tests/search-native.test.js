import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, registerSearchTools } from '../src/search/host.js'
import { installSidebarSearch } from '../src/search/client.js'

const text = value => ({ type: 'text', text: value })
const user = (value, kind = 'user') => ({ type: 'user/message', data: { source: { kind }, content: [text(value)] }, surfaceOp: 'append' })
const reply = value => ({ type: 'assistant/message', data: { message: { content: [text(value)] } }, surfaceOp: 'append' })
const result = (content, isError = false) => ({ type: 'tool/result', data: { message: { isError, content } }, surfaceOp: 'append' })

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'workbench-native-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const records = [
    { id: 'one', events: [
      user('星河旧消息'), reply('星河旧答复'),
      { ...user('星河压缩结论', 'compact-checkpoint'), surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 }, sourceEventSeqs: [0, 1] },
      user('星河当前消息'), reply('星河星河星河'),
      result([text('输出正文'), { type: 'reasoning', text: 'hidden-secret' }]),
      result([text('工具故障')], true),
      result([{ type: 'tool-result', content: [text('旧工具故障')] }], true),
      { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'LIMIT_77', message: '轮次故障' } } } },
      { type: 'turn/end', data: { reason: { kind: 'completed', error: { message: 'ignored' } } } },
    ] },
    { id: 'two', events: [user('星河普通消息')] },
    { id: 'side', origin: 'side', parentSession: 'two', inheritedEventCount: 1, events: [user('星河普通消息'), user('私有隔离'), user('交给侧聊的任务', 'agent-message')] },
    { id: 'child', origin: 'subagent', events: [user('私有隔离')] },
  ]
  const events = id => records.find(row => row.id === id).events.map((e, seq) => ({ ...e, seq, time: Date.now() }))
  const archivedSessionIds = []
  const live = new Map()
  const sessionQuery = {
    listSessions: async () => records.map(({ id, origin, parentSession, events }, i) => ({
      header: { id, origin, parentSession, cwd: dir, createdAt: i + 1 }, eventCount: events.length,
    })),
    readSession: async id => ({ events: events(id), inheritedEventCount: records.find(row => row.id === id).inheritedEventCount ?? 0 }),
    listEvents: async id => events(id).map(({ seq, surfaceOp }) => ({
      seq, surface: !surfaceOp ? 'log-only' : id === 'one' && seq < 2 ? 'shadowed' : 'current',
    })),
    traceEvent: async ({ sessionId, seq }) => {
      assert.equal(sessionId, 'one')
      assert.equal(seq, 2)
      return { session: { private: true }, target: { type: 'user/message', surface: 'current' }, replacedEventSeqs: [0, 1] }
    },
  }
  let handler
  const tools = new Map()
  const ctx = {
    get: key => ({ profileContext: { dir }, sessionQuery, workspaceRegistry: { archivedSessionIds }, sessions: live })[key],
    webServer: { register: route => { handler = route.handler } },
    effect: fn => fn(),
    tools: { register: tool => tools.set(tool.name, tool) },
  }
  const api = apply(ctx)
  registerSearchTools(ctx, api)
  await api.warm()
  async function post(body) {
    let response
    await handler({
      method: 'POST', headers: {},
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) },
    }, { setHeader() {}, end(chunk) { response = JSON.parse(chunk) } })
    assert.equal(response.ok, true, response.error?.message)
    return response.value
  }
  return { records, post, live, archivedSessionIds, events, search: (query, extra) => post({ action: 'search', query, ...extra }), tools }
}

test('0.3 search separates checkpoints, error payloads, outputs and current context', async t => {
  const { post, search, tools } = await fixture(t)
  assert.equal((await search('轮次故障', { surface: 'current' })).totalMatches, 0)
  const error = await search('error:LIMIT_77', { surface: 'log-only' })
  assert.match(error.sessions[0].questions[0].paragraphs[0].text, /轮次故障/)
  assert.equal((await search('error:工具故障')).stats.paragraphs, 2)
  assert.equal((await search('error:ignored')).totalMatches, 0)
  assert.equal((await search('压缩结论')).totalMatches, 0)
  assert.equal((await search('summary:压缩结论')).sessions[0].questions[0].paragraphs[0].kind, 'summary')
  assert.equal((await search('星河旧消息', { surface: 'shadowed' })).totalMatches, 1)
  assert.equal((await search('星河旧答复', { surface: 'current' })).totalMatches, 0)
  const info = await post({ action: 'trace', sessionId: 'one', seq: 2 })
  assert.deepEqual(info.replacedEventSeqs, [0, 1])
  assert.equal(info.session, undefined)
  const off = await search('output:输出正文')
  assert.equal(off.coverage.outputDisabled, true)
  assert.equal(off.totalMatches, 0)
  await post({ action: 'options', includeOutputs: true })
  await post({ action: 'warm' })
  assert.equal((await search('输出正文')).totalMatches, 0)
  assert.equal((await search('output:输出正文')).totalMatches, 1)
  assert.equal((await search('output:hidden-secret')).totalMatches, 0)
  assert.deepEqual([...tools.keys()], ['workbench_search'])
  const tool = tools.get('workbench_search')
  const res = await tool.execute({ action: 'query', query: '输出正文', scope: 'output', surface: 'current', order: 'relevance' },
    { agent: { session: { header: { id: 'two' } } }, signal: AbortSignal.timeout(5000) })
  assert.equal(res.sessions[0].questions[0].paragraphs[0].kind, 'output')
  await post({ action: 'options', includeOutputs: false })
  await post({ action: 'warm' })
  assert.equal((await search('output:输出正文')).totalMatches, 0)
})

test('relevance is global across pages, refreshed sidebar is literal and excludes non-visible events', async t => {
  const { records, post, search } = await fixture(t)
  const options = { order: 'relevance', pageSize: 1 }
  assert.equal((await search('星河')).sessions[0].id, 'two')
  assert.equal((await search('星河', options)).sessions[0].id, 'one')
  assert.equal((await search('星河', { ...options, offset: 1 })).sessions[0].id, 'two')
  const before = await post({ action: 'recent' })
  for (const query of ['星河旧消息', '星河压缩结论', '轮次故障', 'q:星河']) {
    assert.deepEqual((await post({ action: 'sidebar', query })).items, [])
  }
  records[1].events.push(reply('新到消息'))
  assert.equal((await post({ action: 'sidebar', query: '新到' })).items[0].sessionId, 'two')
  assert.deepEqual(await post({ action: 'recent' }), before)
  records[1].events.push(user('增量消息'))
  assert.equal((await search('增量消息', { refresh: true })).totalMatches, 1)
})

test('side conversations index only owned events in cold and live logs and respect sidebar visibility', async t => {
  const { post, search, live, records, archivedSessionIds, events, tools } = await fixture(t)
  const side = await search('私有隔离')
  assert.deepEqual(side.sessions.map(s => s.id).sort(), ['child', 'side'])
  assert.deepEqual((await search('is:side 交给侧聊的任务')).sessions.map(s => s.id), ['side'])
  assert.equal(side.sessions.find(s => s.id === 'side').origin, 'side')
  assert.equal(side.sessions.find(s => s.id === 'side').parentSession, 'two')
  assert.deepEqual((await search('is:side')).sessions.map(s => s.id), ['side'])
  assert.deepEqual((await search('is:side 星河普通消息')).sessions, [])
  assert.deepEqual((await search('-is:side 私有隔离')).sessions.map(s => s.id), ['child'])
  const sidebar = () => post({ action: 'sidebar', query: '私有隔离' })
  assert.deepEqual((await sidebar()).items.map(s => s.sessionId), ['side'])
  assert.equal((await sidebar()).items[0].parentSession, 'two')
  archivedSessionIds.push('two')
  assert.deepEqual((await sidebar()).items, [])
  archivedSessionIds.pop()
  archivedSessionIds.push('side')
  assert.deepEqual((await sidebar()).items, [])
  archivedSessionIds.length = 0
  live.set('side', { inheritedEventCount: 1, snapshotEvents: () => events('side') })
  records.find(row => row.id === 'side').events.push(user('侧聊新增内容'))
  assert.equal((await search('侧聊新增内容', { refresh: true })).sessions[0].id, 'side')
  assert.equal((await search('is:side 星河普通消息')).totalMatches, 0)
  const result = await tools.get('workbench_search').execute({ action: 'query', query: '侧聊新增内容' },
    { agent: { session: { header: { id: 'two' } } }, signal: AbortSignal.timeout(5000) })
  assert.equal(result.sessions[0].origin, 'side')
})

test('workspace sidebar groups side-only matches under the visible source, preferring direct hits', async () => {
  const sessions = { search: async () => ({ ok: true, value: { items: [] } }) }
  const items = [
    { sessionId: 'one', parentSession: 'root', origin: 'side', snippet: '索引' },
    { sessionId: 'two', parentSession: 'root', origin: 'side', snippet: '索引二' },
  ]
  const stop = installSidebarSearch(sessions, async () => ({ items }))
  assert.deepEqual((await sessions.search('索引')).value.items, [{ sessionId: 'root', snippet: '侧聊 · 索引' }])
  items.push({ sessionId: 'root', snippet: '主对话索引' })
  assert.deepEqual((await sessions.search('索引')).value.items, [items[2]])
  stop()
})

test('sidebar preserves native access checks, order, abort signal and service lifetime', async () => {
  let native = { ok: false, error: { code: 'gateway/forbidden', message: 'session search is disabled' } }
  const origin = { async search() { return native } }
  const sessions = Object.create(origin)
  sessions.searchResultLimit = 2
  const controller = new AbortController()
  let requests = 0
  const dispose = installSidebarSearch(sessions, async (_, signal) => {
    requests++
    assert.equal(signal, controller.signal)
    return { items: ['a', 'b', 'c'].map(sessionId => ({ sessionId })), hasMore: false }
  })
  const run = () => sessions.search('中文', controller.signal)
  assert.equal(await run(), native)
  native = { ok: false, error: { code: 'gateway/internal', message: 'provider failed' } }
  assert.equal(await run(), native)
  assert.equal(requests, 0)
  native = { ok: false, error: { code: 'gateway/internal', message: 'session search failed: session search is disabled' } }
  assert.equal((await run()).value.hasMore, true)
  native = { ok: true, value: { items: [{ sessionId: 'b' }], hasMore: false } }
  assert.deepEqual((await run()).value.items.map(i => i.sessionId), ['b', 'a'])
  const fallback = Object.create(origin)
  const stop = installSidebarSearch(fallback, async () => { throw new Error('index unavailable') })
  assert.equal(await fallback.search('中文'), native)
  stop()
  controller.abort()
  await assert.rejects(run(), { name: 'AbortError' })
  dispose()
  assert.equal(sessions.search, origin.search)
  assert.equal(Object.hasOwn(sessions, 'search'), false)
})
