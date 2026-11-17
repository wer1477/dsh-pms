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
 * The section resolves synchronously, so each assembly only stats the candidates
 * and re-reads bodies when their metadata signature moved. The settings panel
 * reuses {@link collectInstructions} to report exactly what the section renders.
 *
 * @module dsh-pms/instructions
 */
import { join } from 'node:path'
import { renderAgentInstructions } from '@deepseek-ai/dsh-agent-instructions'
import { nodeProbe, uncoveredDirectories } from './chain.js'
import { DEFAULT_INSTRUCTION_FILES, DEFAULT_LOCAL_INSTRUCTION_FILES } from './layers.js'
import { effectiveWorkingDirectory } from './working-directory.js'

/** Prompt section name this plugin owns. */
export const SECTION_NAME = 'project:pms-instructions'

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
 * Resolve, read and render the ancestor instruction segment.
 *
 * @param cwd - session working directory.
 * @param settings - resolved plugin settings.
 * @param options - optional probe and candidate names.
 * @returns `{ directories, files, rendered }`; `rendered.text` is the exact
 *   section body and `rendered.truncated` reports whether the budget cut it.
 */
export function collectInstructions(cwd, settings, options = {}) {
  const probe = options.probe ?? nodeProbe()
  const candidates = {
    instructionFiles: options.instructionFiles ?? DEFAULT_INSTRUCTION_FILES,
    localInstructionFiles: options.localInstructionFiles ?? DEFAULT_LOCAL_INSTRUCTION_FILES
  }
  const directories = uncoveredDirectories(cwd, {
    boundary: settings.boundary,
    rootMarkers: settings.rootMarkers,
    maxDepth: settings.maxDepth,
    probe
  })
  const signatureOptions = { ...candidates, probe }
  const files = readInstructions(directories, {
    ...signatureOptions,
    maxSourceBytes: settings.instructions.maxSourceBytes
  })
  const rendered = renderAgentInstructions(files, { maxBytes: settings.instructions.maxBytes })
  return { directories, files, rendered, signature: signatureOf(directories, signatureOptions) }
}

/**
 * Build the per-Agent section mount.
 * @param settings - resolved plugin settings.
 * @param options - optional probe and diagnostics sink.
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
          const collected = collectInstructions(cwd, settings, { probe })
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
