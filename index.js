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
import { globalConfigPath, resolveEffectiveConfig, watchGlobalConfig } from './lib/global-config.js'
import { createInstructionsMount } from './lib/instructions.js'
import { applyPolicy, collectMcpServers } from './lib/mcp.js'
import { DISCLOSURE_RECORD, createDisclosureStore, disclosurePayload } from './lib/mcp-disclosure.js'
import { createMcpMount } from './lib/mcp-mount.js'
import { PmsPanelGateway } from './lib/panel.js'
import { resolveDshHome } from './lib/platform.js'
import { profileServerRows } from './lib/profile-servers.js'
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
  mcpLazyLoading: z
    .object({
      enabled: z.boolean().default(true),
      eagerServers: z.array(String).default([])
    })
    .default({}),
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
    mcpLazyLoading: {
      enabled: config?.mcpLazyLoading?.enabled !== false,
      eagerServers: Array.isArray(config?.mcpLazyLoading?.eagerServers)
        ? config.mcpLazyLoading.eagerServers.filter((name) => typeof name === 'string' && name.trim().length > 0).map((name) => name.trim())
        : []
    },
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
  let effective
  try {
    effective = resolveEffectiveConfig(config)
  } catch (error) {
    ctx.logger.warn(`dsh-pms: global configuration unavailable: ${messageOf(error)}`)
    effective = fallbackEffectiveConfig(config)
  }
  const settings = resolveSettings({
    ...config,
    boundary: effective.boundary,
    includeBoundary: effective.includeBoundary,
    mcpLazyLoading: effective.mcpLazyLoading
  })
  settings.globalConfig = effective
  settings.env = process.env
  for (const warning of effective.warnings ?? []) ctx.logger.warn(`dsh-pms: ${warning}`)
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
    parseDocument = (text, path) => (/\.json$/i.test(path) ? JSON.parse(text) : yaml.parse(text))
  } catch (error) {
    ctx.logger.warn(`dsh-pms: ${messageOf(error)}; only JSON configuration will be read`)
    trace(`yaml unavailable: ${messageOf(error)}`)
    parseDocument = (text, path) => {
      if (!/\.json$/i.test(path)) throw new Error('YAML support is unavailable')
      return JSON.parse(text)
    }
  }
  settings.parseDocument = parseDocument
  const dshHome = resolveDshHome(process.env)
  const workingDirectory = ctx.get('workingDirectory')
  /** Live per-Agent mounts, disposed with their Agent. */
  const mounted = new Map()
  /** Live Agents by session id, so a directory move can find the Agent it moved. */
  const liveAgents = new Map()
  /** Serialized remounts per Agent. */
  const remounting = new Map()
  /** One disclosure set for the process, keyed by session and restored on mount. */
  let disclosureWarningShown = false
  const disclosure = createDisclosureStore({
    persist: (sessionId, added) => {
      const live = liveAgents.get(sessionId)
      if (live === undefined) return
      void persistDisclosureRecord(live.session, added).catch((error) => {
        if (disclosureWarningShown) return
        disclosureWarningShown = true
        ctx.logger.warn(`dsh-pms: MCP disclosure cannot be written to the session log: ${messageOf(error)}`)
      })
    },
    onError: (error) => trace(`disclosure listener failed: ${messageOf(error)}`)
  })

  /** Options shared by every layer-engine call in this mount. */
  const layerOptions = () => ({
    boundary: settings.boundary,
    rootMarkers: settings.rootMarkers,
    maxDepth: settings.maxDepth,
    includeBoundary: settings.includeBoundary,
    policyFiles: settings.policyFiles,
    mcpFiles: settings.mcpFiles,
    skillDirs: settings.skillDirs,
    probe,
    parseDocument,
    env: process.env
  })

  /**
   * Resolve the layered configuration and mount the three adapters for one Agent.
   * @param agent - the Agent created or moved.
   */
  const mountAgent = (agent) => {
    if (settings.agents === 'root' && isChildAgent(agent)) return
    const cwd = effectiveWorkingDirectory(workingDirectory, agent.session)
    const fibers = []
    let snapshot
    if (typeof cwd === 'string' && cwd.length > 0) {
      try {
        snapshot = buildLayers(cwd, layerOptions())
        for (const warning of snapshot.warnings) trace(warning)
      } catch (error) {
        ctx.logger.warn(`dsh-pms: session ${agent.session.id} has no layer snapshot: ${messageOf(error)}`)
        trace(`session ${agent.session.id} layer snapshot failed: ${messageOf(error)}`)
      }
    }
    if (settings.instructions.enabled) {
      fibers.push(
        agent.ctx.plugin(
          createInstructionsMount(settings, {
            layers: snapshot?.layers,
            disabled: snapshot?.effective.instructions.disable === true,
            onDiagnostics: ({ cwd: resolved, directories, files, rendered }) => {
              trace(`session ${agent.session.id} instructions cwd=${resolved} levels=${directories.length} files=${files.length} bytes=${rendered.text.length}`)
            }
          })
        )
      )
    }
    fibers.push(agent.ctx.plugin(createSkillsMount(settings)))
    if (snapshot !== undefined) {
      try {
        const collected = collectMcpServers(snapshot.layers, {
          probe,
          parseYaml: (text) => parseDocument(text, 'inline.yml'),
          env: process.env,
          onMissing: (variable, path) => trace(`${path}: environment variable ${variable} is unset`)
        })
        const { servers, withheld } = applyPolicy(collected.entries, snapshot.layers, snapshot.effective.mcp.disable)
        let globals = []
        try {
          const owned = new Set([...servers, ...withheld].map((server) => server.serverName))
          globals = profileServerRows(ctx.loader?.entries?.() ?? [], owned)
        } catch (error) {
          trace(`profile MCP rows unavailable: ${messageOf(error)}`)
        }
        fibers.push(agent.ctx.plugin(createMcpMount({
          settings,
          agent,
          servers,
          globals,
          /* A disable list also names profile rows; the mount hides those tools
             from this Agent instead of leaving the global registration visible. */
          disabled: snapshot.effective.mcp.disable,
          dshHome,
          disclosure,
          trace
        })))
        trace(
          `session ${agent.session.id} mcp servers=${servers.length} profile=${globals.length} disabled=${snapshot.effective.mcp.disable.length} lazy=${settings.mcpLazyLoading.enabled}`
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

  /* `$DSH_HOME/pms.yml` is written by the user (or a later phase of the panel),
     so a change must take effect without restarting DSH: recompute the effective
     configuration, notify listeners and remount every live Agent. Remounts are
     serialized per Agent, so a burst of file events cannot interleave. */
  let reloading = Promise.resolve()
  /**
   * Recompute the global configuration and remount live Agents when needed.
   *
   * `options.force` is used by a layer-policy write: `.dsh/pms.yml` does not
   * change `$DSH_HOME/pms.yml`, so an "unchanged global config" check would
   * skip the remount that makes the new `inherit` value visible to the adapters.
   *
   * @param options - `{ force }` to remount even without a global change.
   * @returns A promise settling after the reload attempt.
   */
  const reload = (options = {}) => {
    reloading = reloading
      .then(() => {
        const next = resolveEffectiveConfig(config)
        for (const warning of next.warnings ?? []) ctx.logger.warn(`dsh-pms: ${warning}`)
        if (options?.force !== true && sameEffectiveConfig(settings.globalConfig, next)) return
        settings.boundary = next.boundary
        settings.includeBoundary = next.includeBoundary
        settings.mcpLazyLoading = next.mcpLazyLoading
        settings.globalConfig = next
        const message = `global configuration reloaded (boundary=${next.boundary || '(unset)'})`
        ctx.logger.info(`dsh-pms: ${message}`)
        trace(message)
        try {
          ctx.emit('pms/config-changed', { config: next, settings })
        } catch (error) {
          trace(`config listeners failed: ${messageOf(error)}`)
        }
        for (const agent of [...liveAgents.values()]) void remount(agent)
      })
      .catch((error) => {
        ctx.logger.warn(`dsh-pms: global configuration reload failed: ${messageOf(error)}`)
      })
    return reloading
  }
  const watcher = settings.watch
    ? watchGlobalConfig(process.env, reload, {
        onError: (error) => ctx.logger.warn(`dsh-pms: global configuration watch failed: ${messageOf(error)}`)
      })
    : undefined

  /* The panel remote is mounted once on the host plane; it resolves the
     directory from the requested argument or the most recent live session. Its
     setting writes go through the same reload path as the file watcher. */
  ctx.plugin(PmsPanelGateway, {
    settings,
    parseDocument,
    pluginConfig: config,
    logger: ctx.logger,
    onConfigChanged: (options) => reload(options)
  })

  ctx.effect(() => () => {
    watcher?.close()
    /* Dispose every per-Agent fiber before dropping the map: an unload or a
       re-apply would otherwise leave the old `mcp_search` registration and a
       connector still bound to the previous settings. One failing fiber must
       not keep the remaining ones alive. */
    for (const state of mounted.values()) {
      for (const fiber of state.fibers) {
        try {
          Promise.resolve(fiber?.dispose?.()).catch((error) => {
            trace(`dispose failed: ${messageOf(error)}`)
          })
        } catch (error) {
          trace(`dispose failed: ${messageOf(error)}`)
        }
      }
    }
    mounted.clear()
    liveAgents.clear()
    remounting.clear()
  }, 'pms.lifecycle')
}

/**
 * Append one disclosure record to a live session log.
 *
 * `appendPluginRecord` is the harness API for an `ignorable`, non-surface
 * record; it is imported lazily so an older harness that lacks it degrades to
 * in-process disclosure instead of failing plugin activation.
 * @param session - live session.
 * @param added - names newly disclosed.
 * @returns A promise that resolves after the record is committed.
 */
async function persistDisclosureRecord(session, added) {
  const api = await import('@deepseek-ai/dsh-session')
  if (typeof api.appendPluginRecord !== 'function') {
    throw new Error('@deepseek-ai/dsh-session does not expose appendPluginRecord')
  }
  api.appendPluginRecord(session, DISCLOSURE_RECORD, disclosurePayload(added))
}

/**
 * Built-in fallback when the global configuration cannot even be read.
 * @param config - Cordis plugin configuration.
 * @returns The shape `resolveEffectiveConfig` normally produces.
 */
function fallbackEffectiveConfig(config) {
  const lazy = config?.mcpLazyLoading
  return {
    boundary: typeof config?.boundary === 'string' ? config.boundary : '',
    includeBoundary: config?.includeBoundary === true,
    mcpLazyLoading: {
      enabled: lazy?.enabled !== false,
      eagerServers: Array.isArray(lazy?.eagerServers)
        ? lazy.eagerServers.filter((name) => typeof name === 'string' && name.trim().length > 0).map((name) => name.trim())
        : []
    },
    sources: {
      boundary: 'plugin',
      includeBoundary: 'plugin',
      mcpLazyLoading: { enabled: 'plugin', eagerServers: 'plugin' }
    },
    path: globalConfigPath(process.env),
    exists: false,
    warnings: []
  }
}

/**
 * Whether two effective configurations differ in a field a mount consumes.
 * @param left - previous effective configuration.
 * @param right - reloaded effective configuration.
 * @returns True when a remount is warranted.
 */
function sameEffectiveConfig(left, right) {
  if (left === undefined || right === undefined) return false
  if (left.boundary !== right.boundary) return false
  if (left.includeBoundary !== right.includeBoundary) return false
  if (left.mcpLazyLoading?.enabled !== right.mcpLazyLoading?.enabled) return false
  const a = left.mcpLazyLoading?.eagerServers ?? []
  const b = right.mcpLazyLoading?.eagerServers ?? []
  return a.length === b.length && a.every((name, index) => name === b[index])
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
