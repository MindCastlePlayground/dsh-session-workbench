import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { registerRecall } from './recall.js'
import { summarize, summaryRoute } from './summary.js'
import { contextPins, registerContextTools } from './context.js'
import { toolEditStore } from './tool-context.js'

export const compactionServices = ['agents', 'webServer', 'sessions', 'tools', 'llm', 'tokenMeter']
const modes = new Set(['native', 'focus', 'anchored', 'extract'])
const native = Object.freeze({ algorithm: 'native', recall: false })
const BETA_SETTING_KEY = 'extended_compaction_beta_v1'

// A selection is both a session override and the default from its timestamp onward.
// Earlier sessions without overrides keep the default active at their creation.
export function preferences(path) {
  const db = new DatabaseSync(path)
  db.exec(`CREATE TABLE IF NOT EXISTS choices (
    id INTEGER PRIMARY KEY, sid TEXT NOT NULL, changed INTEGER NOT NULL,
    algorithm TEXT NOT NULL, recall INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS by_session ON choices(sid,id);
    CREATE INDEX IF NOT EXISTS by_time ON choices(changed,id);
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY, value TEXT NOT NULL
    );`)
  const own = db.prepare('SELECT algorithm, recall FROM choices WHERE sid=? ORDER BY id DESC LIMIT 1')
  const initial = db.prepare(
    'SELECT algorithm, recall FROM choices WHERE changed<=? ORDER BY changed DESC,id DESC LIMIT 1',
  )
  const save = db.prepare('INSERT INTO choices(sid,changed,algorithm,recall) VALUES(?,?,?,?)')
  const readSetting = db.prepare('SELECT value FROM settings WHERE key=?')
  const writeSetting = db.prepare(
    'INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
  )
  return {
    pins: contextPins(db),
    tools: toolEditStore(db),
    getBeta() {
      return readSetting.get(BETA_SETTING_KEY)?.value === '1'
    },
    setBeta(enabled) {
      if (typeof enabled !== 'boolean') throw new TypeError('Beta 开关设置无效')
      writeSetting.run(BETA_SETTING_KEY, enabled ? '1' : '0')
      return enabled
    },
    get(header) {
      if (!header || header.origin === 'subagent') return native
      const row = own.get(header.id) ?? initial.get(header.createdAt ?? 0)
      return row ? { algorithm: row.algorithm, recall: Boolean(row.recall) } : native
    },
    set(header, choice, now = Date.now()) {
      if (
        !header?.id ||
        header.origin === 'subagent' ||
        !modes.has(choice?.algorithm) ||
        typeof choice.recall !== 'boolean'
      ) {
        throw new TypeError('压缩设置无效')
      }
      save.run(header.id, now, choice.algorithm, Number(choice.recall))
      return { algorithm: choice.algorithm, recall: choice.recall }
    },
    close: () => db.close(),
  }
}

function shortPolicy(config) {
  const tune = (policy) => ({
    ...policy,
    thresholdRatio: Math.min(policy.thresholdRatio ?? config.thresholdRatio, 0.75),
    headroomTokens: Math.min(policy.headroomTokens ?? config.headroomTokens, 2048),
    maxTokens: Math.min(policy.maxTokens ?? config.maxTokens, 1024),
  })
  return { ...tune(config), modelPolicies: config.modelPolicies.map(tune) }
}

// Cordis returns a fresh proxy for the same service and for each method read.
// Patch the underlying service once, but keep the caller's receiver at invocation.
const engineTarget = engine => engine?.[Symbol.for('cordis.original')] ?? engine
// A fresh module instance can overlap the previous one during hot reload.
const installation = Symbol.for('dsh-session-workbench.compaction.v1')

function patchEngine(engine) {
  const methods = ['summarize', 'compactPressure']
  if (!engine?.config?.modelPolicies || methods.some((key) => typeof engine[key] !== 'function')) return null
  const descriptors = methods.map((key) => Object.getOwnPropertyDescriptor(engine, key))
  const original = engine.summarize
  const pressure = engine.compactPressure
  const config = shortPolicy(engine.config)
  const owners = []
  function choiceFor(agent) {
    // The host or a later plugin can still hold a method after teardown.
    const owner = owners.at(-1)
    return owner ? owner.get(agent.session.header) : native
  }
  const hooks = [
    function (input, agent, signal) {
      const choice = choiceFor(agent)
      if (choice.algorithm === 'native') return original.call(this, input, agent, signal)
      return summarize(this.ctx, config, choice, input, agent, signal)
    },
    function (agent, ...args) {
      if (choiceFor(agent).algorithm === 'native') return pressure.call(this, agent, ...args)
      const target = Object.create(this, { config: { value: config } })
      return pressure.call(target, agent, ...args)
    },
  ]
  function restore() {
    methods.forEach((key, i) => {
      if (Object.getOwnPropertyDescriptor(engine, key)?.value !== hooks[i]) return
      if (descriptors[i]) Object.defineProperty(engine, key, descriptors[i])
      else delete engine[key]
    })
  }
  const state = { owners, restore }
  Object.defineProperty(engine, installation, { value: state, configurable: true })
  try {
    methods.forEach((key, i) => { engine[key] = hooks[i] })
  } catch (error) {
    delete engine[installation]
    restore()
    throw error
  }
  return state
}

// During a reload the new scope can attach before the old scope disposes.
// Only the latest active scope selects policy. Never chain preference readers.
export function installEngine(service, get) {
  const engine = engineTarget(service)
  if (!engine) return null
  const state = Object.getOwnPropertyDescriptor(engine, installation)?.value ?? patchEngine(engine)
  if (!state) return null
  const owner = { get }
  state.owners.push(owner)
  return () => {
    const index = state.owners.indexOf(owner)
    if (index < 0) return
    state.owners.splice(index, 1)
    if (state.owners.length) return
    delete engine[installation]
    state.restore()
  }
}

export function applyCompaction(ctx, projection = {}) {
  const folder =
    process.env.DSH_SESSIONS_MANAGER_STAR_DIR ||
    join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'sessions-manager')
  mkdirSync(folder, { recursive: true })
  const store = preferences(join(folder, 'compaction.sqlite'))
  // Web and Desktop share one engine per preset revision, unlike a flat host.
  const mounted = new Map()
  let disposed = false
  const isBetaEnabled = () => !disposed && store.getBeta()
  if (isBetaEnabled()) projection.tools = store.tools
  ctx.effect(() => () => {
    disposed = true
    for (const restore of mounted.values()) restore()
    mounted.clear()
    if (projection.tools === store.tools) delete projection.tools
    store.close()
  }, 'workbench: compaction hooks and preferences')
  const engineFor = agent => ctx.get('agentPresets')?.serviceFor?.(agent, 'compaction') ?? ctx.get('compaction')
  function attach(agent) {
    if (!isBetaEnabled() || !agent || agent.session.header.origin === 'subagent') return false
    projection.sync?.(agent.session)
    const engine = engineTarget(engineFor(agent))
    if (!engine) return false
    if (!mounted.has(engine)) {
      const restore = installEngine(engine, header => (isBetaEnabled() ? store.get(header) : native))
      if (!restore) return false
      mounted.set(engine, restore)
    }
    return true
  }
  function syncBetaRuntime() {
    if (isBetaEnabled()) {
      projection.tools = store.tools
      for (const agent of ctx.agents.list()) {
        attach(agent)
        projection.sync?.(agent.session, { force: true, toolsChanged: true })
      }
      return
    }
    for (const restore of mounted.values()) restore()
    mounted.clear()
    if (projection.tools === store.tools) delete projection.tools
    for (const agent of ctx.agents.list()) {
      projection.sync?.(agent.session, { force: true, toolsChanged: true })
    }
  }
  if (isBetaEnabled()) {
    for (const agent of ctx.agents.list()) attach(agent)
  }
  ctx.on(
    'agent/created',
    ({ agent }) => {
      attach(agent)
    },
    { global: true },
  )
  ctx.on(
    'agent-preset/selected',
    (sid) => {
      attach(ctx.agents.get(sid))
    },
    { global: true },
  )
  registerRecall(ctx, header => (isBetaEnabled() ? store.get(header) : native))
  registerContextTools(ctx, store.pins, projection, (agent, text, signal, last = true) => {
    const engine = engineFor(agent)
    if (!engine?.config?.modelPolicies) throw Object.assign(new Error('当前引擎不支持模型摘要'), { status: 409 })
    return summarize(ctx, shortPolicy(engine.config), { algorithm: 'trajectory', recall: last && store.get(agent.session.header).recall },
      { messages: [{ role: 'user', content: [{ type: 'text', text }] }] }, agent, signal)
  }, agent => {
    const config = engineFor(agent)?.config
    if (!config?.modelPolicies) return null
    const { provider, model } = summaryRoute(config, agent, true)
    return provider && model ? { provider, model } : null
  }, isBetaEnabled)
  async function betaHandler(req, res) {
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    try {
      if (req.method === 'GET') return send(200, { ok: true, enabled: isBetaEnabled() })
      if (req.method !== 'POST') return send(405, { error: '请求方法无效' })
      if (req.headers['content-type']?.split(';')[0] !== 'application/json')
        return send(415, { error: '请求格式无效' })
      let body = ''
      for await (const chunk of req) {
        body += chunk
        if (body.length > 1024) return send(413, { error: '设置过长' })
      }
      const parsed = JSON.parse(body)
      const enabled = store.setBeta(parsed?.enabled)
      syncBetaRuntime()
      return send(200, { ok: true, enabled })
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof TypeError) return send(400, { error: '压缩设置无效' })
      ctx.logger.warn('compaction beta setting: %s', error.message)
      return send(500, { error: '读写压缩扩展开关失败' })
    }
  }
  async function handler(req, res) {
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    try {
      if (!isBetaEnabled()) {
        if (req.method === 'GET') return send(200, { ...native, beta: false })
        if (req.method === 'POST') return send(409, { error: '压缩扩展功能（Beta）未开启' })
        return send(405, { error: '请求方法无效' })
      }
      const sid = new URL(req.url, 'http://localhost').searchParams.get('sessionId')
      const header = sid && ctx.sessions.get(sid)?.header
      if (!header || header.origin === 'subagent') return send(404, { error: '请在已打开的主会话中切换算法' })
      if (!attach(ctx.agents.get(sid))) return send(409, { error: '当前 DSH 压缩引擎不支持切换算法' })
      if (req.method === 'GET') return send(200, { ...store.get(header), beta: true })
      if (req.method !== 'POST') return send(405, { error: '请求方法无效' })
      if (req.headers['content-type']?.split(';')[0] !== 'application/json')
        return send(415, { error: '请求格式无效' })
      let body = ''
      for await (const chunk of req) {
        body += chunk
        if (body.length > 1024) return send(413, { error: '设置过长' })
      }
      return send(200, { ...store.set(header, JSON.parse(body)), beta: true })
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof TypeError) return send(400, { error: '压缩设置无效' })
      ctx.logger.warn('compaction preferences: %s', error.message)
      return send(500, { error: '读写压缩设置失败' })
    }
  }
  ctx.effect(
    () => ctx.webServer.register({ kind: 'exact', path: '/dswb-compaction/beta', handler: betaHandler }),
    'workbench: compaction beta toggle',
  )
  ctx.effect(
    () => ctx.webServer.register({ kind: 'exact', path: '/dswb-compaction', handler }),
    'workbench: compaction settings',
  )
}
