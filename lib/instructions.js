/**
 * The prompt segment dsh-pms owns: the instruction levels above the shipped
 * provider's project root.
 *
 * `@deepseek-ai/dsh-agent-instructions` loads the user-global file plus the chain
 * from the nearest root marker down to the working directory, and injects it as
 * an inbox message on every step. dsh-pms must not duplicate that: it contributes
 * exactly the complement — the levels of the effective `buildLayers()` chain that
 * sit above the shipped project root — through `ctx.systemPrompt.section()`, so
 * the broadest rules still read first and no file is injected twice.
 *
 * The segment is cut from the same layer snapshot MCP and skills consume, rather
 * than recomputing an independent walk from the project root. That keeps
 * `includeBoundary`, `maxDepth`, `inherit: false` and the per-layer
 * `instructions.order` in one place.
 *
 * The section resolves synchronously. It first builds a metadata-only plan and
 * compares its signature with the cached one; a cache hit skips both reading the
 * bodies and rendering. The settings panel reuses the same planner/reader to
 * report exactly what the section renders, including a status for every
 * candidate file.
 *
 * @module dsh-pms/instructions
 */
import { dirname, join, resolve } from 'node:path'
import { nodeProbe, projectRootOf } from './chain.js'
import {
  DEFAULT_INSTRUCTION_FILES,
  DEFAULT_LOCAL_INSTRUCTION_FILES,
  buildLayers,
  cutoffOfLayers,
  instructionSegment,
  instructionsDisabledOfLayers
} from './layers.js'
import {
  canonicalizePath,
  isSameOrChild,
  isSamePath,
  resolveDshHome,
  resolveHomeDir
} from './platform.js'
import { effectiveWorkingDirectory } from './working-directory.js'

/** Prompt section name this plugin owns. */
export const SECTION_NAME = 'project:pms-instructions'
/** Fallback budget when a caller supplies no `instructions` object. */
const FALLBACK_MAX_BYTES = 32768
/** Default per-file source cap, matching the shipped provider. */
const FALLBACK_MAX_SOURCE_BYTES = 1048576

/* The shipped renderer owns the exact `<system-reminder>` frame and budget
   algorithm. It is an optional peer: tests and stripped profiles may not have
   it, so a compatible local renderer keeps this module importable. */
const SYSTEM_REMINDER_OPEN = '<system-reminder>'
const SYSTEM_REMINDER_CLOSE = '</system-reminder>'
const INSTRUCTIONS_INTRO =
  'The following workspace instructions may be relevant to your work. ' +
  'Use them as guidance when applicable. More specific instructions take precedence over broader ones. ' +
  'They do not override system, developer, or direct user instructions.'
const COMPACT_INSTRUCTIONS_INTRO = 'Workspace instructions were omitted or truncated to fit the configured byte budget.'

let shippedRender
try {
  const shipped = await import('@deepseek-ai/dsh-agent-instructions')
  if (typeof shipped.renderAgentInstructions === 'function') shippedRender = shipped.renderAgentInstructions
} catch {
  /* No harness package (unit tests, a profile that excluded it): use fallback. */
}

/**
 * Enumerate candidate paths in load order: prompt order first, base names
 * before local overlays within a level.
 * @param directories - uncovered directories, prompt order.
 * @param options - candidate names.
 * @returns Candidate records.
 */
function candidatePaths(directories, options) {
  const paths = []
  for (const directory of directories) {
    for (const name of options.instructionFiles) paths.push({ directory, path: join(directory, name) })
    for (const name of options.localInstructionFiles) paths.push({ directory, path: join(directory, name) })
  }
  return paths
}

/**
 * Canonical identity of one filesystem object.
 *
 * A probe may answer `realpath` itself (the harness filesystem can resolve
 * links the host cannot); otherwise the platform helper uses
 * `realpathSync.native` with a lexical fallback.
 *
 * @param path - absolute path.
 * @param probe - filesystem probe.
 * @returns Canonical path.
 */
function fileIdentity(path, probe, info) {
  if (
    info !== undefined
    && typeof info.ino === 'number' && Number.isFinite(info.ino) && info.ino > 0
    && typeof info.dev === 'number' && Number.isFinite(info.dev)
  ) {
    return `ino:${info.dev}:${info.ino}`
  }
  try {
    const real = typeof probe.realpath === 'function' ? probe.realpath(path) : undefined
    if (typeof real === 'string' && real.length > 0) return resolve(real)
  } catch {
    /* fall through to the platform helper */
  }
  return canonicalizePath(path) ?? resolve(path)
}

/**
 * Metadata-only fingerprint of every present candidate.
 * @param directories - uncovered directories, prompt order.
 * @param options - candidates and probe.
 * @returns A stable fingerprint; empty when nothing is present.
 */
export function signatureOf(directories, options) {
  const parts = []
  for (const candidate of candidatePaths(directories, options)) {
    const info = options.probe.stat(candidate.path)
    if (info === undefined) continue
    parts.push(
      `${candidate.path}\u0000${fileIdentity(candidate.path, options.probe, info)}\u0000` +
      `${info.size}\u0000${info.mtimeMs}\u0000${info.ino ?? ''}`
    )
  }
  return parts.join('\n')
}

/**
 * Read the present candidate files, prompt order.
 *
 * A file larger than the source cap is skipped, a file whose canonical identity
 * already belongs to the shipped provider is left to that provider, and a file
 * whose trimmed content repeats an earlier file in the same directory is
 * dropped — the shipped provider's same-directory deduplication.
 *
 * @param candidates - planned candidates carrying `path`, `displayPath`, `layer`
 *   and `identity`.
 * @param options - source cap and probe.
 * @returns `{ files, unreadable }` in prompt order.
 */
function readInstructions(candidates, options) {
  const files = []
  const unreadable = []
  const skipped = new Map()
  const seenByDirectory = new Map()
  const seenIdentities = new Set()
  for (const candidate of candidates) {
    if (candidate.info === undefined) continue
    if (candidate.info.size > options.maxSourceBytes) {
      skipped.set(candidate, { status: 'omitted', reason: 'source-limit' })
      continue
    }
    if (candidate.identity !== undefined) {
      if (options.shippedIdentities?.has(candidate.identity)) {
        skipped.set(candidate, { status: 'omitted', reason: 'shipped-duplicate' })
        continue
      }
      if (seenIdentities.has(candidate.identity)) {
        skipped.set(candidate, { status: 'omitted', reason: 'duplicate' })
        continue
      }
    }
    let content
    try {
      content = options.probe.readText(candidate.path)
    } catch (error) {
      skipped.set(candidate, {
        status: 'omitted',
        reason: 'unreadable',
        error: error instanceof Error ? error.message : String(error)
      })
      unreadable.push(candidate)
      continue
    }
    const bytes = byteLength(content)
    if (bytes > options.maxSourceBytes) {
      skipped.set(candidate, { status: 'omitted', reason: 'source-limit' })
      continue
    }
    const digest = content.trim()
    const seen = seenByDirectory.get(candidate.layer.id) ?? new Set()
    seenByDirectory.set(candidate.layer.id, seen)
    if (seen.has(digest)) {
      skipped.set(candidate, { status: 'omitted', reason: 'duplicate' })
      continue
    }
    seen.add(digest)
    /* Only a file that was actually read owns its canonical identity; an
       unreadable or oversized first alias must not hide a readable second one. */
    if (candidate.identity !== undefined) seenIdentities.add(candidate.identity)
    files.push({
      absolutePath: candidate.path,
      displayPath: candidate.displayPath,
      content,
      version: {
        size: candidate.info.size,
        mtimeMs: candidate.info.mtimeMs,
        ...(candidate.info.ino === undefined ? {} : { ino: candidate.info.ino })
      }
    })
  }
  return { files, unreadable, skipped }
}

/**
 * Byte length of a UTF-8 string.
 * @param value - text.
 * @returns Its encoded size.
 */
function byteLength(value) {
  return Buffer.byteLength(value, 'utf8')
}

/**
 * Cut a string at a UTF-8 byte boundary.
 *
 * The cut backs up to the lead byte of any code point it would split, so a
 * Chinese character or a four-byte emoji (a UTF-16 surrogate pair) is never
 * rendered as a replacement character.
 *
 * @param value - text.
 * @param maxBytes - byte budget.
 * @returns The longest prefix whose encoded size fits.
 */
function truncateUtf8(value, maxBytes) {
  const limit = Number.isFinite(maxBytes) ? Math.max(0, Math.trunc(maxBytes)) : 0
  const bytes = Buffer.from(value, 'utf8')
  if (bytes.length <= limit) return value
  let end = limit
  while (end > 0 && (bytes.readUInt8(end) & 0xc0) === 0x80) end -= 1
  return bytes.subarray(0, end).toString('utf8')
}

/**
 * Escape a closing frame tag inside instruction content.
 * @param body - frame body.
 * @returns Body with the closing tag neutralized.
 */
function escapeInstructionFrameBody(body) {
  return body.replaceAll(SYSTEM_REMINDER_CLOSE, '<\\/system-reminder>')
}

/**
 * Render one instruction section.
 * @param file - accepted file.
 * @returns Its model-facing block.
 */
function sectionText(file) {
  return `Instructions from: ${file.displayPath}\n\n${file.content}`
}

/**
 * Render the budget notice.
 * @param maxBytes - configured budget.
 * @param omitted - files dropped whole.
 * @param truncated - files cut mid-content.
 * @returns The notice, or an empty string.
 */
function markerText(maxBytes, omitted, truncated) {
  if (omitted.length === 0 && truncated.length === 0) return ''
  const parts = []
  if (omitted.length > 0) parts.push(`omitted ${omitted.map((file) => file.displayPath).join(', ')}`)
  if (truncated.length > 0) {
    parts.push(`truncated ${truncated.map((item) => `${item.displayPath} from ${item.originalBytes} to ${item.includedBytes} bytes`).join(', ')}`)
  }
  return `Workspace instruction budget ${maxBytes} bytes: ${parts.join('; ')}`
}

/**
 * Compose the complete framed prompt text.
 * @param files - files kept in the text.
 * @param maxBytes - configured budget for the notice.
 * @param omitted - files dropped whole.
 * @param truncated - files cut mid-content.
 * @param intro - intro text.
 * @returns The framed body.
 */
function buildInstructionText(files, maxBytes, omitted, truncated, intro) {
  const body = [markerText(maxBytes, omitted, truncated), intro, ...files.map((file) => sectionText(file))]
    .filter((block) => block.length > 0)
  return [SYSTEM_REMINDER_OPEN, escapeInstructionFrameBody(body.join('\n\n')), SYSTEM_REMINDER_CLOSE].join('\n')
}

/**
 * Copy a file with its content cut to a byte budget.
 * @param file - source file.
 * @param includedBytes - content budget.
 * @returns A shallow copy with truncated content.
 */
function withTruncatedContent(file, includedBytes) {
  return { ...file, content: truncateUtf8(file.content, includedBytes) }
}

/**
 * Find the largest prefix of the most-specific file that still fits.
 * @param file - file to truncate.
 * @param includedFiles - other files kept alongside it.
 * @param maxBytes - complete text budget.
 * @param omitted - files dropped whole.
 * @param intro - intro text.
 * @returns The truncated file.
 */
function truncateToFit(file, includedFiles, maxBytes, omitted, intro) {
  const originalBytes = byteLength(file.content)
  let low = 0
  let high = originalBytes
  let best = withTruncatedContent(file, 0)
  while (low <= high) {
    const mid = Math.floor((low + high) / 2)
    const candidate = withTruncatedContent(file, mid)
    const truncated = [{ displayPath: file.displayPath, originalBytes, includedBytes: byteLength(candidate.content) }]
    if (byteLength(buildInstructionText([...includedFiles, candidate], maxBytes, omitted, truncated, intro)) <= maxBytes) {
      best = candidate
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  return best
}

/**
 * Render a single project instruction chain within a byte budget.
 *
 * This mirrors the shipped renderer's baseline algorithm: the complete frame
 * first, then whole broad files omitted from the front, then a binary search on
 * the most-specific file, and finally a notice-only fallback. It is used only
 * when the shipped package cannot be resolved.
 *
 * @param files - files broadest first.
 * @param maxBytes - byte budget.
 * @returns `{ text, omitted, truncated }`, both arrays of source records.
 */
export function fallbackRenderInstructions(files, maxBytes) {
  /* Accept the shipped renderer's `{ maxBytes }` option bag too, so this
     function can be passed directly as the render seam in tests and stripped
     profiles. */
  const budget = typeof maxBytes === 'object' && maxBytes !== null ? maxBytes.maxBytes : maxBytes
  if (files.length === 0) return { text: '', omitted: [], truncated: [] }
  if (!Number.isFinite(budget) || budget <= 0) {
    return { text: '', omitted: [...files], truncated: [] }
  }
  const fullText = buildInstructionText(files, budget, [], [], INSTRUCTIONS_INTRO)
  if (byteLength(fullText) <= budget) return { text: fullText, omitted: [], truncated: [] }

  for (let start = 1; start < files.length; start++) {
    const included = files.slice(start)
    const omitted = files.slice(0, start).map((file) => ({ absolutePath: file.absolutePath, displayPath: file.displayPath }))
    const suffixText = buildInstructionText(included, budget, omitted, [], INSTRUCTIONS_INTRO)
    if (byteLength(suffixText) <= budget) return { text: suffixText, omitted, truncated: [] }
  }

  const mostSpecific = files.at(-1)
  if (mostSpecific === undefined) return { text: '', omitted: [], truncated: [] }
  const omitted = files.slice(0, -1).map((file) => ({ absolutePath: file.absolutePath, displayPath: file.displayPath }))
  const originalBytes = byteLength(mostSpecific.content)

  for (const intro of [INSTRUCTIONS_INTRO, COMPACT_INSTRUCTIONS_INTRO]) {
    const truncatedFile = truncateToFit(mostSpecific, [], budget, omitted, intro)
    const includedBytes = byteLength(truncatedFile.content)
    const truncated = [{ displayPath: mostSpecific.displayPath, originalBytes, includedBytes }]
    const text = buildInstructionText([truncatedFile], budget, omitted, truncated, intro)
    if (byteLength(text) <= budget) return { text, omitted, truncated }
  }

  const truncated = [{ displayPath: mostSpecific.displayPath, originalBytes, includedBytes: 0 }]
  const compactNotice = escapeInstructionFrameBody(markerText(budget, omitted, truncated))
  const heading = sectionText(withTruncatedContent(mostSpecific, 0))
  const compactWithHeading = escapeInstructionFrameBody([compactNotice, heading].join('\n\n'))
  if (byteLength(compactWithHeading) <= budget) return { text: compactWithHeading, omitted, truncated }
  return {
    text: byteLength(compactNotice) <= budget ? compactNotice : truncateUtf8(compactNotice, budget),
    omitted,
    truncated
  }
}

/**
 * Normalize a shipped or fallback rendering result.
 *
 * The 0.2.x shipped API returns arrays for `omitted`/`truncated`, while older
 * panel code assumed booleans and therefore never showed a truncation. Keep both
 * forms: booleans for display and arrays for diagnostics.
 *
 * @param rendered - renderer output.
 * @returns `{ text, omitted, truncated, omittedFiles, truncatedFiles }`.
 */
function normalizeRendered(rendered) {
  const omitted = rendered?.omitted
  const truncated = rendered?.truncated
  return {
    text: typeof rendered?.text === 'string' ? rendered.text : '',
    omitted: Array.isArray(omitted) ? omitted.length > 0 : omitted === true,
    truncated: Array.isArray(truncated) ? truncated.length > 0 : truncated === true,
    omittedFiles: Array.isArray(omitted) ? omitted : [],
    truncatedFiles: Array.isArray(truncated) ? truncated : []
  }
}

/**
 * Render accepted files with the shipped renderer when available.
 * @param files - accepted files, broadest first.
 * @param maxBytes - byte budget.
 * @param render - optional caller renderer used by tests to count calls.
 * @returns Normalized rendering.
 */
function renderInstructionText(files, maxBytes, render) {
  if (files.length === 0) return normalizeRendered({ text: '', omitted: [], truncated: [] })
  if (typeof render === 'function') {
    try {
      return normalizeRendered(render(files, { maxBytes }))
    } catch {
      /* fall through to the shipped/local renderer */
    }
  }
  if (shippedRender !== undefined) {
    try {
      return normalizeRendered(shippedRender(files, { maxBytes }))
    } catch {
      /* A version mismatch must not blank the prompt: fall back to the local
         implementation with the same budget contract. */
    }
  }
  return normalizeRendered(fallbackRenderInstructions(files, maxBytes))
}

/**
 * Parse a policy document without YAML support.
 *
 * JSON is valid YAML, so this keeps JSON-written policy files working in tests
 * and in a profile that excluded the `yaml` package. A real YAML file throws and
 * is reported by the layer engine as an unparsable policy.
 *
 * @param text - file contents.
 * @returns The parsed document.
 */
function defaultParseDocument(text) {
  return JSON.parse(text)
}

/**
 * Normalize the optional cutoff forms accepted by callers.
 * @param value - directory string, `{ directory }`, or `undefined`.
 * @returns A directory, or `undefined`.
 */
function cutoffDirectory(value) {
  if (typeof value === 'string') return value.length > 0 ? value : undefined
  if (value !== null && typeof value === 'object' && typeof value.directory === 'string') {
    return value.directory.length > 0 ? value.directory : undefined
  }
  return undefined
}

/**
 * Resolve the shared harness agents root.
 * @param env - environment mapping.
 * @returns An absolute path.
 */
function resolveAgentsHome(env = process.env) {
  const configured = env?.DSH_AGENTS_HOME
  if (typeof configured === 'string' && configured.trim().length > 0) {
    const trimmed = configured.trim()
    if (trimmed === '~' || trimmed.startsWith('~/')) {
      return resolve(join(resolveHomeDir(env), trimmed.slice(1)))
    }
    return resolve(trimmed)
  }
  return resolve(join(resolveHomeDir(env), '.agents'))
}

/**
 * Walk the display working directory to the same project root the shipped
 * provider uses: the nearest ancestor carrying a root marker, or the working
 * directory itself when no marker exists.
 * @param cwd - display working directory.
 * @param rootMarkers - marker names.
 * @param probe - filesystem probe.
 * @returns A display project root.
 */
function lexicalProjectRoot(cwd, rootMarkers, probe) {
  const start = resolve(cwd)
  let current = start
  for (;;) {
    for (const marker of rootMarkers) {
      try {
        if (probe.exists(join(current, marker))) return current
      } catch {
        /* an unreadable marker is absent for this walk */
      }
    }
    const parent = dirname(current)
    if (parent === current) return start
    current = parent
  }
}

/**
 * The inclusive root-to-cwd directory chain in display spelling.
 * @param root - display project root.
 * @param cwd - display working directory.
 * @returns Directories broadest first.
 */
function lexicalChain(root, cwd) {
  const chain = []
  let current = resolve(cwd)
  for (;;) {
    chain.push(current)
    if (isSamePath(current, root, { realpath: false })) break
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return chain.reverse()
}

/**
 * Canonical identities of the instruction files the shipped provider will load.
 *
 * Discovery mirrors that provider: the two user-global `AGENTS.md` candidates
 * plus every candidate in the root-to-cwd chain, including local overlays. The
 * comparison uses canonical file identity, so a dsh-pms level that symlinks a
 * shipped file neither duplicates it nor makes the shipped provider lose it.
 *
 * @param cwd - display working directory.
 * @param rootMarkers - marker names.
 * @param options - candidate names, probe, environment and source cap.
 * @returns `{ identities, directories, files }`; `directories` is the canonical
 *   identity set the provider covers.
 */
function shippedIdentities(cwd, rootMarkers, options) {
  const identities = new Set()
  const directories = new Set()
  const files = []
  const add = (path) => {
    let info
    try {
      info = options.probe.stat?.(path)
    } catch {
      info = undefined
    }
    if (info === undefined) return
    /* A shipped candidate over the source cap is not injected by that provider,
       so dsh-pms must not drop its own unique file merely because it points at
       the same physical object. */
    if (Number.isFinite(options.maxSourceBytes) && info.size > options.maxSourceBytes) return
    const identity = fileIdentity(path, options.probe, info)
    identities.add(identity)
    files.push({ path, identity })
  }
  if (typeof options.probe.stat === 'function') {
    const env = options.env ?? process.env
    add(join(resolveDshHome(env), 'AGENTS.md'))
    add(join(resolveAgentsHome(env), 'AGENTS.md'))
  }
  const root = lexicalProjectRoot(cwd, rootMarkers, options.probe)
  for (const directory of lexicalChain(root, cwd)) {
    directories.add(fileIdentity(directory, options.probe))
    for (const name of options.instructionFiles) add(join(directory, name))
    for (const name of options.localInstructionFiles) add(join(directory, name))
  }
  return { identities, directories, files }
}

/**
 * Build the metadata-only execution plan for one prompt assembly.
 *
 * Nothing here reads a file body or renders text. The returned `signature`
 * covers the effective layer segment, every per-layer weight, the budget, every
 * candidate's `size/mtimeMs/ino`, the canonical file identity and the shipped
 * provider's identity set, so a cache hit can skip both IO and rendering while
 * an edit, addition, deletion, replacement or identity move still invalidates.
 *
 * @param cwd - session working directory.
 * @param settings - resolved plugin settings.
 * @param options - probe, candidate names, parser, cutoff, prebuilt layers,
 *   project root, environment and a caller render counter.
 * @returns The plan consumed by {@link readPlannedInstructions}.
 */
export function planInstructions(cwd, settings, options = {}) {
  const probe = options.probe ?? nodeProbe()
  const instructionSettings = settings.instructions ?? {}
  const instructionFiles = options.instructionFiles ?? DEFAULT_INSTRUCTION_FILES
  const localInstructionFiles = options.localInstructionFiles ?? DEFAULT_LOCAL_INSTRUCTION_FILES
  const env = options.env ?? settings.env
  const rootMarkers = settings.rootMarkers ?? ['.git']
  const maxBytes = instructionSettings.maxBytes ?? FALLBACK_MAX_BYTES
  const maxSourceBytes = instructionSettings.maxSourceBytes ?? FALLBACK_MAX_SOURCE_BYTES
  const displayCwd = resolve(cwd)
  const cwdId = canonicalizePath(displayCwd, {
    ...(options.realpath !== undefined
      ? { realpath: options.realpath }
      : typeof probe.realpath === 'function' ? { realpath: probe.realpath } : {})
  }) ?? displayCwd

  let layers
  let projectRoot
  let disabled
  let cutoff
  if (Array.isArray(options.layers)) {
    layers = options.layers
    projectRoot = typeof options.projectRoot === 'string' && options.projectRoot.length > 0
      ? (canonicalizePath(options.projectRoot) ?? resolve(options.projectRoot))
      : projectRootOf(cwdId, { rootMarkers, maxDepth: Infinity, probe, env, realpath: options.realpath })
    disabled = options.disabled !== undefined
      ? options.disabled === true
      : instructionsDisabledOfLayers(layers)
    cutoff = options.cutoff !== undefined
      ? cutoffDirectory(options.cutoff)
      : cutoffOfLayers(layers)?.directory
  } else {
    const snapshot = buildLayers(cwd, {
      boundary: settings.boundary,
      rootMarkers: settings.rootMarkers,
      maxDepth: settings.maxDepth,
      includeBoundary: settings.includeBoundary === true,
      policyFiles: settings.policyFiles,
      probe,
      parseDocument: options.parseDocument ?? settings.parseDocument ?? defaultParseDocument,
      env,
      realpath: options.realpath
    })
    layers = snapshot.layers
    projectRoot = snapshot.projectRoot
    disabled = options.disabled !== undefined
      ? options.disabled === true
      : snapshot.effective.instructions.disable === true
    cutoff = options.cutoff !== undefined
      ? cutoffDirectory(options.cutoff)
      : cutoffOfLayers(layers)?.directory
  }

  const shipped = shippedIdentities(displayCwd, rootMarkers, {
    probe,
    env,
    instructionFiles,
    localInstructionFiles,
    maxSourceBytes
  })

  let segment = instructionSegment(layers, projectRoot, cwdId, shipped.directories)
  if (cutoff !== undefined) {
    segment = segment.filter((layer) => isSameOrChild(layer.id, cutoff))
  }

  const candidates = []
  for (const layer of segment) {
    for (const name of instructionFiles) {
      const path = join(layer.id, name)
      const info = typeof probe.stat === 'function' ? probe.stat(path) : undefined
      candidates.push({
        layer,
        name,
        path,
        displayPath: join(layer.displayPath ?? layer.id, name),
        info,
        identity: info === undefined ? undefined : fileIdentity(path, probe, info)
      })
    }
    for (const name of localInstructionFiles) {
      const path = join(layer.id, name)
      const info = typeof probe.stat === 'function' ? probe.stat(path) : undefined
      candidates.push({
        layer,
        name,
        path,
        displayPath: join(layer.displayPath ?? layer.id, name),
        info,
        identity: info === undefined ? undefined : fileIdentity(path, probe, info)
      })
    }
  }

  const signature = [
    'pms-instructions-v2',
    disabled ? '1' : '0',
    cutoff ?? '',
    projectRoot ?? '',
    `budget=${maxBytes}`,
    `source=${maxSourceBytes}`,
    `renderer=${shippedRender === undefined ? 'fallback' : 'shipped'}`,
    `boundary=${settings.boundary ?? ''}`,
    `includeBoundary=${settings.includeBoundary === true ? '1' : '0'}`,
    `rootMarkers=${rootMarkers.join(',')}`,
    `segment=${segment.map((layer) => `${layer.id}:${layer.policy?.instructions?.order ?? ''}:${layer.policyPath ?? ''}`).join(',')}`,
    `shipped=${[...shipped.identities].sort().join(',')}`,
    `covered=${[...shipped.directories].sort().join(',')}`,
    ...candidates.map((candidate) => [
      candidate.path,
      candidate.identity ?? '',
      candidate.info === undefined
        ? 'absent'
        : `${candidate.info.size}\u0000${candidate.info.mtimeMs}\u0000${candidate.info.ino ?? ''}`
    ].join('\u0000'))
  ].join('\n')

  return {
    cwd: displayCwd,
    cwdId,
    probe,
    layers: segment,
    allLayers: layers,
    projectRoot,
    cutoff,
    disabled,
    maxBytes,
    maxSourceBytes,
    instructionFiles,
    localInstructionFiles,
    shippedIdentities: shipped.identities,
    shippedDirectories: shipped.directories,
    shippedFiles: shipped.files,
    candidates,
    signature
  }
}

/**
 * Read and render a plan from {@link planInstructions}.
 *
 * @param plan - metadata-only plan.
 * @param options - optional caller renderer used to count render calls.
 * @returns `{ directories, files, entries, rendered, signature, cutoff,
 *   projectRoot, disabled, unreadable }`.
 */
export function readPlannedInstructions(plan, options = {}) {
  const { files, unreadable, skipped } = readInstructions(plan.candidates, {
    probe: plan.probe,
    maxSourceBytes: plan.maxSourceBytes,
    shippedIdentities: plan.shippedIdentities
  })

  let rendered = {
    text: '',
    omitted: false,
    truncated: false,
    omittedFiles: [],
    truncatedFiles: []
  }
  if (!plan.disabled) {
    rendered = renderInstructionText(files, plan.maxBytes, options.render)
  }

  const accepted = new Map(files.map((file) => [file.absolutePath, file]))
  const entries = []
  for (const candidate of plan.candidates) {
    if (candidate.info === undefined) continue
    const content = accepted.get(candidate.path)
    const bytes = content === undefined ? candidate.info.size : byteLength(content.content)
    const entry = {
      absolutePath: candidate.path,
      displayPath: candidate.displayPath,
      layer: candidate.layer.id,
      layerDisplayPath: candidate.layer.displayPath ?? candidate.layer.id,
      layerDepth: typeof candidate.layer.depth === 'number' ? candidate.layer.depth : null,
      bytes,
      characters: content === undefined ? candidate.info.size : content.content.length,
      includedBytes: 0,
      includedCharacters: 0,
      status: 'included',
      reason: undefined
    }
    if (plan.disabled) {
      entry.status = 'omitted'
      entry.reason = 'disabled'
    } else if (skipped.has(candidate)) {
      entry.status = skipped.get(candidate).status
      entry.reason = skipped.get(candidate).reason
    } else if (content === undefined) {
      entry.status = 'omitted'
      entry.reason = 'unreadable'
    }
    entries.push(entry)
  }

  if (!plan.disabled) {
    const omittedPaths = new Set()
    for (const file of rendered.omittedFiles) {
      if (typeof file?.absolutePath === 'string') omittedPaths.add(file.absolutePath)
      if (typeof file?.displayPath === 'string') omittedPaths.add(file.displayPath)
    }
    const truncatedByDisplay = new Map()
    for (const item of rendered.truncatedFiles) {
      if (typeof item?.displayPath === 'string') truncatedByDisplay.set(item.displayPath, item)
    }
    for (const entry of entries) {
      const content = accepted.get(entry.absolutePath)
      if (content === undefined) continue
      if (omittedPaths.has(entry.absolutePath) || omittedPaths.has(entry.displayPath)) {
        entry.status = 'omitted'
        entry.reason = 'budget'
        entry.includedBytes = 0
        entry.includedCharacters = 0
        continue
      }
      const truncated = truncatedByDisplay.get(entry.displayPath)
      if (truncated !== undefined) {
        const includedBytes = Number.isFinite(truncated.includedBytes) ? truncated.includedBytes : 0
        entry.status = 'truncated'
        entry.reason = 'budget'
        entry.includedBytes = includedBytes
        entry.includedCharacters = truncateUtf8(content.content, includedBytes).length
      } else if (rendered.text.includes(`Instructions from: ${entry.displayPath}\n`)) {
        entry.status = 'included'
        entry.reason = undefined
        entry.includedBytes = entry.bytes
        entry.includedCharacters = entry.characters
      } else {
        /* Defensive: a renderer that dropped the section without reporting it
           must not leave the panel claiming the file was included. */
        entry.status = 'omitted'
        entry.reason = 'budget'
        entry.includedBytes = 0
        entry.includedCharacters = 0
      }
    }
  }

  const counts = entries.reduce((total, entry) => {
    total[entry.status] += 1
    return total
  }, { included: 0, truncated: 0, omitted: 0 })

  return {
    directories: plan.layers.map((layer) => layer.id),
    layers: plan.layers,
    projectRoot: plan.projectRoot,
    cutoff: plan.cutoff,
    disabled: plan.disabled,
    files,
    entries,
    rendered: {
      ...rendered,
      omitted: rendered.omitted === true || counts.omitted > 0,
      truncated: rendered.truncated === true || counts.truncated > 0,
      files: entries,
      counts
    },
    signature: plan.signature,
    unreadable
  }
}

/**
 * Resolve, read and render the ancestor instruction segment.
 *
 * @param cwd - session working directory.
 * @param settings - resolved plugin settings.
 * @param options - probe, candidate names, parser, cutoff, prebuilt layers,
 *   project root, environment and a caller render counter.
 * @returns `{ directories, files, entries, rendered, signature, cutoff }`;
 *   `rendered.text` is the exact section body and `rendered.files` reports one
 *   status per present candidate.
 */
export function collectInstructions(cwd, settings, options = {}) {
  return readPlannedInstructions(planInstructions(cwd, settings, options), options)
}

/**
 * Build the per-Agent section mount.
 * @param settings - resolved plugin settings.
 * @param options - probe, diagnostics sink, prebuilt layers/projectRoot, cutoff,
 *   merged `instructions.disable` result and an optional render counter.
 * @returns A Cordis plugin object mounted into an Agent context.
 */
export function createInstructionsMount(settings, options = {}) {
  const probe = options.probe ?? nodeProbe()
  const onDiagnostics = options.onDiagnostics
  return {
    name: 'pms/instructions',
    inject: ['systemPrompt'],
    apply(ctx) {
      const workingDirectory = ctx.get('workingDirectory')
      const cache = { signature: undefined, text: '' }
      /** Layer snapshots for callers that did not supply the host snapshot. */
      const snapshots = new Map()
      let lastFailure
      const policyFiles = settings.policyFiles ?? ['.dsh/pms.yml']
      const rootMarkers = settings.rootMarkers ?? ['.git']
      /* A cached snapshot is only reusable while the strategy files and root
         markers of its chain are unchanged. The prompt signature covers the
         rendered result; this covers the layer decisions themselves, so a
         policy edit still reorders or cuts the segment without a remount. */
      const layerState = (snapshot) => snapshot.chain.map((level) => {
        const policies = policyFiles.map((name) => {
          const info = typeof probe.stat === 'function' ? probe.stat(join(level.id, name)) : undefined
          return info === undefined
            ? `${name}:-`
            : `${name}:${info.size}:${info.mtimeMs}:${info.ino ?? ''}`
        })
        const markers = rootMarkers.map((name) => (probe.exists(join(level.id, name)) ? '1' : '0'))
        return `${level.id}|${policies.join(',')}|${markers.join(',')}`
      }).join('\n')
      const layersFor = (cwd) => {
        if (options.layers !== undefined) {
          return { layers: options.layers, projectRoot: options.projectRoot, disabled: options.disabled }
        }
        const key = resolve(cwd)
        const cached = snapshots.get(key)
        if (cached !== undefined && cached.state === layerState(cached.snapshot)) return cached.value
        const snapshot = buildLayers(cwd, {
          boundary: settings.boundary,
          rootMarkers: settings.rootMarkers,
          maxDepth: settings.maxDepth,
          includeBoundary: settings.includeBoundary === true,
          policyFiles: settings.policyFiles,
          probe,
          parseDocument: options.parseDocument ?? settings.parseDocument ?? defaultParseDocument,
          env: options.env ?? settings.env,
          realpath: options.realpath
        })
        const value = {
          layers: snapshot.layers,
          projectRoot: snapshot.projectRoot,
          disabled: snapshot.effective.instructions.disable === true
        }
        snapshots.set(key, { state: layerState(snapshot), value, snapshot })
        return value
      }
      const text = (context) => {
        try {
          const cwd = effectiveWorkingDirectory(workingDirectory, context?.agent?.session)
          if (typeof cwd !== 'string') return cache.text
          const chosen = layersFor(cwd)
          const planned = planInstructions(cwd, settings, {
            probe,
            layers: chosen.layers,
            projectRoot: chosen.projectRoot,
            cutoff: options.cutoff,
            disabled: options.disabled !== undefined ? options.disabled : chosen.disabled,
            instructionFiles: options.instructionFiles,
            localInstructionFiles: options.localInstructionFiles,
            parseDocument: options.parseDocument,
            env: options.env
          })
          /* The metadata signature is checked before any body read or render. */
          if (planned.signature === cache.signature) return cache.text
          const collected = readPlannedInstructions(planned, { render: options.render })
          if (!planned.disabled && collected.unreadable.length > 0) {
            /* A failed read is not a stable result: keep the last good text and
               leave the signature unset so the next assembly retries. */
            onDiagnostics?.({ cwd, ...collected })
            return cache.text
          }
          cache.signature = planned.signature
          cache.text = collected.rendered.text
          onDiagnostics?.({ cwd, ...collected })
          return cache.text
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (message !== lastFailure) {
            lastFailure = message
            ctx.logger.warn(`dsh-pms: ancestor instructions unavailable: ${message}`)
          }
          return cache.text
        }
      }
      ctx.systemPrompt.section({
        name: SECTION_NAME,
        order: settings.instructions.order,
        interpolate: false,
        text
      })
    }
  }
}
