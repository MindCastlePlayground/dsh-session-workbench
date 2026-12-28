/**
 * DSH profile discovery and .tgz package installation.
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GITHUB_DEFAULTS, INSTALL_SOURCE, UPDATER_ENV, UPDATER_ERROR_CODE, UPDATER_LIMITS } from './constants.js'
import { hashFileSha256, UpdaterError } from './github.js'
import { normalizeVersion } from './semver.js'

export function classifyInstallSource(spec) {
  if (typeof spec !== 'string' || !spec.trim()) return INSTALL_SOURCE.UNKNOWN
  const trimmed = spec.trim()
  if (trimmed.startsWith('link:')) return INSTALL_SOURCE.LINK
  if (trimmed.startsWith('file:')) return INSTALL_SOURCE.FILE
  if (/^(git\+|https?:\/\/|github:|ssh:\/\/)/i.test(trimmed)) return INSTALL_SOURCE.GIT
  return INSTALL_SOURCE.REGISTRY
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    return null
  }
}

export function findProfileDirFromPath(startPath) {
  if (typeof startPath !== 'string' || !startPath) return null
  let current = resolve(startPath)
  for (let depth = 0; depth < 10; depth++) {
    const pkgPath = join(current, 'package.json')
    if (existsSync(pkgPath)) {
      const pkg = readJsonSafe(pkgPath)
      if (pkg && pkg.dsh && pkg.dsh.profile && typeof pkg.dsh.profile === 'object') {
        return current
      }
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return null
}

export function detectProfileEnvironment(ctx, options = {}) {
  const profileCtx = options.profileContext || (ctx && (typeof ctx.get === 'function' ? ctx.get('profileContext') : ctx.profileContext)) || null
  let profileDir = null
  let profileName = null
  let packageManager = null

  if (profileCtx && typeof profileCtx.dir === 'string' && profileCtx.dir) {
    profileDir = profileCtx.dir
    profileName = typeof profileCtx.name === 'string' && profileCtx.name ? profileCtx.name : basename(profileCtx.dir)
    if (profileCtx.packageManager && typeof profileCtx.packageManager.command === 'string') {
      packageManager = {
        command: profileCtx.packageManager.command,
        args: Array.isArray(profileCtx.packageManager.args) ? [...profileCtx.packageManager.args] : [],
        env: profileCtx.packageManager.env && typeof profileCtx.packageManager.env === 'object' ? { ...profileCtx.packageManager.env } : {},
      }
    }
  }

  if (!profileDir && typeof options.profileDir === 'string' && options.profileDir) {
    profileDir = resolve(options.profileDir)
    profileName = basename(profileDir)
  }

  if (!profileDir && process.env[UPDATER_ENV.PROFILE_DIR]) {
    profileDir = resolve(process.env[UPDATER_ENV.PROFILE_DIR])
    profileName = basename(profileDir)
  }

  if (!profileDir) {
    let selfDir = null
    try {
      selfDir = dirname(fileURLToPath(import.meta.url))
    } catch {
      selfDir = null
    }
    const detected = findProfileDirFromPath(selfDir) || findProfileDirFromPath(process.cwd())
    if (detected) {
      profileDir = detected
      profileName = basename(detected)
    }
  }

  let installSource = INSTALL_SOURCE.UNKNOWN
  let installSpec = null
  if (profileDir) {
    const manifest = readJsonSafe(join(profileDir, 'package.json'))
    const deps = manifest && manifest.dependencies && typeof manifest.dependencies === 'object' ? manifest.dependencies : null
    if (deps && typeof deps[GITHUB_DEFAULTS.PACKAGE_NAME] === 'string') {
      installSpec = deps[GITHUB_DEFAULTS.PACKAGE_NAME]
      installSource = classifyInstallSource(installSpec)
    }
  }

  const canInstall = Boolean(profileDir && existsSync(join(profileDir, 'package.json')))
  const installBlockedReason = canInstall
    ? null
    : '未检测到当前 DSH Profile 目录，下载后请手动执行 dsh plugin add 安装'

  return {
    profileDir,
    profileName,
    pluginManager: profileCtx?.dir && ctx?.get?.('pluginManager'),
    packageManager,
    installSource,
    installSpec,
    canInstall,
    installBlockedReason,
  }
}

export function resolveInstallCommand(profileEnv, tgzPath, options = {}) {
  const platform = options.platform || process.platform
  const envBase = options.env || process.env
  const normalizedTgz = resolve(tgzPath)

  if (profileEnv.packageManager && profileEnv.packageManager.command) {
    return {
      command: profileEnv.packageManager.command,
      args: [...(profileEnv.packageManager.args || []), 'add', normalizedTgz],
      env: { ...envBase, ...(profileEnv.packageManager.env || {}) },
      cwd: profileEnv.profileDir,
      label: 'profile packageManager',
    }
  }

  // On Windows, if DSH Desktop's bundled CLI exists and profileName is known, it works even without global pnpm.
  if (platform === 'win32' && !options.preferPnpm) {
    const localAppData = envBase.LOCALAPPDATA
    if (localAppData && profileEnv.profileName) {
      const dshApp = join(localAppData, 'Programs', 'DeepSeek Harness')
      const exePath = join(dshApp, 'DeepSeek Harness.exe')
      const cliPath = join(dshApp, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js')
      if (existsSync(exePath) && existsSync(cliPath)) {
        return {
          command: exePath,
          args: ['--expose-internals', cliPath, 'plugin', '--profile', profileEnv.profileName, 'add', normalizedTgz],
          env: { ...envBase, ELECTRON_RUN_AS_NODE: '1' },
          cwd: profileEnv.profileDir,
          label: 'DSH Desktop CLI',
        }
      }
    }
  }

  const pnpmBin = platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
  return {
    command: options.pnpmCommand || pnpmBin,
    args: ['add', normalizedTgz],
    env: { ...envBase },
    cwd: profileEnv.profileDir,
    label: 'pnpm',
  }
}

function appendBounded(buf, chunk, maxBytes) {
  const next = Buffer.concat([buf, chunk])
  if (next.length <= maxBytes) return next
  return next.subarray(next.length - maxBytes)
}

export function runCommandCapture(command, args, options = {}) {
  const timeoutMs = options.timeoutMs || UPDATER_LIMITS.INSTALL_TIMEOUT_MS
  const maxLogBytes = options.maxLogBytes || UPDATER_LIMITS.MAX_LOG_BYTES
  const spawnImpl = options.spawnImpl || spawn

  return new Promise((resolvePromise, rejectPromise) => {
    let output = Buffer.alloc(0)
    let settled = false
    let timedOut = false

    const child = spawnImpl(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })

    const timer = setTimeout(() => {
      timedOut = true
      try { child.kill() } catch { /* ignore */ }
    }, timeoutMs)

    const finish = (err, result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) rejectPromise(err)
      else resolvePromise(result)
    }

    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        output = appendBounded(output, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk), maxLogBytes)
      })
    }
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        output = appendBounded(output, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk), maxLogBytes)
      })
    }

    child.on('error', (err) => {
      finish(err)
    })

    child.on('close', (exitCode) => {
      finish(null, {
        exitCode: typeof exitCode === 'number' ? exitCode : 1,
        timedOut,
        output: output.toString('utf8').trim(),
      })
    })
  })
}

export function readInstalledVersionInProfile(profileDir) {
  const pkgPath = join(profileDir, 'node_modules', GITHUB_DEFAULTS.PACKAGE_NAME, 'package.json')
  const pkg = readJsonSafe(pkgPath)
  return pkg?.name === GITHUB_DEFAULTS.PACKAGE_NAME && typeof pkg.version === 'string' ? normalizeVersion(pkg.version) : null
}

export async function installDownloadedTarball(tgzPath, expectedVersion, profileEnv, options = {}) {
  if (!profileEnv || !profileEnv.canInstall || !profileEnv.profileDir) {
    throw new UpdaterError(
      UPDATER_ERROR_CODE.PROFILE_NOT_FOUND,
      (profileEnv && profileEnv.installBlockedReason) || '未找到可安装的 DSH Profile 目录',
    )
  }
  if (!tgzPath || !existsSync(tgzPath)) {
    throw new UpdaterError(UPDATER_ERROR_CODE.NO_ASSET, '安装包文件不存在，请重新下载')
  }

  if (options.sha256 && await hashFileSha256(tgzPath) !== options.sha256) {
    throw new UpdaterError(UPDATER_ERROR_CODE.INSTALL_FAILED, '安装包在下载后已改变，请重新下载')
  }
  const manager = profileEnv.pluginManager
  if (typeof manager?.installBundle === 'function') {
    const name = GITHUB_DEFAULTS.PACKAGE_NAME
    const version = normalizeVersion(expectedVersion)
    if (!version || basename(tgzPath) !== name + '-' + version + '.tgz' ||
        readInstalledVersionInProfile(profileEnv.profileDir) !== options.currentVersion) {
      throw new UpdaterError(UPDATER_ERROR_CODE.VERSION_MISMATCH, '安装包或当前配置中的工作台版本不匹配，请重新检查更新')
    }
    let result
    try {
      result = await manager.installBundle(tgzPath, { enabled: true, expected: { name, version } })
    } catch (error) {
      throw new UpdaterError(UPDATER_ERROR_CODE.INSTALL_FAILED, error.message || 'DSH 未能安装工作台')
    }
    if (!['applied', 'restart-required'].includes(result?.application)) {
      throw new UpdaterError(UPDATER_ERROR_CODE.INSTALL_FAILED, 'DSH 未确认安装结果')
    }
    if (readInstalledVersionInProfile(profileEnv.profileDir) !== version) {
      throw new UpdaterError(UPDATER_ERROR_CODE.VERSION_MISMATCH, '已安装的工作台版本与目标版本不一致')
    }
    return { installedVersion: version, restartRequired: result.application === 'restart-required' }
  }

  const cmdSpec = resolveInstallCommand(profileEnv, tgzPath, options)
  const runner = options.runCommand || runCommandCapture
  let runResult
  try {
    runResult = await runner(cmdSpec.command, cmdSpec.args, {
      cwd: cmdSpec.cwd,
      env: cmdSpec.env,
      timeoutMs: options.timeoutMs || UPDATER_LIMITS.INSTALL_TIMEOUT_MS,
      maxLogBytes: options.maxLogBytes || UPDATER_LIMITS.MAX_LOG_BYTES,
    })
  } catch (error) {
    throw new UpdaterError(
      UPDATER_ERROR_CODE.INSTALL_FAILED,
      `无法启动安装命令 (${cmdSpec.label})：${String((error && error.message) || error)}`,
      { command: cmdSpec.command },
    )
  }

  if (runResult.timedOut) {
    throw new UpdaterError(
      UPDATER_ERROR_CODE.TIMEOUT,
      `安装超时，请稍后重试或手动执行 dsh plugin add`,
      { output: runResult.output },
    )
  }
  if (runResult.exitCode !== 0) {
    throw new UpdaterError(
      UPDATER_ERROR_CODE.INSTALL_FAILED,
      `安装命令退出码 ${runResult.exitCode}，请查看日志或手动安装`,
      { exitCode: runResult.exitCode, output: runResult.output },
    )
  }

  const installedVersion = options.skipVersionVerify
    ? normalizeVersion(expectedVersion)
    : readInstalledVersionInProfile(profileEnv.profileDir)
  const normalizedExpected = normalizeVersion(expectedVersion)

  if (!options.skipVersionVerify && normalizedExpected && installedVersion && installedVersion !== normalizedExpected) {
    throw new UpdaterError(
      UPDATER_ERROR_CODE.VERSION_MISMATCH,
      `安装完成但实际版本 (${installedVersion}) 与目标版本 (${normalizedExpected}) 不一致`,
      { installedVersion, expectedVersion: normalizedExpected, output: runResult.output },
    )
  }

  return {
    installedVersion: installedVersion || normalizedExpected,
    profileName: profileEnv.profileName,
    profileDir: profileEnv.profileDir,
    restartRequired: true,
    output: runResult.output || '',
  }
}
