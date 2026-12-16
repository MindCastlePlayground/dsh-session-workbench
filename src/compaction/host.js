import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { registerRecall } from './recall.js'
import { summarize } from './summary.js'
import { contextPins, registerContextTools } from './context.js'
import { toolEditStore } from './tool-context.js'

export const compactionServices = ['agents', 'webServer', 'sessions', 'tools', 'llm', 'tokenMeter']
const modes = new Set(['native', 'focus', 'anchored', 'extract'])
const native = Object.freeze({ algorithm: 'native', recall: false })

// A selection is both a session override and the default from its timestamp onward.
// Earlier sessions without overrides keep the default active at their creation.
export function preferences(path) {
  const db = new DatabaseSync(path)
  db.exec(`CREATE TABLE IF NOT EXISTS choices (
    id INTEGER PRIMARY KEY, sid TEXT NOT NULL, changed INTEGER NOT NULL,
    algorithm TEXT NOT NULL, recall INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS by_session ON choices(sid,id);
    CREATE INDEX IF NOT EXISTS by_time ON choices(changed,id);`)
  const own = db.prepare('SELECT algorithm, recall FROM choices WHERE sid=? ORDER BY id DESC LIMIT 1')
  const initial = db.prepare(
    'SELECT algorithm, recall FROM choices WHERE changed<=? ORDER BY changed DESC,id DESC LIMIT 1',
  )
  const save = db.prepare('INSERT INTO choices(sid,changed,algorithm,recall) VALUES(?,?,?,?)')
  return {
    pins: contextPins(db),
    tools: toolEditStore(db),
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

// The native command, step boundary, model switch and overflow share this engine.
// Never change its shared config while other sessions are running.
export function installEngine(engine, get) {
  const methods = ['summarize', 'compactPressure']
  if (!engine?.config?.modelPolicies || methods.some((key) => typeof engine[key] !== 'function')) return null
  const descriptors = methods.map((key) => Object.getOwnPropertyDescriptor(engine, key))
  const original = engine.summarize
  const pressure = engine.compactPressure
  const config = shortPolicy(engine.config)
  const hooks = [
    function (input, agent, signal) {
      const choice = get(agent.session.header)
      if (choice.algorithm === 'native') return original.call(this, input, agent, signal)
      return summarize(this.ctx, config, choice, input, agent, signal)
    },
    function (agent, ...args) {
      if (get(agent.session.header).algorithm === 'native') return pressure.call(this, agent, ...args)
      const target = Object.create(this, { config: { value: config } })
      return pressure.call(target, agent, ...args)
    },
  ]
  methods.forEach((key, i) => {
    engine[key] = hooks[i]
  })
  return () =>
    methods.forEach((key, i) => {
      if (engine[key] !== hooks[i]) return
      if (descriptors[i]) Object.defineProperty(engine, key, descriptors[i])
      else delete engine[key]
    })
}

export function applyCompaction(ctx, projection = {}) {
  const folder =
    process.env.DSH_SESSIONS_MANAGER_STAR_DIR ||
    join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'sessions-manager')
  mkdirSync(folder, { recursive: true })
  const store = preferences(join(folder, 'compaction.sqlite'))
  projection.tools = store.tools
  ctx.effect(() => () => { delete projection.tools })
  ctx.effect(() => () => store.close(), 'workbench: compression preferences')
  // Web and Desktop share one engine per preset revision, unlike a flat host.
  const mounted = new Map()
  function attach(agent) {
    if (!agent || agent.session.header.origin === 'subagent') return false
    projection.sync?.(agent.session)
    const engine = ctx.get('agentPresets')?.serviceFor?.(agent, 'compaction') ?? ctx.get('compaction')
    if (!engine) return false
    if (!mounted.has(engine)) {
      const restore = installEngine(engine, store.get)
      if (!restore) return false
      mounted.set(engine, restore)
    }
    return true
  }
  for (const agent of ctx.agents.list()) attach(agent)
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
  ctx.effect(
    () => () => {
      for (const restore of mounted.values()) restore()
      mounted.clear()
    },
    'workbench: compaction hooks',
  )
  registerRecall(ctx, store.get)
  registerContextTools(ctx, store.pins, projection, (agent, text, signal) => {
    const engine = ctx.get('agentPresets')?.serviceFor?.(agent, 'compaction') ?? ctx.get('compaction')
    if (!engine?.config?.modelPolicies) throw Object.assign(new Error('当前引擎不支持模型摘要'), { status: 409 })
    return summarize(ctx, shortPolicy(engine.config), { algorithm: 'trajectory', recall: store.get(agent.session.header).recall },
      { messages: [{ role: 'user', content: [{ type: 'text', text }] }] }, agent, signal)
  })
  async function handler(req, res) {
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    try {
      const sid = new URL(req.url, 'http://localhost').searchParams.get('sessionId')
      const header = sid && ctx.sessions.get(sid)?.header
      if (!header || header.origin === 'subagent') return send(404, { error: '请在已打开的主会话中切换算法' })
      if (!attach(ctx.agents.get(sid))) return send(409, { error: '当前 DSH 压缩引擎不支持切换算法' })
      if (req.method === 'GET') return send(200, store.get(header))
      if (req.method !== 'POST') return send(405, { error: '请求方法无效' })
      if (req.headers['content-type']?.split(';')[0] !== 'application/json')
        return send(415, { error: '请求格式无效' })
      let body = ''
      for await (const chunk of req) {
        body += chunk
        if (body.length > 1024) return send(413, { error: '设置过长' })
      }
      return send(200, store.set(header, JSON.parse(body)))
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof TypeError) return send(400, { error: '压缩设置无效' })
      ctx.logger.warn('compaction preferences: %s', error.message)
      return send(500, { error: '读写压缩设置失败' })
    }
  }
  ctx.effect(
    () => ctx.webServer.register({ kind: 'exact', path: '/dswb-compaction', handler }),
    'workbench: compaction settings',
  )
}
