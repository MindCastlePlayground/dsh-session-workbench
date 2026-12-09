import test from 'node:test'
import assert from 'node:assert/strict'

import { buildSessionExportData, createSessionExportDataBuilder } from '../src/manager/export-data.js'
import { extractSessionDiagrams, renderSessionExportHtml } from '../src/session-export/render.js'
import {
  collectVNodes,
  createFakeDomEnv,
  createReactHarness,
} from './helpers/dsh-ui-harness.mjs'

const reactHarness = createReactHarness()
reactHarness.installGlobals()

const { DiagramsController } = await import('../src/diagrams/client.jsx')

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

    // Mount one DiagramBlockPortal directly to verify toolbar action buttons
    const p0 = reactHarness.mount(portalNodes[0].type, portalNodes[0].props, 'portal-0')
    assert.equal(collectVNodes(p0.tree, (n) => n && n.props && n.props['data-dswb-dg-act'] === 'copy-code').length, 1)
    assert.equal(collectVNodes(p0.tree, (n) => n && n.props && n.props['data-dswb-dg-act'] === 'copy-png').length, 1)
    assert.equal(collectVNodes(p0.tree, (n) => n && n.props && n.props['data-dswb-dg-act'] === 'copy-jpg').length, 1)
    p0.unmount()

    mounted.unmount()
  } finally {
    restoreDom()
  }
})
