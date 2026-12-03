/**
 * Compose the directory ancestor chain a session inherits from.
 *
 * The harness resolves project configuration for exactly one directory: the
 * nearest ancestor carrying a root marker. A tree whose every level is its own
 * repository therefore stops at the first marker, and a session in `a/b/c` never
 * sees `a/b`. dsh-pms generalises that rule to a chain.
 *
 * Two walking rules coexist, exactly as the four plugins it replaces behaved:
 *
 * - With a configured `boundary`, every directory between the boundary and the
 *   working directory contributes and markers inside the boundary are ignored —
 *   that is what lets nested repositories inherit from each other.
 * - Without a boundary, the walk stops at the nearest root marker (the upstream
 *   project root) or at the depth cap, and a marker that is never found degrades
 *   to the working directory alone.
 *
 * Every function is synchronous and takes an injected probe, so the walk is
 * unit-testable without a filesystem and the caller decides whether paths are
 * answered by `node:fs` or by the harness filesystem service.
 *
 * @module dsh-pms/chain
 */
import { readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { isSamePath, isStrictlyInside as isStrictlyInsidePath, resolveHomeDir } from './platform.js'

/** Directory entries that bound the marker walk, matching the harness project root. */
export const DEFAULT_ROOT_MARKERS = ['.git']
/** Maximum number of parent directories visited above the working directory. */
export const DEFAULT_MAX_DEPTH = 16

/**
 * Accept only a usable depth cap.
 * @param value - configured cap; the count of parent directories to visit.
 * @returns A non-negative integer, or the default when unusable.
 */
export function normalizeMaxDepth(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_MAX_DEPTH
  const floor = Math.floor(value)
  return floor < 0 ? 0 : floor
}

/**
 * Expand a configured boundary path.
 *
 * `~`, `~/…`, `$HOME` and `${HOME}` are the only substitutions, because the
 * boundary is written in a profile patch that may travel between machines. An
 * empty or unusable value yields `undefined`, which disables the boundary rather
 * than resolving to a surprise directory.
 *
 * @param value - configured boundary.
 * @param env - environment supplying `HOME`, `USERPROFILE` or `DSH_HOME`.
 * @returns An absolute path, or `undefined` when unconfigured.
 */
export function expandBoundary(value, env = process.env) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  const home = resolveHomeDir(env)
  if (trimmed === '~' || trimmed.startsWith(`~${sep}`) || trimmed.startsWith('~/')) {
    return resolve(join(home, trimmed.slice(1)))
  }
  const expanded = trimmed.replace(/\$\{HOME\}|\$HOME/g, () => home)
  return resolve(expanded)
}

/**
 * Whether `candidate` sits strictly below `boundary`.
 * @param candidate - absolute directory.
 * @param boundary - absolute boundary directory.
 * @param options - optional path flavour, platform or realpath overrides.
 * @returns True when the boundary is an ancestor and not the directory itself.
 */
export function isStrictlyInside(candidate, boundary, options = {}) {
  return isStrictlyInsidePath(candidate, boundary, options)
}

/**
 * Collect the chain between a boundary and the working directory.
 *
 * The boundary directory itself is excluded unless asked for, so a boundary that
 * doubles as the harness home does not turn user-level directories into project
 * levels.
 *
 * @param start - absolute working directory, strictly inside the boundary.
 * @param boundary - absolute boundary directory.
 * @param maxDepth - parent directories visited above `start`.
 * @param includeBoundary - whether the boundary directory is a chain member.
 * @param options - path comparison overrides.
 * @returns Directories ordered boundary-side first, working directory last.
 */
function withinBoundary(start, boundary, maxDepth, includeBoundary, options = {}) {
  const visited = []
  let current = start
  let depth = 0
  for (;;) {
    const atBoundary = isSamePath(current, boundary, options)
    if (!atBoundary || includeBoundary) visited.push(current)
    if (atBoundary) break
    const parent = dirname(current)
    if (isSamePath(parent, current, options) || depth >= maxDepth) break
    current = parent
    depth += 1
  }
  return visited.reverse()
}

/**
 * Resolve the upstream project root of a directory: the nearest ancestor (the
 * directory itself included) carrying any root marker.
 *
 * @param start - absolute directory.
 * @param options - markers, depth cap and probe.
 * @returns The project root, or `undefined` when no marker is reachable.
 */
export function projectRootOf(start, options = {}) {
  const probe = options.probe
  const rootMarkers = options.rootMarkers ?? DEFAULT_ROOT_MARKERS
  const maxDepth = normalizeMaxDepth(options.maxDepth)
  let current = resolve(start)
  for (let depth = 0; ; depth++) {
    for (const marker of rootMarkers) {
      if (probe.exists(join(current, marker))) return current
    }
    const parent = dirname(current)
    if (isSamePath(parent, current, options) || depth >= maxDepth) return undefined
    current = parent
  }
}

/**
 * Walk upward from the working directory and return the directories that
 * contribute configuration.
 *
 * A boundary that does not contain the working directory never widens
 * discovery: the marker rule applies instead.
 *
 * @param cwd - absolute session working directory.
 * @param options - boundary, markers, depth cap, and probe.
 * @returns Directories ordered boundary-side first, working directory last.
 * @throws TypeError when `cwd` is not a usable path.
 */
export function projectChain(cwd, options = {}) {
  if (typeof cwd !== 'string' || cwd.length === 0) {
    throw new TypeError('projectChain requires a session working directory')
  }
  const probe = options.probe
  const rootMarkers = options.rootMarkers ?? DEFAULT_ROOT_MARKERS
  const maxDepth = normalizeMaxDepth(options.maxDepth)
  const start = resolve(cwd)
  const boundary = expandBoundary(options.boundary, options.env ?? process.env)
  if (boundary !== undefined && isStrictlyInside(start, boundary, options)) {
    return withinBoundary(start, boundary, maxDepth, options.includeBoundary === true, options)
  }
  const visited = []
  let current = start
  let depth = 0
  for (;;) {
    visited.push(current)
    for (const marker of rootMarkers) {
      if (probe.exists(join(current, marker))) return visited.reverse()
    }
    const parent = dirname(current)
    if (isSamePath(parent, current, options) || depth >= maxDepth) break
    current = parent
    depth += 1
  }
  return rootMarkers.length > 0 ? [visited[0]] : visited.reverse()
}

/**
 * The directories above the upstream project root that the shipped provider
 * does not cover, up to the boundary.
 *
 * The shipped instruction provider loads the user-global file plus the chain
 * from the nearest root marker down to the working directory. dsh-pms owns the
 * complementary segment, so the two sets never overlap and no file is injected
 * twice.
 *
 * @param cwd - absolute session working directory.
 * @param options - boundary, markers, depth cap and probe.
 * @returns Directories ordered broadest first, all strictly between the
 *   boundary and the shipped project root.
 */
export function uncoveredDirectories(cwd, options = {}) {
  const boundary = expandBoundary(options.boundary, options.env ?? process.env)
  if (boundary === undefined) return []
  const start = resolve(cwd)
  if (!isStrictlyInside(start, boundary, options)) return []
  const maxDepth = normalizeMaxDepth(options.maxDepth)
  const root = projectRootOf(start, options)
  if (root === undefined) return []
  const directories = []
  let current = dirname(root)
  for (let depth = 0; depth < maxDepth; depth++) {
    if (isSamePath(current, boundary, options) || !isStrictlyInside(current, boundary, options)) break
    directories.push(current)
    const parent = dirname(current)
    if (isSamePath(parent, current, options)) break
    current = parent
  }
  return directories.reverse()
}

/**
 * Build the Host-filesystem probe.
 *
 * `stat` describes candidate files, so it rejects directories. `exists` answers
 * questions such as whether a root marker is present and therefore must not
 * filter on file type.
 *
 * @returns An `{ exists, stat, readText }` probe.
 */
export function nodeProbe() {
  return {
    exists(path) {
      try {
        statSync(path)
        return true
      } catch {
        return false
      }
    },
    stat(path) {
      try {
        const info = statSync(path)
        if (!info.isFile()) return undefined
        return { size: info.size, mtimeMs: info.mtimeMs }
      } catch {
        return undefined
      }
    },
    readText(path) {
      return readFileSync(path, 'utf8')
    }
  }
}
