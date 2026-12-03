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
 * Every comparison and every step of the walk uses a canonical path
 * (`realpath`), because a symlink or junction can make a display path outside a
 * boundary refer to a directory inside it. Walking the display path would add
 * the link's outside parents to the chain and leak their instructions, MCP
 * servers and skills. Each level therefore carries the canonical `id` used for
 * identity and a `displayPath` kept for the settings panel.
 *
 * Every function is synchronous and takes an injected probe, so the walk is
 * unit-testable without a filesystem and the caller decides whether paths are
 * answered by `node:fs` or by the harness filesystem service.
 *
 * @module dsh-pms/chain
 */
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import {
  canonicalizePath,
  isSameOrChild as isSameOrChildPath,
  isSamePath,
  isStrictlyInside as isStrictlyInsidePath,
  resolveHomeDir
} from './platform.js'

/** Directory entries that bound the marker walk, matching the harness project root. */
export const DEFAULT_ROOT_MARKERS = ['.git']
/** Maximum number of parent directories visited above the working directory. */
export const DEFAULT_MAX_DEPTH = 16

/**
 * Accept only a usable depth cap.
 * @param value - configured cap; the count of parent directories to visit.
 * @param fallback - value used when the configured one is unusable.
 * @returns A non-negative integer, `Infinity`, or the fallback.
 */
export function normalizeMaxDepth(value, fallback = DEFAULT_MAX_DEPTH) {
  if (value === Infinity) return Infinity
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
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
 * Comparison options for paths that are already canonical.
 * @param options - caller overrides.
 * @returns Options that skip a second realpath syscall.
 */
function canonicalComparison(options = {}) {
  return { path: options.path, platform: options.platform, realpath: false }
}

/**
 * Compare two canonical paths without resolving them again.
 * @param left - first canonical path.
 * @param right - second canonical path.
 * @param options - caller overrides.
 * @returns True when they identify the same directory.
 */
function sameCanonical(left, right, options = {}) {
  return isSamePath(left, right, canonicalComparison(options))
}

/**
 * Whether a canonical candidate is strictly below a canonical ancestor.
 * @param candidate - canonical path.
 * @param boundary - canonical ancestor.
 * @param options - caller overrides.
 * @returns True for a strict descendant.
 */
function insideCanonical(candidate, boundary, options = {}) {
  return isStrictlyInsidePath(candidate, boundary, canonicalComparison(options))
}

/**
 * Whether a canonical candidate is an ancestor's same path or a descendant.
 * @param candidate - canonical path.
 * @param boundary - canonical ancestor.
 * @param options - caller overrides.
 * @returns True for the same directory or a descendant.
 */
function sameOrChildCanonical(candidate, boundary, options = {}) {
  return isSameOrChildPath(candidate, boundary, canonicalComparison(options))
}

/**
 * Build a memoizing canonicalizer for one walk.
 *
 * The canonicalizer prefers a probe-provided `realpath` (the harness filesystem
 * can answer where `node:fs` cannot), then the caller's override, then
 * `realpathSync.native` through {@link canonicalizePath}. A missing path or a
 * broken link falls back to its lexical absolute path, so fake probes used in
 * unit tests keep their existing expectations.
 *
 * @param options - path flavour, realpath override and probe.
 * @returns `(value) => canonical absolute path`.
 */
function createCanonicalizer(options = {}) {
  const cache = new Map()
  const realpath = options.realpath !== undefined
    ? options.realpath
    : options.probe?.realpath
  return (value) => {
    if (typeof value !== 'string' || value.trim().length === 0) return undefined
    const lexical = resolve(value)
    if (cache.has(lexical)) return cache.get(lexical)
    const canonical = canonicalizePath(lexical, {
      path: options.path,
      platform: options.platform,
      ...(realpath === undefined ? {} : { realpath })
    })
    const result = canonical ?? lexical
    cache.set(lexical, result)
    return result
  }
}

/**
 * Collect the chain between a boundary and the working directory.
 *
 * The boundary directory itself is excluded unless asked for, so a boundary that
 * doubles as the harness home does not turn user-level directories into project
 * levels. When the boundary is the working directory and `includeBoundary` is
 * false the directory itself is still the only level: a session must never lose
 * its own configuration just because its boundary is the same path.
 *
 * @param start - canonical working directory, strictly inside the boundary.
 * @param boundary - canonical boundary directory.
 * @param maxDepth - parent directories visited above `start`.
 * @param includeBoundary - whether the boundary directory is a chain member.
 * @param options - path comparison overrides.
 * @returns Canonical directories ordered boundary-side first, working directory last.
 */
function withinBoundary(start, boundary, maxDepth, includeBoundary, options = {}) {
  const visited = []
  let current = start
  let depth = 0
  for (;;) {
    const atBoundary = sameCanonical(current, boundary, options)
    if (!atBoundary || includeBoundary) visited.push(current)
    if (atBoundary) break
    const parent = dirname(current)
    if (sameCanonical(parent, current, options) || depth >= maxDepth) break
    current = parent
    depth += 1
  }
  return visited.reverse()
}

/**
 * Walk upward from a canonical directory until a root marker or the depth cap.
 * @param start - canonical working directory.
 * @param rootMarkers - names that identify a project root.
 * @param maxDepth - parent directories visited above `start`.
 * @param probe - filesystem probe.
 * @param options - path comparison overrides.
 * @returns Canonical directories ordered boundary-side first, working directory last.
 */
function markerWalk(start, rootMarkers, maxDepth, probe, options = {}) {
  const visited = []
  let current = start
  let depth = 0
  for (;;) {
    visited.push(current)
    for (const marker of rootMarkers) {
      if (probe.exists(join(current, marker))) return visited.reverse()
    }
    const parent = dirname(current)
    if (sameCanonical(parent, current, options) || depth >= maxDepth) break
    current = parent
    depth += 1
  }
  /* A missing marker degrades to the working directory alone, exactly like the
     harness project root. Keeping the visited list when no marker is configured
     preserves the documented depth-bounded mode. */
  return rootMarkers.length > 0 ? [visited[0]] : visited.reverse()
}

/**
 * Map canonical identities back to the display paths the user sees.
 *
 * Walking the display working directory upward and canonicalizing each ancestor
 * yields the best available display spelling for every canonical level. A
 * canonical directory reached only through the walk (for example because the
 * cwd is a link into it) falls back to its canonical path.
 *
 * @param startDisplay - resolved display working directory.
 * @param canonical - memoizing canonicalizer.
 * @param options - path comparison overrides.
 * @returns A `Map` from canonical path to display path.
 */
function displayPathMap(startDisplay, canonical, options = {}) {
  const display = new Map()
  let current = startDisplay
  for (;;) {
    const id = canonical(current)
    if (id !== undefined && !display.has(id)) display.set(id, current)
    const parent = dirname(current)
    if (sameCanonical(parent, current, options)) break
    current = parent
  }
  return display
}

/**
 * Collect the chain with both canonical identity and display path.
 *
 * @param cwd - absolute session working directory.
 * @param options - boundary, markers, depth cap, includeBoundary and probe.
 * @returns `{ id, displayPath }[]`, ordered boundary-side first.
 * @throws TypeError when `cwd` is not a usable path.
 */
export function projectChainEntries(cwd, options = {}) {
  if (typeof cwd !== 'string' || cwd.length === 0) {
    throw new TypeError('projectChain requires a session working directory')
  }
  const probe = options.probe
  const rootMarkers = options.rootMarkers ?? DEFAULT_ROOT_MARKERS
  const maxDepth = normalizeMaxDepth(options.maxDepth)
  const canonical = createCanonicalizer(options)
  const startDisplay = resolve(cwd)
  const start = canonical(startDisplay)
  const boundaryDisplay = expandBoundary(options.boundary, options.env ?? process.env)
  const boundary = boundaryDisplay === undefined ? undefined : canonical(boundaryDisplay)
  const insideBoundary = boundary !== undefined
    && (sameCanonical(start, boundary, options) || insideCanonical(start, boundary, options))
  let directories
  if (insideBoundary) {
    directories = withinBoundary(start, boundary, maxDepth, options.includeBoundary === true, options)
    /* `cwd === boundary` with includeBoundary false would otherwise return an
       empty chain; the session directory is always a level. */
    if (directories.length === 0) directories = [start]
  } else {
    directories = markerWalk(start, rootMarkers, maxDepth, probe, options)
  }
  const display = displayPathMap(startDisplay, canonical, options)
  return directories.map((id) => ({ id, displayPath: display.get(id) ?? id }))
}

/**
 * Walk upward from the working directory and return the canonical directories
 * that contribute configuration.
 *
 * A boundary that does not contain the working directory never widens
 * discovery: the marker rule applies instead.
 *
 * @param cwd - absolute session working directory.
 * @param options - boundary, markers, depth cap, and probe.
 * @returns Canonical directories ordered boundary-side first, working directory last.
 * @throws TypeError when `cwd` is not a usable path.
 */
export function projectChain(cwd, options = {}) {
  return projectChainEntries(cwd, options).map((entry) => entry.id)
}

/**
 * Resolve the upstream project root of a directory: the nearest ancestor (the
 * directory itself included) carrying any root marker.
 *
 * The shipped provider walks to the filesystem root without a depth cap, so this
 * helper defaults to an unlimited walk too. The chain's own `maxDepth` bounds
 * only the dsh-pms layers, never the upstream root used to decide which segment
 * dsh-pms owns.
 *
 * @param start - absolute directory.
 * @param options - markers, depth cap and probe.
 * @returns The canonical project root, or `undefined` when no marker is reachable.
 */
export function projectRootOf(start, options = {}) {
  const probe = options.probe
  const rootMarkers = options.rootMarkers ?? DEFAULT_ROOT_MARKERS
  const maxDepth = normalizeMaxDepth(options.maxDepth, Infinity)
  const canonical = createCanonicalizer(options)
  let current = canonical(start)
  for (let depth = 0; ; depth++) {
    for (const marker of rootMarkers) {
      if (probe.exists(join(current, marker))) return current
    }
    const parent = dirname(current)
    if (sameCanonical(parent, current, options) || depth >= maxDepth) return undefined
    current = parent
  }
}

/**
 * The canonical directories above the upstream project root that dsh-pms owns
 * for prompt inheritance.
 *
 * This is a compatibility helper over the same boundary/marker walk used by
 * {@link projectChain}. The prompt adapter itself slices the effective layer
 * chain (policy cutoff included) instead of calling a second traversal.
 *
 * @param cwd - absolute session working directory.
 * @param options - boundary, markers, depth cap and probe.
 * @returns Canonical directories ordered broadest first, all strictly above the
 *   upstream project root (or above cwd when no marker exists).
 */
export function uncoveredDirectories(cwd, options = {}) {
  const entries = projectChainEntries(cwd, options)
  const start = entries.at(-1)?.id
  if (start === undefined) return []
  const root = projectRootOf(start, { ...options, maxDepth: Infinity }) ?? start
  return entries
    .filter((entry) => !sameOrChildCanonical(entry.id, root, options))
    .map((entry) => entry.id)
}

/**
 * Build the Host-filesystem probe.
 *
 * `stat` describes candidate files, so it rejects directories. `exists` answers
 * questions such as whether a root marker is present and therefore must not
 * filter on file type. `realpath` gives the walk one canonical spelling of a
 * directory; `ino` lets the prompt signature notice a file replaced in place.
 *
 * @returns An `{ exists, stat, readText, realpath }` probe.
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
        return { size: info.size, mtimeMs: info.mtimeMs, ino: info.ino, dev: info.dev }
      } catch {
        return undefined
      }
    },
    readText(path) {
      return readFileSync(path, 'utf8')
    },
    realpath(path) {
      return realpathSync.native(resolve(path))
    }
  }
}
