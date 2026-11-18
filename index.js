/**
 * dsh-pms — layered instructions, MCP servers and skills for the DeepSeek Harness.
 *
 * One package replaces four single-purpose plugins. Three content kinds share a
 * single model: the directory ancestor chain from a configured boundary down to
 * the session working directory, nearest level winning every duplicate. The
 * shipped providers keep what they already own; dsh-pms contributes the chain,
 * the policy layer (`.dsh/pms.yml`) and one settings panel that reports where
 * each contribution came from.
 *
 * The package covers the layer engine, the instructions and skills adapters,
 * the MCP mount and the settings panel (see
 * DevLog/merge-project-plugins-into-dsh-pms/plan.md).
 *
 * @module dsh-pms
 */
import z from '@deepseek-ai/schemastery'
import { nodeProbe } from './lib/chain.js'
import { createInstructionsMount } from './lib/instructions.js'
import { applyPolicy, collectMcpServers } from './lib/mcp.js'
import { createMcpMount } from './lib/mcp-mount.js'
import { PmsPanelGateway } from './lib/panel.js'
import { buildLayers, DEFAULT_MCP_FILES, DEFAULT_POLICY_FILES, DEFAULT_SKILL_DIRS } from './lib/layers.js'
import { createSkillsMount } from './lib/skills.js'
import { loadYaml } from './lib/yaml.js'
import { effectiveWorkingDirectory } from './lib/working-directory.js'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'pms'

/** The mounters live on the host plane; each Agent mount registers its own. */
export const inject = []

/** Directory entries that bound the upward walk, matching the harness project root. */
export const DEFAULT_ROOT_MARKERS = ['.git']
/** Maximum number of parent directories visited above the working directory. */
export const DEFAULT_MAX_DEPTH = 16
export { DEFAULT_MCP_FILES, DEFAULT_POLICY_FILES } from './lib/layers.js'
/** Prompt section name this plugin owns for the boundary-to-project-root segment. */
export const INSTRUCTIONS_SECTION = 'project:pms-instructions'
/** Placement: after the deployment persona, before tool guidance. */
export const DEFAULT_INSTRUCTIONS_ORDER = 100
/** Default byte budget for this plugin's instruction contribution alone. */
export const DEFAULT_MAX_INSTRUCTION_BYTES = 32768

/** User-facing configuration. */
export const Config = z.object({
  skillDirs: z.array(String).default([...DEFAULT_SKILL_DIRS]),
  boundary: z.string().default(''),
  rootMarkers: z.array(String).default([...DEFAULT_ROOT_MARKERS]),
  maxDepth: z.number().default(DEFAULT_MAX_DEPTH),
  includeBoundary: z.boolean().default(false),
  agents: z.string().default('all'),
  policyFiles: z.array(String).default([...DEFAULT_POLICY_FILES]),
  mcpFiles: z.array(String).default([...DEFAULT_MCP_FILES]),
  watch: z.boolean().default(true),
  debug: z.boolean().default(false),
  instructions: z
    .object({
      enabled: z.boolean().default(true),
      maxBytes: z.number().default(DEFAULT_MAX_INSTRUCTION_BYTES),
      maxSourceBytes: z.number().default(1048576),
      order: z.number().default(DEFAULT_INSTRUCTIONS_ORDER)
    })
    .default({})
})

/**
 * Resolve the plugin configuration into the shape the mounters consume.
 * @param config - plugin configuration; every field is optional here.
 * @returns Resolved settings with defaults applied.
 */
export function resolveSettings(config = {}) {
  return {
    boundary: config?.boundary ?? '',
    rootMarkers: config?.rootMarkers ?? [...DEFAULT_ROOT_MARKERS],
    maxDepth: config?.maxDepth ?? DEFAULT_MAX_DEPTH,
    includeBoundary: config?.includeBoundary === true,
    agents: config?.agents === 'root' ? 'root' : 'all',
    policyFiles: config?.policyFiles ?? [...DEFAULT_POLICY_FILES],
    mcpFiles: config?.mcpFiles ?? [...DEFAULT_MCP_FILES],
    skillDirs: config?.skillDirs ?? [...DEFAULT_SKILL_DIRS],
    watch: config?.watch !== false,
    debug: config?.debug === true,
    instructions: {
      enabled: config?.instructions?.enabled !== false,
      maxBytes: config?.instructions?.maxBytes ?? DEFAULT_MAX_INSTRUCTION_BYTES,
      maxSourceBytes: config?.instructions?.maxSourceBytes ?? 1048576,
      order: config?.instructions?.order ?? DEFAULT_INSTRUCTIONS_ORDER
    }
  }
}

/**
 * Mount the layered configuration plugin.
 * @param ctx - Host plugin context owning the lifecycle.
 * @param config - plugin configuration; every field is optional.
 */
export async function apply(ctx, config = {}) {
  const settings = resolveSettings(config)
  const line = `loaded (boundary=${settings.boundary || '(unset)'})`
  ctx.logger.info(`dsh-pms: ${line}`)
  /* A one-shot run (headless) shows no logger output, so a debug profile also
     writes the activation line where the operator sees it. */
  const trace = settings.debug ? (message) => process.stderr.write(`dsh-pms: ${message}\n`) : () => {}
  settings.trace = settings.debug ? trace : undefined
  if (settings.debug) trace(line)
  const probe = nodeProbe()
  let parseDocument
  try {
    const yaml = await loadYaml()
    parseDocument = (text, path) => (/\\.json$/i.test(path) ? JSON.parse(text) : yaml.parse(text))
  } catch (error) {
    ctx.logger.warn(`dsh-pms: ${messageOf(error)}; only JSON configuration will be read`)
    trace(`yaml unavailable: ${messageOf(error)}`)
    parseDocument = (text, path) => {
      if (!/\\.json$/i.test(path)) throw new Error('YAML support is unavailable')
      return JSON.parse(text)
    }
  }
  /* The panel remote is mounted once on the host plane; it resolves the
     directory from the requested argument or the most recent live session. */
  ctx.plugin(PmsPanelGateway, { settings, parseDocument })
  settings.parseDocument = parseDocument
  const workingDirectory = ctx.get('workingDirectory')
  /** Live per-Agent mounts, disposed with their Agent. */
  const mounted = new Map()
  /** Live Agents by session id, so a directory move can find the Agent it moved. */
  const liveAgents = new Map()
  /** Serialized remounts per Agent. */
  const remounting = new Map()

  /**
   * Resolve the layered configuration and mount the three adapters for one Agent.
   * @param agent - the Agent created or moved.
   */
  const mountAgent = (agent) => {
    if (settings.agents === 'root' && isChildAgent(agent)) return
    const cwd = effectiveWorkingDirectory(workingDirectory, agent.session)
    const fibers = []
    if (settings.instructions.enabled) {
      fibers.push(
        agent.ctx.plugin(
          createInstructionsMount(settings, {
            onDiagnostics: ({ cwd: resolved, directories, files, rendered }) => {
              trace(`session ${agent.session.id} instructions cwd=${resolved} levels=${directories.length} files=${files.length} bytes=${rendered.text.length}`)
            }
          })
        )
      )
    }
    fibers.push(agent.ctx.plugin(createSkillsMount(settings)))
    if (typeof cwd === 'string' && cwd.length > 0) {
      try {
        const snapshot = buildLayers(cwd, {
          boundary: settings.boundary,
          rootMarkers: settings.rootMarkers,
          maxDepth: settings.maxDepth,
          includeBoundary: settings.includeBoundary,
          policyFiles: settings.policyFiles,
          mcpFiles: settings.mcpFiles,
          skillDirs: settings.skillDirs,
          probe,
          parseDocument
        })
        for (const warning of snapshot.warnings) trace(warning)
        const collected = collectMcpServers(snapshot.layers, {
          probe,
          parseYaml: (text) => parseDocument(text, 'inline.yml'),
          env: process.env,
          onMissing: (variable, path) => trace(`${path}: environment variable ${variable} is unset`)
        })
        const { servers } = applyPolicy(collected.entries, snapshot.layers, snapshot.effective.mcp.disable)
        fibers.push(agent.ctx.plugin(createMcpMount({ agent, servers, trace })))
        trace(
          `session ${agent.session.id} mcp servers=${servers.length} disabled=${snapshot.effective.mcp.disable.length}`
        )
      } catch (error) {
        ctx.logger.warn(`dsh-pms: session ${agent.session.id} has no MCP layer: ${messageOf(error)}`)
        trace(`session ${agent.session.id} mcp layer failed: ${messageOf(error)}`)
      }
    }
    mounted.set(agent, { fibers, cwd })
  }

  /** Tear this Agent's mounts down and mount them again. */
  const remount = (agent) => {
    const previous = remounting.get(agent) ?? Promise.resolve()
    const next = previous
      .then(async () => {
        if (liveAgents.get(agent.session.id) !== agent) return
        const state = mounted.get(agent)
        if (state === undefined) return
        mounted.delete(agent)
        for (const fiber of state.fibers) {
          try {
            await fiber?.dispose?.()
          } catch (error) {
            trace(`dispose failed: ${messageOf(error)}`)
          }
        }
        mountAgent(agent)
      })
      .catch((error) => {
        ctx.logger.warn(`dsh-pms: remount of session ${agent.session.id} failed: ${messageOf(error)}`)
      })
      .finally(() => {
        if (remounting.get(agent) === next) remounting.delete(agent)
      })
    remounting.set(agent, next)
    return next
  }

  ctx.on('agent/created', ({ agent }) => {
    liveAgents.set(agent.session.id, agent)
    try {
      mountAgent(agent)
    } catch (error) {
      ctx.logger.warn(`dsh-pms: session ${agent.session.id} is not mounted: ${messageOf(error)}`)
    }
  })
  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'working-directory/change') return
    const agent = liveAgents.get(session.id)
    if (agent === undefined) return
    const cwd = effectiveWorkingDirectory(workingDirectory, session)
    const state = mounted.get(agent)
    if (state !== undefined && state.cwd === cwd) return
    void remount(agent)
  })
  ctx.on('agent/disposed', ({ agent }) => {
    liveAgents.delete(agent.session.id)
    const state = mounted.get(agent)
    if (state === undefined) return
    mounted.delete(agent)
    for (const fiber of state.fibers) {
      Promise.resolve(fiber?.dispose?.()).catch((error) => {
        ctx.logger.warn(`dsh-pms: cleanup for session ${agent.session.id} failed: ${messageOf(error)}`)
      })
    }
  })
  ctx.effect(() => () => {
    mounted.clear()
    liveAgents.clear()
    remounting.clear()
  }, 'pms.lifecycle')
}

/**
 * Whether an Agent is a delegation child rather than a top-level session.
 * @param agent - candidate Agent.
 * @returns True when the session records a non-zero delegation depth.
 */
function isChildAgent(agent) {
  const depth = agent.session?.header?.delegationDepth
  return typeof depth === 'number' && depth > 0
}

/**
 * Render an unknown thrown value as one line.
 * @param error - thrown value.
 * @returns Its message.
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
