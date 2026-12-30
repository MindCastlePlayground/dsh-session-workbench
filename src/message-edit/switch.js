export const VERSION_CHANGE = 'dswb:version-change'

export function publishVersion(data) {
  window.dispatchEvent(new CustomEvent(VERSION_CHANGE, { detail: data }))
}

function confirmVersion(index, running, search) {
  return new Promise(resolve => {
    const dialog = document.createElement('dialog')
    const heading = document.createElement('strong')
    const text = document.createElement('p')
    const footer = document.createElement('div')
    const cancel = document.createElement('button')
    const accept = document.createElement('button')
    dialog.className = 'dswb-version-dialog'
    dialog.style.cssText = 'box-sizing:border-box;width:min(370px,calc(100vw - 32px));margin:auto;padding:22px;border:1px solid var(--dsw-alias-border-l3,#8884);border-radius:16px;background:var(--dsw-alias-bg-layer-1,Canvas);color:var(--dsw-alias-label-primary,CanvasText);box-shadow:0 16px 60px #0003;font:inherit;font-size:14px'
    heading.textContent = search ? '切换到命中的编辑版本？' : '切换编辑版本？'
    dialog.setAttribute('aria-label', heading.textContent)
    text.style.cssText = 'margin:12px 0 20px;line-height:1.65'
    text.textContent = (running ? '会话正在运行，切换可能打断当前回复。' : '') +
      (search ? '将切换到' + (index ? '版本 ' + index : '对应版本') + '并定位到搜索结果。' : '') +
      '当前版本和后续消息会保留，随时可以切回。'
    footer.style.cssText = 'display:flex;justify-content:flex-end;gap:10px'
    cancel.textContent = '取消'
    accept.textContent = search ? '切换并跳转' : '继续切换'
    for (const button of [cancel, accept]) {
      button.type = 'button'
      button.style.cssText = 'cursor:pointer;font:inherit;padding:7px 14px;border:0;border-radius:8px;color:inherit;background:var(--dsw-alias-interactive-bg-hover,#8882)'
      button.onclick = () => dialog.close(button === accept ? 'yes' : 'no')
    }
    accept.style.background = 'var(--dsw-alias-state-business-primary,#365dcc)'
    accept.style.color = 'var(--dsw-alias-label-on-color,#fff)'
    footer.append(cancel, accept)
    dialog.append(heading, text, footer)
    dialog.onclose = () => { dialog.remove(); resolve(dialog.returnValue === 'yes') }
    document.body.append(dialog)
    dialog.showModal()
    cancel.focus()
  })
}

export async function switchEdits(sessionId, edits, search = false) {
  const post = async options => {
    const res = await fetch('/dswb-msg-edit/switch', {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ sessionId, edits, ...options }),
    })
    const data = await res.json()
    if (!data.ok && !data.requiresInterrupt) throw new Error(data.error || '切换编辑版本失败')
    return data
  }
  const { running } = await post({ checkOnly: true })
  if ((search || running) && !await confirmVersion(edits.at(-1)?.index, running, search)) return null
  let state = await post({ allowInterrupt: running })
  // A reply may have started while the search confirmation was open.
  if (state.requiresInterrupt) {
    if (!await confirmVersion(null, true, false)) return null
    state = await post({ allowInterrupt: true })
  }
  publishVersion(state)
  return state
}
