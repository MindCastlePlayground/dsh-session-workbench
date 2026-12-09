/**
 * Minimal, dependency-free SemVer parser and comparator.
 * Handles leading "v", prerelease identifiers, and ignores "+build" metadata.
 */

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

export function parseSemver(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  const match = SEMVER_RE.exec(trimmed)
  if (!match) return null
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null
  }
  const prerelease = match[4]
    ? match[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : []
  return { major, minor, patch, prerelease, normalized: `${major}.${minor}.${patch}${match[4] ? `-${match[4]}` : ''}` }
}

export function normalizeVersion(raw) {
  const parsed = parseSemver(raw)
  return parsed ? parsed.normalized : null
}

export function compareSemver(aRaw, bRaw) {
  const a = parseSemver(aRaw)
  const b = parseSemver(bRaw)
  if (!a || !b) return null
  if (a.major !== b.major) return a.major > b.major ? 1 : -1
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1

  const aPre = a.prerelease
  const bPre = b.prerelease
  if (aPre.length === 0 && bPre.length === 0) return 0
  if (aPre.length === 0) return 1
  if (bPre.length === 0) return -1

  const len = Math.max(aPre.length, bPre.length)
  for (let i = 0; i < len; i++) {
    if (i >= aPre.length) return -1
    if (i >= bPre.length) return 1
    const ai = aPre[i]
    const bi = bPre[i]
    if (ai === bi) continue
    const aNum = typeof ai === 'number'
    const bNum = typeof bi === 'number'
    if (aNum && bNum) return ai > bi ? 1 : -1
    if (aNum) return -1
    if (bNum) return 1
    return ai > bi ? 1 : -1
  }
  return 0
}

export function isNewerVersion(candidate, current) {
  const cmp = compareSemver(candidate, current)
  return cmp !== null && cmp > 0
}
