export const SESSION_ID = { type: 'string', minLength: 1, maxLength: 200, description: 'Exact session ID.' }
export const PROJECT_ID = {
  type: 'string', minLength: 1, maxLength: 200,
  description: 'Project ID from workbench_project (action=list), or "default" for default chat.',
}
export const MESSAGE = { type: 'string', minLength: 1, maxLength: 16_000 }
export const LIMIT = { type: 'integer', minimum: 1, maximum: 50 }

export function failure(code, message) {
  return Object.assign(new Error(message), { code })
}

// DSH exposes one object schema per tool. Advertise the shared fields once, then
// validate the selected action's exact contract before invoking its handler.
export function actionGroup(ctx, name, summary) {
  const actions = new Map()
  function add(id, description, properties, required, run) {
    if (actions.has(id) || Object.hasOwn(properties, 'action')) throw new Error(`Invalid action definition: ${name}.${id}`)
    actions.set(id, { description, properties, required, run })
  }

  function install() {
    if (!actions.size) return
    const fields = new Map()
    const lines = [summary]
    for (const [id, action] of actions) {
      const params = []
      for (const [key, spec] of Object.entries(action.properties)) {
        params.push(action.required.includes(key) ? key : key + '?')
        if (!fields.has(key)) fields.set(key, new Map())
        fields.get(key).set(JSON.stringify(spec), spec)
      }
      lines.push(`${id}(${params.join(', ')})${action.description ? ' ' + action.description : ''}`)
    }
    const properties = { action: { type: 'string', enum: [...actions.keys()] } }
    for (const [key, variants] of fields) {
      const specs = [...variants.values()]
      properties[key] = specs.length === 1 ? specs[0] : { anyOf: specs }
    }
    return register(ctx, name, lines.join('\n'), properties, ['action'], ({ action, ...args }, caller, signal, runtime) => {
      const selected = actions.get(action)
      validate(args, selected.properties, selected.required)
      return selected.run(args, caller, signal, runtime)
    })
  }
  return { add, install }
}

export function register(ctx, name, description, properties, required, run, options = {}, activation = {}) {
  const tool = {
    name: `workbench_${name}`,
    description,
    parameters: { type: 'object', properties, required, additionalProperties: false },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    ...options,
    async execute(args, runtime) {
      const { agent, signal } = runtime
      signal?.throwIfAborted()
      const caller = agent?.session?.header
      if (!caller?.id || caller.origin === 'subagent') {
        throw failure('SESSION_SCOPE', 'Use this tool from an independent session.')
      }
      validate(args, properties, required)
      return run(args, caller, signal, runtime)
    },
  }
  // DSH 0.3 queries included registries for each Agent instead of calling register({ when }).
  // Keep the name discoverable in the unscoped catalog, including before any Agent exists.
  let dispose
  if (activation.when && typeof ctx.tools.include === 'function') {
    const visible = scope => scope === undefined || (!!scope?.session?.header && activation.when({ agent: scope }))
    dispose = ctx.tools.include({
      get: (name, scope) => name === tool.name && visible(scope) ? tool : undefined,
      getAll: scope => visible(scope) ? [tool] : [],
    })
  } else {
    dispose = ctx.tools.register(tool, activation)
  }
  if (typeof dispose === 'function' && typeof ctx.effect === 'function') {
    ctx.effect(() => dispose, `session-workbench: tool workbench_${name}`)
  }
  return dispose
}

function validate(args, properties, required) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw failure('INVALID_ARGS', 'Tool arguments must be an object.')
  }
  for (const key of required) {
    if (!Object.hasOwn(args, key)) throw failure('INVALID_ARGS', `${key} is required.`)
  }
  for (const [key, value] of Object.entries(args)) {
    const spec = Object.hasOwn(properties, key) ? properties[key] : undefined
    if (!isValidArgument(value, spec)) throw failure('INVALID_ARGS', 'Invalid ' + key + '.')
  }
}

function isValidArgument(value, spec) {
  if (spec?.anyOf) return spec.anyOf.some(option => isValidArgument(value, option))
  if (spec?.enum && !spec.enum.includes(value)) return false
  switch (spec?.type) {
    case 'null':
      return value === null
    case 'string':
      return typeof value === 'string' && value.trim().length >= (spec.minLength ?? 0) && value.length <= (spec.maxLength ?? Infinity)
    case 'boolean':
      return typeof value === 'boolean'
    case 'integer':
      return Number.isSafeInteger(value) && value >= (spec.minimum ?? Number.MIN_SAFE_INTEGER) && value <= (spec.maximum ?? Number.MAX_SAFE_INTEGER)
    case 'array':
      return Array.isArray(value) && value.length >= (spec.minItems ?? 0) && value.length <= (spec.maxItems ?? Infinity)
        && value.every(item => isValidArgument(item, spec.items))
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value)
    default:
      return false
  }
}
