export const inputSlot = 'conversation.input.right'

// AAA exposes its session-aware RPC client through the same slot as its button.
// Recheck at click time because its displayed status refreshes asynchronously.
export async function runCompaction(slots, sessionId, runNative, hasAaaButton) {
  const entry = slots.entries?.(inputSlot).find(item => item.options.id === 'aaa-compact')
  if (!entry && !hasAaaButton) return runNative(sessionId)
  const call = entry?.inject?.(sessionId)?.call
  if (typeof call !== 'function') throw new Error('无法连接 AAA 压缩服务，请重新加载会话。')
  const status = await call('compactStatus', { sessionId })
  if (status?.mode === 'native') return runNative(sessionId)
  if (status?.mode !== 'acp') throw new Error('无法确认当前会话的压缩方式，请重试。')
  if (status.busy || !status.supported) {
    throw new Error(status.reason || (status.busy ? '当前对话正在执行中' : '当前 ACP 后端不支持压缩'))
  }
  const result = await call('runCompact', { sessionId })
  if (result?.mode !== 'acp') throw new Error('未收到 ACP 压缩结果，请检查会话状态。')
  return result
}
