import React, { useLayoutEffect, useRef } from 'react'
import { transcriptStyles, useTranscriptLayout } from './transcript.js'
import { followSessionLayout } from './session-switch.js'

const styles = `
body { --dswb-layout-probe:1 }
@container style(--dswb-layout-probe:1) {
  style[data-dswb-layout] { --dswb-style-query:1 }
}
[data-conversation-scroll] { --dswb-overlay-scroll:0 }
/* Restoring the saved tracks is one layout change, in either direction.
   Interactive sidebar toggles keep the normal track transition. */
[data-dswb-opening][data-animating] { transition-property:none !important }
[data-dswb-opening] [data-conversation-scroll] { transition-property:none !important }
`

function localizeSettingsRule() {
  // Chromium invalidates both transcript subtrees for unrelated DOM
  // changes with this positional rule. The element after the first
  // child is the second child, with identical selector specificity.
  const sheet = document.querySelector('style[data-plugin="@deepseek-ai/dsh-client-ui-theme"][data-path="src/client/FontSettingsGroup.module.css"]')?.sheet
  const rule = Array.from(sheet?.cssRules ?? []).find(r =>
    /^(\.[\w-]+_group) > :only-child, \1 > :nth-child\(2\) > :last-child$/.test(r.selectorText))
  if (!rule) return
  const original = rule.selectorText
  const equivalent = original.replace(':nth-child(2)', ':first-child + *')
  rule.selectorText = equivalent
  return () => { if (rule.selectorText === equivalent) rule.selectorText = original }
}

function localizeOverlayRules() {
  // Keep :has() on its subject. A non-subject :has() on the scrollport
  // can invalidate every message when the composer or its selection changes.
  const sheet = document.querySelector('style[data-plugin="@deepseek-ai/dsh-client-ui-conversation"][data-path="src/client/skeleton/ConversationRoot.module.css"]')?.sheet
  const own = document.querySelector('style[data-dswb-layout]')
  if (!sheet || !own || getComputedStyle(own).getPropertyValue('--dswb-style-query') !== '1') return
  const restore = []
  function insert(text, index = sheet.cssRules.length) {
    const added = sheet.cssRules[sheet.insertRule(text, index)]
    restore.push(() => {
      const at = Array.from(sheet.cssRules).indexOf(added)
      if (at !== -1) sheet.deleteRule(at)
    })
  }
  const marked = new Set()
  const overlay = ':has([data-conversation-composer-overlay])'
  for (const rule of Array.from(sheet.cssRules)) {
    const selector = rule.selectorText
    if (!selector?.includes(overlay)) continue
    const [first, ...other] = selector.split(', ')
    const [parent, child] = first.split(overlay)
    const root = /^\.[\w-]+_root$/.test(parent) && /^ \.[\w-]+_widthHandle$/.test(child)
    const scroll = /^\.[\w-]+_scrollBody$/.test(parent) &&
      /^ > (?:\.[\w-]+_composerSeat|\[data-slot="conversation\.session"\] > \.[\w-]+_viewArea)$/.test(child)
    if (!root && !scroll) continue
    const flag = root ? '--dswb-overlay-root' : '--dswb-overlay-scroll'
    if (!marked.has(parent)) {
      marked.add(parent)
      insert(parent + overlay + '{' + flag + ':1}')
    }
    // Repeating the class retains the specificity of the attribute
    // test. Leave the separate embedded-view selector as supplied.
    const replacement = '@container style(' + flag + ':1){' + parent + parent + child + '{' + rule.style.cssText + '}}'
    insert(replacement, Array.from(sheet.cssRules).indexOf(rule))
    const remaining = other.length ? other.join(', ') : ':not(*)'
    rule.selectorText = remaining
    restore.push(() => {
      if (rule.selectorText === remaining) rule.selectorText = selector
    })
  }
  return () => restore.forEach(fn => fn())
}

function ConversationStyles() {
  useLayoutEffect(localizeSettingsRule, [])
  useLayoutEffect(localizeOverlayRules, [])
  return React.createElement('style', { 'data-dswb-layout': '' }, styles + transcriptStyles)
}

function Transcript({ sessionId }) {
  const root = useRef(null)
  useTranscriptLayout(root, sessionId)
  return React.createElement('span', { ref: root, hidden: true, 'aria-hidden': true })
}

export function applyConversationLayout(ctx) {
  const { slots } = ctx
  ctx.effect(() => slots.inject('shell.overlay', () => slots.register(
    { name: 'shell.overlay', id: 'dswb-conversation-layout' }, ConversationStyles,
  )), 'workbench: conversation layout')
  ctx.effect(() => slots.inject('conversation.input.overlay', () => slots.register(
    { name: 'conversation.input.overlay', id: 'dswb-transcript', inject: sessionId => ({ sessionId }) }, Transcript,
  )), 'workbench: transcript measurements')
  ctx.inject(['sidebarRight'], scope => {
    const mounted = scope.sidebarRight.mounted
    if (mounted) scope.effect(() => followSessionLayout(mounted), 'workbench: restore split')
  })
}
