/**
 * Lazy MCP loading: every deferred server's tools are registered but hidden, and
 * one search tool decides what the model gets to see.
 *
 * The mechanism is the harness's own conditional registration: `when` is resolved
 * once per model step for the same admission set that describes the tools and
 * admits the call, so a tool whose predicate turns true appears on the **next**
 * step with its full schema — and executes through the ordinary tool pipeline,
 * guards included.
 *
 * Both server origins end in the same place:
 *
 * - a **profile row** already has its tools registered globally; this mount
 *   denies them for the Agent (so the eager copies never leak) and grants scoped
 *   copies, which `tools.restrict()` leaves alone by design;
 * - a **project row** is not connected at all until it is asked for; its
 *   definitions are read from a hidden scope and granted the same way.
 *
 * The disclosure set is restored from the session log, so `--resume` can call a
 * tool that was unlocked in an earlier process.
 *
 * @module dsh-pms/mcp-progressive
 */
import * as McpClient from '@deepseek-ai/dsh-mcp-client'
import {
  catalogFromDefinitions,
  readCatalog,
  recordFromDefinitions,
  writeCatalog
} from './mcp-catalog.js'
import { createConnector, toClientConfig } from './mcp-connect.js'
import { createDisclosureStore, readDisclosedNames } from './mcp-disclosure.js'
import { createGrantLayer } from './mcp-grant.js'
import { buildIndex } from './mcp-index.js'
import { buildSearchDescription, createSearchTool } from './mcp-search.js'
import { effectiveWorkingDirectory } from './working-directory.js'

/**
 * Build the lazy mount for one Agent.
 * @param options - settings, Agent, server records, global rows, disclosure store
 *   and trace. Tests may inject `connector`, `mountEager`, `createScopeFn` and
 *   `connectPlugin`.
 * @returns A Cordis plugin object mounted into an Agent context, with a `ready`
 *   promise that settles after a restored session's project servers reconnected.
 */
export function createProgressiveMount(options) {
  const settings = options.settings ?? {}
  const agent = options.agent
  const projectServers = options.servers ?? []
  const globalServers = options.globals ?? []
  const dshHome = options.dshHome
  const disclosure = options.disclosure ?? createDisclosureStore()
  const trace = options.trace ?? (() => {})
  const plugin = {
    name: 'pms/mcp',
    inject: ['tools'],
    /** Resolves after the restored-session reconnect attempt finishes. */
    ready: Promise.resolve(),
    apply
  }
  return plugin

  /**
   * Mount the lazy path into one Agent context.
   * @param ctx - Agent context carrying the tool registry.
   */
  function apply(ctx) {
    const sessionId = agent.session.id
    const cwd = effectiveWorkingDirectory(ctx.get?.('workingDirectory'), agent.session)
    const lazyEnabled = settings.mcpLazyLoading?.enabled !== false
    const eagerNames = new Set(
      (settings.mcpLazyLoading?.eagerServers ?? []).filter((name) => typeof name === 'string' && name.length > 0)
    )
    const shouldEager = (server) =>
      !lazyEnabled || eagerNames.has(server.serverName) || server.config?.progressive === false
    const eagerProjects = projectServers.filter(shouldEager)
    const lazyProjects = projectServers.filter((server) => !shouldEager(server))
    const projectNames = new Set(projectServers.map((server) => server.serverName))
    /* A chain server wins the name: its scoped tools shadow the profile copy, and
       a lazy chain server also has its profile prefix denied below. */
    const globals = globalServers.filter((server) => !projectNames.has(server.serverName))
    const lazyGlobals = globals.filter((server) => !eagerNames.has(server.serverName))

    const mountEager = options.mountEager ?? ((server) => ctx.plugin(McpClient, toClientConfig(server.config, cwd)))
    for (const server of eagerProjects) {
      try {
        Promise.resolve(mountEager(server)).catch((error) => {
          ctx.logger?.warn?.(`dsh-pms: ${server.serverName} failed to start: ${messageOf(error)}`)
        })
      } catch (error) {
        ctx.logger?.warn?.(`dsh-pms: ${server.serverName} failed to start: ${messageOf(error)}`)
      }
    }
    if (!lazyEnabled || (lazyProjects.length === 0 && lazyGlobals.length === 0)) {
      trace(`eager mcp: ${eagerProjects.length} project server(s); profile rows stay visible`)
      return
    }

    const grants = createGrantLayer({
      tools: ctx.tools,
      isDisclosed: (name) => disclosure.of(sessionId).has(name),
      trace
    })
    const connector = options.connector ?? createConnector({
      ctx,
      cwd,
      trace,
      connectTimeoutMs: settings.mcp?.connectTimeoutMs,
      createScopeFn: options.createScopeFn,
      mountPlugin: options.connectPlugin
    })
    const projectByName = new Map(lazyProjects.map((server) => [server.serverName, server]))
    /** Global tool names already denied to this Agent. */
    const denied = new Set()
    const restrictionDisposers = []
    /** Guard against a `tools/change` cascade from our own registration. */
    let syncing = false
    let denying = false
    let disposed = false
    let searchDispose

    /**
     * Every definition one server currently owns.
     * @param serverName - stable server name.
     * @returns The definitions in the relevant tool view.
     */
    const definitionsOf = (serverName) => {
      const prefix = `mcp__${serverName}__`
      const entry = connector.connected(serverName)
      let definitions
      if (entry !== undefined) definitions = ctx.tools.definitions(entry.scopeKey)
      else if (projectByName.has(serverName)) definitions = []
      else definitions = ctx.tools.definitions()
      return definitions.filter((definition) => {
        const name = definition?.name
        return typeof name === 'string' && name.startsWith(prefix) && name !== `${prefix}call`
      })
    }

    /**
     * Read one server's catalog, live when it is connected.
     * @param serverName - stable server name.
     * @returns `{ toolNames, tools }`.
     */
    const catalogOf = (serverName) =>
      catalogFromDefinitions(serverName, definitionsOf(serverName), [`mcp__${serverName}__call`])

    /**
     * Persist a freshly connected server's catalog with descriptions.
     * @param server - resolved server record.
     * @param entry - its hidden scope entry.
     */
    const recordConnectedCatalog = (server, entry) => {
      if (typeof dshHome !== 'string' || dshHome.length === 0) return
      try {
        const catalog = catalogFromDefinitions(server.serverName, ctx.tools.definitions(entry.scopeKey), [
          `mcp__${server.serverName}__call`
        ])
        writeCatalog(dshHome, recordFromDefinitions(
          server.serverName,
          { kind: server.config?.transport ?? 'unknown' },
          catalog
        ))
        trace(`catalog ${server.serverName}: ${catalog.tools.length} live tool(s)`)
      } catch (error) {
        trace(`catalog ${server.serverName} could not be cached: ${messageOf(error)}`)
      }
    }

    /**
     * Assemble the index from live registries and cached catalogs.
     * @returns The lazy search index.
     */
    const buildLiveIndex = () => {
      const sources = []
      for (const server of lazyProjects) {
        const live = connector.connected(server.serverName) !== undefined
        const cached = live || typeof dshHome !== 'string' ? undefined : readCatalog(dshHome, server.serverName)
        const catalog = live ? catalogOf(server.serverName) : { tools: cached?.tools ?? [] }
        sources.push({
          serverName: server.serverName,
          kind: 'project',
          sourcePath: server.sourcePath ?? null,
          description: typeof server.config?.description === 'string' ? server.config.description : null,
          connected: live,
          tools: catalog.tools,
          error: cached?.ok === false ? `${cached.stage ?? 'probe'}: ${cached.message ?? ''}` : null
        })
      }
      for (const server of lazyGlobals) {
        sources.push({
          serverName: server.serverName,
          kind: 'global',
          sourcePath: server.sourcePath ?? null,
          connected: true,
          tools: catalogOf(server.serverName).tools
        })
      }
      return buildIndex(sources)
    }

    /**
     * Resolve one public tool name to its owning server.
     * @param publicName - `mcp__<server>__<tool>`.
     * @returns `{ server, kind }`, or `undefined`.
     */
    const serverOf = (publicName) => {
      for (const server of lazyProjects) {
        if (publicName.startsWith(`mcp__${server.serverName}__`)) return { server, kind: 'project' }
      }
      for (const server of lazyGlobals) {
        if (publicName.startsWith(`mcp__${server.serverName}__`)) return { server, kind: 'global' }
      }
      return undefined
    }

    /**
     * Connect one lazy project server, refreshing its cached catalog.
     * @param serverName - stable server name.
     * @returns True when a project server was found (already connected counts).
     */
    const connectServer = async (serverName) => {
      const server = projectByName.get(serverName)
      if (server === undefined) return false
      if (connector.connected(serverName) !== undefined) return true
      const entry = await connector.connect(server)
      recordConnectedCatalog(server, entry)
      return true
    }

    /**
     * Grant one deferred definition into this Agent's scope.
     * @param publicName - public tool name.
     * @returns True when the tool is callable from the next step on.
     */
    const grantByName = (publicName) => {
      if (grants.has(publicName)) return true
      const owner = serverOf(publicName)
      if (owner === undefined) return false
      const definition = definitionsOf(owner.server.serverName).find((entry) => entry.name === publicName)
      if (definition === undefined) return false
      return grants.grant(publicName, definition)
    }

    /**
     * Keep grants honest: grant what was disclosed and has appeared, drop what
     * a reconnect replaced or removed.
     */
    const syncGrants = () => {
      if (syncing) return
      syncing = true
      try {
        for (const name of disclosure.list(sessionId)) grantByName(name)
        for (const name of grants.names()) {
          const owner = serverOf(name)
          if (owner === undefined) {
            grants.revoke(name)
            continue
          }
          const current = definitionsOf(owner.server.serverName).find((entry) => entry.name === name)
          if (current === undefined) {
            grants.revoke(name)
            continue
          }
          if (grants.source(name) !== current) {
            grants.revoke(name)
            grantByName(name)
          }
        }
      } finally {
        syncing = false
      }
    }

    /**
     * Deny every inherited profile tool of a managed server, including tools
     * that appear after the restriction was installed.
     */
    const denyGlobalTools = () => {
      if (denying) return
      const names = []
      const prefixes = [...new Set([...projectNames, ...lazyGlobals.map((server) => server.serverName)])]
        .map((name) => `mcp__${name}__`)
      if (prefixes.length === 0) return
      for (const definition of ctx.tools.definitions()) {
        const name = definition?.name
        if (typeof name !== 'string' || denied.has(name)) continue
        if (prefixes.some((prefix) => name.startsWith(prefix))) names.push(name)
      }
      if (names.length === 0) return
      denying = true
      try {
        /* `restrict` validates against the current global names; add the names
           only after it accepts them so a failure can be retried next change. */
        const dispose = ctx.tools.restrict({ deny: names })
        restrictionDisposers.push(dispose)
        for (const name of names) denied.add(name)
        trace(`denied ${names.length} global MCP tool(s)`)
      } catch (error) {
        trace(`cannot deny global MCP tools: ${messageOf(error)}`)
      } finally {
        denying = false
      }
    }

    const hooks = {
      getIndex: buildLiveIndex,
      connect: connectServer,
      grant: grantByName,
      disclose: (names) => disclosure.add(sessionId, names),
      limit: 5
    }

    const onToolsChange = () => {
      if (disposed) return
      denyGlobalTools()
      syncGrants()
    }
    const offChange = typeof ctx.on === 'function' ? ctx.on('tools/change', onToolsChange) : undefined

    /* Restore disclosure first: a resumed session must be able to call what it
       unlocked before. Global clones can be granted synchronously; project rows
       need a connection, which stays off the activation path as a background
       promise. */
    const restored = typeof agent.session?.snapshotEvents === 'function'
      ? readDisclosedNames(agent.session.snapshotEvents())
      : []
    if (restored.length > 0) {
      disclosure.hydrate(sessionId, restored)
      trace(`restored ${restored.length} disclosed MCP tool(s) for session ${sessionId}`)
    }
    denyGlobalTools()
    syncGrants()

    const restoredProjects = new Set()
    for (const name of disclosure.list(sessionId)) {
      const owner = serverOf(name)
      if (owner?.kind === 'project') restoredProjects.add(owner.server.serverName)
    }
    plugin.ready = (async () => {
      for (const serverName of restoredProjects) {
        if (disposed) return
        try {
          await connectServer(serverName)
        } catch (error) {
          trace(`cannot restore ${serverName}: ${messageOf(error)}`)
        }
      }
      if (!disposed) syncGrants()
    })().catch((error) => {
      trace(`restore failed: ${messageOf(error)}`)
    })

    try {
      searchDispose = ctx.tools.register(createSearchTool({
        description: buildSearchDescription(buildLiveIndex()),
        hooks
      }))
    } catch (error) {
      trace(`cannot register mcp_search: ${messageOf(error)}`)
    }

    ctx.effect(() => () => {
      disposed = true
      try {
        searchDispose?.()
      } catch {
        /* already lifted */
      }
      searchDispose = undefined
      try {
        offChange?.()
      } catch {
        /* already detached */
      }
      for (const dispose of restrictionDisposers) {
        try {
          dispose()
        } catch {
          /* already lifted */
        }
      }
      restrictionDisposers.length = 0
      grants.dispose()
      connector.dispose()
    }, 'dsh-pms mcp lazy')
  }
}

/**
 * Render an unknown thrown value as one line.
 * @param error - thrown value.
 * @returns Its message.
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
