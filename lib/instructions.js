/**
 * The prompt segment dsh-pms owns: the instruction levels above the shipped
 * provider's project root.
 *
 * `@deepseek-ai/dsh-agent-instructions` loads the user-global file plus the chain
 * from the nearest root marker down to the working directory, and injects it as
 * an inbox message on every step. dsh-pms must not duplicate that: it contributes
 * exactly the complement — the directories strictly between the boundary and the
 * shipped project root — through `ctx.systemPrompt.section()`, so the broadest
 * rules still read first and no file is injected twice.
 *
 * The complement is not enough on its own: `.dsh/pms.yml` can say
 * `inherit: false` at a level inside the shipped provider's segment, and every
 * instruction above that level must disappear too. {@link collectInstructions}
 * therefore asks the layer engine for the nearest cutoff and drops ancestor
 * directories before rendering.
 *
 * The section resolves synchronously, so each assembly only stats the candidates
 * and re-reads bodies when their metadata signature moved. The settings panel
 * reuses {@link collectInstructions} to report exactly what the section renders.
 *
 * @module dsh-pms/instructions
 */
import { join } from 'node:path'
import { nodeProbe, uncoveredDirectories } from './chain.js'
import {
  DEFAULT_INSTRUCTION_FILES,
  DEFAULT_LOCAL_INSTRUCTION_FILES,
  cutoffOfLayers,
  inheritanceCutoff,
  instructionsDisabledOfLayers
} from './layers.js'
import { isSameOrChild } from './platform.js'
import { effectiveWorkingDirectory } from './working-directory.js'

/** Prompt section name this plugin owns. */
export const SECTION_NAME = 'project:pms-instructions'
/** Fallback budget when a caller supplies no `instructions` object. */
const FALLBACK_MAX_BYTES = 32768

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
 * Enumerate candidate paths in load order: broadest level first, base names
 * before local overlays within a level.
 * @param directories - uncovered directories, broadest first.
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
 * Metadata-only fingerprint of every present candidate.
 * @param directories - uncovered directories, broadest first.
 * @param options - candidates and probe.
 * @returns A stable fingerprint; empty when nothing is present.
 */
export function signatureOf(directories, options) {
  const parts = []
  for (const candidate of candidatePaths(directories, options)) {
    const info = options.probe.stat(candidate.path)
    if (info === undefined) continue
    parts.push(`${candidate.path}\u0000${info.size}\u0000${info.mtimeMs}`)
  }
  return parts.join('\n')
}

/**
 * Read the present candidate files, broadest first.
 *
 * A file larger than the source cap is skipped, and a file whose trimmed content
 * repeats an earlier file in the same directory is dropped — the shipped
 * provider's same-directory deduplication.
 *
 * @param directories - uncovered directories, broadest first.
 * @param options - candidates, source cap and probe.
 * @returns Files accepted by the shipped renderer.
 */
function readInstructions(directories, options) {
  const files = []
  const seenByDirectory = new Map()
  for (const candidate of candidatePaths(directories, options)) {
    const info = options.probe.stat(candidate.path)
    if (info === undefined || info.size > options.maxSourceBytes) continue
    let content
    try {
      content = options.probe.readText(candidate.path)
    } catch {
      continue
    }
    const digest = content.trim()
    const seen = seenByDirectory.get(candidate.directory) ?? new Set()
    seenByDirectory.set(candidate.directory, seen)
    if (seen.has(digest)) continue
    seen.add(digest)
    files.push({
      absolutePath: candidate.path,
      displayPath: candidate.path,
      content,
      version: { size: info.size, mtimeMs: info.mtimeMs }
    })
  }
  return files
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
 * @param value - text.
 * @param maxBytes - byte budget.
 * @returns The longest prefix whose encoded size fits.
 */
function truncateUtf8(value, maxBytes) {
  const bytes = Buffer.from(value, 'utf8')
  if (bytes.length <= maxBytes) return value
  let end = Math.max(0, Math.trunc(maxBytes))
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
  if (files.length === 0) return { text: '', omitted: [], truncated: [] }
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    return { text: '', omitted: [...files], truncated: [] }
  }
  const fullText = buildInstructionText(files, maxBytes, [], [], INSTRUCTIONS_INTRO)
  if (byteLength(fullText) <= maxBytes) return { text: fullText, omitted: [], truncated: [] }

  for (let start = 1; start < files.length; start++) {
    const included = files.slice(start)
    const omitted = files.slice(0, start).map((file) => ({ absolutePath: file.absolutePath, displayPath: file.displayPath }))
    const suffixText = buildInstructionText(included, maxBytes, omitted, [], INSTRUCTIONS_INTRO)
    if (byteLength(suffixText) <= maxBytes) return { text: suffixText, omitted, truncated: [] }
  }

  const mostSpecific = files.at(-1)
  if (mostSpecific === undefined) return { text: '', omitted: [], truncated: [] }
  const omitted = files.slice(0, -1).map((file) => ({ absolutePath: file.absolutePath, displayPath: file.displayPath }))
  const originalBytes = byteLength(mostSpecific.content)

  for (const intro of [INSTRUCTIONS_INTRO, COMPACT_INSTRUCTIONS_INTRO]) {
    const truncatedFile = truncateToFit(mostSpecific, [], maxBytes, omitted, intro)
    const includedBytes = byteLength(truncatedFile.content)
    const truncated = [{ displayPath: mostSpecific.displayPath, originalBytes, includedBytes }]
    const text = buildInstructionText([truncatedFile], maxBytes, omitted, truncated, intro)
    if (byteLength(text) <= maxBytes) return { text, omitted, truncated }
  }

  const truncated = [{ displayPath: mostSpecific.displayPath, originalBytes, includedBytes: 0 }]
  const compactNotice = escapeInstructionFrameBody(markerText(maxBytes, omitted, truncated))
  const heading = sectionText(withTruncatedContent(mostSpecific, 0))
  const compactWithHeading = escapeInstructionFrameBody([compactNotice, heading].join('\n\n'))
  if (byteLength(compactWithHeading) <= maxBytes) return { text: compactWithHeading, omitted, truncated }
  return {
    text: byteLength(compactNotice) <= maxBytes ? compactNotice : truncateUtf8(compactNotice, maxBytes),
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
 * @returns Normalized rendering.
 */
function renderInstructionText(files, maxBytes) {
  if (files.length === 0) return normalizeRendered({ text: '', omitted: [], truncated: [] })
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
 * Resolve, read and render the ancestor instruction segment.
 *
 * @param cwd - session working directory.
 * @param settings - resolved plugin settings.
 * @param options - probe, candidate names, parser, cutoff or prebuilt layers,
 *   and whether the merged policy disabled instructions.
 * @returns `{ directories, files, rendered, signature, cutoff }`; `rendered.text`
 *   is the exact section body and `rendered.truncated` reports whether the
 *   budget cut it.
 */
export function collectInstructions(cwd, settings, options = {}) {
  const probe = options.probe ?? nodeProbe()
  const instructionSettings = settings.instructions ?? {}
  const candidates = {
    instructionFiles: options.instructionFiles ?? DEFAULT_INSTRUCTION_FILES,
    localInstructionFiles: options.localInstructionFiles ?? DEFAULT_LOCAL_INSTRUCTION_FILES
  }
  const chainOptions = {
    boundary: settings.boundary,
    rootMarkers: settings.rootMarkers,
    maxDepth: settings.maxDepth,
    includeBoundary: settings.includeBoundary,
    policyFiles: settings.policyFiles,
    probe,
    env: options.env ?? settings.env
  }
  let cutoff
  let disabled
  if (options.cutoff !== undefined) {
    cutoff = cutoffDirectory(options.cutoff)
  } else if (options.layers !== undefined) {
    cutoff = cutoffOfLayers(options.layers)?.directory
    disabled = instructionsDisabledOfLayers(options.layers)
  } else {
    const found = inheritanceCutoff(cwd, {
      ...chainOptions,
      parseDocument: options.parseDocument ?? settings.parseDocument ?? defaultParseDocument
    })
    cutoff = found.directory
    disabled = found.instructionsDisabled === true
  }
  if (options.disabled !== undefined) disabled = options.disabled === true
  else if (disabled === undefined) disabled = false
  const discovered = uncoveredDirectories(cwd, chainOptions)
  const directories = cutoff === undefined ? discovered : discovered.filter((directory) => isSameOrChild(directory, cutoff))
  const signatureOptions = { ...candidates, probe }
  const files = readInstructions(directories, {
    ...signatureOptions,
    maxSourceBytes: instructionSettings.maxSourceBytes ?? 1048576
  })
  const rendered = disabled
    ? { text: '', omitted: false, truncated: false, omittedFiles: [], truncatedFiles: [] }
    : renderInstructionText(files, instructionSettings.maxBytes ?? FALLBACK_MAX_BYTES)
  const signature = `${disabled ? '1' : '0'}\u0000${cutoff ?? ''}\u0000${signatureOf(directories, signatureOptions)}`
  return { directories, files, rendered, signature, cutoff }
}

/**
 * Build the per-Agent section mount.
 * @param settings - resolved plugin settings.
 * @param options - probe, diagnostics sink, prebuilt layers, cutoff and the
 *   merged `instructions.disable` result.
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
      let lastFailure
      const text = (context) => {
        try {
          const cwd = effectiveWorkingDirectory(workingDirectory, context?.agent?.session)
          if (typeof cwd !== 'string') return cache.text
          const collected = collectInstructions(cwd, settings, {
            probe,
            layers: options.layers,
            cutoff: options.cutoff,
            disabled: options.disabled
          })
          if (collected.signature === cache.signature) return cache.text
          cache.signature = collected.signature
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
