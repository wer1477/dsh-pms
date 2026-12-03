/**
 * The settings panel's host half.
 *
 * One Typert remote (`pmsPanel`) answers what a directory inherits right now,
 * which layers a nearer `inherit: false` cut off, and writes the two settings
 * the panel owns: the global boundary and one layer's inheritance switch. The
 * snapshot is assembled from the same layer engine the adapters use, so the
 * panel cannot disagree with what the agent receives.
 *
 * The browser half reaches this over the plain `/api/pmsPanel/<method>` RPC
 * channel, because `ctx.remote.*` only carries the remotes shipped inside
 * `dsh-api-remotes`; the gateway accepts any SRC-marked service.
 *
 * @module dsh-pms/panel
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import * as McpClient from '@deepseek-ai/dsh-mcp-client'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { atomicWrite } from './atomic-write.js'
import { expandBoundary, nodeProbe } from './chain.js'
import { globalConfigPath, writeGlobalConfig } from './global-config.js'
import { collectInstructions } from './instructions.js'
import { applyPolicy, collectMcpServers } from './mcp.js'
import { toClientConfig } from './mcp-mount.js'
import { readCatalog, recordFromProbe, writeCatalog } from './mcp-catalog.js'
import { buildLayers, DEFAULT_POLICY_FILES } from './layers.js'
import { isSameOrChild, isSamePath, isStrictlyInside, resolveDshHome } from './platform.js'
import { effectiveWorkingDirectory } from './working-directory.js'
import { loadYaml } from './yaml.js'

/** Transport fallback when a server declares neither command nor url. */
const UNKNOWN_ENDPOINT = '?'
/** Longest endpoint shown in the table; a stdio command line can be very long. */
const ENDPOINT_LIMIT = 96

/**
 * Render a configured url for display.
 * @param value - string, URL, or the loader's unevaluated `!!js` marker.
 * @returns A displayable endpoint.
 */
function readEndpoint(value) {
  if (typeof value === 'string') return value
  if (value instanceof URL) return value.href
  if (value !== null && typeof value === 'object') {
    if (typeof value.__jsExpr === 'string') return '（运行时表达式）'
    for (const key of ['value', 'expression', 'source', 'href']) {
      const candidate = value[key]
      if (typeof candidate === 'string') return candidate
    }
    return '（运行时表达式）'
  }
  return UNKNOWN_ENDPOINT
}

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
   * @param config - `{ settings, parseDocument }` supplied by the host entry.
   */
  constructor(ctx, config = {}) {
    super(ctx, 'pmsPanel')
    this.settings = config.settings
    this.parseDocument = config.parseDocument
    this.env = config.env ?? process.env
    this.onConfigChanged = config.onConfigChanged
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
    const collected = collectMcpServers(snapshot.layers, {
      probe,
      parseYaml: (text) => this.parseDocument(text, 'inline.yml'),
      env: this.env
    })
    const { servers, withheld } = applyPolicy(collected.entries, snapshot.layers, snapshot.effective.mcp.disable)
    const lazy = this.lazySettings()
    const liveCounts = this.liveToolCounts()
    const disabledNames = new Set(snapshot.effective.mcp.disable ?? [])
    const globals = this.globalServers(new Set([...servers, ...withheld].map((server) => server.serverName)))
    const mcp = [
      ...servers.map((server) => this.describeServer(server, 'project', { lazy, liveCounts })),
      ...withheld.map((server) => this.describeServer(server, 'project', { lazy, liveCounts })),
      ...globals.map((server) => this.describeServer(server, 'global', { lazy, liveCounts, disabledNames }))
    ]
    const instructions = this.describeInstructions(cwd, snapshot, probe)
    const skills = await this.describeSkills(cwd, snapshot)
    return {
      ok: true,
      scope: {
        cwd,
        boundary: snapshot.boundary ?? null,
        requested: typeof requested === 'string' ? 'manual' : 'session'
      },
      boundary: this.boundaryStatus(cwd, snapshot),
      /* Near to far: the panel reads top-down, and L0 is the directory the
         agent is actually working in. */
      inheritanceChain: [...(snapshot.chain ?? [])].reverse().map((level) => this.describeChainLayer(level, snapshot.boundary)),
      mcpLazyLoading: lazy,
      layers: snapshot.layers.map((layer) => ({
        id: layer.id,
        depth: layer.depth,
        policyPath: layer.policyPath ?? null,
        inherit: layer.policy.inherit ?? null,
        order: layer.policy.order ?? null,
        contributions: layer.contributions
      })),
      effective: snapshot.effective,
      mcp,
      skills,
      instructions,
      warnings: [...snapshot.warnings, ...collected.warnings]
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
   * Turn one MCP server or skill on or off in the nearest writable level.
   * @param kind - `'mcp'` or `'skills'`.
   * @param name - server or skill name.
   * @param disabled - whether it should be off.
   * @param cwdChoice - optional directory the panel is showing.
   * @returns `{ ok, path, reloadError? }` with the file that was written.
   */
  async setDisabled(kind, name, disabled, cwdChoice) {
    if (kind !== 'mcp' && kind !== 'skills') return { ok: false, error: 'kind must be "mcp" or "skills"' }
    if (typeof name !== 'string' || name.trim().length === 0) return { ok: false, error: 'name is required' }
    const cwd = this.resolveCwd(cwdChoice)
    if (cwd === undefined) return { ok: false, error: 'cannot determine a working directory' }
    const probe = nodeProbe()
    const snapshot = buildLayers(cwd, this.layerOptions(probe))
    /* Write beside the nearest level: a file outside the chain (the harness home,
       say) would never be read back. */
    const target = [...snapshot.layers].reverse().find((layer) => typeof layer.policyPath === 'string')?.policyPath
    const path = target ?? join(snapshot.layers.at(-1).id, '.dsh', 'pms.yml')
    let document = {}
    try {
      document = this.parseDocument(probe.readText(path), path) ?? {}
    } catch {
      document = {}
    }
    if (typeof document !== 'object' || document === null || Array.isArray(document)) document = {}
    const section = typeof document[kind] === 'object' && document[kind] !== null ? { ...document[kind] } : {}
    const disable = new Set(Array.isArray(section.disable) ? section.disable.filter((item) => typeof item === 'string') : [])
    const enable = new Set(Array.isArray(section.enable) ? section.enable.filter((item) => typeof item === 'string') : [])
    if (disabled === true) {
      disable.add(name)
      enable.delete(name)
    } else {
      disable.delete(name)
      enable.add(name)
    }
    document[kind] = { ...section, disable: [...disable].sort(), enable: [...enable].sort() }
    try {
      await writeDocumentFile(path, document)
    } catch (error) {
      return { ok: false, error: messageOf(error) }
    }
    /* A layer policy write never changes `$DSH_HOME/pms.yml`, so the host
       reload must be forced or the running mounts keep the old disable list. */
    const reloadError = await this.notifyConfigChanged({ force: true })
    return { ok: true, path, ...reloadError === undefined ? {} : { reloadError } }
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
   * @returns `{ ok, path, snapshot, reloadError? }` or `{ ok: false, error }`.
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
      const patch = { boundary: raw }
      if (request.includeBoundary !== undefined) patch.includeBoundary = request.includeBoundary
      const written = writeGlobalConfig(patch, this.env)
      /* Update the in-memory settings before the reload resolves, so the
         returned snapshot cannot show the previous boundary. */
      this.applyBoundarySettings(raw, acceptedInclude)
      const reloadError = await this.notifyConfigChanged()
      const snapshot = await this.safeSnapshot(request.cwdChoice)
      return {
        ok: true,
        path: written.path,
        snapshot,
        ...reloadError === undefined ? {} : { reloadError }
      }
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
   * @returns `{ ok, path, inherit, snapshot, reloadError? }` or `{ ok: false, error }`.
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
    let document = {}
    if (existsSync(path)) {
      let text
      try {
        text = readFileSync(path, 'utf8')
      } catch (error) {
        return { ok: false, error: `${path}: cannot be read (${messageOf(error)})` }
      }
      if (text.trim().length > 0) {
        try {
          document = this.parseDocument(text, path) ?? {}
        } catch (error) {
          return { ok: false, error: `${path}: cannot be parsed (${messageOf(error)}); refusing to overwrite` }
        }
      }
      if (!isPlainObject(document)) {
        return { ok: false, error: `${path}: expected a mapping at the top level; refusing to overwrite` }
      }
    }
    const next = { ...document }
    if (request.inherit) delete next.inherit
    else next.inherit = false
    try {
      await writeDocumentFile(path, next)
    } catch (error) {
      return { ok: false, error: messageOf(error) }
    }
    const reloadError = await this.notifyConfigChanged({ force: true })
    const snapshot = await this.safeSnapshot(request.cwdChoice)
    return {
      ok: true,
      path,
      inherit: request.inherit,
      snapshot,
      ...reloadError === undefined ? {} : { reloadError }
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
    const source = typeof global?.sources?.boundary === 'string' ? global.sources.boundary : 'plugin'
    /* The walk only uses the boundary when it strictly contains the working
       directory; reporting `boundary` otherwise would promise a chain the
       engine is not actually building. */
    const applies = typeof path === 'string' && isStrictlyInside(cwd, path)
    return {
      raw,
      path,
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
      depth: level.depth,
      active: level.active === true,
      cutOff: level.cutOff === true,
      isolated: level.isolated === true,
      isBoundary: typeof boundary === 'string' && isSamePath(level.id, boundary),
      policyPath: typeof level.policyPath === 'string' ? level.policyPath : null,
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
   * @returns server name → visible global tool count.
   */
  liveToolCounts() {
    const counts = new Map()
    try {
      const tools = this.ctx.get('tools')
      const definitions = typeof tools?.definitions === 'function' ? tools.definitions() : []
      for (const definition of definitions) {
        const name = definition?.name
        if (typeof name !== 'string' || !name.startsWith('mcp__')) continue
        const rest = name.slice('mcp__'.length)
        const separator = rest.indexOf('__')
        if (separator <= 0) continue
        const server = rest.slice(0, separator)
        counts.set(server, (counts.get(server) ?? 0) + 1)
      }
    } catch {
      /* a profile without a tool registry simply reports cached counts */
    }
    return counts
  }

  /**
   * Turn MCP lazy loading on or off in `$DSH_HOME/pms.yml`.
   * @param enabled - whether deferred servers load on demand.
   * @returns `{ ok, path, mcpLazyLoading }` or `{ ok: false, error }`.
   */
  async setLazyLoading(enabled) {
    if (typeof enabled !== 'boolean') return { ok: false, error: 'enabled must be a boolean' }
    try {
      const written = writeGlobalConfig({ mcpLazyLoading: { enabled } }, this.env)
      /* Preserve the currently effective eager list: a list supplied by the
         Cordis config is not in the file and must not blink out of the panel
         while the reload runs. */
      this.applyLazySettings({ ...this.lazySettings(), enabled })
      const reloadError = await this.notifyConfigChanged()
      return {
        ok: true,
        path: written.path,
        mcpLazyLoading: this.lazySettings(),
        ...reloadError === undefined ? {} : { reloadError }
      }
    } catch (error) {
      return { ok: false, error: messageOf(error) }
    }
  }

  /**
   * Add or remove one server from the eager list in `$DSH_HOME/pms.yml`.
   * @param serverName - project or profile server name.
   * @param eager - true keeps the server resident; false defers it.
   * @returns `{ ok, path, eagerServers }` or `{ ok: false, error }`.
   */
  async setServerEager(serverName, eager) {
    if (typeof serverName !== 'string' || serverName.trim().length === 0) {
      return { ok: false, error: 'serverName is required' }
    }
    if (typeof eager !== 'boolean') return { ok: false, error: 'eager must be a boolean' }
    const name = serverName.trim()
    try {
      const names = new Set(this.lazySettings().eagerServers)
      if (eager) names.add(name)
      else names.delete(name)
      const eagerServers = [...names].sort()
      const written = writeGlobalConfig({ mcpLazyLoading: { eagerServers } }, this.env)
      this.applyLazySettings({ ...this.lazySettings(), eagerServers })
      const reloadError = await this.notifyConfigChanged()
      return {
        ok: true,
        path: written.path,
        eagerServers,
        ...reloadError === undefined ? {} : { reloadError }
      }
    } catch (error) {
      return { ok: false, error: messageOf(error) }
    }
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
   * Ask the host entry to reload effective configuration and remount Agents.
   * @param options - `{ force }` forwarded to the host reload; a layer-policy
   *   write needs a remount even when the global file did not change.
   * @returns A reload error message, or `undefined`.
   */
  async notifyConfigChanged(options) {
    if (typeof this.onConfigChanged !== 'function') return undefined
    try {
      await (options === undefined ? this.onConfigChanged() : this.onConfigChanged(options))
      return undefined
    } catch (error) {
      return messageOf(error)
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
   * Resolve the directory to report.
   * @param requested - explicit working directory from the browser.
   * @returns An absolute directory, or `undefined`.
   */
  resolveCwd(requested) {
    if (typeof requested === 'string' && requested.trim().length > 0) return resolve(requested.trim())
    try {
      const agents = this.ctx.get('agents')
      const live = typeof agents?.list === 'function' ? agents.list() : []
      const agent = live.at(-1)
      if (agent === undefined) return undefined
      return effectiveWorkingDirectory(this.ctx.get('workingDirectory'), agent.session)
    } catch {
      return undefined
    }
  }

  /**
   * Read the profile's own MCP rows.
   * @param exclude - project server names already owned by the chain.
   * @returns Global server records.
   */
  globalServers(exclude) {
    const servers = []
    try {
      for (const entry of this.ctx.loader?.entries?.() ?? []) {
        if (entry?.options?.name !== '@deepseek-ai/dsh-mcp-client') continue
        if (entry.disabled === true) continue
        const config = entry.options.config
        const serverName = config?.serverName
        if (typeof serverName !== 'string' || exclude.has(serverName)) continue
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
    const transport = server.config?.transport === 'stdio' ? 'stdio' : 'streamable-http'
    const endpoint = transport === 'stdio'
      ? truncate([server.config?.command ?? UNKNOWN_ENDPOINT, ...(server.config?.args ?? [])].join(' '))
      : truncate(readEndpoint(server.config?.url))
    const catalog = readCatalog(this.dshHome, server.serverName)
    const lazy = context.lazy ?? this.lazySettings()
    const live = context.liveCounts instanceof Map ? context.liveCounts.get(server.serverName) ?? null : null
    const cached = Array.isArray(catalog?.toolNames) ? catalog.toolNames.length : null
    /* A chain policy can disable a profile row too; the loader still registers
       its tools, so the row must report the policy result rather than the row's
       own `disabled` flag alone. */
    const disabled = server.disabled === true ||
      (context.disabledNames instanceof Set && context.disabledNames.has(server.serverName))
    /* `progressive: false` is a per-server opt-out from lazy loading, so the
       panel must not promise lazy behaviour the mount will not implement. */
    const loadingMode = lazy.enabled && server.config?.progressive !== false && !lazy.eagerServers.includes(server.serverName)
      ? 'lazy'
      : 'eager'
    return {
      server: server.serverName,
      kind,
      layer: server.layer ?? null,
      layerDepth: server.layerDepth ?? null,
      sourcePath: server.sourcePath ?? null,
      transport,
      endpoint,
      description: typeof server.config?.description === 'string' ? server.config.description : null,
      disabled,
      loadingMode,
      toolCount: live ?? cached,
      cachedToolCount: cached,
      liveToolCount: live,
      catalogSource: live !== null ? 'live' : cached !== null ? 'cache' : null,
      catalogOk: catalog?.ok ?? null,
      catalogAt: catalog?.fetchedAt ?? null,
      catalogStage: catalog?.stage ?? null,
      /* A profile row still carries unevaluated `!!js` markers, so only a
         project row can be probed from the panel without re-implementing the
         loader's expression evaluation. */
      canProbe: kind === 'project'
    }
  }

  /**
   * Probe one server and refresh its cached catalog.
   * @param cwdChoice - directory the panel is showing, or `undefined`.
   * @param serverName - server to probe.
   * @returns `{ ok, record }` or `{ ok: false, error }`.
   */
  async probe(cwdChoice, serverName) {
    const cwd = this.resolveCwd(cwdChoice)
    if (cwd === undefined) return { ok: false, error: 'cannot determine a working directory' }
    const probe = nodeProbe()
    const snapshot = buildLayers(cwd, this.layerOptions(probe))
    const collected = collectMcpServers(snapshot.layers, {
      probe,
      parseYaml: (text) => this.parseDocument(text, 'inline.yml'),
      env: this.env
    })
    const { servers } = applyPolicy(collected.entries, snapshot.layers, snapshot.effective.mcp.disable)
    const target = [...servers, ...this.globalServers(new Set())].find((server) => server.serverName === serverName)
    if (target === undefined) return { ok: false, error: `unknown server "${serverName}"` }
    try {
      const config = toClientConfig(target.config, cwd)
      const outcome = await McpClient.probeServer(this.ctx, config, { timeoutMs: 20000 })
      const record = recordFromProbe(serverName, { kind: target.config?.transport }, outcome)
      writeCatalog(this.dshHome, record)
      return { ok: true, record }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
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
        disabled,
        env: this.env
      })
    } catch (error) {
      return { rows: [], error: error instanceof Error ? error.message : String(error), truncated: false }
    }
    const included = !disabled
    const rows = collected.files.map((file) => {
      const level = this.layerOfPath(snapshot.layers, file.absolutePath)
      return {
        path: file.absolutePath,
        layer: level?.id ?? null,
        layerDepth: level?.depth ?? null,
        bytes: Buffer.byteLength(file.content, 'utf8'),
        included
      }
    })
    return {
      rows,
      levels: collected.directories,
      cutoff: collected.cutoff ?? null,
      renderedBytes: Buffer.byteLength(collected.rendered.text, 'utf8'),
      truncated: collected.rendered.truncated === true,
      omitted: collected.rendered.omitted === true
    }
  }

  /**
   * Describe the skills visible in this directory.
   * @param cwd - session working directory.
   * @param snapshot - layer snapshot.
   * @returns Panel rows.
   */
  async describeSkills(cwd, snapshot) {
    const service = this.ctx.get('skills')
    if (service === undefined || typeof service.list !== 'function') return []
    let agent
    try {
      const agents = this.ctx.get('agents')
      agent = agents?.list?.().at(-1)
    } catch {
      agent = undefined
    }
    const lookup = { cwd, ...(agent === undefined ? {} : { scope: agent }) }
    let list
    try {
      list = await service.list(lookup)
    } catch {
      return []
    }
    const disabledNames = snapshot.effective.skills.disable ?? []
    const rows = (list ?? []).map((skill) => {
      const level = typeof skill.path === 'string' ? this.layerOfPath(snapshot.layers, skill.path) : null
      return {
        name: skill.name,
        description: skill.description ?? null,
        source: skill.source ?? null,
        path: skill.path ?? null,
        layer: level?.id ?? null,
        layerDepth: level?.depth ?? null,
        modelInvocable: skill.invocation?.modelInvocable ?? null,
        userInvocable: skill.invocation?.userInvocable ?? null,
        disabled: disabledNames.includes(skill.name)
      }
    })
    /* A disabled skill is filtered out of the registry listing (that is the
       point), so the panel re-adds a bare row for it — otherwise it could never
       be turned back on. */
    const seen = new Set(rows.map((row) => row.name))
    for (const name of disabledNames) {
      if (seen.has(name)) continue
      rows.push({
        name,
        description: null,
        source: null,
        path: null,
        layer: null,
        layerDepth: null,
        modelInvocable: null,
        userInvocable: null,
        disabled: true
      })
    }
    return rows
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
 * Whether a value is a plain mapping (not an array or `null`).
 * @param value - candidate.
 * @returns True for non-array objects.
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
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
 * Write one already-parsed policy document.
 *
 * A `.json` policy keeps JSON syntax: the YAML writer would otherwise produce a
 * file its own parser rejects on the next read. Everything else is YAML.
 *
 * @param path - destination path.
 * @param document - complete document to serialize.
 */
async function writeDocumentFile(path, document) {
  let text
  if (/\.json$/i.test(path)) {
    text = `${JSON.stringify(document, null, 2)}\n`
  } else {
    const yaml = await loadYaml()
    text = yaml.stringify(document)
    if (!text.endsWith('\n')) text += '\n'
  }
  atomicWrite(path, text)
}

/**
 * Render an unknown thrown value as one line.
 * @param error - thrown value.
 * @returns Its message.
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
