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
import { createMcpDiagnostics } from './lib/mcp-diagnostics.js'
import { createMcpMount } from './lib/mcp-mount.js'
import { createMcpTelemetry } from './lib/mcp-telemetry.js'
import { collectSensitiveValues, redactSensitive } from './lib/endpoint-summary.js'
import { PmsPanelGateway } from './lib/panel.js'
import { isSamePath, resolveDshHome } from './lib/platform.js'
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
  /** Adapter kinds whose queued request was superseded by a newer revision. */
  const staleKinds = new Map()
  /** Agents whose `agent/disposed` event already fired. */
  const disposedAgents = new WeakSet()
  /** In-flight cleanup promises; plugin disposal waits for them. */
  const cleanupTasks = new Set()
  /** Connection status and profile-shadow telemetry shared with the panel. */
  const telemetry = createMcpTelemetry()
  /** Runtime MCP resolution/startup diagnostics shared with the panel. */
  const diagnostics = createMcpDiagnostics()
  /** True once the host plugin starts unloading. */
  let pluginDisposed = false
  /** Increments for every effective configuration actually applied. */
  let configRevision = 0
  /** Signature of the last configuration every live Agent applied successfully. */
  let appliedSignature
  /** Last failed application, kept so the same version can be retried. */
  let lastFailure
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
   * Register an in-flight cleanup so plugin disposal can wait for it.
   * @param promise - cleanup work.
   * @param label - diagnostic label.
   * @returns The guarded cleanup promise.
   */
  const trackCleanup = (promise, label) => {
    const task = Promise.resolve(promise).catch((error) => {
      trace(`${label}: ${messageOf(error)}`)
    })
    cleanupTasks.add(task)
    void task.finally(() => cleanupTasks.delete(task))
    return task
  }

  /**
   * Dispose one fiber, isolating synchronous throws and asynchronous rejections.
   * @param fiber - plugin fiber or handle.
   * @param label - diagnostic label.
   * @returns A promise that always resolves.
   */
  const disposeFiber = (fiber, label) => {
    if (fiber === undefined || fiber === null) return Promise.resolve()
    try {
      return Promise.resolve(fiber.dispose?.()).catch((error) => {
        trace(`${label} dispose failed: ${messageOf(error)}`)
      })
    } catch (error) {
      trace(`${label} dispose failed: ${messageOf(error)}`)
      return Promise.resolve()
    }
  }

  /**
   * Whether an Agent can still receive a mount.
   * @param agent - candidate Agent.
   * @returns True while the Agent is live and the plugin is active.
   */
  const isAgentLive = (agent) =>
    !pluginDisposed &&
    !disposedAgents.has(agent) &&
    liveAgents.get(agent.session.id) === agent

  /**
   * Whether a queued remount still belongs to the current configuration.
   * @param agent - Agent the remount targets.
   * @param revision - configuration revision captured by the request.
   * @returns True when it is safe to continue.
   */
  const canContinue = (agent, revision) => isAgentLive(agent) && revision === configRevision

  /**
   * The live working directory for one Agent.
   * @param agent - Agent.
   * @returns An absolute directory, or `undefined`.
   */
  const cwdOf = (agent) => {
    const cwd = effectiveWorkingDirectory(workingDirectory, agent.session)
    return typeof cwd === 'string' && cwd.length > 0 ? cwd : undefined
  }

  /**
   * Build the layer snapshot for one Agent.
   * @param agent - Agent.
   * @param cwd - its working directory.
   * @returns `{ snapshot }` or `{ snapshot: undefined, error }`.
   */
  const resolveSnapshot = (agent, cwd) => {
    if (typeof cwd !== 'string' || cwd.length === 0) return { snapshot: undefined }
    try {
      const snapshot = buildLayers(cwd, layerOptions())
      for (const warning of snapshot.warnings) trace(warning)
      return { snapshot }
    } catch (error) {
      ctx.logger.warn(`dsh-pms: session ${agent.session.id} has no layer snapshot: ${messageOf(error)}`)
      trace(`session ${agent.session.id} layer snapshot failed: ${messageOf(error)}`)
      return { snapshot: undefined, error: messageOf(error) }
    }
  }

  /**
   * Build one adapter plugin for an Agent.
   * @param kind - `instructions`, `skills` or `mcp`.
   * @param agent - target Agent.
   * @param snapshot - layer snapshot, when one was built.
   * @param cwd - working directory.
   * @returns A mounted fiber, or `undefined` when the adapter is disabled.
   */
  const createAdapter = (kind, agent, snapshot, cwd) => {
    if (kind === 'instructions') {
      if (!settings.instructions.enabled) return undefined
      return agent.ctx.plugin(
        createInstructionsMount(settings, {
          layers: snapshot?.layers,
          projectRoot: snapshot?.projectRoot,
          disabled: snapshot === undefined ? undefined : snapshot.effective.instructions.disable === true,
          onDiagnostics: ({ cwd: resolved, directories, files, rendered }) => {
            trace(`session ${agent.session.id} instructions cwd=${resolved} levels=${directories.length} files=${files.length} bytes=${Buffer.byteLength(rendered.text, 'utf8')}`)
          }
        })
      )
    }
    if (kind === 'skills') {
      return agent.ctx.plugin(createSkillsMount(settings, {
        layers: snapshot?.layers,
        cwd,
        disabled: snapshot?.effective.skills.disable
      }))
    }
    if (kind !== 'mcp' || snapshot === undefined) return undefined
    const sessionId = agent.session.id
    /* A fresh MCP mount starts a fresh diagnostic generation for this session;
       a stale startup failure from an earlier mount must not stick to the row,
       and a pending connection that settles after exit cannot write back. */
    const generation = diagnostics.begin(sessionId, cwd)
    const report = (record) => diagnostics.report({ ...record, sessionId, cwd, generation })
    let secrets = []
    try {
      const collected = collectMcpServers(snapshot.layers, {
        probe,
        parseYaml: (text) => parseDocument(text, 'inline.yml'),
        env: process.env,
        onMissing: (variable, path) => report({
          stage: 'resolve',
          level: 'warn',
          message: `${path}: environment variable ${variable} is unset; the reference resolves to an empty string`
        })
      })
      const { servers, withheld } = applyPolicy(collected.entries, snapshot.layers, snapshot.effective.mcp.disable)
      let globals = []
      try {
        const owned = new Set([...servers, ...withheld].map((server) => server.serverName))
        globals = profileServerRows(ctx.loader?.entries?.() ?? [], owned)
      } catch (error) {
        trace(`profile MCP rows unavailable: ${messageOf(error)}`)
      }
      /* A warning can quote a malformed line; redact every value the resolved
         rows treat as a secret before it reaches the panel store. */
      try {
        secrets = collectSensitiveValues([...servers, ...withheld, ...globals].map((server) => server.config), process.env)
      } catch {
        secrets = []
      }
      for (const warning of collected.warnings) {
        report({ stage: 'resolve', level: 'warn', message: redactSensitive(warning, secrets) })
      }
      const fiber = agent.ctx.plugin(createMcpMount({
        settings,
        agent,
        servers,
        globals,
        /* A disable list also names profile rows; the mount hides those tools
           from this Agent instead of leaving the global registration visible. */
        disabled: snapshot.effective.mcp.disable,
        dshHome,
        disclosure,
        trace,
        onServerFiber: (serverName, mountedFiber) => telemetry.track(serverName, mountedFiber),
        onServerUnmount: (serverName, mountedFiber) => telemetry.untrack(serverName, mountedFiber),
        onServerReady: (serverName) => diagnostics.clearServer(sessionId, serverName, generation),
        onDiagnostic: (record) => report(record),
        reportShadowed: (sessionIdValue, names) => telemetry.setShadowed(sessionIdValue, names)
      }))
      trace(
        `session ${sessionId} mcp servers=${servers.length} profile=${globals.length} disabled=${snapshot.effective.mcp.disable.length} lazy=${settings.mcpLazyLoading.enabled}`
      )
      return fiber
    } catch (error) {
      const detail = redactSensitive(messageOf(error), secrets)
      report({ stage: 'mount', level: 'error', message: detail })
      ctx.logger.warn(`dsh-pms: session ${sessionId} mcp mount failed: ${detail}`)
      throw error
    }
  }

  /**
   * Mount the requested adapters for one Agent without touching the others.
   * @param agent - the Agent created, moved or updated.
   * @param options - `kinds`, `revision` and an optional existing state.
   * @returns `{ state, errors }`, or `undefined` when the Agent is no longer live.
   */
  const mountAgent = (agent, options = {}) => {
    if (!isAgentLive(agent)) return undefined
    if (settings.agents === 'root' && isChildAgent(agent)) return undefined
    const cwd = cwdOf(agent)
    const { snapshot, error: snapshotError } = resolveSnapshot(agent, cwd)
    const kinds = normalizeKinds(options.kinds)
    const state = options.state ?? {
      fibers: new Map(),
      cwd,
      revision: options.revision ?? configRevision,
      apply: { state: 'applied', kinds: [] },
      failedKinds: new Set(),
      failedReasons: new Map()
    }
    if (!(state.failedKinds instanceof Set)) state.failedKinds = new Set()
    if (!(state.failedReasons instanceof Map)) state.failedReasons = new Map()
    const errors = []
    const failedNow = new Map()
    if (snapshotError !== undefined && kinds.includes('mcp')) {
      failedNow.set('mcp', snapshotError)
      errors.push(`mcp: ${snapshotError}`)
    }
    for (const kind of kinds) {
      try {
        const fiber = createAdapter(kind, agent, snapshot, cwd)
        if (fiber === undefined) state.fibers.delete(kind)
        else state.fibers.set(kind, fiber)
      } catch (error) {
        const message = messageOf(error)
        state.fibers.delete(kind)
        failedNow.set(kind, message)
        errors.push(`${kind}: ${message}`)
        ctx.logger.warn(`dsh-pms: session ${agent.session.id} ${kind} mount failed: ${message}`)
        trace(`session ${agent.session.id} ${kind} mount failed: ${message}`)
      }
    }
    /* A partial rebuild only resolves the kinds it actually rebuilt; a failed
       kind from an earlier operation stays unresolved until its own rebuild
       succeeds. */
    for (const kind of kinds) {
      if (failedNow.has(kind)) {
        state.failedKinds.add(kind)
        state.failedReasons.set(kind, failedNow.get(kind))
      } else {
        state.failedKinds.delete(kind)
        state.failedReasons.delete(kind)
      }
    }
    const unresolved = [...state.failedKinds]
    const unresolvedError = unresolved
      .map((kind) => `${kind}: ${state.failedReasons.get(kind) ?? 'mount failed'}`)
      .join('; ')
    state.cwd = cwd
    state.revision = options.revision ?? configRevision
    state.apply = unresolved.length > 0
      ? { state: 'failed', kinds, failedKinds: unresolved, error: unresolvedError }
      : { state: 'applied', kinds }
    mounted.set(agent, state)
    return { state, errors, failedKinds: unresolved }
  }

  /**
   * Merge requested adapter kinds with an in-flight application, so a newer
   * configuration cannot orphan an adapter whose cleanup is still running.
   * @param left - kinds requested by the new change.
   * @param right - kinds the current application is rebuilding.
   * @returns The union in canonical order.
   */
  const mergeWithApplying = (left, right) => mergeKinds(left, right)

  /**
   * Remember adapters that a superseded request still needs rebuilt.
   * @param agent - target Agent.
   * @param kinds - kinds the stale request was going to rebuild.
   */
  const rememberStale = (agent, kinds) => {
    const current = staleKinds.get(agent) ?? new Set()
    for (const kind of normalizeKinds(kinds)) current.add(kind)
    staleKinds.set(agent, current)
  }

  /**
   * Apply one queued remount.
   * @param agent - target Agent.
   * @param request - `{ kinds, revision, reason }`.
   * @returns `{ ok, kinds, revision, error? }`.
   */
  const applyRemount = async (agent, request = {}) => {
    const revision = request.revision ?? configRevision
    if (!canContinue(agent, revision)) {
      if (isAgentLive(agent)) rememberStale(agent, request.kinds)
      return { ok: false, skipped: true, reason: isAgentLive(agent) ? 'stale revision' : 'agent disposed', revision }
    }
    const state = mounted.get(agent)
    if (state === undefined) return { ok: false, skipped: true, reason: 'not mounted', revision }
    const kinds = normalizeKinds(request.kinds)
    state.apply = { state: 'applying', kinds, startedAt: Date.now() }
    for (const kind of kinds) {
      const previous = state.fibers.get(kind)
      if (previous === undefined) continue
      state.fibers.delete(kind)
      await disposeFiber(previous, `session ${agent.session.id} ${kind}`)
      if (!canContinue(agent, revision)) {
        if (isAgentLive(agent)) rememberStale(agent, kinds)
        const reason = isAgentLive(agent) ? 'stale revision during cleanup' : 'agent disposed during cleanup'
        state.apply = { state: 'failed', kinds, error: reason }
        return { ok: false, skipped: true, reason, revision }
      }
    }
    if (!canContinue(agent, revision)) {
      if (isAgentLive(agent)) rememberStale(agent, kinds)
      const reason = isAgentLive(agent) ? 'stale revision before mount' : 'agent disposed before mount'
      state.apply = { state: 'failed', kinds, error: reason }
      return { ok: false, skipped: true, reason, revision }
    }
    const result = mountAgent(agent, { state, kinds, revision })
    if (result === undefined) {
      return { ok: false, skipped: true, reason: 'agent disposed before mount', revision }
    }
    if (result.failedKinds.length > 0) {
      return {
        ok: false,
        kinds,
        failedKinds: result.failedKinds,
        revision,
        error: result.state.apply.error ?? result.errors.join('; ')
      }
    }
    const stale = staleKinds.get(agent)
    if (stale !== undefined) {
      for (const kind of kinds) stale.delete(kind)
      if (stale.size === 0) staleKinds.delete(agent)
    }
    return { ok: true, kinds, revision }
  }

  /**
   * Tear this Agent's mounts down and mount them again.
   *
   * Requests are serialized per Agent. Every request captures the configuration
   * revision it was created for; the task aborts at the first await boundary
   * where the Agent or the configuration is no longer current.
   *
   * @param agent - target Agent.
   * @param request - `{ kinds, revision, reason }`.
   * @returns A promise settling after this request's turn in the queue.
   */
  const remount = (agent, request = {}) => {
    const previous = remounting.get(agent) ?? Promise.resolve()
    const task = previous
      .then(() => applyRemount(agent, request), () => applyRemount(agent, request))
      .catch((error) => {
        const message = messageOf(error)
        ctx.logger.warn(`dsh-pms: remount of session ${agent.session.id} failed: ${message}`)
        return { ok: false, kinds: normalizeKinds(request.kinds), revision: request.revision, error: message }
      })
    const settled = task.finally(() => {
      if (remounting.get(agent) !== settled) return
      remounting.delete(agent)
      /* A request that lost its revision race aborted before mounting. Once the
         newer request at the tail has settled, rebuild the adapters it still
         owed so a working-directory change cannot be lost behind an MCP-only
         config update. */
      const stale = staleKinds.get(agent)
      if (stale !== undefined && stale.size > 0) {
        staleKinds.delete(agent)
        if (isAgentLive(agent)) {
          void remount(agent, {
            kinds: [...stale],
            revision: configRevision,
            reason: 'stale-follow-up'
          })
        }
      }
    })
    remounting.set(agent, settled)
    return settled
  }

  /**
   * Drop one Agent's mounts after `agent/disposed`.
   * @param agent - disposed Agent.
   */
  const disposeAgent = (agent) => {
    if (disposedAgents.has(agent)) return
    disposedAgents.add(agent)
    const sessionId = agent.session.id
    /* A late `agent/disposed` for an already-replaced Agent must not clear the
       replacement's diagnostics. */
    const ownsSession = liveAgents.get(sessionId) === agent
    if (ownsSession) liveAgents.delete(sessionId)
    staleKinds.delete(agent)
    const generation = diagnostics.generationOf(sessionId)
    const state = mounted.get(agent)
    if (state === undefined) {
      if (ownsSession && generation !== undefined) diagnostics.clear(sessionId, generation)
      return
    }
    mounted.delete(agent)
    const tasks = []
    for (const [kind, fiber] of state.fibers) {
      tasks.push(disposeFiber(fiber, `session ${sessionId} ${kind}`))
    }
    state.fibers.clear()
    /* Clear only after the mounts settled: an aborted pending connect can
       reject during cleanup, and that late rejection must not refill the
       already-exited session. The generation check protects a replacement
       Agent that begins mounting in the meantime. */
    const cleanup = trackCleanup(Promise.all(tasks), `session ${sessionId} cleanup`)
    if (ownsSession && generation !== undefined) {
      void cleanup.finally(() => diagnostics.clear(sessionId, generation))
    }
  }

  ctx.on('agent/created', ({ agent }) => {
    if (pluginDisposed) return
    const previous = liveAgents.get(agent.session.id)
    if (previous !== undefined && previous !== agent) disposeAgent(previous)
    liveAgents.set(agent.session.id, agent)
    disposedAgents.delete(agent)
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
    const cwd = cwdOf(agent)
    const state = mounted.get(agent)
    if (state !== undefined && state.cwd === cwd) return
    const applying = state?.apply?.state === 'applying' ? state.apply.kinds : []
    void remount(agent, {
      kinds: mergeWithApplying('all', applying),
      revision: configRevision,
      reason: 'working-directory'
    })
  })
  ctx.on('agent/disposed', ({ agent }) => {
    disposeAgent(agent)
  })

  /**
   * Report the most relevant application state for a panel directory.
   * @param cwd - directory the panel is showing.
   * @returns `{ state, kinds, error? }`.
   */
  const describeApplyState = (cwd) => {
    const states = [...mounted.values()].filter((state) => state.cwd === cwd || isSamePath(state.cwd, cwd))
    const applying = states.find((state) => state.apply?.state === 'applying')
    if (applying !== undefined) return { ...applying.apply, state: 'applying' }
    const failed = states.find((state) => state.apply?.state === 'failed')
    if (failed !== undefined) return { ...failed.apply, state: 'failed' }
    if (states.length > 0) return { state: 'applied' }
    if (lastFailure !== undefined) return { state: 'failed', kinds: lastFailure.kinds, error: lastFailure.error }
    return { state: 'idle' }
  }

  /* `$DSH_HOME/pms.yml` is written by the user (or a later phase of the panel),
     so a change must take effect without restarting DSH: recompute the effective
     configuration, notify listeners and remount every live Agent. Remounts are
     serialized per Agent, so a burst of file events cannot interleave. */
  let reloading = Promise.resolve()
  /**
   * Recompute the global configuration and remount live Agents when needed.
   *
   * A signature identifies the effective version. Recomputing the same version
   * is a no-op only after it applied successfully; a failed version stays
   * retryable so an explicit write or a later watcher event can apply it again.
   *
   * @param options - `{ force, kinds, retry, reason }`. `force` bypasses the version
   *   check for a layer-policy write that does not change the global file;
   *   `retry` asks for every adapter kind whose application is still unresolved.
   * @returns `{ state, kinds, revision, error? }`.
   */
  const performReload = async (options = {}) => {
    if (pluginDisposed) return { state: 'failed', kinds: [], error: 'plugin disposed', revision: configRevision }
    let next
    try {
      next = resolveEffectiveConfig(config)
    } catch (error) {
      const message = `global configuration reload failed: ${messageOf(error)}`
      ctx.logger.warn(`dsh-pms: ${message}`)
      return { state: 'failed', kinds: normalizeKinds(options.kinds), error: message, revision: configRevision }
    }
    for (const warning of next.warnings ?? []) ctx.logger.warn(`dsh-pms: ${warning}`)
    const signature = effectiveSignature(next)
    const previous = settings.globalConfig
    const changed = !sameEffectiveConfig(previous, next)
    const requested = options.kinds === undefined ? undefined : normalizeKinds(options.kinds)
    const failedForSignature = lastFailure !== undefined && lastFailure.signature === signature
    const unresolvedOf = (state) => (state?.failedKinds instanceof Set ? [...state.failedKinds] : [])
    const unresolved = new Set()
    for (const state of mounted.values()) for (const kind of unresolvedOf(state)) unresolved.add(kind)
    if (lastFailure !== undefined) for (const kind of normalizeKinds(lastFailure.kinds)) unresolved.add(kind)
    const needsRetry = unresolved.size > 0
    if (options.force !== true && requested === undefined && !changed && !needsRetry) {
      return { state: 'applied', kinds: [], deduped: true, revision: configRevision }
    }
    if (options.force !== true && appliedSignature === signature && !needsRetry) {
      return { state: 'applied', kinds: [], deduped: true, revision: configRevision }
    }

    const boundaryChanged = previous === undefined
      || previous.boundary !== next.boundary
      || previous.includeBoundary !== next.includeBoundary
    const lazyChanged = previous !== undefined && !sameEffectiveConfig(
      { boundary: '', includeBoundary: false, mcpLazyLoading: previous.mcpLazyLoading },
      { boundary: '', includeBoundary: false, mcpLazyLoading: next.mcpLazyLoading }
    )
    let kinds = requested
    if (kinds === undefined) {
      if (options.retry === true) kinds = unresolved.size > 0 ? [...unresolved] : ['all']
      else if (failedForSignature) kinds = normalizeKinds(lastFailure.kinds)
      else if (!changed && needsRetry) kinds = []
      else if (boundaryChanged) kinds = ['all']
      else kinds = ['mcp']
    } else {
      if (boundaryChanged) kinds = normalizeKinds(['all'])
      else if (lazyChanged) kinds = mergeKinds(kinds, ['mcp'])
    }

    settings.boundary = next.boundary
    settings.includeBoundary = next.includeBoundary
    settings.mcpLazyLoading = next.mcpLazyLoading
    settings.globalConfig = next
    configRevision += 1
    const revision = configRevision
    const message = `global configuration reloaded (boundary=${next.boundary || '(unset)'})`
    ctx.logger.info(`dsh-pms: ${message}`)
    trace(message)
    try {
      ctx.emit('pms/config-changed', { config: next, settings })
    } catch (error) {
      trace(`config listeners failed: ${messageOf(error)}`)
    }

    const results = []
    for (const agent of [...liveAgents.values()]) {
      /* `agents: 'root'` intentionally leaves delegation children unmounted;
         they must not turn every settings write into a remount failure. */
      if (!mounted.has(agent)) continue
      const state = mounted.get(agent)
      const applying = state?.apply?.state === 'applying' ? state.apply.kinds : []
      /* Merge only this Agent's unresolved and in-flight kinds. A global union
         would rebuild another Agent's skills because its MCP cleanup is busy. */
      const agentKinds = mergeKinds(mergeKinds(kinds, unresolvedOf(state)), applying)
      results.push(await remount(agent, { kinds: agentKinds, revision, reason: options.reason ?? 'config' }))
    }
    /* A disposal that happened during cleanup is neutral: the Agent is gone,
       so there is no mount left to fail. */
    const failures = results.filter((result) => result !== undefined && result.ok === false && result.skipped !== true)
    const remaining = new Set()
    for (const state of mounted.values()) for (const kind of unresolvedOf(state)) remaining.add(kind)
    for (const failure of failures) {
      for (const kind of normalizeKinds(failure.failedKinds ?? failure.kinds)) remaining.add(kind)
    }
    if (failures.length > 0 || remaining.size > 0) {
      const error = failures.map((result) => result.error ?? result.reason).filter(Boolean).join('; ')
        || [...remaining].map((kind) => `${kind}: application incomplete`).join('; ')
        || 'remount failed'
      lastFailure = {
        signature,
        kinds: remaining.size > 0 ? [...remaining] : normalizeKinds(kinds),
        error
      }
      appliedSignature = undefined
      const detail = `global configuration reload failed: ${error}`
      ctx.logger.warn(`dsh-pms: ${detail}`)
      trace(detail)
      return { state: 'failed', kinds: lastFailure.kinds, revision, error: detail }
    }
    appliedSignature = signature
    lastFailure = undefined
    return { state: 'applied', kinds, revision }
  }
  const reload = (options = {}) => {
    const task = reloading.then(
      () => performReload(options),
      () => performReload(options)
    )
    /* Keep the queue alive after a rejected task; `task` still carries the
       result or error to its own caller. */
    reloading = task.catch(() => {})
    return task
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
    onConfigChanged: (options) => reload(options),
    getApplyState: (cwd) => describeApplyState(cwd),
    getConnectionStatus: (serverName) => telemetry.connectionOf(serverName),
    getMcpDiagnostics: (cwd) => diagnostics.listAt(cwd),
    isShadowed: (serverName) => telemetry.isShadowed(serverName)
  })

  ctx.effect(() => () => {
    pluginDisposed = true
    watcher?.close()
    /* Dispose every per-Agent fiber before dropping the map: an unload or a
       re-apply would otherwise leave the old `mcp_search` registration and a
       connector still bound to the previous settings. One failing fiber must
       not keep the remaining ones alive. */
    const disposedDiagnostics = []
    for (const agent of [...mounted.keys()]) {
      const state = mounted.get(agent)
      disposedAgents.add(agent)
      const generation = diagnostics.generationOf(agent.session.id)
      if (generation !== undefined) disposedDiagnostics.push([agent.session.id, generation])
      mounted.delete(agent)
      if (state === undefined) continue
      const tasks = []
      for (const [kind, fiber] of state.fibers) {
        tasks.push(disposeFiber(fiber, `session ${agent.session.id} ${kind}`))
      }
      state.fibers.clear()
      trackCleanup(Promise.all(tasks), `session ${agent.session.id} cleanup`)
    }
    const pending = [...remounting.values()]
    remounting.clear()
    staleKinds.clear()
    liveAgents.clear()
    return Promise.allSettled(pending).then(async () => {
      while (cleanupTasks.size > 0) {
        const batch = [...cleanupTasks]
        await Promise.allSettled(batch)
        /* An `agent/disposed` event can enqueue cleanup while this loop is
           awaiting; keep draining until no new work remains. */
        if (cleanupTasks.size === batch.length) break
      }
      cleanupTasks.clear()
    }).finally(() => {
      for (const [sessionId, generation] of disposedDiagnostics) {
        diagnostics.clear(sessionId, generation)
      }
    })
  }, 'pms.lifecycle')
}

/**
 * Append one disclosure record to a live session log.
 *
 * `appendPluginRecord` is the harness API for an `ignorable`, non-surface
 * record; it is imported lazily so an older harness that lacks it degrades to
 * in-process disclosure instead of failing plugin activation.
 * @param session - live session.
 * @param added - identity-bearing disclosure records newly added.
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

/** Adapter kinds in the order a full mount installs them. */
const ADAPTER_KINDS = ['instructions', 'skills', 'mcp']

/**
 * Normalize a kind request.
 * @param value - `'all'`, one kind, an array, or `undefined`.
 * @returns A de-duplicated kind list in canonical order.
 */
function normalizeKinds(value) {
  if (value === undefined || value === null || value === 'all') return [...ADAPTER_KINDS]
  const requested = Array.isArray(value) ? value : [value]
  const selected = new Set()
  for (const kind of requested) {
    if (kind === 'all') return [...ADAPTER_KINDS]
    if (ADAPTER_KINDS.includes(kind)) selected.add(kind)
  }
  return ADAPTER_KINDS.filter((kind) => selected.has(kind))
}

/**
 * Union two kind requests.
 * @param left - first request.
 * @param right - second request.
 * @returns The union in canonical order.
 */
function mergeKinds(left, right) {
  return normalizeKinds([...normalizeKinds(left), ...normalizeKinds(right)])
}

/**
 * Stable signature for the global fields a mount consumes.
 * @param config - effective configuration.
 * @returns A JSON signature.
 */
function effectiveSignature(config) {
  return JSON.stringify({
    boundary: config?.boundary ?? '',
    includeBoundary: config?.includeBoundary === true,
    lazyEnabled: config?.mcpLazyLoading?.enabled !== false,
    eagerServers: Array.isArray(config?.mcpLazyLoading?.eagerServers)
      ? config.mcpLazyLoading.eagerServers
      : []
  })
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
