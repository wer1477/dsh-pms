/**
 * Cross-platform path, home-directory and cache-name primitives.
 *
 * Every path comparison in dsh-pms goes through this module instead of raw
 * `startsWith`. String prefixes fail on Windows drive-letter case, on macOS
 * `/tmp` → `/private/tmp`, and on any symlinked workspace, and they also make
 * the `'/'` separator a hidden POSIX assumption.
 *
 * The comparison helpers accept an optional `options` bag so tests can simulate
 * Windows on POSIX:
 *
 * - `path`: a `node:path` flavour, such as `path.win32` (default: the host one).
 * - `platform`: `'win32'` forces case-insensitive comparison (default: derived
 *   from the flavour or `process.platform`).
 * - `realpath`: a canonicalizer, or `false` to disable it (default:
 *   `realpathSync.native`).
 *
 * @module dsh-pms/platform
 */
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

/** Windows device names that may not be used as a file stem. */
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i
/** Characters Windows rejects in a file name, plus NUL and path separators. */
const UNSAFE_CACHE_CHARACTERS = /[\u0000-\u001f<>:"/\\|?*]/g
/** Longest cache stem kept; leaves room for the `.json` suffix on every filesystem. */
const CACHE_NAME_LIMIT = 120

/**
 * Resolve the user's home directory.
 *
 * `HOME` is checked first for POSIX shells, `USERPROFILE` for native Windows
 * processes that did not inherit a POSIX environment, and `os.homedir()` as the
 * last resort. Empty and whitespace-only values count as unset.
 *
 * @param env - environment mapping, normally `process.env`.
 * @returns The configured home directory, or `os.homedir()`.
 */
export function resolveHomeDir(env = process.env) {
  for (const key of ['HOME', 'USERPROFILE']) {
    const value = env?.[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return homedir()
}

/**
 * Resolve the DeepSeek Harness home.
 *
 * A relative `DSH_HOME` is resolved against the current directory rather than
 * returned as-is: `$DSH_HOME/pms.yml` must never become the relative `.dsh`
 * path that the old `join(env.HOME ?? '', '.dsh')` produced on Windows.
 *
 * @param env - environment mapping, normally `process.env`.
 * @returns An absolute harness home.
 */
export function resolveDshHome(env = process.env) {
  const configured = env?.DSH_HOME
  if (typeof configured === 'string' && configured.trim().length > 0) return path.resolve(configured.trim())
  return path.resolve(path.join(resolveHomeDir(env), '.dsh'))
}

/**
 * Normalize one path for comparison.
 * @param value - candidate path.
 * @param settings - resolved comparison settings.
 * @returns An absolute path, or `undefined` when the input is unusable.
 */
function canonicalPath(value, settings) {
  if (typeof value !== 'string' || value.trim().length === 0) return undefined
  const resolved = settings.path.resolve(value)
  if (settings.realpath === undefined) return resolved
  try {
    const real = settings.realpath(resolved)
    return typeof real === 'string' && real.length > 0 ? settings.path.normalize(real) : resolved
  } catch {
    /* A missing candidate (ENOENT), a broken link or an inaccessible parent
       still has a meaningful lexical identity, so fall back to path.resolve. */
    return resolved
  }
}

/**
 * Canonicalize one path for identity work.
 *
 * The parent-chain walk, marker lookup, boundary containment and layer matching
 * must all use the same spelling of a directory: a symlink or junction can make
 * a display path outside a boundary resolve to a directory inside it, and
 * walking the display path would then collect the outside parents. `realpath`
 * is the identity; a missing path, a broken link or an unreadable parent still
 * has a usable lexical identity, so the value falls back to `path.resolve`.
 *
 * @param value - candidate path.
 * @param options - path flavour, platform or realpath overrides; `realpath: false`
 *   skips canonicalization.
 * @returns An absolute path, or `undefined` when the input is unusable.
 */
export function canonicalizePath(value, options = {}) {
  const settings = options.path === undefined && isWindowsStyle(value)
    ? comparisonSettings({ ...options, path: path.win32, platform: options.platform ?? 'win32' })
    : comparisonSettings(options)
  return canonicalPath(value, settings)
}

/**
 * Resolve the comparison options.
 * @param options - caller overrides.
 * @returns Path flavour, case-sensitivity flag and canonicalizer.
 */
function comparisonSettings(options = {}) {
  const pathApi = options.path ?? path
  const platform = options.platform ?? (pathApi.sep === '\\' ? 'win32' : process.platform)
  const caseInsensitive = options.caseInsensitive ?? platform === 'win32'
  const realpath = options.realpath === undefined ? realpathSync.native : options.realpath
  return {
    path: pathApi,
    caseInsensitive,
    realpath: realpath === false ? undefined : realpath
  }
}

/**
 * Whether a path carries a Windows drive or UNC prefix.
 * @param value - candidate path.
 * @returns True for `C:\…`, `C:/…` or `\\server\share`.
 */
function isWindowsStyle(value) {
  return typeof value === 'string' && (/^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]/.test(value) || /^\/\/[^/]/.test(value))
}

/**
 * Resolve comparison options, inferring a Windows flavour for Windows paths.
 *
 * The host `path` flavour is used for real work. Inferring win32 for an explicit
 * drive-letter path keeps the helpers usable in cross-platform tests and in
 * tooling that inspects a foreign workspace.
 *
 * @param left - first path.
 * @param right - second path.
 * @param options - caller overrides.
 * @returns Resolved comparison settings.
 */
function settingsForPair(left, right, options = {}) {
  if (options.path === undefined && (isWindowsStyle(left) || isWindowsStyle(right))) {
    return comparisonSettings({ ...options, path: path.win32, platform: options.platform ?? 'win32' })
  }
  return comparisonSettings(options)
}

/**
 * Canonicalize and fold one path for comparison.
 * @param value - candidate path.
 * @param settings - resolved comparison settings.
 * @returns A comparable absolute path, or `undefined`.
 */
function comparablePath(value, settings) {
  const canonical = canonicalPath(value, settings)
  if (canonical === undefined) return undefined
  return settings.caseInsensitive ? canonical.toLowerCase() : canonical
}

/**
 * Whether two paths identify the same location.
 *
 * @param left - first path.
 * @param right - second path.
 * @param options - path flavour, platform or realpath overrides.
 * @returns True when `path.relative(left, right)` is empty.
 */
export function isSamePath(left, right, options = {}) {
  const settings = settingsForPair(left, right, options)
  const a = comparablePath(left, settings)
  const b = comparablePath(right, settings)
  if (a === undefined || b === undefined) return false
  return settings.path.relative(a, b) === ''
}

/**
 * Whether `candidate` sits strictly below `boundary`.
 *
 * @param candidate - candidate path.
 * @param boundary - ancestor path.
 * @param options - path flavour, platform or realpath overrides.
 * @returns True when the boundary is an ancestor and not the path itself.
 */
export function isStrictlyInside(candidate, boundary, options = {}) {
  const settings = settingsForPair(candidate, boundary, options)
  const child = comparablePath(candidate, settings)
  const parent = comparablePath(boundary, settings)
  if (child === undefined || parent === undefined) return false
  const relative = settings.path.relative(parent, child)
  if (relative.length === 0) return false
  if (relative === '..' || relative.startsWith(`..${settings.path.sep}`)) return false
  return !settings.path.isAbsolute(relative)
}

/**
 * Whether `candidate` is `boundary` itself or sits below it.
 *
 * @param candidate - candidate path.
 * @param boundary - ancestor path.
 * @param options - path flavour, platform or realpath overrides.
 * @returns True for the same path or a descendant.
 */
export function isSameOrChild(candidate, boundary, options = {}) {
  return isSamePath(candidate, boundary, options) || isStrictlyInside(candidate, boundary, options)
}

/**
 * Make a server name safe as a cache-file stem on every platform.
 *
 * Windows rejects `<>:"/\|?*` and control characters, strips trailing dots and
 * spaces, and reserves `CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9` and
 * `LPT1`–`LPT9` even when they carry an extension. The reserved stem is
 * prefixed with `_` rather than replaced, so two servers cannot collide by
 * accident.
 *
 * @param name - server or skill name.
 * @returns A non-empty, portable file stem.
 */
export function sanitizeCacheName(name) {
  let value = String(name ?? '')
    .replace(UNSAFE_CACHE_CHARACTERS, '_')
    .replace(/[. ]+$/u, '')
  if (value.length === 0) value = '_'
  const stem = value.split('.')[0]
  if (WINDOWS_RESERVED.test(stem)) value = `_${value}`
  if (value.length > CACHE_NAME_LIMIT) value = value.slice(0, CACHE_NAME_LIMIT).replace(/[. ]+$/u, '')
  if (value.length === 0) value = '_'
  return value
}
