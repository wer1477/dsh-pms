/**
 * The settings panel's host half.
 *
 * One Typert remote (`pmsPanel`) answers what a directory inherits right now,
 * which layers a nearer `inherit: false` cut off, and writes the settings the
 * panel owns: the global boundary, the lazy-loading switch and eager list, one
 * layer's inheritance switch, and the MCP/skills disable lists. Every write uses
 * the shared queued read-modify-write path in `lib/settings-file.js`. The
 * snapshot is assembled from the same layer engine the adapters use, so the
 * panel cannot disagree with what the agent receives.
 *
 * The browser half reaches this over the plain `/api/pmsPanel/<method>` RPC
 * channel, because `ctx.remote.*` only carries the remotes shipped inside
 * `dsh-api-remotes`; the gateway accepts any SRC-marked service.
 *
 * @module dsh-pms/panel
 */
import { existsSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import * as McpClient from '@deepseek-ai/dsh-mcp-client'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { expandBoundary, nodeProbe } from './chain.js'
import {
  collectSensitiveValues,
  redactSensitive,
  sanitizeValue,
  summarizeServer
} from './endpoint-summary.js'
import { globalConfigPath, mutateGlobalConfig } from './global-config.js'
import { collectInstructions } from './instructions.js'
import { applyPolicy, collectMcpServers } from './mcp.js'
import { resolveMcpSources } from './mcp-sources.js'
import { toClientConfig } from './mcp-mount.js'
import { readCatalog, recordFromProbe, writeCatalog } from './mcp-catalog.js'
import { serverIdentityOf } from './mcp-identity.js'
import { buildLayers, DEFAULT_POLICY_FILES } from './layers.js'
import { isSameOrChild, isSamePath, isStrictlyInside, resolveDshHome } from './platform.js'
import {
  previewSkills,
  skillObservationCandidates,
  skillObservationComplete
} from './skills.js'
import { isPlainObject, isStringArray, messageOf, updateSettingsFile } from './settings-file.js'
import { effectiveWorkingDirectory } from './working-directory.js'
import { loadYaml } from './yaml.js'

/** Longest endpoint shown in the table; a stdio command line can be very long. */
const ENDPOINT_LIMIT = 96

/**
 * Keep one table cell readable.
 * @param text - endpoint text.
 * @returns The text, elided when too long.
 */
function truncate(text) {
  const value = String(text)
  return value.length > ENDPOINT_LIMIT ? `${value.slice(0, ENDPOINT_LIMIT - 1)}…` : value
}

/** Layered configuration panel. */
export class PmsPanelGateway extends TypertRemoteService {
  static inject = ['loader', 'tools']

  /**
   * @param ctx - Host plugin context carrying the loader.
   * @param config - `{ settings, parseDocument, pluginConfig, logger }` supplied
   *   by the host entry; `probeServer` is an optional test seam.
   */
  constructor(ctx, config = {}) {
    super(ctx, 'pmsPanel')
    this.settings = config.settings
    this.parseDocument = config.parseDocument
    this.env = config.env ?? process.env
    this.onConfigChanged = config.onConfigChanged
    this.pluginConfig = config.pluginConfig
    this.probeServer = config.probeServer ?? McpClient.probeServer
    this.logger = config.logger
    this.getApplyState = config.getApplyState
    this.getConnectionStatus = config.getConnectionStatus
    this.getMcpDiagnostics = config.getMcpDiagnostics
    this.isShadowed = config.isShadowed
    this.dshHome = resolveDshHome(this.env)
  }

  /**
   * Report one directory's layered configuration.
   * @param args - optional `{ cwd }`; the most recent live session is used when
   *   it is absent.
   * @returns The panel snapshot.
   */
  async status() {
    return await this.snapshot(undefined)
  }

  /**
   * Report one explicit directory's layered configuration.
   * @param cwd - absolute directory chosen in the panel.
   * @returns The panel snapshot.
   */
  async statusAt(cwd) {
    return await this.snapshot(cwd)
  }

  /**
   * Assemble the panel snapshot for a directory.
   * @param requested - explicit directory, or `undefined` for the live session.
   * @returns The panel snapshot.
   */
  async snapshot(requested) {
    const probe = nodeProbe()
    const cwd = this.resolveCwd(requested)
    if (cwd === undefined) return { ok: false, error: 'cannot determine a working directory' }
    const snapshot = buildLayers(cwd, this.layerOptions(probe))
    const missing = []
    const collected = collectMcpServers(snapshot.layers, {
      probe,
      parseYaml: (text) => this.parseDocument(text, 'inline.yml'),
      env: this.env,
      onMissing: (variable, path) => missing.push(
        `${path}: environment variable ${variable} is unset; the reference resolves to an empty string`
      )
    })
    const { servers, withheld } = applyPolicy(collected.entries, snapshot.layers, snapshot.effective.mcp.disable)
    const lazy = this.lazySettings()
    const globals = this.profileServers()
    const resolution = resolveMcpSources({
      projects: [...servers, ...withheld],
      profiles: globals,
      disabled: snapshot.effective.mcp.disable,
      lazy
    })
    const liveCounts = this.liveToolCounts(resolution.owner)
    const disabledNames = new Set(snapshot.effective.mcp.disable ?? [])
    const diagnostics = this.runtimeDiagnostics(cwd, resolution)
    const diagnosticsByServer = new Map()
    for (const record of diagnostics) {
      if (record.serverName !== null) diagnosticsByServer.set(record.serverName, record)
    }
    const rowContext = {
      lazy,
      liveCounts,
      disabledNames,
      diagnostics: diagnosticsByServer,
      connectionOf: (serverName) => this.connectionStatus(serverName),
      isShadowed: (serverName) => this.shadowed(serverName)
    }
    /* Keep the historical grouping: live project rows first, then disabled
       project rows, then profile rows. Each group keeps the merged name order. */
    const mcp = [
      ...resolution.projects.filter((server) => !server.disabled)
        .map((server) => this.describeServer(server, 'project', rowContext)),
      ...resolution.projects.filter((server) => server.disabled)
        .map((server) => this.describeServer(server, 'project', rowContext)),
      ...resolution.profiles.filter((server) => server.suppressedBy === null)
        .map((server) => this.describeServer(server, 'global', rowContext))
    ]
    const instructions = this.describeInstructions(cwd, snapshot, probe)
    const liveAgent = this.liveAgentFor(cwd)
    const skillReport = await this.describeSkills(cwd, snapshot, liveAgent)
    /* Warnings can quote a malformed MCP line or a failed parser snippet. Redact
       every value that the successfully resolved rows treat as a secret, then
       apply the generic URL/header/flag scrubber for text we did not parse. */
    const secrets = collectSensitiveValues(
      [...resolution.projects, ...resolution.profiles].map((server) => server.config),
      this.env
    )
    const warningList = [...new Set([
      ...snapshot.warnings,
      ...collected.warnings,
      ...resolution.warnings,
      ...missing
    ])]
    for (const record of diagnostics) {
      /* The panel computes the same resolution warnings from the same files;
         only add a runtime line when it is not already visible. */
      if (warningList.some((warning) => warning.includes(record.message))) continue
      const label = record.serverName === null ? 'MCP' : record.serverName
      warningList.push(`${label}: ${record.message}${record.stage ? ` (${record.stage})` : ''}`)
    }
    return {
      ok: true,
      scope: {
        cwd,
        cwdId: snapshot.cwdId ?? null,
        boundary: snapshot.boundary ?? null,
        requested: typeof requested === 'string' && requested.trim().length > 0 ? 'manual' : 'session'
      },
      boundary: this.boundaryStatus(cwd, snapshot),
      /* Near to far: the panel reads top-down, and L0 is the directory the
         agent is actually working in. */
      inheritanceChain: [...(snapshot.chain ?? [])].reverse().map((level) => this.describeChainLayer(level, snapshot.boundary)),
      mcpLazyLoading: lazy,
      apply: this.applyState(cwd),
      layers: snapshot.layers.map((layer) => ({
        id: layer.id,
        displayPath: layer.displayPath ?? layer.id,
        depth: layer.depth,
        policyPath: layer.policyPath ?? null,
        policyDisplayPath: layer.policyDisplayPath ?? layer.policyPath ?? null,
        inherit: layer.policy.inherit ?? null,
        order: layer.policy.instructions.order ?? null,
        contributions: layer.contributions
      })),
      effective: snapshot.effective,
      mcp,
      mcpDiagnostics: diagnostics,
      skills: skillReport.rows,
      skillDiscovery: skillReport.discovery,
      instructions,
      warnings: warningList.map((warning) => redactSensitive(warning, secrets))
    }
  }

  /**
   * Assemble a snapshot without turning a write success into a false failure.
   *
   * A boundary or policy write is already committed when this runs; if the
   * snapshot itself cannot be assembled, the RPC still reports the write and
   * carries the snapshot error separately.
   *
   * @param cwdChoice - explicit directory, or `undefined` for the live session.
   * @returns A panel snapshot, or `{ ok: false, error }`.
   */
  async safeSnapshot(cwdChoice) {
    try {
      return await this.snapshot(cwdChoice)
    } catch (error) {
      return { ok: false, error: messageOf(error) }
    }
  }

  /**
   * Report the runtime application state for one directory.
   * @param cwd - directory the panel is showing.
   * @returns `{ state, kinds, error? }`.
   */
  applyState(cwd) {
    try {
      const state = this.getApplyState?.(cwd)
      return state === undefined ? { state: 'idle' } : state
    } catch {
      return { state: 'idle' }
    }
  }

  /**
   * Read the official MCP connection status for one server, when reported.
   * @param serverName - stable server name.
   * @returns The status object, or `null`.
   */
  connectionStatus(serverName) {
    try {
      return this.getConnectionStatus?.(serverName) ?? null
    } catch {
      return null
    }
  }

  /**
   * Whether an active Agent mount still hides a profile server.
   * @param serverName - stable server name.
   * @returns True, false, or `null` when the host did not report it.
   */
  shadowed(serverName) {
    try {
      return this.isShadowed?.(serverName) ?? null
    } catch {
      return null
    }
  }

  /**
   * Assemble the common write response: the configuration is committed, the
   * application outcome is reported separately, and the snapshot for the
   * directory the user is looking at is returned in the same round-trip.
   *
   * @param result - `{ path, cwdChoice, apply, extra }`.
   * @returns `{ ok, saved, path, apply, reloadError?, snapshot, ...extra }`.
   */
  async finishWrite(result) {
    const apply = result.apply ?? { state: 'applied', kinds: [] }
    const snapshot = await this.safeSnapshot(result.cwdChoice)
    return {
      ok: true,
      saved: true,
      path: result.path,
      ...result.extra ?? {},
      apply,
      ...(apply.state === 'failed' && apply.error !== undefined ? { reloadError: apply.error } : {}),
      snapshot
    }
  }

  /**
   * Turn one MCP server or skill on or off in the nearest writable level.
   * @param kind - `'mcp'` or `'skills'`.
   * @param name - server or skill name.
   * @param disabled - whether it should be off.
   * @param cwdChoice - optional directory the panel is showing.
   * @returns `{ ok, saved, path, apply, reloadError?, snapshot }` with the file that was written.
   */
  async setDisabled(kind, name, disabled, cwdChoice) {
    if (kind !== 'mcp' && kind !== 'skills') return { ok: false, error: 'kind must be "mcp" or "skills"' }
    if (typeof name !== 'string' || name.trim().length === 0) return { ok: false, error: 'name is required' }
    if (typeof disabled !== 'boolean') return { ok: false, error: 'disabled must be a boolean' }
    const targetName = name.trim()
    const cwd = this.resolveCwd(cwdChoice)
    if (cwd === undefined) return { ok: false, error: 'cannot determine a working directory' }
    const probe = nodeProbe()
    const snapshot = buildLayers(cwd, this.layerOptions(probe))
    const nearest = snapshot.layers.at(-1)
    if (nearest === undefined) return { ok: false, error: 'no writable configuration layer was found' }
    /* Write beside the nearest level: a file outside the chain (the harness home,
       say) would never be read back. When no level has a policy file yet, the
       configured first name decides the format instead of an unconditional
       `.yml` that the reader might not consult. */
    const target = [...snapshot.layers].reverse().find((layer) => typeof layer.policyPath === 'string')?.policyPath
    const path = target ?? this.policyPathFor(nearest.id)
    try {
      const result = await updateSettingsFile(path, {
        parse: (text, filePath) => this.parseDocument(text, filePath),
        serialize: (document) => serializeDocumentFile(path, document),
        mutate: (read) => {
          const document = { ...read.document }
          const section = document[kind]
          if (section !== undefined && !isPlainObject(section)) {
            return refuse(path, `"${kind}" must be a mapping`)
          }
          const disable = new Set(stringList(section?.disable, path, `${kind}.disable`))
          const enable = new Set(stringList(section?.enable, path, `${kind}.enable`))
          if (disabled) {
            disable.add(targetName)
            enable.delete(targetName)
          } else {
            disable.delete(targetName)
            enable.add(targetName)
          }
          return { ...document, [kind]: { ...section, disable: [...disable].sort(), enable: [...enable].sort() } }
        }
      })
      /* A layer policy write never changes `$DSH_HOME/pms.yml`, so the host
         reload must be forced or the running mounts keep the old disable list. */
      const apply = await this.notifyConfigChanged({ force: true, kinds: [kind], reason: 'panel' })
      return await this.finishWrite({ path: result.path, cwdChoice, apply })
    } catch (error) {
      return { ok: false, error: messageOf(error) }
    }
  }

  /**
   * Set the directory boundary (or fall back to `.git` marker mode).
   *
   * `boundary` accepts a concrete directory, `$HOME` / `~` / `${HOME}`, or the
   * empty string. A non-empty value must expand to an existing directory: the
   * panel refuses to save a boundary that would silently degrade every session
   * to marker mode. The write goes through `$DSH_HOME/pms.yml` and then the
   * host reload, so the new value applies without a restart.
   *
   * Both the flattened RPC form `(boundary, includeBoundary, cwdChoice)` and a
   * single `{ boundary, includeBoundary, cwdChoice }` request are accepted.
   *
   * @param boundary - raw boundary string or request object.
   * @param includeBoundary - whether the boundary itself is a level; optional.
   * @param cwdChoice - directory whose snapshot should be returned; optional.
   * @returns `{ ok, saved, path, apply, reloadError?, snapshot }` or `{ ok: false, error }`.
   */
  async setBoundary(boundary, includeBoundary, cwdChoice) {
    const request = normalizeBoundaryRequest(boundary, includeBoundary, cwdChoice)
    if (typeof request.boundary !== 'string') return { ok: false, error: 'boundary must be a string' }
    if (request.includeBoundary !== undefined && typeof request.includeBoundary !== 'boolean') {
      return { ok: false, error: 'includeBoundary must be a boolean' }
    }
    const raw = request.boundary.trim()
    const acceptedInclude = request.includeBoundary ?? (this.settings?.includeBoundary === true)
    if (raw.length > 0) {
      const expanded = expandBoundary(raw, this.env)
      if (expanded === undefined) return { ok: false, error: `boundary cannot be resolved: ${raw}` }
      const failure = directoryFailure(expanded)
      if (failure !== undefined) return { ok: false, error: `${failure}: ${expanded}` }
    }
    try {
      const written = await mutateGlobalConfig((read) => {
        const document = { ...read.document }
        if (Object.hasOwn(document, 'boundary') && typeof document.boundary !== 'string') {
          return refuse(read.path, '"boundary" must be a string')
        }
        if (Object.hasOwn(document, 'includeBoundary') && typeof document.includeBoundary !== 'boolean') {
          return refuse(read.path, '"includeBoundary" must be a boolean')
        }
        document.boundary = raw
        if (request.includeBoundary !== undefined) document.includeBoundary = request.includeBoundary
        return document
      }, this.env)
      /* Update the in-memory settings before the reload resolves, so the
         returned snapshot cannot show the previous boundary. */
      this.applyBoundarySettings(raw, acceptedInclude)
      const apply = await this.notifyConfigChanged({ kinds: ['all'], reason: 'panel' })
      return await this.finishWrite({ path: written.path, cwdChoice: request.cwdChoice, apply })
    } catch (error) {
      return { ok: false, error: messageOf(error) }
    }
  }

  /**
   * Isolate one layer (`inherit: false`) or restore inheritance.
   *
   * The layer's existing policy file is edited in place with every other field
   * preserved, so `mcp.disable`, `skills.disable`, `instructions` and `order`
   * survive a trip through the panel. Restoring inheritance deletes the key
   * rather than writing `true`, leaving the rest of the document untouched.
   *
   * Both the flattened RPC form `(dir, inherit, cwdChoice)` and a single
   * `{ dir, inherit, cwdChoice }` request are accepted.
   *
   * @param dir - existing layer directory, or request object.
   * @param inherit - true restores inheritance; false isolates.
   * @param cwdChoice - directory whose snapshot should be returned; optional.
   * @returns `{ ok, saved, path, inherit, apply, reloadError?, snapshot }` or `{ ok: false, error }`.
   */
  async setLayerInherit(dir, inherit, cwdChoice) {
    const request = normalizeLayerRequest(dir, inherit, cwdChoice)
    if (typeof request.dir !== 'string' || request.dir.trim().length === 0) {
      return { ok: false, error: 'dir is required' }
    }
    if (typeof request.inherit !== 'boolean') return { ok: false, error: 'inherit must be a boolean' }
    const directory = resolve(request.dir.trim())
    const failure = directoryFailure(directory, 'layer')
    if (failure !== undefined) return { ok: false, error: `${failure}: ${directory}` }
    const path = this.policyPathFor(directory)
    try {
      const written = await updateSettingsFile(path, {
        parse: (text, filePath) => this.parseDocument(text, filePath),
        serialize: (document) => serializeDocumentFile(path, document),
        mutate: (read) => {
          const document = { ...read.document }
          if (Object.hasOwn(document, 'inherit') && typeof document.inherit !== 'boolean') {
            return refuse(path, '"inherit" must be a boolean')
          }
          if (request.inherit) delete document.inherit
          else document.inherit = false
          return document
        }
      })
      const apply = await this.notifyConfigChanged({ force: true, kinds: ['all'], reason: 'panel' })
      return await this.finishWrite({
        path: written.path,
        cwdChoice: request.cwdChoice,
        apply,
        extra: { inherit: request.inherit }
      })
    } catch (error) {
      return { ok: false, error: messageOf(error) }
    }
  }

  /**
   * Describe the effective boundary for the panel.
   * @param cwd - directory the snapshot was built for.
   * @param snapshot - result of `buildLayers`.
   * @returns `{ raw, path, includeBoundary, mode, source, sourcePath, configPath }`.
   */
  boundaryStatus(cwd, snapshot) {
    const raw = typeof this.settings?.boundary === 'string' ? this.settings.boundary.trim() : ''
    const global = isPlainObject(this.settings?.globalConfig) ? this.settings.globalConfig : undefined
    const configPath = typeof global?.path === 'string' ? global.path : globalConfigPath(this.env)
    const path = snapshot?.boundary ?? expandBoundary(raw, this.env) ?? null
    const displayPath = snapshot?.boundaryDisplay ?? expandBoundary(raw, this.env) ?? null
    const source = typeof global?.sources?.boundary === 'string' ? global.sources.boundary : 'plugin'
    /* The walk uses the boundary when it contains the working directory. A cwd
       equal to the boundary is boundary mode too: the session directory is
       always a level, and walking markers above it would leave the resolved
       boundary. */
    const applies = typeof path === 'string'
      && (isSamePath(cwd, path) || isStrictlyInside(cwd, path))
    return {
      raw,
      path,
      displayPath,
      includeBoundary: this.settings?.includeBoundary === true,
      mode: applies ? 'boundary' : 'marker',
      source,
      sourcePath: source === 'global' ? configPath : null,
      configPath
    }
  }

  /**
   * Reduce one chain level to the panel row shape.
   * @param level - level record carrying `depth/active/cutOff/isolated`.
   * @param boundary - resolved boundary path, or `undefined`.
   * @returns A panel chain row.
   */
  describeChainLayer(level, boundary) {
    const instructions = [
      ...(level.contributions?.instructions ?? []),
      ...(level.contributions?.instructionsLocal ?? [])
    ]
    return {
      dir: level.id,
      displayPath: level.displayPath ?? level.id,
      depth: level.depth,
      active: level.active === true,
      cutOff: level.cutOff === true,
      isolated: level.isolated === true,
      isBoundary: typeof boundary === 'string' && isSamePath(level.id, boundary),
      policyPath: typeof level.policyPath === 'string' ? level.policyPath : null,
      policyDisplayPath: typeof level.policyDisplayPath === 'string' ? level.policyDisplayPath : null,
      config: {
        instructions: instructions.length > 0,
        mcp: (level.contributions?.mcp ?? []).length > 0,
        skills: (level.contributions?.skills ?? []).length > 0,
        policy: typeof level.policyPath === 'string'
      }
    }
  }

  /**
   * Update the in-memory boundary settings immediately, including their source,
   * so a status refresh after the write does not wait for the activity reload.
   *
   * `globalConfig.boundary` / `includeBoundary` are deliberately left at their
   * pre-write values: `index.js#reload` compares the previous global
   * configuration against the re-read file to decide whether live Agents need a
   * remount. Pre-updating them would make the reload look like a no-op and the
   * boundary would not reach the running sessions until some later change.
   *
   * @param boundary - raw boundary string that was written.
   * @param includeBoundary - includeBoundary that was applied.
   */
  applyBoundarySettings(boundary, includeBoundary) {
    if (this.settings === undefined) return
    this.settings.boundary = boundary
    this.settings.includeBoundary = includeBoundary === true
    const global = isPlainObject(this.settings.globalConfig) ? this.settings.globalConfig : {}
    this.settings.globalConfig = {
      ...global,
      sources: {
        ...isPlainObject(global.sources) ? global.sources : {},
        boundary: 'global',
        includeBoundary: 'global'
      }
    }
  }

  /**
   * The policy file a layer edit should target.
   * @param directory - absolute layer directory.
   * @returns The first existing configured policy file, or the default path.
   */
  policyPathFor(directory) {
    const configured = Array.isArray(this.settings?.policyFiles) && this.settings.policyFiles.length > 0
      ? this.settings.policyFiles
      : DEFAULT_POLICY_FILES
    for (const relative of configured) {
      const path = join(directory, relative)
      if (existsSync(path)) return path
    }
    return join(directory, configured[0] ?? DEFAULT_POLICY_FILES[0])
  }

  /**
   * The lazy-loading switch and its per-server eager exceptions.
   * @returns `{ enabled, eagerServers }` from the hot-reloaded settings.
   */
  lazySettings() {
    const config = this.settings?.mcpLazyLoading
    return {
      enabled: config?.enabled !== false,
      eagerServers: Array.isArray(config?.eagerServers)
        ? [...new Set(config.eagerServers.filter((name) => typeof name === 'string' && name.trim().length > 0).map((name) => name.trim()))]
        : []
    }
  }

  /**
   * Count live profile tools by server, so a panel row can show the registry
   * count next to the cached catalog count.
   *
   * Ownership comes from the same resolver the mount uses, so `foo` does not
   * count the tools of `foo__bar` (the old `indexOf('__')` split did).
   *
   * @param owner - tool owner resolver from `resolveMcpSources`.
   * @returns server name → visible global tool count.
   */
  liveToolCounts(owner) {
    const counts = new Map()
    try {
      const tools = this.ctx.get('tools')
      const definitions = typeof tools?.definitions === 'function' ? tools.definitions() : []
      for (const definition of definitions) {
        const name = definition?.name
        if (typeof name !== 'string' || !name.startsWith('mcp__')) continue
        const found = owner?.ownerOf?.(definition)
        if (found === undefined) continue
        counts.set(found.serverName, (counts.get(found.serverName) ?? 0) + 1)
      }
    } catch {
      /* a profile without a tool registry simply reports cached counts */
    }
    return counts
  }

  /**
   * Read the runtime MCP diagnostics recorded for one directory and redact the
   * text against the directory's resolved endpoint secrets.
   * @param cwd - directory the panel is showing.
   * @param resolution - `resolveMcpSources` result, used for the secret set.
   * @returns Structured, sanitized diagnostic records.
   */
  runtimeDiagnostics(cwd, resolution) {
    let raw
    try {
      raw = this.getMcpDiagnostics?.(cwd) ?? []
    } catch {
      raw = []
    }
    if (!Array.isArray(raw)) return []
    let secrets = []
    try {
      secrets = collectSensitiveValues(
        [...(resolution?.projects ?? []), ...(resolution?.profiles ?? [])].map((server) => server.config),
        this.env
      )
    } catch {
      secrets = []
    }
    const records = []
    const seen = new Set()
    for (const record of raw) {
      const message = typeof record?.message === 'string' ? record.message : ''
      if (message.length === 0) continue
      const serverName = typeof record.serverName === 'string' && record.serverName.length > 0
        ? record.serverName
        : null
      const stage = typeof record.stage === 'string' ? record.stage : 'resolve'
      const key = `${serverName ?? ''}\u0000${stage}\u0000${message}`
      if (seen.has(key)) continue
      seen.add(key)
      records.push({
        serverName,
        sourcePath: typeof record.sourcePath === 'string' && record.sourcePath.length > 0
          ? record.sourcePath
          : null,
        stage,
        level: record.level === 'error' ? 'error' : 'warn',
        message: redactSensitive(message, secrets),
        at: typeof record.at === 'string' ? record.at : null
      })
    }
    return records
  }

  /**
   * Turn MCP lazy loading on or off in `$DSH_HOME/pms.yml`.
   * @param enabled - whether deferred servers load on demand.
   * @param cwdChoice - optional directory whose snapshot should be returned.
   * @returns `{ ok, saved, path, apply, snapshot, mcpLazyLoading }` or `{ ok: false, error }`.
   */
  async setLazyLoading(enabled, cwdChoice) {
    if (typeof enabled !== 'boolean') return { ok: false, error: 'enabled must be a boolean' }
    try {
      const written = await mutateGlobalConfig((read) => {
        const document = { ...read.document }
        const lazy = document.mcpLazyLoading
        validateLazySection(lazy, read.path)
        document.mcpLazyLoading = { ...lazy, enabled }
        return document
      }, this.env)
      /* Preserve the currently effective eager list: a list supplied by the
         Cordis config is not in the file and must not blink out of the panel
         while the reload runs. */
      this.applyLazySettings({ ...this.lazySettings(), enabled })
      const apply = await this.notifyConfigChanged({ kinds: ['mcp'], reason: 'panel' })
      return await this.finishWrite({
        path: written.path,
        cwdChoice,
        apply,
        extra: { mcpLazyLoading: this.lazySettings() }
      })
    } catch (error) {
      return { ok: false, error: messageOf(error) }
    }
  }

  /**
   * Add or remove one server from the eager list in `$DSH_HOME/pms.yml`.
   *
   * The list is read from the latest file while the target is locked. The
   * in-memory `eagerServers` snapshot is only a fallback for the case where the
   * file does not declare the list at all; using it as the baseline for an
   * explicit list would drop an external hand edit the watcher has not seen yet.
   *
   * @param serverName - project or profile server name.
   * @param eager - true keeps the server resident; false defers it.
   * @param cwdChoice - optional directory whose snapshot should be returned.
   * @returns `{ ok, saved, path, apply, snapshot, eagerServers }` or `{ ok: false, error }`.
   */
  async setServerEager(serverName, eager, cwdChoice) {
    if (typeof serverName !== 'string' || serverName.trim().length === 0) {
      return { ok: false, error: 'serverName is required' }
    }
    if (typeof eager !== 'boolean') return { ok: false, error: 'eager must be a boolean' }
    const name = serverName.trim()
    try {
      const written = await mutateGlobalConfig((read) => {
        const document = { ...read.document }
        const lazy = document.mcpLazyLoading
        validateLazySection(lazy, read.path)
        let names
        if (lazy !== undefined && Object.hasOwn(lazy, 'eagerServers')) {
          names = new Set(normalizeNames(lazy.eagerServers))
        } else {
          names = new Set(this.pluginEagerServers())
        }
        if (eager) names.add(name)
        else names.delete(name)
        document.mcpLazyLoading = { ...lazy, eagerServers: [...names].sort() }
        return document
      }, this.env)
      const eagerServers = [...written.document.mcpLazyLoading.eagerServers]
      this.applyLazySettings({ ...this.lazySettings(), eagerServers })
      const apply = await this.notifyConfigChanged({ kinds: ['mcp'], reason: 'panel' })
      return await this.finishWrite({
        path: written.path,
        cwdChoice,
        apply,
        extra: { eagerServers }
      })
    } catch (error) {
      return { ok: false, error: messageOf(error) }
    }
  }

  /**
   * The plugin-supplied eager list, used only when the global file has no
   * explicit list.
   * @returns Normalized server names.
   */
  pluginEagerServers() {
    const plugin = this.pluginConfig?.mcpLazyLoading
    if (isPlainObject(plugin) && Array.isArray(plugin.eagerServers)) {
      return normalizeNames(plugin.eagerServers)
    }
    const fallback = this.settings?.mcpLazyLoading?.eagerServers
    return Array.isArray(fallback) ? normalizeNames(fallback) : []
  }

  /**
   * Update the in-memory settings immediately, so a status refresh after the
   * write does not wait for the activity reload to finish.
   * @param value - normalized global `mcpLazyLoading` section.
   */
  applyLazySettings(value) {
    if (this.settings === undefined) return
    this.settings.mcpLazyLoading = {
      enabled: value?.enabled !== false,
      eagerServers: Array.isArray(value?.eagerServers)
        ? value.eagerServers.filter((name) => typeof name === 'string' && name.trim().length > 0).map((name) => name.trim())
        : []
    }
  }

  /**
   * Retry the configuration version whose previous application failed.
   *
   * The file is already saved, so this does not write anything. `force` bypasses
   * the version de-duplication and `retry` asks the host to merge every adapter
   * kind that still has an unresolved failure.
   *
   * @param cwdChoice - optional directory whose snapshot should be returned.
   * @returns `{ ok, apply, reloadError?, snapshot }`.
   */
  async retryApply(cwdChoice) {
    const apply = await this.notifyConfigChanged({ force: true, retry: true, reason: 'panel-retry' })
    const snapshot = await this.safeSnapshot(cwdChoice)
    return {
      ok: true,
      apply,
      ...(apply.state === 'failed' && apply.error !== undefined ? { reloadError: apply.error } : {}),
      snapshot
    }
  }

  /**
   * Ask the host entry to reload effective configuration and remount Agents.
   * @param options - `{ force, kinds, retry, reason }` forwarded to the host reload;
   *   a layer-policy write needs a remount even when the global file did not change.
   * @returns `{ state, kinds, error? }`.
   */
  async notifyConfigChanged(options) {
    if (typeof this.onConfigChanged !== 'function') return { state: 'applied', kinds: [] }
    try {
      const result = options === undefined ? this.onConfigChanged() : this.onConfigChanged(options)
      return normalizeApplyOutcome(await result)
    } catch (error) {
      return { state: 'failed', error: messageOf(error) }
    }
  }

  /**
   * Options shared by every layer-engine call.
   * @param probe - filesystem probe.
   * @returns Options for `buildLayers`.
   */
  layerOptions(probe) {
    return {
      boundary: this.settings.boundary,
      rootMarkers: this.settings.rootMarkers,
      maxDepth: this.settings.maxDepth,
      includeBoundary: this.settings.includeBoundary,
      policyFiles: this.settings.policyFiles,
      mcpFiles: this.settings.mcpFiles,
      skillDirs: this.settings.skillDirs,
      probe,
      parseDocument: this.parseDocument,
      env: this.env
    }
  }

  /**
   * Live Agents in registration order.
   * @returns A fresh array; empty when the service is unavailable.
   */
  liveAgents() {
    try {
      const agents = this.ctx.get('agents')
      return typeof agents?.list === 'function' ? agents.list() : []
    } catch {
      return []
    }
  }

  /**
   * The most recent live Agent whose effective working directory is `cwd`.
   *
   * The Agent object is its registry scope key, so only an exact directory
   * match may be queried as "live". A manually entered directory without a
   * live Agent must not borrow another session's scope.
   *
   * @param cwd - absolute directory the panel is showing.
   * @returns The matching Agent, or `undefined`.
   */
  liveAgentFor(cwd) {
    const agents = this.liveAgents()
    for (let index = agents.length - 1; index >= 0; index--) {
      const agent = agents[index]
      let directory
      try {
        directory = effectiveWorkingDirectory(this.ctx.get('workingDirectory'), agent?.session)
      } catch {
        directory = undefined
      }
      if (typeof directory === 'string' && isSamePath(directory, cwd)) return agent
    }
    return undefined
  }

  /**
   * Resolve the directory to report.
   * @param requested - explicit working directory from the browser.
   * @returns An absolute directory, or `undefined`.
   */
  resolveCwd(requested) {
    if (typeof requested === 'string' && requested.trim().length > 0) return resolve(requested.trim())
    try {
      const agent = this.liveAgents().at(-1)
      if (agent === undefined) return undefined
      return effectiveWorkingDirectory(this.ctx.get('workingDirectory'), agent.session)
    } catch {
      return undefined
    }
  }

  /**
   * Read every profile MCP row, including a row that a project server shadows:
   * the unified resolver decides which origin wins and which row is displayed.
   * @returns Profile server records with their unresolved config.
   */
  profileServers() {
    const servers = []
    try {
      for (const entry of this.ctx.loader?.entries?.() ?? []) {
        if (entry?.options?.name !== '@deepseek-ai/dsh-mcp-client') continue
        if (entry.disabled === true) continue
        const config = entry.options.config
        const serverName = config?.serverName
        if (typeof serverName !== 'string' || serverName.length === 0) continue
        servers.push({ serverName, config, sourcePath: `profile:${entry.id}` })
      }
    } catch {
      /* a profile without a loader tree simply reports no global rows */
    }
    return servers
  }

  /**
   * Describe one server for the panel.
   * @param server - resolved server record.
   * @param kind - `'project'` or `'global'`.
   * @param context - `{ lazy, liveCounts, disabledNames }` shared by every row
   *   of one snapshot.
   * @returns A panel row.
   */
  describeServer(server, kind, context = {}) {
    const summary = summarizeServer(server.config)
    const transport = summary.transport
    const endpoint = truncate(summary.endpoint)
    /* A description is user-authored but can still quote a token by accident;
       keep the row's endpoint and description on the same redacted footing. */
    const secrets = collectSensitiveValues(server.config, this.env)
    const identity = serverIdentityOf(server, kind)
    const catalog = readCatalog(this.dshHome, identity)
    const lazy = context.lazy ?? this.lazySettings()
    /* The host tool registry only exposes global registrations: a project
       server's live tools live in its own Agent/hidden scope and are not
       readable here. Reporting a same-named profile row's global count as the
       project row's live count would attribute the losing origin's tools to the
       winner. */
    const live = kind === 'global' && context.liveCounts instanceof Map
      ? context.liveCounts.get(server.serverName) ?? null
      : null
    const cached = Array.isArray(catalog?.toolNames) ? catalog.toolNames.length : null
    /* A chain policy can disable a profile row too; the loader still registers
       its tools, so the row must report the policy result rather than the row's
       own `disabled` flag alone. */
    const disabled = server.disabled === true ||
      (context.disabledNames instanceof Set && context.disabledNames.has(server.serverName))
    /* `progressive: false` is a per-server opt-out from lazy loading, so the
       panel must not promise lazy behaviour the mount will not implement. When
       the master switch is off every row is eager and the per-row switch has no
       meaningful target either. */
    const fixedEager = server.config?.progressive === false
    const modeReason = lazy.enabled !== true
      ? 'MCP 延迟加载总开关已关闭，全部服务器常驻'
      : fixedEager
        ? '服务器配置固定为常驻（progressive: false）'
        : null
    const canToggleMode = modeReason === null
    const loadingMode = server.loadingMode === 'eager' || (server.loadingMode === undefined && (
      lazy.enabled !== true || lazy.eagerServers.includes(server.serverName) || fixedEager
    ))
      ? 'eager'
      : 'lazy'
    const diagnostic = context.diagnostics?.get?.(server.serverName)
    const runtimeStage = diagnostic !== undefined
      && ['validate', 'mount', 'start', 'connect'].includes(diagnostic.stage)
      ? diagnostic.stage
      : null
    const runtimeError = runtimeStage === null ? null : diagnostic.message
    const rawConnection = context.connectionOf?.(server.serverName) ?? null
    let connection = null
    if (rawConnection !== null && typeof rawConnection === 'object') {
      const lastError = typeof rawConnection.lastError === 'string'
        ? redactSensitive(rawConnection.lastError, secrets)
        : undefined
      const cleanupError = typeof rawConnection.result?.cleanupError === 'string'
        ? redactSensitive(rawConnection.result.cleanupError, secrets)
        : undefined
      connection = {
        ...rawConnection,
        ...(lastError === undefined ? {} : { lastError }),
        ...(cleanupError === undefined
          ? {}
          : { result: { ...rawConnection.result, cleanupError } })
      }
    }
    return {
      server: server.serverName,
      kind,
      layer: server.layer ?? null,
      layerDepth: server.layerDepth ?? null,
      sourcePath: server.sourcePath ?? null,
      transport,
      endpoint,
      description: typeof server.config?.description === 'string'
        ? redactSensitive(server.config.description, secrets)
        : null,
      disabled,
      loadingMode,
      canToggleMode,
      modeLocked: !canToggleMode,
      modeReason,
      connection,
      shadowed: kind === 'global' ? context.isShadowed?.(server.serverName) ?? null : null,
      toolCount: live ?? cached,
      cachedToolCount: cached,
      liveToolCount: live,
      serverIdentity: identity.identity,
      catalogSource: live !== null ? 'live' : cached !== null ? 'cache' : null,
      catalogOk: catalog?.ok ?? null,
      catalogAt: catalog?.fetchedAt ?? null,
      catalogStale: catalog?.stale ?? null,
      catalogProbeStatus: catalog?.probeStatus ?? null,
      catalogProbeAt: catalog?.lastProbeAt ?? null,
      catalogStage: typeof (catalog?.lastProbeStage ?? catalog?.stage) === 'string'
        ? redactSensitive(catalog.lastProbeStage ?? catalog.stage, secrets)
        : null,
      catalogMessage: typeof (catalog?.lastProbeError ?? catalog?.message) === 'string'
        ? redactSensitive(catalog.lastProbeError ?? catalog.message, secrets)
        : null,
      /* A runtime start-up/connection failure must be visible on the row; the
         panel otherwise only sees "no tools", which looks unconfigured. */
      runtimeError,
      runtimeStage,
      /* A profile row still carries unevaluated `!!js` markers, so only a
         project row can be probed from the panel without re-implementing the
         loader's expression evaluation. A disabled or invalid-name project row
         must never start a probe. */
      canProbe: kind === 'project' && !disabled && server.validName !== false
    }
  }

  /**
   * Probe one server and refresh its cached catalog.
   *
   * The target comes from the same unified resolution the snapshot uses: only a
   * project row that is not disabled and not shadowed can be probed. A profile
   * row, a disabled project row (even when a same-named profile row exists), and
   * an invalid server name are refused without starting a connection.
   *
   * The server configuration has already had `${NAME}` references expanded, so
   * an error raised by the client can quote the URL, an authorization header or
   * a CLI token. Everything returned to the browser, cached, or logged passes
   * through the redactor built from the target's own configuration.
   *
   * @param cwdChoice - directory the panel is showing, or `undefined`.
   * @param serverName - server to probe.
   * @returns `{ ok, connected, catalogWritten, serverName?, toolCount?, stage?,
   *   error?, record?, snapshot? }`; `ok` describes the probe, not the RPC.
   */
  async probe(cwdChoice, serverName) {
    const cwd = this.resolveCwd(cwdChoice)
    if (cwd === undefined) return await this.probeFailure(cwdChoice, { error: 'cannot determine a working directory' })
    const probe = nodeProbe()
    const snapshot = buildLayers(cwd, this.layerOptions(probe))
    const collected = collectMcpServers(snapshot.layers, {
      probe,
      parseYaml: (text) => this.parseDocument(text, 'inline.yml'),
      env: this.env
    })
    const { servers, withheld } = applyPolicy(collected.entries, snapshot.layers, snapshot.effective.mcp.disable)
    const resolution = resolveMcpSources({
      projects: [...servers, ...withheld],
      profiles: this.profileServers(),
      disabled: snapshot.effective.mcp.disable,
      lazy: this.lazySettings()
    })
    const target = resolution.projects.find((server) => server.serverName === serverName)
    if (target === undefined) {
      const profile = resolution.profiles.find((server) => server.serverName === serverName)
      const error = profile === undefined
        ? `unknown server "${serverName}"`
        : `profile server "${serverName}" cannot be probed from the panel`
      return await this.probeFailure(cwdChoice, { serverName, error })
    }
    if (target.disabled) {
      return await this.probeFailure(cwdChoice, {
        serverName,
        error: `server "${serverName}" is disabled by the merged MCP policy; probing is not allowed`
      })
    }
    if (target.validName === false) {
      return await this.probeFailure(cwdChoice, {
        serverName,
        error: `server "${serverName}" does not have a valid MCP server name; probing is not allowed`
      })
    }
    const secrets = collectSensitiveValues(target.config, this.env)
    const identity = serverIdentityOf(target, 'project')
    const previous = readCatalog(this.dshHome, identity)
    try {
      const config = toClientConfig(target.config, cwd)
      const probeServer = this.probeServer ?? McpClient.probeServer
      const outcome = await probeServer(this.ctx, config, { timeoutMs: 20000 })
      const message = outcome?.message
      const safeOutcome = {
        ...outcome,
        ...message === undefined ? {} : {
          message: message instanceof Error
            ? redactSensitive(message.message, secrets)
            : sanitizeValue(message, secrets)
        },
        ...outcome?.stage === undefined ? {} : {
          stage: typeof outcome.stage === 'string'
            ? redactSensitive(outcome.stage, secrets)
            : sanitizeValue(outcome.stage, secrets)
        },
        ...outcome?.serverInfo === undefined ? {} : { serverInfo: sanitizeValue(outcome.serverInfo, secrets) }
      }
      const record = recordFromProbe(identity, { kind: target.config?.transport }, safeOutcome, previous)
      const catalogWritten = writeCatalog(this.dshHome, record)
      const connected = record.probeStatus === 'ok'
      const reason = connected
        ? undefined
        : redactSensitive(String(record.lastProbeError ?? record.message ?? record.lastProbeStage ?? 'probe failed'), secrets)
      if (reason !== undefined) {
        this.logProbeFailure(redactSensitive(serverName, secrets), reason)
      }
      return {
        ok: connected,
        connected,
        catalogWritten,
        serverName,
        toolCount: record.toolNames.length,
        stage: connected ? null : record.lastProbeStage ?? null,
        ...(reason === undefined ? {} : { error: reason }),
        record,
        snapshot: await this.safeSnapshot(cwdChoice)
      }
    } catch (error) {
      const safeError = redactSensitive(messageOf(error), secrets)
      this.logProbeFailure(redactSensitive(serverName, secrets), safeError)
      const record = recordFromProbe(
        identity,
        { kind: target.config?.transport },
        { ok: false, stage: 'connect', message: safeError },
        previous
      )
      const catalogWritten = writeCatalog(this.dshHome, record)
      return {
        ok: false,
        connected: false,
        catalogWritten,
        serverName,
        toolCount: record.toolNames.length,
        stage: 'connect',
        error: safeError,
        record,
        snapshot: await this.safeSnapshot(cwdChoice)
      }
    }
  }

  /**
   * Report a probe that was refused before a connection started.
   * @param cwdChoice - directory the panel is showing.
   * @param fields - `{ serverName?, error }` and any extra result fields.
   * @returns The structured refusal plus the current snapshot.
   */
  async probeFailure(cwdChoice, fields) {
    return {
      ok: false,
      connected: false,
      catalogWritten: false,
      ...fields,
      snapshot: await this.safeSnapshot(cwdChoice)
    }
  }

  /**
   * Record a probe failure without copying its unsanitized text into the log.
   * @param serverName - already-redacted server name.
   * @param error - already-redacted failure text.
   */
  logProbeFailure(serverName, error) {
    if (typeof this.logger?.warn !== 'function') return
    try {
      this.logger.warn(`dsh-pms: MCP probe failed for ${serverName}: ${error}`)
    } catch {
      /* a logger failure must not turn a probe failure into a thrown RPC */
    }
  }

  /**
   * Describe the instruction segment this plugin owns.
   * @param cwd - session working directory.
   * @param snapshot - layer snapshot.
   * @param probe - filesystem probe.
   * @returns Panel rows plus the rendered budget outcome.
   */
  describeInstructions(cwd, snapshot, probe) {
    const disabled = this.settings.instructions?.enabled === false || snapshot.effective.instructions.disable === true
    let collected
    try {
      collected = collectInstructions(cwd, this.settings, {
        probe,
        layers: snapshot.layers,
        projectRoot: snapshot.projectRoot,
        disabled,
        env: this.env
      })
    } catch (error) {
      return { rows: [], error: error instanceof Error ? error.message : String(error), truncated: false }
    }
    const rows = collected.entries.map((entry) => {
      const level = this.layerOfPath(snapshot.layers, entry.absolutePath)
      return {
        path: entry.absolutePath,
        displayPath: entry.displayPath,
        layer: level?.id ?? entry.layer ?? null,
        layerDepth: level?.depth ?? entry.layerDepth ?? null,
        bytes: entry.bytes,
        includedBytes: entry.includedBytes,
        characters: entry.characters,
        includedCharacters: entry.includedCharacters,
        status: entry.status,
        reason: entry.reason ?? null,
        included: entry.status === 'included'
      }
    })
    return {
      rows,
      levels: collected.directories,
      cutoff: collected.cutoff ?? null,
      projectRoot: collected.projectRoot ?? null,
      renderedBytes: Buffer.byteLength(collected.rendered.text, 'utf8'),
      truncated: collected.rendered.truncated === true,
      omitted: collected.rendered.omitted === true,
      counts: collected.rendered.counts ?? { included: 0, truncated: 0, omitted: 0 }
    }
  }

  /**
   * Describe the skills visible in this directory and where the answer came
   * from.
   *
   * A live session is queried through the real registry with that Agent as the
   * scope. A manually entered directory without a live Agent is scanned by a
   * read-only PMS provider instead; borrowing the most recent session's scope
   * there would label one session's skills as another directory's live result.
   *
   * @param cwd - session working directory.
   * @param snapshot - layer snapshot for `cwd`.
   * @param liveAgent - the Agent whose effective directory is `cwd`, if one.
   * @returns `{ rows, discovery }`.
   */
  async describeSkills(cwd, snapshot, liveAgent) {
    const disabledNames = Array.isArray(snapshot?.effective?.skills?.disable)
      ? snapshot.effective.skills.disable
      : []
    const disabled = new Set(disabledNames)
    const live = liveAgent !== undefined
    const discovery = {
      mode: live ? 'live' : 'preview',
      source: live ? 'agent-registry' : 'directory-scan',
      live,
      cwd,
      scope: live ? 'agent' : null,
      sessionId: liveAgent?.session?.id ?? null,
      complete: null,
      error: null
    }
    let candidates = []
    if (live) {
      const service = this.ctx.get('skills')
      const canSnapshot = typeof service?.snapshot === 'function'
      const canList = typeof service?.list === 'function'
      if (!canSnapshot && !canList) {
        discovery.source = 'none'
        discovery.error = 'skills service is unavailable'
      } else {
        const lookup = { cwd, scope: liveAgent }
        try {
          /* `snapshot()` is the registry API that reports whether every
             provider finished; `list()` remains the compatibility fallback. */
          if (canSnapshot) {
            const observed = await service.snapshot(lookup)
            candidates = skillObservationCandidates(observed)
            discovery.complete = observed?.complete === true
          } else {
            candidates = skillObservationCandidates(await service.list(lookup))
          }
        } catch (error) {
          discovery.error = messageOf(error)
        }
      }
    } else {
      try {
        /* The resolved settings deliberately carry no parser or environment;
           those live on the panel. Pass them explicitly so a preview uses the
           same document parser and variable expansion as the live mount. */
        const observed = await previewSkills(cwd, {
          ...this.settings,
          parseDocument: this.parseDocument,
          env: this.env
        }, snapshot)
        candidates = skillObservationCandidates(observed)
        discovery.complete = skillObservationComplete(observed)
      } catch (error) {
        discovery.error = messageOf(error)
      }
    }

    /* One name appears once. The real registry already did this for live
       results; the preview scans every chain root, so it needs the same
       lowest-rank winner selection. */
    const winners = new Map()
    for (const skill of candidates) {
      if (typeof skill?.name !== 'string' || skill.name.length === 0) continue
      const previous = winners.get(skill.name)
      if (previous === undefined
        || (Number.isFinite(skill.rank) && (!Number.isFinite(previous.rank) || skill.rank < previous.rank))) {
        winners.set(skill.name, skill)
      }
    }
    const rows = []
    for (const skill of winners.values()) {
      if (disabled.has(skill.name)) continue
      const level = typeof skill.path === 'string' ? this.layerOfPath(snapshot.layers, skill.path) : null
      rows.push({
        name: skill.name,
        description: skill.description ?? null,
        source: skill.source ?? null,
        provider: skill.provider ?? null,
        path: skill.path ?? null,
        layer: level?.id ?? null,
        layerDepth: level?.depth ?? null,
        modelInvocable: skill.invocation?.modelInvocable ?? null,
        userInvocable: skill.invocation?.userInvocable ?? null,
        disabled: false,
        discovery: discovery.mode
      })
    }
    rows.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
    /* A disabled skill is filtered out of the listing (that is the point), so
       the panel re-adds a bare row for it — otherwise it could never be turned
       back on. */
    const seen = new Set(rows.map((row) => row.name))
    for (const name of disabledNames) {
      if (seen.has(name)) continue
      rows.push({
        name,
        description: null,
        source: null,
        provider: null,
        path: null,
        layer: null,
        layerDepth: null,
        modelInvocable: null,
        userInvocable: null,
        disabled: true,
        discovery: discovery.mode
      })
    }
    return { rows, discovery }
  }

  /**
   * Find the level a file or directory belongs to.
   * @param layers - layer records ordered farthest first.
   * @param path - absolute path.
   * @returns The level id, or `null`.
   */
  layerOfPath(layers, path) {
    if (typeof path !== 'string' || path.length === 0) return null
    let found = null
    for (const layer of layers) {
      if (isSameOrChild(path, layer.id)) found = { id: layer.id, depth: layer.depth }
    }
    return found
  }
}

/* Apply the Remote markers without decorator syntax: the decorator factory only
   needs a context carrying `addInitializer`, and the initializer records the
   method descriptor the Gateway reads during source-mode discovery. */
const remoteInitializers = []
for (const [name, descriptor] of [
  ['status', { kind: 'method', name: 'status', static: false, private: false }],
  ['statusAt', { kind: 'method', name: 'statusAt', static: false, private: false }],
  ['probe', { kind: 'method', name: 'probe', static: false, private: false }],
  ['setDisabled', { kind: 'method', name: 'setDisabled', static: false, private: false }],
  ['setLazyLoading', { kind: 'method', name: 'setLazyLoading', static: false, private: false }],
  ['setServerEager', { kind: 'method', name: 'setServerEager', static: false, private: false }],
  ['retryApply', { kind: 'method', name: 'retryApply', static: false, private: false }],
  ['setBoundary', { kind: 'method', name: 'setBoundary', static: false, private: false }],
  ['setLayerInherit', { kind: 'method', name: 'setLayerInherit', static: false, private: false }]
]) {
  Remote(name)(null, {
    ...descriptor,
    addInitializer(fn) {
      remoteInitializers.push(fn)
    }
  })
}
const prototypeHolder = Object.create(PmsPanelGateway.prototype)
for (const fn of remoteInitializers) fn.call(prototypeHolder)

/**
 * Refuse a write with a path and an actionable reason.
 * @param path - target file.
 * @param reason - what is unsupported.
 * @throws Always.
 */
function refuse(path, reason) {
  throw new Error(`${path}: ${reason}; refusing to overwrite`)
}

/**
 * Validate both known fields of `mcpLazyLoading` before either writer commits.
 *
 * A panel write changes one field, but a sibling of an unsupported type would
 * remain in the file and be reported as a successful save. Rejecting the whole
 * write keeps the on-disk document consistent and leaves the original bytes
 * untouched.
 *
 * @param lazy - existing `mcpLazyLoading` value, or `undefined`.
 * @param path - target file for the error message.
 * @throws When the section or one of its known fields has an unsupported type.
 */
function validateLazySection(lazy, path) {
  if (lazy === undefined) return
  if (!isPlainObject(lazy)) refuse(path, '"mcpLazyLoading" must be a mapping')
  if (Object.hasOwn(lazy, 'enabled') && typeof lazy.enabled !== 'boolean') {
    refuse(path, '"mcpLazyLoading.enabled" must be a boolean')
  }
  if (Object.hasOwn(lazy, 'eagerServers') && !isStringArray(lazy.eagerServers)) {
    refuse(path, '"mcpLazyLoading.eagerServers" must be a list of strings')
  }
}

/**
 * Read a policy string list while rejecting unsupported values.
 * @param value - candidate list or `undefined`.
 * @param path - target file for the message.
 * @param field - field label for the message.
 * @returns Non-empty, trimmed, de-duplicated names.
 * @throws When the value is present but is not a list of strings.
 */
function stringList(value, path, field) {
  if (value === undefined) return []
  if (!isStringArray(value)) refuse(path, `"${field}" must be a list of strings`)
  return normalizeNames(value)
}

/**
 * Normalize a name list without rejecting unsupported entries.
 * @param values - candidate values.
 * @returns Non-empty, trimmed, de-duplicated strings in input order.
 */
function normalizeNames(values) {
  const seen = new Set()
  const names = []
  for (const value of values) {
    if (typeof value !== 'string') continue
    const name = value.trim()
    if (name.length === 0 || seen.has(name)) continue
    seen.add(name)
    names.push(name)
  }
  return names
}

/**
 * Check that a path names an existing directory.
 * @param path - absolute path.
 * @param subject - label used in the error clause.
 * @returns An error clause, or `undefined` when the directory is usable.
 */
function directoryFailure(path, subject = 'boundary') {
  try {
    return statSync(path).isDirectory() ? undefined : `${subject} path is not a directory`
  } catch (error) {
    return error?.code === 'ENOENT'
      ? `${subject} directory does not exist`
      : `${subject} directory is not accessible (${messageOf(error)})`
  }
}

/**
 * Accept both the flattened RPC form and a single request object.
 * @param boundary - boundary string or request object.
 * @param includeBoundary - second positional argument.
 * @param cwdChoice - third positional argument.
 * @returns `{ boundary, includeBoundary, cwdChoice }`.
 */
function normalizeBoundaryRequest(boundary, includeBoundary, cwdChoice) {
  if (!isPlainObject(boundary)) return { boundary, includeBoundary, cwdChoice }
  return {
    boundary: boundary.boundary,
    includeBoundary: boundary.includeBoundary,
    cwdChoice: boundary.cwdChoice ?? (typeof includeBoundary === 'string' ? includeBoundary : undefined)
  }
}

/**
 * Accept both the flattened RPC form and a single request object.
 * @param dir - layer directory or request object.
 * @param inherit - second positional argument.
 * @param cwdChoice - third positional argument.
 * @returns `{ dir, inherit, cwdChoice }`.
 */
function normalizeLayerRequest(dir, inherit, cwdChoice) {
  if (!isPlainObject(dir)) return { dir, inherit, cwdChoice }
  return {
    dir: dir.dir ?? dir.directory,
    inherit: dir.inherit,
    cwdChoice: dir.cwdChoice ?? (typeof inherit === 'string' ? inherit : undefined)
  }
}

/**
 * Normalize the many valid shapes a host reload callback can return.
 * @param result - host reload result.
 * @returns `{ state, kinds, error? }`.
 */
function normalizeApplyOutcome(result) {
  if (result === undefined || result === null) return { state: 'applied', kinds: [] }
  if (typeof result === 'string') return { state: 'failed', error: result }
  if (typeof result !== 'object') return { state: 'applied', kinds: [] }
  const state = typeof result.state === 'string'
    ? result.state
    : result.ok === false
      ? 'failed'
      : 'applied'
  return {
    state,
    kinds: Array.isArray(result.kinds) ? [...result.kinds] : [],
    ...(typeof result.error === 'string' ? { error: result.error } : {})
  }
}

/**
 * Serialize one already-parsed policy document.
 *
 * A `.json` policy keeps JSON syntax: the YAML writer would otherwise produce a
 * file its own parser rejects on the next read. Everything else is YAML.
 *
 * @param path - destination path.
 * @param document - complete document to serialize.
 * @returns The file text.
 */
async function serializeDocumentFile(path, document) {
  if (/\.json$/i.test(path)) return `${JSON.stringify(document, null, 2)}\n`
  const yaml = await loadYaml()
  const text = yaml.stringify(document)
  if (typeof text !== 'string') throw new Error(`${path}: cannot be serialized (the YAML writer returned no text)`)
  return text.endsWith('\n') ? text : `${text}\n`
}
