export function contextExceeded(error) {
  const detail = typeof error === 'string' ? error : [error?.code, error?.failure?.code, error?.message].join(' ')
  return /context[_ -](?:length|window)[_ -]exceeded|maximum context length|prompt (?:is )?too long|too many input tokens|exceeds? (?:the )?(?:context window|maximum input)|上下文.*超限/i.test(detail)
}

// The host flattens provider failures and a rejected checkpoint into the same
// command response. Only report recognized causes, never raw provider text.
export function compactionIssue(events, commandId) {
  const end = events.findLast(e => e.type === 'compaction/end' &&
    (commandId === undefined || e.data.sourceCommandId === commandId))
  const error = end?.data.error
  if (typeof error !== 'string') return null
  if (/\bstatement has been finalized\b/i.test(error)) {
    return '压缩时访问了已关闭的数据库语句。请重启运行 DSH 的服务或桌面应用，再重试原生压缩。'
  }
  const size = /summary is not smaller than the shadowed content \((\d+) estimated framed tokens >= (\d+)\)/i.exec(error)
  if (size) return `摘要连同包装占 ${size[1]} Token，可替换的原文只有 ${size[2]} Token。DSH 保留了原文，可直接继续对话。`
  if (contextExceeded(error)) {
    return '摘要请求仍超出模型窗口。原生压缩还会携带系统提示和工具定义，可先在轨迹中分段压缩较大的工具结果。'
  }
  if (/summarization truncated at the token cap|incomplete compaction: max-tokens/i.test(error)) {
    return '摘要输出达到上限，被截断。请缩小摘要范围或调整摘要输出上限。'
  }
  if (/no adapter registered for provider/i.test(error)) {
    return '原生压缩找不到所用模型的服务适配器。请检查上次回复所用的模型服务和摘要模型配置。'
  }
  if (/no provider\/model available for summarization|no model route for compaction/i.test(error)) {
    return '没有可用的摘要模型。请先选择模型，或使用本地摘录。'
  }
  if (/summarization produced no text summary content|empty checkpoint/i.test(error)) return '摘要模型没有返回文本，原文已保留。'
  return null
}

// Mirror Basic's manual retainTokens=0 cut. The final node and any calls
// crossing its leading boundary stay in context; the system head is protected.
export function manualTarget(events, measurement) {
  const { nodes } = measurement
  const first = events[nodes[0]?.seq]?.type === 'system/message' ? 1 : 0
  let open = 0
  let tokens = 0
  let hasSteps = false
  let target = null
  for (let i = first; i < nodes.length - 1; i++) {
    const { seq, tokens: price } = nodes[i]
    const e = events[seq]
    if (e.type === 'assistant/message') {
      open += e.data.message.content.filter(b => b.type === 'tool-call').length
      hasSteps = true
    }
    if (e.type === 'tool/result') open--
    tokens += price
    if (open === 0) target = { tokens, hasSteps }
  }
  return target
}
