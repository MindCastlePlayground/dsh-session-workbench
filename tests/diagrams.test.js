import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { writeFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { encodePlantUml, normalizePlantUmlSource, sanitizeSvg } from '../src/diagrams/plantuml.js'
import { createDiagramsHandlers } from '../src/diagrams/host.js'
import { detectDiagramByContent, inspectCodeBlockElement, normalizeDiagramLang } from '../src/diagrams/detect.js'
import {
  copyImageBlobToClipboard,
  ensureSvgXmlns,
  parseSvgDimensions,
  svgToDataUrl,
} from '../src/diagrams/image-utils.js'

function mockReq(method, bodyObj) {
  const req = new EventEmitter()
  req.method = method
  queueMicrotask(() => {
    if (bodyObj !== undefined) {
      req.emit('data', Buffer.from(typeof bodyObj === 'string' ? bodyObj : JSON.stringify(bodyObj), 'utf8'))
    }
    req.emit('end')
  })
  return req
}

function mockRes() {
  return {
    status: 0,
    headers: {},
    body: null,
    writeHead(status, headers) {
      this.status = status
      this.headers = headers || {}
    },
    end(payload) {
      this.body = payload
    },
  }
}

test('normalizePlantUmlSource wraps bare snippets and preserves @start directives', () => {
  assert.equal(normalizePlantUmlSource('Alice -> Bob: Hi'), '@startuml\nAlice -> Bob: Hi\n@enduml')
  assert.equal(normalizePlantUmlSource('@startmindmap\n* root\n@endmindmap'), '@startmindmap\n* root\n@endmindmap')
  assert.equal(normalizePlantUmlSource('   '), '')
})

test('encodePlantUml produces deterministic PlantUML-alphabet tokens', () => {
  const token = encodePlantUml('@startuml\nAlice -> Bob: Hello\n@enduml')
  assert.ok(token.length > 10)
  assert.match(token, /^[0-9A-Za-z\-_]+$/)
  // Same input (even bare vs wrapped) yields identical encoding
  assert.equal(encodePlantUml('Alice -> Bob: Hello'), token)
})

test('sanitizeSvg strips scripts, inline event handlers, and javascript: hrefs', () => {
  const dirty = '<svg onload="alert(1)"><script>evil()</script><a xlink:href="javascript:alert(2)"><rect onclick="x()" width="10" height="10"/></a></svg>'
  const clean = sanitizeSvg(dirty)
  assert.ok(!clean.includes('<script'))
  assert.ok(!clean.includes('onload='))
  assert.ok(!clean.includes('onclick='))
  assert.ok(!clean.includes('javascript:'))
  assert.ok(clean.includes('<rect'))
})

test('createDiagramsHandlers proxies PlantUML SVG/PNG, caches hits, and sanitizes SVG', async () => {
  let fetchCount = 0
  const fetchedUrls = []
  const handlers = createDiagramsHandlers({
    plantumlServer: 'https://plantuml.example/plantuml/',
    fetchImpl: async (url) => {
      fetchCount++
      fetchedUrls.push(url)
      if (url.includes('/svg/')) {
        return {
          ok: true,
          status: 200,
          text: async () => '<svg viewBox="0 0 100 50"><script>bad()</script><rect width="100" height="50"/></svg>',
        }
      }
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => new Uint8Array([0x89, 0x50, 0x4e, 0x47]).buffer,
      }
    },
  })

  // First SVG request -> cache miss, sanitized
  const res1 = mockRes()
  await handlers.onPlantUml(mockReq('POST', { code: 'A -> B', format: 'svg' }), res1)
  assert.equal(res1.status, 200)
  assert.equal(res1.headers['X-DSWB-Diagram-Cache'], 'miss')
  assert.ok(String(res1.body).includes('<rect'))
  assert.ok(!String(res1.body).includes('<script'))
  assert.equal(fetchCount, 1)
  assert.ok(fetchedUrls[0].startsWith('https://plantuml.example/plantuml/svg/'))

  // Second identical SVG request -> cache hit
  const res2 = mockRes()
  await handlers.onPlantUml(mockReq('POST', { code: '@startuml\nA -> B\n@enduml', format: 'svg' }), res2)
  assert.equal(res2.status, 200)
  assert.equal(res2.headers['X-DSWB-Diagram-Cache'], 'hit')
  assert.equal(fetchCount, 1)

  // PNG request -> binary response
  const res3 = mockRes()
  await handlers.onPlantUml(mockReq('POST', { code: 'A -> B', format: 'png' }), res3)
  assert.equal(res3.status, 200)
  assert.equal(res3.headers['Content-Type'], 'image/png')
  assert.ok(Buffer.isBuffer(res3.body))
  assert.equal(fetchCount, 2)

  // Empty code -> 400
  const res4 = mockRes()
  await handlers.onPlantUml(mockReq('POST', { code: '  ' }), res4)
  assert.equal(res4.status, 400)
})

test('createDiagramsHandlers serves local mermaid.min.js or 404 when missing', async () => {
  const fakeBundle = join(tmpdir(), `dswb-mermaid-test-${Date.now()}.js`)
  writeFileSync(fakeBundle, 'window.mermaid={};', 'utf8')
  try {
    const okHandlers = createDiagramsHandlers({ resolveMermaidPath: () => fakeBundle })
    const res = mockRes()
    await okHandlers.onMermaidVendor(mockReq('GET'), res)
    assert.equal(res.status, 200)
    assert.equal(res.headers['Content-Type'], 'application/javascript; charset=utf-8')
    assert.equal(Buffer.from(res.body).toString('utf8'), 'window.mermaid={};')
  } finally {
    unlinkSync(fakeBundle)
  }

  const missingHandlers = createDiagramsHandlers({ resolveMermaidPath: () => null })
  const res404 = mockRes()
  await missingHandlers.onMermaidVendor(mockReq('GET'), res404)
  assert.equal(res404.status, 404)
})

test('diagram detection identifies Mermaid and PlantUML via Fiber, DOM, and content heuristics', () => {
  assert.equal(normalizeDiagramLang('mermaid'), 'mermaid')
  assert.equal(normalizeDiagramLang('language-mmd'), 'mermaid')
  assert.equal(normalizeDiagramLang('plantuml'), 'plantuml')
  assert.equal(normalizeDiagramLang('puml'), 'plantuml')
  assert.equal(normalizeDiagramLang('javascript'), null)

  assert.equal(detectDiagramByContent('flowchart TD\n  A --> B'), 'mermaid')
  assert.equal(detectDiagramByContent('%% comment\nsequenceDiagram\n  A->>B: hi'), 'mermaid')
  assert.equal(detectDiagramByContent('@startuml\nAlice -> Bob\n@enduml'), 'plantuml')
  assert.equal(detectDiagramByContent('const x = 1;'), null)

  // Fiber lang takes precedence, including streaming flag
  const mermaidBlock = {
    __reactFiber$test: {
      memoizedProps: { lang: 'mermaid', code: 'graph LR\nA-->B', streaming: true },
    },
    querySelector: () => null,
  }
  const mInfo = inspectCodeBlockElement(mermaidBlock)
  assert.deepEqual(mInfo, { kind: 'mermaid', lang: 'mermaid', code: 'graph LR\nA-->B', streaming: true })

  // Explicit non-diagram language in Fiber prevents false positives on code snippets
  const jsBlockWithMermaidString = {
    __reactFiber$test: {
      memoizedProps: { lang: 'javascript', code: 'graph TD\nA-->B', streaming: false },
    },
    querySelector: () => null,
  }
  assert.equal(inspectCodeBlockElement(jsBlockWithMermaidString), null)

  // DOM fallback without Fiber (plain Code banner + PlantUML content)
  const domOnlyPuml = {
    querySelector(sel) {
      if (sel.includes('pre')) return { textContent: '@startuml\nBob -> Alice\n@enduml' }
      return null
    },
  }
  const pInfo = inspectCodeBlockElement(domOnlyPuml)
  assert.equal(pInfo.kind, 'plantuml')
  assert.equal(pInfo.streaming, false)
})

test('SVG utilities ensure xmlns, parse dimensions, and handle clipboard JPG fallback', async () => {
  const svg = '<svg viewBox="0 0 320 180"><rect width="320" height="180"/></svg>'
  assert.ok(ensureSvgXmlns(svg).includes('xmlns="http://www.w3.org/2000/svg"'))
  assert.deepEqual(parseSvgDimensions(svg), { width: 320, height: 180 })
  assert.ok(svgToDataUrl(svg).startsWith('data:image/svg+xml;charset=utf-8,'))

  // Simulate Chromium rejecting image/jpeg in ClipboardItem while accepting image/png
  const written = []
  const origNav = globalThis.navigator
  const origCI = globalThis.ClipboardItem
  globalThis.ClipboardItem = class FakeClipboardItem {
    constructor(items) { this.items = items }
  }
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      clipboard: {
        async write(items) {
          const mime = Object.keys(items[0].items)[0]
          if (mime === 'image/jpeg') throw new Error('image/jpeg not supported')
          written.push(mime)
        },
      },
    },
  })
  try {
    const jpgBlob = { type: 'image/jpeg', size: 10 }
    const pngFallback = { type: 'image/png', size: 12 }
    const res = await copyImageBlobToClipboard(jpgBlob, {
      format: 'jpg',
      filename: 'test.jpg',
      clipboardPngBlob: pngFallback,
    })
    assert.equal(res.ok, true)
    assert.equal(res.mode, 'clipboard-jpg-compat')
    assert.deepEqual(written, ['image/png'])
  } finally {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav })
    globalThis.ClipboardItem = origCI
  }
})
