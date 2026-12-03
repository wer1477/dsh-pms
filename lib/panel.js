/**
 * The settings panel's host half.
 *
 * One Typert remote (`pmsPanel`) answers two questions: what does a directory
 * inherit right now, and can one server or skill be turned off. The snapshot is
 * assembled from the same layer engine the adapters use, so the panel cannot
 * disagree with what the agent receives.
 *
 * The browser half reaches this over the plain `/api/pmsPanel/<method>` RPC
 * channel, because `ctx.remote.*` only carries the remotes shipped inside
 * `dsh-api-remotes`; the gateway accepts any SRC-marked service.
 *
 * @module dsh-pms/panel
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import * as McpClient from '@deepseek-ai/dsh-mcp-client'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { nodeProbe } from './chain.js'
import { writeGlobalConfig } from './global-config.js'
import { collectInstructions } from './instructions.js'
import { applyPolicy, collectMcpServers } from './mcp.js'
import { toClientConfig } from './mcp-mount.js'
import { readCatalog, recordFromProbe, writeCatalog } from './mcp-catalog.js'
import { buildLayers } from './layers.js'
import { isSameOrChild, resolveDshHome } from './platform.js'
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
      env: process.env
    })
    const { servers, withheld } = applyPolicy(collected.entries, snapshot.layers, snapshot.effective.mcp.disable)
    const lazy = this.lazySettings()
    const liveCounts = this.liveToolCounts()
    const globals = this.globalServers(new Set([...servers, ...withheld].map((server) => server.serverName)))
    const mcp = [
      ...servers.map((server) => this.describeServer(server, 'project', { lazy, liveCounts })),
      ...withheld.map((server) => this.describeServer(server, 'project', { lazy, liveCounts })),
      ...globals.map((server) => this.describeServer(server, 'global', { lazy, liveCounts }))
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
   * Turn one MCP server or skill on or off in the nearest writable level.
   * @param kind - `'mcp'` or `'skills'`.
   * @param name - server or skill name.
   * @param disabled - whether it should be off.
   * @param cwdChoice - optional directory the panel is showing.
   * @returns `{ ok, path }` with the file that was written.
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
      const yaml = await loadYaml()
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, yaml.stringify(document), 'utf8')
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    return { ok: true, path }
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
   * @returns A reload error message, or `undefined`.
   */
  async notifyConfigChanged() {
    if (typeof this.onConfigChanged !== 'function') return undefined
    try {
      await this.onConfigChanged()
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
      parseDocument: this.parseDocument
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
   * @param context - `{ lazy, liveCounts }` shared by every row of one snapshot.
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
    const loadingMode = lazy.enabled && !lazy.eagerServers.includes(server.serverName) ? 'lazy' : 'eager'
    return {
      server: server.serverName,
      kind,
      layer: server.layer ?? null,
      layerDepth: server.layerDepth ?? null,
      sourcePath: server.sourcePath ?? null,
      transport,
      endpoint,
      description: typeof server.config?.description === 'string' ? server.config.description : null,
      disabled: server.disabled === true,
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
      env: process.env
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
        disabled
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
  ['setServerEager', { kind: 'method', name: 'setServerEager', static: false, private: false }]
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
 * Render an unknown thrown value as one line.
 * @param error - thrown value.
 * @returns Its message.
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
