import test from 'node:test'
import assert from 'node:assert/strict'

import { buildSessionExportData, createSessionExportDataBuilder } from '../src/manager/export-data.js'
import { extractSessionDiagrams, renderSessionExportHtml } from '../src/session-export/render.js'
import { serializeDomFragmentToMarkdown, serializeSelectionRangeToMarkdown } from '../src/session-export/selection.js'
import {
  collectVNodes,
  createFakeDomEnv,
  createMockDshClientCtx,
  createReactHarness,
} from './helpers/dsh-ui-harness.mjs'

const reactHarness = createReactHarness()
reactHarness.installGlobals()

const { DiagramsController } = await import('../src/diagrams/client.jsx')
const {
  ensureStyleInjected,
  OPEN_SESSION_IMAGE_EXPORT_EVENT,
  SessionImageExportController,
  SessionImageExportModal,
  TurnExportActionButton,
  apply: applySessionExport,
} = await import('../src/session-export/client.jsx')

test('selection export action is registered in the native chat slot and preserves the selection until click', () => {
  const dom = createFakeDomEnv()
  const restoreDom = dom.install()
  const ctx = createMockDshClientCtx()
  try {
    applySessionExport(ctx)
    const [entry] = ctx.slots.getAll('conversation.chat.selection-actions')
    assert.ok(entry)
    const actions = []
    dom.window.getSelection = () => null
    dom.window.dispatchEvent = (event) => actions.push([event.type, event.detail])
    const mounted = reactHarness.mount(entry.component, {
      sessionId: 'sess-selection',
      readText: () => 'highlighted native text',
      clearSelection: () => actions.push('clear'),
      dismiss: () => actions.push('dismiss'),
    }, 'selection-action-slot')
    const [button] = collectVNodes(mounted.tree, (node) => node.type === 'button' && node.props['data-dswb-sel-export'] === '1')
    assert.ok(button)
    button.props.onPointerDown({ preventDefault: () => actions.push('prevent') })
    assert.deepEqual(actions, ['prevent'])
    button.props.onClick()
    assert.deepEqual(actions, [
      'prevent', 'clear', 'dismiss',
      [OPEN_SESSION_IMAGE_EXPORT_EVENT, { sessionId: 'sess-selection', selectionText: 'highlighted native text' }],
    ])
    mounted.unmount()
  } finally {
    ctx.dispose()
    restoreDom()
  }
})

test('selection export shares the legacy surface and only floats independently without native actions', (t) => {
  const dom = createFakeDomEnv()
  const restoreDom = dom.install()
  t.mock.timers.enable({ apis: ['setTimeout'] })

  try {
    const flow = dom.document.createElement('div')
    flow.setAttribute('data-slot', 'conversation.chat.flow')
    flow.setAttribute('data-chat-flow', '1')
    const anchor = dom.document.createElement('p')
    anchor.nodeType = 1
    flow.appendChild(anchor)
    dom.document.body.appendChild(flow)
    const surface = dom.document.createElement('div')
    surface.setAttribute('data-text-interaction-surface', '1')
    surface.setAttribute('aria-hidden', 'false')
    flow.querySelector = (selector) => selector === ':scope > [data-text-interaction-surface][aria-hidden="false"]' ? surface : null

    const range = { commonAncestorContainer: anchor, getBoundingClientRect: () => anchor.getBoundingClientRect() }
    dom.window.getSelection = () => ({ isCollapsed: false, rangeCount: 1, toString: () => 'some selected text', getRangeAt: () => range })
    const mounted = reactHarness.mount(SessionImageExportController, {}, 'legacy-selection-controller')
    const selectionTargets = () => {
      dom.document.dispatchEvent({ type: 'mouseup' })
      t.mock.timers.tick(200)
      return collectVNodes(mounted.tree, (node) => node.type === '__PORTAL__').map((node) => node.props.target)
    }

    surface.appendChild(dom.document.createElement('div'))
    surface.children[0].setAttribute('data-selection-action-bar', '1')
    assert.deepEqual(selectionTargets(), [], 'the native action bar owns the selection action')

    surface.children[0].remove()
    assert.deepEqual(selectionTargets(), [surface], 'legacy hosts place the button in the active text surface')

    flow.querySelector = () => null
    assert.deepEqual(selectionTargets(), [dom.document.body], 'without an active native surface the button uses the body portal')
    mounted.unmount()
  } finally {
    restoreDom()
  }
})

test('buildSessionExportData & streaming builder fold turns, reasoning, tools, and latest title', () => {
  const events = [
    { type: 'session/title', data: { title: 'Initial Title' } },
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { content: [{ type: 'text', text: '画一个流程图' }, { type: 'image' }] } },
    {
      type: 'assistant/message',
      data: {
        message: {
          content: [
            { type: 'reasoning', text: '先整理节点关系' },
            { type: 'text', text: '好的：\n```mermaid\ngraph TD\n  A --> B\n```' },
          ],
        },
      },
    },
    { type: 'tool/call', data: { name: 'run_command', arguments: JSON.stringify({ command: 'ls -la' }) } },
    {
      type: 'tool/result',
      data: {
        message: {
          content: [{ type: 'tool-result', content: [{ type: 'text', text: 'README.md' }] }],
        },
      },
    },
    { type: 'session/title', data: { title: '架构流程图讨论' } },
  ]

  const oneShot = buildSessionExportData({ id: 'sess-123', cwd: '/repo', createdAt: 1700000000000 }, events, { exportedAt: 1700000050000 })
  const streaming = createSessionExportDataBuilder({ id: 'sess-123' }, { exportedAt: 1700000050000 })
  streaming.addEvents(events.slice(0, 3))
  streaming.addEvents(events.slice(3))
  const streamed = streaming.finish({ id: 'sess-123', cwd: '/repo', createdAt: 1700000000000 })

  assert.deepEqual(streamed, oneShot)
  assert.equal(oneShot.meta.title, '架构流程图讨论')
  assert.equal(oneShot.meta.turnCount, 1)
  assert.equal(oneShot.items.length, 3)
  assert.equal(oneShot.items[0].kind, 'user')
  assert.equal(oneShot.items[0].imageCount, 1)
  assert.equal(oneShot.items[1].kind, 'assistant')
  assert.equal(oneShot.items[1].reasoning, '先整理节点关系')
  assert.equal(oneShot.items[2].kind, 'tool')
  assert.equal(oneShot.items[2].name, 'run_command')
  assert.equal(oneShot.items[2].summary, 'ls -la')
  assert.equal(oneShot.items[2].result, 'README.md')
})

test('extractSessionDiagrams and renderSessionExportHtml support native DSH style, turn/selection export, links, syntax highlight, and defaults', () => {
  const data = {
    meta: {
      id: 'sess-abc12345',
      title: '图表 <script>x</script>',
      cwd: '/work',
      createdAt: 1700000000000,
      exportedAt: 1700000100000,
      turnCount: 2,
      turnDurations: { 1: 2400, 2: 1200 },
    },
    items: [
      { kind: 'user', turn: 1, text: '请画 Mermaid 和 PlantUML <script>x</script>', imageCount: 0 },
      {
        kind: 'assistant',
        turn: 1,
        reasoning: '思考中...',
        text: [
          '参考 [DeepSeek](https://deepseek.com) 与代码：',
          '',
          '```js',
          'const answer = 42 // hi',
          '```',
          '',
          '```mermaid',
          'graph LR',
          '  A --> B',
          '```',
          '',
          '```puml',
          '@startuml',
          'Alice -> Bob: Hi',
          '@enduml',
          '```',
        ].join('\n'),
      },
      { kind: 'tool', turn: 1, name: 'read_file', summary: 'README.md' },
      { kind: 'assistant', turn: 2, text: '第二轮输出内容' },
    ],
  }

  const diagrams = extractSessionDiagrams(data.items)
  assert.equal(diagrams.length, 2)
  assert.equal(diagrams[0].kind, 'mermaid')
  assert.equal(diagrams[1].kind, 'plantuml')

  const svgMap = new Map([
    [diagrams[0].key, '<svg viewBox="0 0 100 40"><text>MERMAID_OK</text></svg>'],
    [diagrams[1].key, '<svg viewBox="0 0 120 50"><text>PUML_OK</text></svg>'],
  ])

  // Default options: userInput=off, tools=off, duration=off, mermaid=on, reasoning=off
  const htmlDefault = renderSessionExportHtml(data, {
    theme: 'light',
    width: 800,
    turnNumber: 1,
    diagramSvgs: svgMap,
  })
  assert.ok(!htmlDefault.includes('请画 Mermaid'))
  assert.ok(!htmlDefault.includes('思考过程'))
  assert.ok(!htmlDefault.includes('read_file'))
  assert.ok(!htmlDefault.includes('耗时'))
  assert.ok(!htmlDefault.includes('第二轮输出内容'))
  assert.ok(htmlDefault.includes('MERMAID_OK'))
  assert.ok(htmlDefault.includes('PUML_OK'))
  assert.ok(htmlDefault.includes('<a href="https://deepseek.com"'))
  assert.ok(htmlDefault.includes('<span style="color:'))

  // All optional toggles enabled + XSS escaping
  const htmlAll = renderSessionExportHtml(data, {
    theme: 'dark',
    width: 1080,
    turnNumber: 1,
    includeUserInput: true,
    includeReasoning: true,
    includeTools: true,
    includeDuration: true,
    renderMermaid: false,
    diagramSvgs: svgMap,
  })
  assert.ok(htmlAll.includes('width:1080px'))
  assert.ok(!htmlAll.includes('<script>x</script>'))
  assert.ok(htmlAll.includes('&lt;script&gt;x&lt;/script&gt;'))
  assert.ok(htmlAll.includes('思考过程'))
  assert.ok(htmlAll.includes('read_file'))
  assert.ok(htmlAll.includes('耗时 2.4s'))
  assert.ok(!htmlAll.includes('MERMAID_OK'))

  // Selection-to-image export
  const htmlSel = renderSessionExportHtml(data, {
    theme: 'dark',
    width: 680,
    selectionText: '划区选中内容 https://example.com',
  })
  assert.ok(htmlSel.includes('划区选中内容'))
  assert.ok(htmlSel.includes('<a href="https://example.com"'))
})

test('DiagramsController mounts interactive portals on Mermaid and PlantUML code blocks', async () => {
  const dom = createFakeDomEnv()
  const restoreDom = dom.install()

  try {
    // Seed a Mermaid code block and a PlantUML code block in fake DOM
    const mBlock = dom.document.createElement('div')
    mBlock.className = 'md-code-block'
    mBlock.__reactFiber$test = {
      memoizedProps: { lang: 'mermaid', code: 'graph TD\nA-->B', streaming: false },
    }
    dom.document.body.appendChild(mBlock)

    const pBlock = dom.document.createElement('div')
    pBlock.className = 'md-code-block'
    pBlock.__reactFiber$test = {
      memoizedProps: { lang: 'plantuml', code: '@startuml\nA -> B\n@enduml', streaming: false },
    }
    dom.document.body.appendChild(pBlock)

    const mounted = reactHarness.mount(DiagramsController, {})
    const tree = mounted.tree

    assert.equal(mBlock.getAttribute('data-dswb-diagram-kind'), 'mermaid')
    assert.equal(pBlock.getAttribute('data-dswb-diagram-kind'), 'plantuml')
    assert.ok(mBlock.querySelector('[data-dswb-diagram-mount]'))
    assert.ok(pBlock.querySelector('[data-dswb-diagram-mount]'))

    const portalNodes = collectVNodes(tree, (n) => n && typeof n.type === 'function' && n.type.name === 'DiagramBlockPortal')
    assert.equal(portalNodes.length, 2)
    assert.equal(portalNodes[0].props.kind, 'mermaid')
    assert.equal(portalNodes[1].props.kind, 'plantuml')

    // The shallow renderer needs a separate mount for the shared format controls.
    for (const { type, props } of portalNodes) {
      const portal = reactHarness.mount(type, props, `portal-${props.kind}`)
      let buttons
      try {
        assert.equal(collectVNodes(portal.tree, n => n.props?.['data-dswb-dg-act'] === 'copy-code').length, 1)
        const controls = collectVNodes(portal.tree, n => n.type?.name === 'FormatActionButtons')
        assert.equal(controls.length, 1, `${props.kind} format controls`)
        buttons = reactHarness.mount(controls[0].type, controls[0].props)
        for (const action of ['copy-png', 'copy-jpg', 'download-png', 'download-jpg']) {
          const matches = collectVNodes(buttons.tree, n => n.type === 'button' && n.props['data-dswb-dg-act'] === action)
          assert.equal(matches.length, 1, `${props.kind} ${action}`)
        }
      } finally {
        buttons?.unmount()
        portal.unmount()
      }
    }

    mounted.unmount()
  } finally {
    restoreDom()
  }
})

test('TurnExportActionButton updates stale injected style and blends cleanly', () => {
  const dom = createFakeDomEnv()
  const restoreDom = dom.install()

  try {
    // Simulate a stale style tag left over from an older plugin version
    const stale = dom.document.createElement('style')
    stale.setAttribute('data-dswb-session-export-style', '1')
    stale.textContent = '/* old css without turn button */'
    dom.document.head.appendChild(stale)

    const mounted = reactHarness.mount(TurnExportActionButton, { sessionId: 'sess-1', messageId: 'msg-1' }, 'turn-btn')
    const btn = collectVNodes(mounted.tree, (n) => n && n.type === 'button' && n.props['data-dswb-turn-export'] === '1')[0]
    assert.ok(btn)
    assert.equal(btn.props.className, 'dswb-se-turn-btn')
    assert.ok(stale.textContent.includes('button.dswb-se-turn-btn[data-dswb-turn-export="1"]'))
    assert.ok(stale.textContent.includes('background:transparent'))

    mounted.unmount()
  } finally {
    restoreDom()
  }
})

test('SessionImageExportModal uses streamlined progressive-disclosure options popover', () => {
  const dom = createFakeDomEnv()
  const restoreDom = dom.install()

  try {
    ensureStyleInjected()
    const mounted = reactHarness.mount(
      SessionImageExportModal,
      {
        sessionId: 'sess-sel',
        initialSelectionText: 'Hello **world**',
        onClose: () => {},
      },
      'export-modal-sel',
    )

    // No heavy top controls bar; options popover closed by default
    assert.equal(collectVNodes(mounted.tree, (n) => n && n.props && n.props.className === 'dswb-se-controls').length, 0)
    assert.equal(collectVNodes(mounted.tree, (n) => n && n.props && n.props['data-dswb-se-opts-popover'] === '1').length, 0)

    const trigger = collectVNodes(mounted.tree, (n) => n && n.props && n.props['data-dswb-se-opts-trigger'] === '1')[0]
    assert.ok(trigger)
    assert.equal(trigger.props['aria-expanded'], false)

    // Open options popover
    trigger.props.onClick()
    const popover = collectVNodes(mounted.tree, (n) => n && n.props && n.props['data-dswb-se-opts-popover'] === '1')[0]
    assert.ok(popover)

    // Switch control for Mermaid rendering is on by default
    const switches = collectVNodes(mounted.tree, (n) => n && typeof n.type === 'function' && n.type.name === 'SwitchRow')
    assert.equal(switches.length, 1)
    assert.equal(switches[0].props.checked, true)

    // Toggle off -> custom option count badge appears
    switches[0].props.onToggle(false)
    const badges = collectVNodes(mounted.tree, (n) => n && n.props && n.props.className === 'dswb-se-count')
    assert.equal(badges.length, 1)
    assert.equal(badges[0].props.children, 1)

    mounted.unmount()
  } finally {
    restoreDom()
  }
})

test('serializeSelectionRangeToMarkdown preserves code blocks, inline code, tables, lists, blockquotes, and diagrams', () => {
  const dom = createFakeDomEnv()
  const restoreDom = dom.install()

  try {
    const textNode = (s) => ({
      nodeType: 3,
      nodeValue: s,
      textContent: s,
      childNodes: [],
      children: [],
      matches: () => false,
    })
    const el = (tag, attrs = {}, children = []) => {
      const node = dom.document.createElement(tag)
      node.nodeType = 1
      for (const [k, v] of Object.entries(attrs)) {
        if (k === 'className') node.className = v
        else node.setAttribute(k, v)
      }
      for (const ch of children) {
        if (typeof ch === 'string') node.appendChild(textNode(ch))
        else node.appendChild(ch)
      }
      return node
    }

    const flow = el('div', { 'data-slot': 'conversation.chat.flow' })
    const h2 = el('h2', {}, ['部署说明'])
    const p = el('p', {}, [
      '先运行 ',
      el('code', {}, ['npm test']),
      '，详见 ',
      el('strong', {}, ['文档']),
      ' ',
      el('a', { href: 'https://example.com' }, ['指南']),
    ])

    // DSH `.md-code-block` with banner Copy button + Shiki `.line` spans + Fiber lang
    const codeBlock = el('div', { className: 'md-code-block' }, [
      el('div', { 'data-code-block-banner': 'true' }, [
        el('span', {}, ['python']),
        el('button', {}, ['复制']),
      ]),
      el('div', { 'data-code-block-content': 'true' }, [
        el('pre', {}, [
          el('code', { className: 'language-python' }, [
            el('span', { className: 'line' }, ['def add(a, b):']),
            el('span', { className: 'line' }, ['    return a + b']),
          ]),
        ]),
      ]),
    ])
    codeBlock.__reactFiber$test = {
      memoizedProps: { lang: 'python', code: 'def add(a, b):\n    return a + b' },
    }

    // Mermaid diagram block
    const mermaidBlock = el('div', { className: 'md-code-block', 'data-dswb-diagram-kind': 'mermaid' }, [
      el('div', { 'data-dswb-diagram-mount': '1' }, [el('button', {}, ['复制 PNG'])]),
    ])
    mermaidBlock.__reactFiber$test = {
      memoizedProps: { lang: 'mermaid', code: 'graph LR\n  A --> B' },
    }

    const quote = el('blockquote', {}, [el('p', {}, ['注意备份'])])
    const ul = el('ul', {}, [el('li', {}, ['步骤一']), el('li', {}, ['步骤二'])])
    const table = el('table', {}, [
      el('thead', {}, [el('tr', {}, [el('th', {}, ['名称']), el('th', {}, ['状态'])])]),
      el('tbody', {}, [el('tr', {}, [el('td', {}, ['API']), el('td', {}, ['正常'])])]),
    ])

    for (const child of [h2, p, codeBlock, mermaidBlock, quote, ul, table]) {
      flow.appendChild(child)
    }
    dom.document.body.appendChild(flow)

    // 1. Full mixed selection across heading + paragraph + code block + diagram + quote + list + table
    const fullRange = {
      commonAncestorContainer: flow,
      intersectsNode: () => true,
      cloneContents: () => ({ childNodes: [h2, p, codeBlock, mermaidBlock, quote, ul, table] }),
    }
    const md = serializeSelectionRangeToMarkdown(fullRange, 'fallback')
    assert.ok(md.includes('## 部署说明'))
    assert.ok(md.includes('`npm test`'))
    assert.ok(md.includes('**文档**'))
    assert.ok(md.includes('[指南](https://example.com)'))
    assert.ok(md.includes('```python\ndef add(a, b):\n    return a + b\n```'))
    assert.ok(!md.includes('复制'))
    assert.ok(md.includes('```mermaid\ngraph LR\n  A --> B\n```'))
    assert.ok(md.includes('> 注意备份'))
    assert.ok(md.includes('- 步骤一\n- 步骤二'))
    assert.ok(md.includes('| 名称 | 状态 |\n| --- | --- |\n| API | 正常 |'))

    // Render the serialized Markdown and confirm code card + syntax highlighting + diagram SVG + table appear
    const diagrams = extractSessionDiagrams([{ text: md }])
    assert.equal(diagrams.length, 1)
    assert.equal(diagrams[0].kind, 'mermaid')
    const html = renderSessionExportHtml(
      { meta: { id: 'sel' }, items: [] },
      {
        theme: 'dark',
        width: 800,
        selectionText: md,
        diagramSvgs: new Map([[diagrams[0].key, '<svg><text>DIAGRAM_RENDERED</text></svg>']]),
      },
    )
    assert.ok(html.includes('<span>python</span>'))
    assert.ok(html.includes('<pre '))
    assert.ok(html.includes('<span style="color:'))
    assert.ok(html.includes('DIAGRAM_RENDERED'))
    assert.ok(html.includes('<table '))
    assert.ok(html.includes('<blockquote '))

    // 2. Partial selection INSIDE a code block (commonAncestorContainer is <code>)
    const innerCodeEl = codeBlock.querySelector('code')
    const partialCodeRange = {
      commonAncestorContainer: innerCodeEl,
      cloneContents: () => ({ childNodes: [el('span', { className: 'line' }, ['    return a + b'])] }),
    }
    const partialMd = serializeSelectionRangeToMarkdown(partialCodeRange, 'return a + b')
    assert.equal(partialMd, '```python\n    return a + b\n```')

    // 3. Code block containing triple backticks uses 4-backtick fence and renders intact
    const mdCodeBlock = el('div', { className: 'md-code-block' }, [
      el('div', { 'data-code-block-content': 'true' }, [
        el('pre', {}, [el('code', { className: 'language-markdown' }, ['```js\nconst x = 1\n```'])]),
      ]),
    ])
    const nestedMd = serializeDomFragmentToMarkdown({ childNodes: [mdCodeBlock] })
    assert.ok(nestedMd.startsWith('````markdown\n'))
    assert.ok(nestedMd.endsWith('\n````'))
    const nestedHtml = renderSessionExportHtml({ meta: { id: 'sel' }, items: [] }, { selectionText: nestedMd })
    assert.ok(nestedHtml.includes('<span>markdown</span>'))
    const nestedPlain = nestedHtml.replace(/<[^>]+>/g, '')
    assert.ok(nestedPlain.includes('```js\nconst x = 1\n```'))

    // 4. Selection inside an inline <code> element preserves inline code formatting
    const inlineCodeEl = p.querySelector('code')
    const inlineCodeRange = {
      commonAncestorContainer: inlineCodeEl,
      cloneContents: () => ({ childNodes: [textNode('npm test')] }),
    }
    assert.equal(serializeSelectionRangeToMarkdown(inlineCodeRange, 'npm test'), '`npm test`')
  } finally {
    restoreDom()
  }
})

test('image export matches DSH heading, list and paragraph rhythm and consumes malformed fences', () => {
  const selectionText = '## 第一节\n正文\n\n### 第二节\n正文\n\n#### 总结\n- 甲\n- 乙\n\n# \n```js`oops'
  const html = renderSessionExportHtml({}, { selectionText })
  assert.match(html, /font:14px\/24px/)
  assert.match(html, /padding-top:0px;[^>]+><div style="font:700 19px\/28px/)
  assert.match(html, /padding-top:32px;[^>]+><div style="font:700 18px\/26px/)
  assert.match(html, /padding-top:16px;[^>]+><p /)
  assert.match(html, /padding-top:8px;[^>]+><ul /)
  assert.match(html, /margin:6px 0 0;/)
  assert.ok(html.includes('```js`oops'))
})

test('chat exports distinguish soft breaks from manual breaks and omit hidden context', () => {
  const events = ['user', 'runtime-context', 'compact-checkpoint'].map(kind => ({
    type: 'user/message', data: { source: { kind }, content: [{ type: 'text', text: kind }] },
  }))
  const data = buildSessionExportData({}, events)
  assert.deepEqual(data.items.map(item => item.text), ['user'])
  const html = renderSessionExportHtml({}, { selectionText: 'first\nsecond  \nthird' })
  assert.match(html, /first\nsecond<br\/>\nthird/)
})
