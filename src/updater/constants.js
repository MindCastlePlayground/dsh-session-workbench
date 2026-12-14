/**
 * Constants and enums for the manual GitHub updater.
 */

export const UPDATER_API_BASE = '/dswb-updater'

export const UPDATER_ROUTES = Object.freeze({
  STATUS: `${UPDATER_API_BASE}/status`,
  CHECK: `${UPDATER_API_BASE}/check`,
  DOWNLOAD: `${UPDATER_API_BASE}/download`,
  INSTALL: `${UPDATER_API_BASE}/install`,
  CANCEL: `${UPDATER_API_BASE}/cancel`,
  DIAGNOSE: `${UPDATER_API_BASE}/diagnose`,
  ANALYZE: `${UPDATER_API_BASE}/analyze`,
})

export const UPDATER_STATE = Object.freeze({
  IDLE: 'idle',
  CHECKING: 'checking',
  AVAILABLE: 'available',
  UP_TO_DATE: 'up_to_date',
  DOWNLOADING: 'downloading',
  DOWNLOADED: 'downloaded',
  INSTALLING: 'installing',
  INSTALLED: 'installed',
  ERROR: 'error',
})

export const UPDATER_ERROR_CODE = Object.freeze({
  BUSY: 'UPDATER_BUSY',
  INVALID_STATE: 'UPDATER_INVALID_STATE',
  INVALID_RELEASE: 'UPDATER_INVALID_RELEASE',
  NO_ASSET: 'UPDATER_NO_ASSET',
  GITHUB_RATE_LIMIT: 'GITHUB_RATE_LIMIT',
  GITHUB_NOT_FOUND: 'GITHUB_NOT_FOUND',
  NETWORK_ERROR: 'NETWORK_ERROR',
  TIMEOUT: 'TIMEOUT',
  DOWNLOAD_TOO_LARGE: 'DOWNLOAD_TOO_LARGE',
  CHECKSUM_MISMATCH: 'CHECKSUM_MISMATCH',
  INVALID_TARBALL: 'INVALID_TARBALL',
  CANCELLED: 'CANCELLED',
  PROFILE_NOT_FOUND: 'PROFILE_NOT_FOUND',
  INSTALL_FAILED: 'INSTALL_FAILED',
  VERSION_MISMATCH: 'VERSION_MISMATCH',
})

export const INSTALL_SOURCE = Object.freeze({
  FILE: 'file',
  LINK: 'link',
  REGISTRY: 'registry',
  GIT: 'git',
  UNKNOWN: 'unknown',
})

export const GITHUB_DEFAULTS = Object.freeze({
  REPO: 'MindCastlePlayground/dsh-session-workbench',
  API_BASE: 'https://api.github.com',
  WEB_BASE: 'https://github.com',
  PACKAGE_NAME: 'dsh-session-workbench',
  ASSET_PREFIX: 'dsh-session-workbench-',
  ASSET_SUFFIX: '.tgz',
  USER_AGENT: 'dsh-session-workbench-updater',
})

export const UPDATER_LIMITS = Object.freeze({
  CHECK_TIMEOUT_MS: 15_000,
  DOWNLOAD_TIMEOUT_MS: 180_000,
  INSTALL_TIMEOUT_MS: 180_000,
  MAX_DOWNLOAD_BYTES: 64 * 1024 * 1024,
  MAX_LOG_BYTES: 24 * 1024,
  MAX_BODY_BYTES: 64 * 1024,
  GZIP_MAGIC_0: 0x1f,
  GZIP_MAGIC_1: 0x8b,
})

export const UPDATER_ENV = Object.freeze({
  REPO: 'DSWB_UPDATE_REPO',
  API_BASE: 'DSWB_GITHUB_API_BASE',
  PROXY: 'DSWB_UPDATE_PROXY',
  GITHUB_TOKEN: 'GITHUB_TOKEN',
  STATE_DIR: 'DSH_SESSIONS_MANAGER_STAR_DIR',
  UPDATE_DIR: 'DSWB_UPDATE_DIR',
  PROFILE_DIR: 'DSWB_PROFILE_DIR',
  DSH_HOME: 'DSH_HOME',
})
