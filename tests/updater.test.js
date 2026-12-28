import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { Readable } from 'node:stream'
import http from 'node:http'
import tls from 'node:tls'

import { compareSemver, isNewerVersion, normalizeVersion, parseSemver } from '../src/updater/semver.js'
import {
  createProxyFetch,
  isHostBypassed,
  parseWindowsProxyServer,
  parseWindowsRegOutput,
  resolveProxyForUrl,
} from '../src/updater/proxy-fetch.js'
import {
  downloadReleaseAsset,
  fetchLatestRelease,
  normalizeReleasePayload,
  parseSha256Digest,
  selectReleaseAsset,
} from '../src/updater/github.js'
import {
  classifyInstallSource,
  detectProfileEnvironment,
  installDownloadedTarball,
  resolveInstallCommand,
} from '../src/updater/installer.js'
import { applyUpdater, createUpdaterController, createUpdaterHandlers } from '../src/updater/host.js'
import {
  INSTALL_SOURCE,
  UPDATER_ERROR_CODE,
  UPDATER_ROUTES,
  UPDATER_STATE,
} from '../src/updater/constants.js'

function mockReq(method, body = undefined) {
  const payload = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')]
  const stream = Readable.from(payload)
  stream.method = method
  return stream
}

function mockRes() {
  let status = 200
  let headers = {}
  const chunks = []
  return {
    writeHead(s, h) {
      status = s
      headers = h || {}
    },
    end(chunk) {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
    },
    get status() { return status },
    get headers() { return headers },
    json() { return JSON.parse(Buffer.concat(chunks).toString('utf8')) },
  }
}

function makeFakeGzipBuffer(text = 'fake-tarball-payload') {
  return gzipSync(Buffer.from(text, 'utf8'))
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

test('semver: parses, normalizes, and compares versions with prefixes, prereleases, and build metadata', () => {
  assert.deepEqual(parseSemver('v1.15.0+abc12345')?.normalized, '1.15.0')
  assert.equal(normalizeVersion('v2.0.0-rc.1'), '2.0.0-rc.1')
  assert.equal(parseSemver('not-a-version'), null)

  assert.equal(compareSemver('1.16.0', '1.15.0'), 1)
  assert.equal(compareSemver('1.15.0', '1.15.0+deadbeef'), 0)
  assert.equal(compareSemver('1.15.0-rc.2', '1.15.0-rc.1'), 1)
  assert.equal(compareSemver('1.15.0', '1.15.0-rc.1'), 1)
  assert.equal(compareSemver('1.14.9', '1.15.0'), -1)

  assert.equal(isNewerVersion('v1.16.0', '1.15.0'), true)
  assert.equal(isNewerVersion('v1.15.0', '1.15.0'), false)
  assert.equal(isNewerVersion('v1.14.0', '1.15.0'), false)
})

test('github: selects matching .tgz asset and parses sha256 digest', () => {
  const assets = [
    { name: 'checksums.txt', browser_download_url: 'https://example.test/checksums.txt', size: 100 },
    { name: 'other.tgz', browser_download_url: 'https://example.test/other.tgz', size: 200 },
    {
      name: 'dsh-session-workbench-1.16.0.tgz',
      browser_download_url: 'https://example.test/dsh-session-workbench-1.16.0.tgz',
      size: 12345,
      digest: 'sha256:' + 'a'.repeat(64),
    },
  ]
  const picked = selectReleaseAsset(assets, '1.16.0')
  assert.equal(picked?.name, 'dsh-session-workbench-1.16.0.tgz')
  assert.equal(parseSha256Digest(picked?.digest), 'a'.repeat(64))
  assert.equal(parseSha256Digest('md5:1234'), null)

  const normalized = normalizeReleasePayload({
    tag_name: 'v1.16.0',
    name: 'DSH 会话工作台 1.16.0',
    body: '- Added GitHub updater',
    html_url: 'https://github.com/MindCastlePlayground/dsh-session-workbench/releases/tag/v1.16.0',
    published_at: '2026-12-10T00:00:00Z',
    assets,
  }, 'MindCastlePlayground/dsh-session-workbench')
  assert.equal(normalized.version, '1.16.0')
  assert.equal(normalized.assetName, 'dsh-session-workbench-1.16.0.tgz')
  assert.equal(normalized.expectedSha256, 'a'.repeat(64))
})

test('github: fetchLatestRelease falls back to web redirect on rate-limit and surfaces error when fallback fails', async () => {
  const viaFallback = await fetchLatestRelease({
    fetchImpl: async (url, init) => {
      if (String(url).includes('api.github.com')) {
        return { ok: false, status: 403, headers: new Headers({ 'x-ratelimit-remaining': '0' }) }
      }
      if (init && init.method === 'HEAD') {
        return { ok: true, status: 200, headers: new Headers({ 'content-length': '2048' }) }
      }
      return {
        ok: false,
        status: 302,
        headers: new Headers({ location: 'https://github.com/MindCastlePlayground/dsh-session-workbench/releases/tag/v1.16.0' }),
      }
    },
  })
  assert.equal(viaFallback.version, '1.16.0')
  assert.equal(viaFallback.assetName, 'dsh-session-workbench-1.16.0.tgz')
  assert.equal(viaFallback.assetSize, 2048)

  await assert.rejects(
    () => fetchLatestRelease({
      allowWebFallback: false,
      fetchImpl: async () => ({
        ok: false,
        status: 403,
        headers: new Headers({ 'x-ratelimit-remaining': '0' }),
      }),
    }),
    (err) => err.code === UPDATER_ERROR_CODE.GITHUB_RATE_LIMIT,
  )

  await assert.rejects(
    () => fetchLatestRelease({
      fetchImpl: async () => ({ ok: false, status: 404, headers: new Headers() }),
    }),
    (err) => err.code === UPDATER_ERROR_CODE.GITHUB_NOT_FOUND,
  )
})

test('github: downloadReleaseAsset streams with progress, validates sha256 & gzip, and cleans up on failure', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dswb-upd-dl-'))
  try {
    const gz = makeFakeGzipBuffer('workbench-1.16.0-content')
    const hex = sha256Hex(gz)
    const progressEvents = []

    const res = await downloadReleaseAsset(
      {
        version: '1.16.0',
        assetName: 'dsh-session-workbench-1.16.0.tgz',
        assetSize: gz.length,
        downloadUrl: 'https://example.test/dsh-session-workbench-1.16.0.tgz',
        expectedSha256: hex,
      },
      dir,
      {
        onProgress: (p) => progressEvents.push(p),
        fetchImpl: async () => new Response(gz, {
          status: 200,
          headers: { 'content-length': String(gz.length) },
        }),
      },
    )

    assert.equal(res.version, '1.16.0')
    assert.equal(res.sha256, hex)
    assert.equal(existsSync(res.filePath), true)
    assert.ok(progressEvents.length >= 1)
    assert.equal(progressEvents.at(-1).percent, 100)

    // Checksum mismatch cleans up .part file
    await assert.rejects(
      () => downloadReleaseAsset(
        {
          version: '1.16.1',
          assetName: 'dsh-session-workbench-1.16.1.tgz',
          assetSize: gz.length,
          downloadUrl: 'https://example.test/dsh-session-workbench-1.16.1.tgz',
          expectedSha256: '0'.repeat(64),
        },
        dir,
        {
          fetchImpl: async () => new Response(gz, { status: 200 }),
        },
      ),
      (err) => err.code === UPDATER_ERROR_CODE.CHECKSUM_MISMATCH,
    )

    // Non-gzip file rejected
    await assert.rejects(
      () => downloadReleaseAsset(
        {
          version: '1.16.2',
          assetName: 'dsh-session-workbench-1.16.2.tgz',
          downloadUrl: 'https://example.test/dsh-session-workbench-1.16.2.tgz',
        },
        dir,
        {
          fetchImpl: async () => new Response(Buffer.from('not-a-gzip-file'), { status: 200 }),
        },
      ),
      (err) => err.code === UPDATER_ERROR_CODE.INVALID_TARBALL,
    )

    const leftovers = (await readdir(dir)).filter((f) => f.includes('.part-'))
    assert.deepEqual(leftovers, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('installer: detects profile environment, classifies install source, and verifies installed version', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dswb-upd-prof-'))
  try {
    await writeFile(join(dir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-desktop',
      dependencies: { 'dsh-session-workbench': 'file:/tmp/dsh-session-workbench-1.15.0.tgz' },
      dsh: { profile: { bundles: ['dsh-session-workbench'] } },
    }))
    const tgzPath = join(dir, 'dsh-session-workbench-1.16.0.tgz')
    await writeFile(tgzPath, makeFakeGzipBuffer())

    assert.equal(classifyInstallSource('file:foo.tgz'), INSTALL_SOURCE.FILE)
    assert.equal(classifyInstallSource('link:../dev'), INSTALL_SOURCE.LINK)
    assert.equal(classifyInstallSource('^1.15.0'), INSTALL_SOURCE.REGISTRY)

    const env = detectProfileEnvironment({
      profileContext: {
        name: 'desktop',
        dir,
        packageManager: { command: 'node', args: ['pnpm.cjs'], env: { FOO: '1' } },
      },
    })
    assert.equal(env.canInstall, true)
    assert.equal(env.profileName, 'desktop')
    assert.equal(env.installSource, INSTALL_SOURCE.FILE)

    const cmd = resolveInstallCommand(env, tgzPath)
    assert.equal(cmd.command, 'node')
    assert.deepEqual(cmd.args.slice(0, 2), ['pnpm.cjs', 'add'])
    assert.equal(cmd.env.FOO, '1')

    let invokedArgs = null
    const installed = await installDownloadedTarball(tgzPath, '1.16.0', env, {
      runCommand: async (command, args) => {
        invokedArgs = [command, ...args]
        const nmDir = join(dir, 'node_modules', 'dsh-session-workbench')
        await mkdir(nmDir, { recursive: true })
        await writeFile(join(nmDir, 'package.json'), JSON.stringify({ name: 'dsh-session-workbench', version: '1.16.0' }))
        return { exitCode: 0, timedOut: false, output: 'Done in 1.2s' }
      },
    })
    assert.ok(invokedArgs[0] === 'node')
    assert.equal(installed.installedVersion, '1.16.0')
    assert.equal(installed.restartRequired, true)
    assert.equal(installed.output, 'Done in 1.2s')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('host routes: full manual check → download → install flow and route registration', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dswb-upd-host-'))
  const profileDir = join(dir, 'profile')
  const updateDir = join(dir, 'updates')
  try {
    await mkdir(profileDir, { recursive: true })
    await writeFile(join(profileDir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-web',
      dependencies: { 'dsh-session-workbench': 'file:/old.tgz' },
      dsh: { profile: { bundles: ['dsh-session-workbench'] } },
    }))

    const gz = makeFakeGzipBuffer('workbench-1.16.0-release')
    const hex = sha256Hex(gz)

    const fetchImpl = async (url) => {
      if (String(url).includes('/releases/latest')) {
        return new Response(JSON.stringify({
          tag_name: 'v1.16.0',
          name: 'DSH 会话工作台 1.16.0',
          body: 'Release notes for 1.16.0',
          html_url: 'https://github.com/MindCastlePlayground/dsh-session-workbench/releases/tag/v1.16.0',
          published_at: '2026-12-10T01:00:00Z',
          assets: [{
            name: 'dsh-session-workbench-1.16.0.tgz',
            size: gz.length,
            browser_download_url: 'https://downloads.example.test/dsh-session-workbench-1.16.0.tgz',
            digest: `sha256:${hex}`,
          }],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (String(url).includes('dsh-session-workbench-1.16.0.tgz')) {
        return new Response(gz, { status: 200, headers: { 'content-length': String(gz.length) } })
      }
      return new Response('not found', { status: 404 })
    }

    const registeredPaths = []
    const ctx = {
      profileContext: { name: 'web', dir: profileDir },
      webServer: {
        register({ path }) {
          registeredPaths.push(path)
          return () => {}
        },
      },
      effect(fn) {
        fn()
      },
    }

    const handlers = applyUpdater(ctx, {
      currentVersion: '1.15.0',
      updateDir,
      fetchImpl,
      runCommand: async () => {
        const nmDir = join(profileDir, 'node_modules', 'dsh-session-workbench')
        await mkdir(nmDir, { recursive: true })
        await writeFile(join(nmDir, 'package.json'), JSON.stringify({ name: 'dsh-session-workbench', version: '1.16.0' }))
        return { exitCode: 0, timedOut: false, output: '+ dsh-session-workbench 1.16.0' }
      },
    })

    assert.deepEqual(registeredPaths.sort(), Object.values(UPDATER_ROUTES).sort())

    // 1. Initial status is idle (never auto-checks GitHub)
    const r0 = mockRes()
    await handlers.onStatus(mockReq('GET'), r0)
    assert.equal(r0.status, 200)
    assert.equal(r0.json().state, UPDATER_STATE.IDLE)
    assert.equal(r0.json().currentVersion, '1.15.0')

    // 2. Manual check finds v1.16.0
    const r1 = mockRes()
    await handlers.onCheck(mockReq('POST'), r1)
    assert.equal(r1.status, 200)
    assert.equal(r1.json().state, UPDATER_STATE.AVAILABLE)
    assert.equal(r1.json().hasUpdate, true)
    assert.equal(r1.json().latestRelease.version, '1.16.0')

    // 3. Manual download
    const r2 = mockRes()
    await handlers.onDownload(mockReq('POST', { await: true }), r2)
    assert.equal(r2.status, 200)
    assert.equal(r2.json().state, UPDATER_STATE.DOWNLOADED)
    assert.equal(r2.json().downloaded.sha256, hex)

    // 4. Manual install
    const r3 = mockRes()
    await handlers.onInstall(mockReq('POST', { await: true }), r3)
    assert.equal(r3.status, 200)
    const inst = r3.json()
    assert.equal(inst.state, UPDATER_STATE.INSTALLED)
    assert.equal(inst.installedVersion, '1.16.0')
    assert.equal(inst.restartRequired, true)
    assert.match(inst.installLog, /1\.16\.0/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('host routes: up_to_date when already on latest version', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dswb-upd-latest-'))
  try {
    const handlers = createUpdaterHandlers({}, {
      currentVersion: '1.15.0',
      updateDir: dir,
      fetchImpl: async () => new Response(JSON.stringify({
        tag_name: 'v1.15.0',
        name: '1.15.0',
        assets: [],
      }), { status: 200 }),
    })
    const res = mockRes()
    await handlers.onCheck(mockReq('POST'), res)
    assert.equal(res.status, 200)
    assert.equal(res.json().state, UPDATER_STATE.UP_TO_DATE)
    assert.equal(res.json().hasUpdate, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('host routes: never auto-checks GitHub on startup or GET /status', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dswb-upd-noauto-'))
  let fetchCalls = 0
  try {
    const ctx = {
      webServer: { register: () => () => {} },
      effect: (fn) => fn(),
    }
    const handlers = applyUpdater(ctx, {
      currentVersion: '1.15.0',
      updateDir: dir,
      fetchImpl: async () => {
        fetchCalls++
        throw new Error('must not be called automatically')
      },
    })
    const res = mockRes()
    await handlers.onStatus(mockReq('GET'), res)
    assert.equal(res.status, 200)
    assert.equal(res.json().state, UPDATER_STATE.IDLE)
    assert.equal(fetchCalls, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('direct package downloads handle a fast peer closing with a full response', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dswb-upd-direct-'))
  const data = gzipSync(Buffer.alloc(2_520_000, 7), { level: 0 })
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Length': data.length, Connection: 'close' })
    res.end(data)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const previous = process.env.NO_PROXY
  const request = t.mock.method(http, 'request')
  try {
    process.env.NO_PROXY = '127.0.0.1'
    const result = await downloadReleaseAsset({
      version: '2.3.0', assetName: 'dsh-session-workbench-2.3.0.tgz', assetSize: data.length,
      downloadUrl: `http://127.0.0.1:${server.address().port}/workbench.tgz`, expectedSha256: sha256Hex(data),
    }, dir)
    assert.equal(request.mock.callCount(), 1)
    assert.equal(result.size, data.length)
  } finally {
    if (previous === undefined) delete process.env.NO_PROXY
    else process.env.NO_PROXY = previous
    await new Promise(resolve => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
})

test('downloading many full chunks does not accumulate write stream listeners', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dswb-upd-chunks-'))
  const warnings = []
  const onWarning = warning => {
    if (warning.name === 'MaxListenersExceededWarning' && warning.emitter?.path?.startsWith(dir)) warnings.push(warning)
  }
  process.on('warning', onWarning)
  try {
    const data = gzipSync(Buffer.alloc(2_520_000, 7), { level: 0 })
    const body = (async function* () {
      for (let i = 0; i < data.length; i += 65536) yield data.subarray(i, i + 65536)
    })()
    const result = await downloadReleaseAsset({
      version: '2.3.0', assetName: 'dsh-session-workbench-2.3.0.tgz', assetSize: data.length,
      downloadUrl: 'https://example.test/workbench.tgz', expectedSha256: sha256Hex(data),
    }, dir, { fetchImpl: async () => ({ ok: true, status: 200, body }) })
    assert.equal(result.size, data.length)
    assert.deepEqual(warnings, [])
  } finally {
    process.off('warning', onWarning)
    await rm(dir, { recursive: true, force: true })
  }
})

test('github: retains .part on download failure, resumes same version via Range, and cleans stale .part before different-version download', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dswb-upd-resume-'))
  try {
    const gz16 = makeFakeGzipBuffer('workbench-1.16.0-resumable-payload-'.repeat(64))
    const hex16 = sha256Hex(gz16)
    const splitAt = Math.floor(gz16.length / 2)
    const firstHalf = gz16.subarray(0, splitAt)
    const secondHalf = gz16.subarray(splitAt)

    const rel16 = {
      version: '1.16.0',
      assetName: 'dsh-session-workbench-1.16.0.tgz',
      assetSize: gz16.length,
      downloadUrl: 'https://example.test/dsh-session-workbench-1.16.0.tgz',
      expectedSha256: hex16,
    }

    // 1. First attempt fails mid-stream after sending firstHalf
    await assert.rejects(
      () => downloadReleaseAsset(rel16, dir, {
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          headers: new Headers({ 'content-length': String(gz16.length) }),
          body: (async function* () {
            yield firstHalf
            throw new Error('connection reset')
          })(),
        }),
      }),
      (err) => err.code === UPDATER_ERROR_CODE.NETWORK_ERROR,
    )

    // .part must remain on disk after failure (not deleted immediately)
    const part16 = join(dir, 'dsh-session-workbench-1.16.0.tgz.part')
    assert.equal(existsSync(part16), true)

    // 2. Second attempt for the SAME version sends Range header and resumes via 206
    let seenRange = null
    const resumed = await downloadReleaseAsset(rel16, dir, {
      fetchImpl: async (_url, init) => {
        seenRange = init.headers.Range || init.headers.range || null
        assert.equal(seenRange, `bytes=${splitAt}-`)
        return new Response(secondHalf, {
          status: 206,
          headers: {
            'content-length': String(secondHalf.length),
            'content-range': `bytes ${splitAt}-${gz16.length - 1}/${gz16.length}`,
          },
        })
      },
    })
    assert.equal(resumed.resumed, true)
    assert.equal(resumed.sha256, hex16)
    assert.equal(existsSync(part16), false)
    assert.equal(existsSync(resumed.filePath), true)

    // 3. Stale .part from another version is cleaned up BEFORE starting a new version download
    const stalePart = join(dir, 'dsh-session-workbench-1.15.9.tgz.part')
    await writeFile(stalePart, Buffer.from('stale-partial'))
    const gz17 = makeFakeGzipBuffer('workbench-1.17.0-fresh-payload')
    const rel17 = {
      version: '1.17.0',
      assetName: 'dsh-session-workbench-1.17.0.tgz',
      assetSize: gz17.length,
      downloadUrl: 'https://example.test/dsh-session-workbench-1.17.0.tgz',
      expectedSha256: sha256Hex(gz17),
    }
    let staleExistedDuringFetch = true
    const fresh = await downloadReleaseAsset(rel17, dir, {
      fetchImpl: async () => {
        staleExistedDuringFetch = existsSync(stalePart)
        return new Response(gz17, { status: 200, headers: { 'content-length': String(gz17.length) } })
      },
    })
    assert.equal(staleExistedDuringFetch, false)
    assert.equal(fresh.resumed, false)
    assert.equal(fresh.version, '1.17.0')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('proxy-fetch resolves env vars, NO_PROXY, and Windows WinINET system proxy', async () => {
  // 1. Env var precedence + NO_PROXY
  const p1 = await resolveProxyForUrl('https://api.github.com/repos/a/b', {
    env: { HTTPS_PROXY: 'http://127.0.0.1:5555', NO_PROXY: 'localhost,127.0.0.1,192.168.0.0/16' },
    readWinProxy: () => ({ enabled: false, server: '', override: '' }),
  })
  assert.equal(p1.href, 'http://127.0.0.1:5555/')

  const p2 = await resolveProxyForUrl('https://api.github.com/repos/a/b', {
    env: { DSWB_UPDATE_PROXY: '127.0.0.1:7890', HTTPS_PROXY: 'http://127.0.0.1:5555' },
    readWinProxy: () => ({ enabled: false, server: '', override: '' }),
  })
  assert.equal(p2.href, 'http://127.0.0.1:7890/')

  assert.equal(isHostBypassed(new URL('http://127.0.0.1:8080/a'), 'localhost,127.*'), true)
  assert.equal(isHostBypassed(new URL('http://192.168.3.23:8786/'), '192.168.0.0/16'), true)
  assert.equal(isHostBypassed(new URL('https://api.github.com/'), 'localhost,127.*,192.168.0.0/16'), false)

  // 2. Windows WinINET registry fallback when env vars are absent
  const reg = parseWindowsRegOutput([
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
    '    ProxyEnable    REG_DWORD    0x1',
    '    ProxyServer    REG_SZ    127.0.0.1:5555',
    '    ProxyOverride    REG_SZ    localhost;127.*;<local>',
  ].join('\r\n'))
  assert.equal(reg.enabled, true)
  assert.equal(reg.server, '127.0.0.1:5555')

  const pWin = await resolveProxyForUrl('https://api.github.com/repos/a/b', {
    env: {},
    readWinProxy: () => reg,
  })
  assert.equal(pWin.href, 'http://127.0.0.1:5555/')

  const pWinBypass = await resolveProxyForUrl('http://localhost:3000/', {
    env: {},
    readWinProxy: () => reg,
  })
  assert.equal(pWinBypass, null)

  const perProto = parseWindowsProxyServer('http=127.0.0.1:8080;https=127.0.0.1:8443', 'https:')
  assert.equal(perProto.href, 'http://127.0.0.1:8443/')
})

test('createProxyFetch routes HTTP requests through proxy and follows redirects', async () => {
  const seenProxyPaths = []
  let seenAuthOnFinal = null

  const proxyServer = http.createServer((req, res) => {
    seenProxyPaths.push(req.url)
    if (req.url === 'http://origin-a.test/latest') {
      res.writeHead(302, { Location: 'http://origin-b.test/download.json' })
      res.end()
      return
    }
    if (req.url === 'http://origin-b.test/download.json') {
      seenAuthOnFinal = req.headers.authorization || null
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, via: 'proxy' }))
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve))
  const { port } = proxyServer.address()

  try {
    const pFetch = createProxyFetch({
      env: { HTTP_PROXY: `http://127.0.0.1:${port}` },
      readWinProxy: () => ({ enabled: false, server: '', override: '' }),
    })
    const res = await pFetch('http://origin-a.test/latest', {
      headers: { Authorization: 'Bearer secret-token' },
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.deepEqual(body, { ok: true, via: 'proxy' })
    assert.deepEqual(seenProxyPaths, [
      'http://origin-a.test/latest',
      'http://origin-b.test/download.json',
    ])
    // Authorization must be stripped on cross-origin redirect
    assert.equal(seenAuthOnFinal, null)
  } finally {
    await new Promise((resolve) => proxyServer.close(resolve))
  }
})

test('createProxyFetch sends the HTTPS request over the established CONNECT tunnel', async (t) => {
  // Keep the tunnel readable while letting Node's real https.request choose its socket.
  t.mock.method(tls, 'connect', ({ socket }) => {
    assert.ok(socket, 'unexpected direct TLS connection')
    return socket
  })

  const origin = http.createServer((req, res) => res.end(req.url))
  const proxy = http.createServer()
  let tunnel
  let authority
  proxy.on('connect', (req, socket) => {
    authority = req.url
    tunnel = socket
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    origin.emit('connection', socket)
  })
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    tunnel?.destroy()
    proxy.close()
  })

  const pFetch = createProxyFetch({
    env: { HTTPS_PROXY: `http://127.0.0.1:${proxy.address().port}` },
    readWinProxy: () => ({ enabled: false }),
  })
  const res = await pFetch('https://updates.test/latest?channel=stable', { signal: AbortSignal.timeout(3000) })
  assert.equal(authority, 'updates.test:443')
  assert.equal(res.status, 200)
  assert.equal(await res.text(), '/latest?channel=stable')
})

for (const api of ['create', 'createSession']) {
  test(`updater submits diagnostics to the new session returned by sessionController.${api}`, async () => {
    const followedUp = []
    const fakeCtx = {
      get(name) {
        if (name === 'sessionController') {
          return {
            async [api]({ cwd }) {
              assert.equal(cwd, '/workspace/demo')
              return api === 'create' ? { sessionId: 'diag-sess-1' } : { id: 'diag-sess-1', cwd }
            },
            async resolveAgent(id) {
              return {
                agent: {
                  followup(msg) {
                    followedUp.push({ id, msg })
                  },
                },
              }
            },
          }
        }
        if (name === 'workspaceRegistry') {
          return { list: () => [{ path: '/workspace/demo' }] }
        }
        return null
      },
    }

    const handlers = createUpdaterHandlers(fakeCtx, {
      currentVersion: '1.16.1',
      fetchImpl: async () => {
        throw new Error('simulated proxy failure')
      },
    })

    // 1. Check fails and captures debugLog automatically
    const checkRes = mockRes()
    await handlers.onCheck(mockReq('POST'), checkRes)
    const checkJson = checkRes.json()
    assert.equal(checkJson.state, UPDATER_STATE.ERROR)
    assert.ok(typeof checkJson.debugLog === 'string' && checkJson.debugLog.includes('simulated proxy failure'))

    // 2. Direct DSH log analysis creates a session and dispatches the diagnostic prompt via agent.followup
    const analyzeRes = mockRes()
    await handlers.onAnalyze(mockReq('POST', {}), analyzeRes)
    const analyzeJson = analyzeRes.json()
    assert.equal(analyzeJson.ok, true)
    assert.equal(analyzeJson.dispatched, true)
    assert.equal(analyzeJson.sessionId, 'diag-sess-1')
    assert.equal(analyzeJson.mode, 'new-session')
    assert.equal(followedUp.length, 1)
    assert.equal(followedUp[0].id, 'diag-sess-1')
    assert.ok(followedUp[0].msg.content[0].text.includes('simulated proxy failure'))
  })
}

async function createHotUpdateFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'dswb-upd-hot-'))
  const profileDir = join(dir, 'profile')
  const packageDir = join(profileDir, 'node_modules', 'dsh-session-workbench')
  const packagePath = join(packageDir, 'package.json')
  await mkdir(packageDir, { recursive: true })
  await writeFile(join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-web',
    dependencies: { 'dsh-session-workbench': 'file:/old/dsh-session-workbench-1.15.0.tgz' },
    dsh: { profile: { bundles: ['dsh-session-workbench'] } },
  }))
  async function writeVersion(version) {
    await writeFile(packagePath, JSON.stringify({ name: 'dsh-session-workbench', version }))
  }
  await writeVersion('1.15.0')
  const archive = makeFakeGzipBuffer('workbench-1.16.0-hot-update')
  const fetchImpl = async (url) => {
    if (String(url).includes('/releases/latest')) {
      return new Response(JSON.stringify({
        tag_name: 'v1.16.0',
        assets: [{
          name: 'dsh-session-workbench-1.16.0.tgz',
          size: archive.length,
          browser_download_url: 'https://downloads.example.test/dsh-session-workbench-1.16.0.tgz',
          digest: `sha256:${sha256Hex(archive)}`,
        }],
      }), { status: 200 })
    }
    if (String(url).endsWith('dsh-session-workbench-1.16.0.tgz')) {
      return new Response(archive, { status: 200, headers: { 'content-length': String(archive.length) } })
    }
    throw new Error(`Unexpected fetch: ${url}`)
  }
  let installBundle
  const ctx = {
    get(name) {
      if (name === 'profileContext') return { name: 'web', dir: profileDir }
      if (name === 'pluginManager') return { installBundle: (...args) => installBundle(...args) }
      return undefined
    },
  }
  const options = { currentVersion: '1.15.0', updateDir: join(dir, 'updates'), fetchImpl }
  return {
    ctx, options, writeVersion,
    setInstallBundle(fn) { installBundle = fn },
    cleanup: () => rm(dir, { recursive: true, force: true }),
  }
}

test('hot update transfers installed state to the replacement controller', async () => {
  const fixture = await createHotUpdateFixture()
  let oldController
  let newController
  let calls = 0
  try {
    fixture.setInstallBundle(async (file, options) => {
      calls++
      assert.match(file, /dsh-session-workbench-1\.16\.0\.tgz$/)
      assert.deepEqual(options, { enabled: true, expected: { name: 'dsh-session-workbench', version: '1.16.0' } })
      await fixture.writeVersion('1.16.0')
      oldController.dispose()
      newController = createUpdaterController(fixture.ctx, { ...fixture.options, currentVersion: '1.16.0' })
      return { application: 'applied' }
    })
    oldController = createUpdaterController(fixture.ctx, fixture.options)
    assert.equal((await oldController.check()).state, UPDATER_STATE.AVAILABLE)
    const result = await oldController.startDownload({ autoInstall: true })
    assert.equal(calls, 1)
    for (const snapshot of [result, oldController.snapshot(), newController.snapshot()]) {
      assert.equal(snapshot.state, UPDATER_STATE.INSTALLED)
      assert.equal(snapshot.currentVersion, '1.16.0')
      assert.equal(snapshot.installedVersion, '1.16.0')
      assert.equal(snapshot.restartRequired, false)
      assert.equal(snapshot.hasUpdate, false)
    }
    const checked = await newController.check()
    assert.equal(checked.state, UPDATER_STATE.UP_TO_DATE)
    assert.equal(checked.restartRequired, false)
    assert.throws(() => newController.startDownload({ autoInstall: true }), /检查更新/)
  } finally {
    oldController?.dispose()
    newController?.dispose()
    await fixture.cleanup()
  }
})

test('a changed package on disk alone cannot establish a hot update', async () => {
  const fixture = await createHotUpdateFixture()
  let controller
  try {
    fixture.setInstallBundle(async () => {
      await fixture.writeVersion('1.16.0')
      return { application: 'applied' }
    })
    controller = createUpdaterController(fixture.ctx, fixture.options)
    await controller.check()
    const result = await controller.startDownload({ autoInstall: true })
    assert.ok(result.state !== UPDATER_STATE.INSTALLED || result.restartRequired === true)
  } finally {
    controller?.dispose()
    await fixture.cleanup()
  }
})

test('plugin manager restart-required result is reported honestly', async () => {
  const fixture = await createHotUpdateFixture()
  let controller
  try {
    fixture.setInstallBundle(async () => {
      await fixture.writeVersion('1.16.0')
      return { application: 'restart-required' }
    })
    controller = createUpdaterController(fixture.ctx, fixture.options)
    await controller.check()
    const result = await controller.startDownload({ autoInstall: true })
    assert.equal(result.state, UPDATER_STATE.INSTALLED)
    assert.equal(result.installedVersion, '1.16.0')
    assert.equal(result.restartRequired, true)
    assert.equal(result.currentVersion, '1.15.0')
  } finally {
    controller?.dispose()
    await fixture.cleanup()
  }
})

test('plugin manager failure does not report a successful hot update', async () => {
  const fixture = await createHotUpdateFixture()
  let controller
  let calls = 0
  try {
    fixture.setInstallBundle(async () => {
      calls++
      throw new Error('simulated bundle failure')
    })
    controller = createUpdaterController(fixture.ctx, fixture.options)
    await controller.check()
    const result = await controller.startDownload({ autoInstall: true })
    assert.equal(calls, 1)
    assert.equal(result.state, UPDATER_STATE.ERROR)
    assert.match(result.error.message, /simulated bundle failure/)
    assert.equal(result.currentVersion, '1.15.0')
    assert.equal(result.installedVersion, null)
  } finally {
    controller?.dispose()
    await fixture.cleanup()
  }
})

test('a tampered downloaded file is rejected before invoking the plugin manager', async () => {
  const fixture = await createHotUpdateFixture()
  let controller
  let calls = 0
  try {
    fixture.setInstallBundle(async () => {
      calls++
      return { application: 'applied' }
    })
    controller = createUpdaterController(fixture.ctx, fixture.options)
    await controller.check()
    const downloaded = await controller.startDownload()
    assert.equal(downloaded.state, UPDATER_STATE.DOWNLOADED)
    await writeFile(downloaded.downloaded.filePath, makeFakeGzipBuffer('tampered'))
    const result = await controller.startInstall()
    assert.equal(calls, 0)
    assert.equal(result.state, UPDATER_STATE.ERROR)
    assert.equal(result.installedVersion, null)
    assert.equal(result.currentVersion, '1.15.0')
  } finally {
    controller?.dispose()
    await fixture.cleanup()
  }
})
