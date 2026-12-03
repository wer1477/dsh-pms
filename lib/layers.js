/**
 * Assemble one session's layered configuration snapshot.
 *
 * This module owns the single interpretation of "what does this directory
 * inherit": the chain, the per-level strategy files, the `inherit` cutoff, and
 * which candidate files each level actually contributes. The three adapters
 * (instructions, MCP, skills) and the settings panel all read this snapshot, so
 * what the panel reports and what the agent receives cannot drift apart.
 *
 * It is pure: every filesystem answer arrives through the injected probe and
 * every document through the injected parser.
 *
 * @module dsh-pms/layers
 */
import { join, relative, resolve } from 'node:path'
import {
  DEFAULT_MAX_DEPTH,
  DEFAULT_ROOT_MARKERS,
  expandBoundary,
  projectChainEntries,
  projectRootOf
} from './chain.js'
import { summarizeParseError } from './parse-error.js'
import { canonicalizePath, isSameOrChild, isSamePath } from './platform.js'
import { emptyPolicy, mergePolicies, parsePolicy } from './policy.js'

/** Strategy files probed in each level, most specific format first. */
export const DEFAULT_POLICY_FILES = ['.dsh/pms.yml', '.dsh/pms.yaml', '.dsh/pms.json']
/** MCP configuration files probed in each level, most specific format first. */
export const DEFAULT_MCP_FILES = ['.dsh/mcp.yml', '.dsh/mcp.yaml', '.dsh/mcp.json', '.mcp.json']
/** Base instruction file names, in precedence order within one level. */
export const DEFAULT_INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md']
/** Local overlay names loaded after the base names of the same level. */
export const DEFAULT_LOCAL_INSTRUCTION_FILES = ['AGENTS.local.md', 'CLAUDE.local.md']
/** Skill directories a level may contribute. */
export const DEFAULT_SKILL_DIRS = ['.dsh/skills', '.agents/skills']

/**
 * Build the layered snapshot for one working directory.
 *
 * @param cwd - absolute session working directory.
 * @param options - probe, parser, boundary and candidate names.
 * @returns `{ cwd, boundary, layers, chain, effective, warnings }`, where
 *   `layers` is ordered farthest first and each layer carries the policy it
 *   declared and the files it actually contributes, and `chain` is the full
 *   ancestor walk including the levels a nearer `inherit: false` cut off.
 * @throws TypeError when no probe is supplied.
 */
export function buildLayers(cwd, options = {}) {
  const probe = options.probe
  if (probe === undefined) throw new TypeError('buildLayers requires a filesystem probe')
  const parseDocument = options.parseDocument
  const warnings = []
  const policyFiles = options.policyFiles ?? DEFAULT_POLICY_FILES
  const mcpFiles = options.mcpFiles ?? DEFAULT_MCP_FILES
  const instructionFiles = options.instructionFiles ?? DEFAULT_INSTRUCTION_FILES
  const localInstructionFiles = options.localInstructionFiles ?? DEFAULT_LOCAL_INSTRUCTION_FILES
  const skillDirs = options.skillDirs ?? DEFAULT_SKILL_DIRS
  const chainOptions = {
    boundary: options.boundary ?? '',
    rootMarkers: options.rootMarkers ?? DEFAULT_ROOT_MARKERS,
    maxDepth: options.maxDepth ?? DEFAULT_MAX_DEPTH,
    includeBoundary: options.includeBoundary === true,
    probe,
    env: options.env,
    realpath: options.realpath,
    path: options.path,
    platform: options.platform
  }
  const boundaryDisplay = expandBoundary(chainOptions.boundary, chainOptions.env ?? process.env)
  const boundary = boundaryDisplay === undefined
    ? undefined
    : canonicalizePath(boundaryDisplay, {
        path: options.path,
        platform: options.platform,
        ...(options.realpath !== undefined
          ? { realpath: options.realpath }
          : typeof probe.realpath === 'function' ? { realpath: probe.realpath } : {})
      })
  const entries = projectChainEntries(cwd, chainOptions)
  const start = entries.at(-1)?.id ?? canonicalizePath(resolve(cwd))
  const projectRoot = projectRootOf(start, {
    rootMarkers: chainOptions.rootMarkers,
    maxDepth: Infinity,
    probe,
    env: chainOptions.env,
    realpath: chainOptions.realpath,
    path: chainOptions.path,
    platform: chainOptions.platform
  })
  const levels = entries.map((entry) => readLevel(entry, {
    probe,
    parseDocument,
    policyFiles,
    mcpFiles,
    instructionFiles,
    localInstructionFiles,
    skillDirs,
    warnings
  }))
  const cutoff = lastInheritanceCutoff(levels)
  const keptStart = cutoff === -1 ? 0 : cutoff
  const kept = levels.slice(keptStart)
  const merged = mergePolicies(kept.map((level) => ({ path: level.policyPath, policy: level.policy, warnings: level.policyWarnings })))
  for (const warning of merged.warnings) warnings.push(warning)
  const last = kept.length - 1
  const layers = kept.map((level, index) => ({ ...level, depth: last - index }))
  /* The panel must show what a nearer level cut off, so the full walk keeps
     every level. `depth` is null for an inactive level: it has no rank in the
     merge, and a numeric depth would read as if it still contributed. */
  const top = levels.length - 1
  const chain = levels.map((level, index) => {
    const active = index >= keptStart
    return {
      ...level,
      depth: active ? top - index : null,
      active,
      cutOff: !active,
      isolated: level.policy.inherit === false
    }
  })
  return {
    cwd: resolve(cwd),
    cwdId: start,
    boundary,
    boundaryDisplay,
    projectRoot,
    layers,
    chain,
    effective: merged.effective,
    warnings
  }
}

/**
 * The slice of the effective layer chain whose instruction files dsh-pms owns.
 *
 * The shipped `dsh-agent-instructions` provider loads the user-global file plus
 * the chain from the nearest root marker down to the working directory. When no
 * marker exists it treats the working directory itself as the project root.
 * Computing the segment from the already-cut `layers` (rather than walking from
 * the project root with a second depth budget) keeps the prompt chain identical
 * to the MCP and skills chains, including `includeBoundary`, `maxDepth` and
 * `inherit: false`.
 *
 * `coveredDirectories` is the canonical directory set the shipped provider
 * actually loads (its lexical root-to-cwd chain mapped through `realpath`).
 * Supplying it filters those layers out by canonical identity instead of
 * assuming a contiguous root suffix. That matters when a symlinked cwd makes a
 * canonical ancestor invisible to the shipped provider's lexical walk: the
 * ancestor is still injected by dsh-pms, while a layer the provider really
 * loads is left to it and deduplicated by file identity. Without the set, the
 * simpler "everything above the canonical project root" prefix is used.
 *
 * The returned levels are ordered by each layer's `instructions.order` weight,
 * ascending; equal weights keep the far-to-near chain order. With no explicit
 * weight anywhere every layer has the default 0 and the current far-to-near
 * text order is unchanged.
 *
 * @param layers - effective layers, farthest first.
 * @param projectRoot - canonical upstream project root, or `undefined` when no
 *   root marker exists.
 * @param cwdId - canonical working directory used as the upstream root when no
 *   marker exists.
 * @param coveredDirectories - canonical directories the shipped provider loads.
 * @returns Instruction levels in prompt order, farthest first by default.
 */
export function instructionSegment(layers = [], projectRoot, cwdId, coveredDirectories) {
  const covered = coveredDirectories instanceof Set && coveredDirectories.size > 0
    ? [...coveredDirectories]
    : undefined
  const segment = []
  for (const layer of layers) {
    if (covered !== undefined) {
      const loadedByShipped = covered.some((directory) => isSamePath(layer.id, directory, { realpath: false }))
      if (!loadedByShipped) segment.push(layer)
      continue
    }
    const root = projectRoot ?? cwdId
    if (typeof root === 'string' && isSameOrChild(layer.id, root)) break
    segment.push(layer)
  }
  return orderInstructionLayers(segment)
}

/**
 * Order one prompt segment by the per-layer `instructions.order` weight.
 *
 * Missing weights default to 0, which is why a chain with no explicit weight
 * keeps its existing far-to-near order. Sorting is stable: ties fall back to the
 * layer's chain position.
 *
 * @param layers - levels in far-to-near chain order.
 * @returns A new array in prompt order.
 */
export function orderInstructionLayers(layers = []) {
  const weighted = layers.map((layer, index) => {
    const declared = layer.policy?.instructions?.order
    return {
      layer,
      index,
      weight: typeof declared === 'number' && Number.isFinite(declared) ? declared : 0
    }
  })
  const explicit = weighted.some(({ layer }) => {
    const declared = layer.policy?.instructions?.order
    return typeof declared === 'number' && Number.isFinite(declared)
  })
  if (!explicit) return [...layers]
  return weighted
    .sort((left, right) => left.weight - right.weight || left.index - right.index)
    .map(({ layer }) => layer)
}

/**
 * Find the nearest directory in the full chain that stops inheritance.
 *
 * The instruction adapter owns a segment the shipped provider does not load, so
 * it cannot infer the cutoff from its own subset of directories: a
 * `inherit: false` at or below the project root must also suppress every level
 * above it. This helper reads policies from the nearest level upwards and stops
 * at the first cutoff.
 *
 * @param cwd - absolute session working directory.
 * @param options - probe, parser, boundary, markers, depth cap and policy names.
 * @returns `{ directory, policyPath, instructionsDisabled, warnings }`;
 *   `directory` is `undefined` when no level stops inheritance.
 * @throws TypeError when no probe is supplied.
 */
export function inheritanceCutoff(cwd, options = {}) {
  const probe = options.probe
  if (probe === undefined) throw new TypeError('inheritanceCutoff requires a filesystem probe')
  const policyFiles = options.policyFiles ?? DEFAULT_POLICY_FILES
  const warnings = []
  const chain = projectChainEntries(cwd, {
    boundary: options.boundary ?? '',
    rootMarkers: options.rootMarkers ?? DEFAULT_ROOT_MARKERS,
    maxDepth: options.maxDepth ?? DEFAULT_MAX_DEPTH,
    includeBoundary: options.includeBoundary === true,
    probe,
    env: options.env,
    realpath: options.realpath,
    path: options.path,
    platform: options.platform
  }).map((entry) => entry.id)
  /* `instructions.disable` merges nearest-wins, so the first definition seen
     while walking from the working directory upwards is the effective one. */
  let instructionsDisabled
  for (let index = chain.length - 1; index >= 0; index--) {
    const directory = chain[index]
    const policyPath = firstExisting(directory, policyFiles, probe)
    if (policyPath === undefined) continue
    const policy = readPolicy(policyPath, probe, options.parseDocument, warnings)
    if (instructionsDisabled === undefined && policy.instructions.disable !== undefined) {
      instructionsDisabled = policy.instructions.disable
    }
    if (policy.inherit === false) {
      return { directory, policyPath, instructionsDisabled: instructionsDisabled === true, warnings }
    }
  }
  return {
    directory: undefined,
    policyPath: undefined,
    instructionsDisabled: instructionsDisabled === true,
    warnings
  }
}

/**
 * Derive the cutoff from layers already kept by {@link buildLayers}.
 *
 * `layers` is ordered farthest first and already sliced at the cutoff, so a
 * first layer that declares `inherit: false` is the declaring level.
 *
 * @param layers - kept layers, farthest first.
 * @returns `{ directory, policyPath }`, or `undefined` when nothing was cut.
 */
export function cutoffOfLayers(layers = []) {
  const first = layers[0]
  return first?.policy?.inherit === false ? { directory: first.id, policyPath: first.policyPath } : undefined
}

/**
 * Resolve the effective `instructions.disable` from kept layers.
 *
 * The knob merges nearest-wins, so the last declaration walking from the
 * nearest level backwards is the one a full merge would produce.
 *
 * @param layers - kept layers, farthest first.
 * @returns True when the nearest declaration disables instructions.
 */
export function instructionsDisabledOfLayers(layers = []) {
  for (let index = layers.length - 1; index >= 0; index--) {
    const value = layers[index]?.policy?.instructions?.disable
    if (value !== undefined) return value === true
  }
  return false
}

/**
 * Read one directory's policy and contributions.
 * @param entry - `{ id, displayPath }` level identity.
 * @param options - probe, parser and candidate names.
 * @returns A level record without its depth.
 */
function readLevel(entry, options) {
  const directory = entry.id
  const displayPath = entry.displayPath ?? directory
  const level = {
    id: directory,
    displayPath,
    policyPath: undefined,
    policyDisplayPath: undefined,
    policy: emptyPolicy(),
    policyWarnings: [],
    contributions: { instructions: [], instructionsLocal: [], mcp: [], skills: [] }
  }
  const policyPath = firstExisting(directory, options.policyFiles, options.probe)
  if (policyPath !== undefined) {
    level.policyPath = policyPath
    if (displayPath !== directory) {
      level.policyDisplayPath = join(displayPath, relative(directory, policyPath))
    }
    level.policy = readPolicy(policyPath, options.probe, options.parseDocument, level.policyWarnings)
  }
  level.contributions.instructions = existingFiles(directory, displayPath, options.instructionFiles, options.probe)
  level.contributions.instructionsLocal = existingFiles(directory, displayPath, options.localInstructionFiles, options.probe)
  level.contributions.mcp = existingFiles(directory, displayPath, options.mcpFiles, options.probe)
  level.contributions.skills = existingDirs(directory, options.skillDirs, options.probe)
  return level
}

/**
 * Parse one strategy file.
 * @param path - absolute file path.
 * @param probe - filesystem probe supplying `readText`.
 * @param parseDocument - sync parser `(text, path) => unknown`.
 * @param warnings - sink for messages.
 * @returns The parsed policy, or an empty policy when the file is unusable.
 */
function readPolicy(path, probe, parseDocument, warnings) {
  let text
  try {
    text = probe.readText(path)
  } catch (error) {
    warnings.push(`${path}: cannot be read (${error instanceof Error ? error.message : String(error)}); ignored`)
    return emptyPolicy()
  }
  if (typeof text !== 'string' || text.trim().length === 0) return emptyPolicy()
  let document
  try {
    if (typeof parseDocument !== 'function') throw new Error('no document parser is configured')
    document = parseDocument(text, path)
  } catch (error) {
    warnings.push(`${path}: cannot be parsed (${summarizeParseError(error)}); ignored`)
    return emptyPolicy()
  }
  const parsed = parsePolicy(document, { filePath: path })
  for (const warning of parsed.warnings) warnings.push(warning)
  return parsed.policy
}

/**
 * Index of the nearest level that stops inheritance, or -1 when none does.
 * @param levels - level records ordered farthest first.
 * @returns The index that becomes the new first level.
 */
function lastInheritanceCutoff(levels) {
  for (let index = levels.length - 1; index >= 0; index--) {
    if (levels[index].policy.inherit === false) return index
  }
  return -1
}

/**
 * First existing candidate path in a directory.
 * @param directory - absolute level directory.
 * @param names - candidate relative paths, most specific first.
 * @param probe - filesystem probe.
 * @returns The absolute path, or `undefined`.
 */
function firstExisting(directory, names, probe) {
  for (const name of names) {
    const path = join(directory, name)
    if (probe.exists(path)) return path
  }
  return undefined
}

/**
 * Every existing candidate file in a directory.
 * @param directory - canonical level directory.
 * @param displayPath - user-facing spelling of the level.
 * @param names - candidate relative paths.
 * @param probe - filesystem probe.
 * @returns Absolute canonical paths of existing regular files. A `displayPath`
 *   property is added only when it differs from the canonical path, so the
 *   ordinary no-symlink record keeps its historical shape.
 */
function existingFiles(directory, displayPath, names, probe) {
  const found = []
  for (const name of names) {
    const path = join(directory, name)
    const info = probe.stat?.(path)
    if (info !== undefined) {
      const entry = { path, size: info.size, mtimeMs: info.mtimeMs }
      const shown = join(displayPath, name)
      if (shown !== path) entry.displayPath = shown
      found.push(entry)
    } else if (probe.exists(path)) {
      const entry = { path, size: undefined, mtimeMs: undefined }
      const shown = join(displayPath, name)
      if (shown !== path) entry.displayPath = shown
      found.push(entry)
    }
  }
  return found
}

/**
 * Every existing candidate directory in a directory.
 * @param directory - absolute level directory.
 * @param names - candidate relative paths.
 * @param probe - filesystem probe.
 * @returns Absolute paths of existing directories.
 */
function existingDirs(directory, names, probe) {
  const found = []
  for (const name of names) {
    const path = join(directory, name)
    if (probe.exists(path)) found.push(path)
  }
  return found
}
