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
 * Both server origins end in the same place, decided by the shared
 * `resolveMcpSources` model:
 *
 * - a **profile row** already has its tools registered globally; this mount
 *   denies them for the Agent (so the eager copies never leak) and grants scoped
 *   copies, which `tools.restrict()` leaves alone by design. A profile row named
 *   by a policy `mcp.disable`, shadowed by a project server, or deferred is
 *   denied unconditionally and only the deferred ones are indexed and cloned;
 * - a **project row** is not connected at all until it is asked for; its
 *   definitions are read from a hidden scope and granted the same way.
 *
 * Ownership is resolved by `mcp-sources` (longest known server namespace, with
 * an official-metadata injection point), never by a bare prefix, so the legal
 * namespaces `foo` and `foo__bar` cannot hide each other's tools.
 *
 * The disclosure set is restored from identity-bound v2 session records, so
 * `--resume` can call a tool that was unlocked from the same source in an
 * earlier process. A source-less v1 name stays readable but never authorizes a
 * connection or a grant.
 *
 * @module dsh-pms/mcp-progressive
 */
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { collectSensitiveValues, redactSensitive } from './endpoint-summary.js'
import {
  catalogFromDefinitions,
  readCatalog,
  recordFromDefinitions,
  recordFromProbe,
  writeCatalog
} from './mcp-catalog.js'
import { createConnector } from './mcp-connect.js'
import { createDisclosureStore, readDisclosureRecords } from './mcp-disclosure.js'
import { serverIdentityOf } from './mcp-identity.js'
import { createGlobalDeny } from './mcp-deny.js'
import { createGrantLayer } from './mcp-grant.js'
import { buildIndex } from './mcp-index.js'
import { buildSearchDescription, createSearchTool } from './mcp-search.js'
import { resolveMcpSources, toolPrefixOf } from './mcp-sources.js'
import { startServerPlugins } from './mcp-start.js'
import { effectiveWorkingDirectory } from './working-directory.js'

/**
 * Build the lazy mount for one Agent.
 * @param options - settings, Agent, server records, global rows, disclosure store
 *   and trace. Tests may inject `connector`, `mountEager`, `createScopeFn`,
 *   `connectPlugin`, `resolution`, `onDiagnostic` and `onServerReady`.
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
    const resolved = options.resolution ?? resolveMcpSources({
      projects: projectServers,
      profiles: globalServers,
      disabled: options.disabled ?? [],
      lazy: settings.mcpLazyLoading,
      metadataOf: options.metadataOf
    })
    const lazyEnabled = resolved.lazy.enabled
    const lazyProjects = resolved.mounts.lazyProjects
    const lazyGlobals = resolved.mounts.lazyProfiles
    const denyNames = resolved.denyNames
    const owner = resolved.owner
    const parentScope = scopeOf(ctx)
    const reportShadowed = options.reportShadowed
    /** Whether the mount is going away; a late event must not grant/diagnose. */
    let disposed = false

    /* Resolution diagnostics (invalid names, duplicate declarations) belong to
       the panel as much as the startup failures below. */
    let resolutionSecrets = []
    try {
      resolutionSecrets = collectSensitiveValues(projectServers.map((server) => server.config))
    } catch {
      resolutionSecrets = []
    }
    for (const warning of resolved.warnings) {
      try {
        options.onDiagnostic?.({
          stage: 'resolve',
          level: 'warn',
          message: redactSensitive(warning, resolutionSecrets)
        })
      } catch (error) {
        trace(`cannot record MCP resolution diagnostic: ${messageOf(error)}`)
      }
    }

    try {
      reportShadowed?.(sessionId, resolved.shadowed)
    } catch (error) {
      trace(`cannot report MCP shadow state: ${messageOf(error)}`)
    }
    const deny = createGlobalDeny({
      tools: ctx.tools,
      servers: denyNames,
      ownerOf: owner.ownerOf,
      trace
    })
    let offDeny
    if (denyNames.length > 0) {
      deny.apply()
      offDeny = typeof ctx.on === 'function' ? ctx.on('tools/change', () => deny.apply()) : undefined
    }

    const started = startServerPlugins({
      ctx,
      cwd,
      trace,
      servers: resolved.mounts.eagerProjects,
      mount: typeof options.mountEager === 'function'
        ? (server) => options.mountEager(server)
        : undefined,
      onServerFiber: options.onServerFiber,
      onServerReady: (serverName) => {
        if (!disposed) options.onServerReady?.(serverName)
      },
      onDiagnostic: (record) => {
        if (!disposed) options.onDiagnostic?.(record)
      }
    })

    /** Everything the effect disposer must release, filled in as we go. */
    const lifetime = {
      searchDispose: undefined,
      offSync: undefined,
      grants: undefined,
      connector: undefined
    }
    ctx.effect(() => () => {
      disposed = true
      try {
        lifetime.searchDispose?.()
      } catch {
        /* already lifted */
      }
      lifetime.searchDispose = undefined
      try {
        lifetime.offSync?.()
      } catch {
        /* already detached */
      }
      try {
        offDeny?.()
      } catch {
        /* already detached */
      }
      deny.dispose()
      try {
        lifetime.grants?.dispose()
      } catch (error) {
        trace(`cannot release MCP grants: ${messageOf(error)}`)
      }
      const closing = lifetime.connector?.dispose()
      try {
        reportShadowed?.(sessionId, [])
      } catch (error) {
        trace(`cannot clear MCP shadow state: ${messageOf(error)}`)
      }
      while (started.length > 0) {
        const entry = started.pop()
        try {
          options.onServerUnmount?.(entry.serverName, entry.fiber)
        } catch (error) {
          trace(`cannot retract ${entry.serverName} telemetry: ${messageOf(error)}`)
        }
      }
      return closing
    }, 'dsh-pms mcp lazy')

    if (!lazyEnabled || (lazyProjects.length === 0 && lazyGlobals.length === 0)) {
      trace(`eager mcp: ${resolved.mounts.eagerProjects.length} project server(s); profile namespaces shadowed: ${denyNames.length}`)
      return
    }

    const grants = createGrantLayer({
      tools: ctx.tools,
      isDisclosed: (name) => disclosure.of(sessionId).has(name),
      trace
    })
    lifetime.grants = grants
    /** Guard against a `tools/change` cascade from our own grant registration. */
    let syncing = false
    /** >0 while `mcp_search` is granting a whole result batch. */
    let grantBatchDepth = 0
    const lazyProjectByName = new Map(lazyProjects.map((server) => [server.serverName, server]))
    const lazyGlobalByName = new Map(lazyGlobals.map((server) => [server.serverName, server]))

    /**
     * The stable identity of one known lazy server.
     * @param serverName - stable server name.
     * @returns The identity digest, or `undefined` when the name is unknown.
     */
    const currentIdentityOf = (serverName) => {
      const project = lazyProjectByName.get(serverName)
      if (project !== undefined) return serverIdentityOf(project, 'project').identity
      const global = lazyGlobalByName.get(serverName)
      if (global !== undefined) return serverIdentityOf(global, 'global').identity
      return undefined
    }

    /**
     * The stable identity of one definition's owning scope.
     * @param server - resolved server record.
     * @param kind - `'project'` or `'global'`.
     * @returns `serverIdentityOf` result.
     */
    const identityOfServer = (server, kind) => serverIdentityOf(server, kind)
    const connector = options.connector ?? createConnector({
      ctx,
      cwd,
      trace,
      connectTimeoutMs: settings.mcp?.connectTimeoutMs,
      createScopeFn: options.createScopeFn,
      mountPlugin: options.connectPlugin,
      onFiber: (serverName, fiber) => options.onServerFiber?.(serverName, fiber),
      onFiberGone: (serverName, fiber) => options.onServerUnmount?.(serverName, fiber)
    })
    lifetime.connector = connector

    /**
     * Definitions registered **in** one hidden scope, excluding everything the
     * scope merely inherits from the global view or the Agent scope.
     *
     * `tools.definitions(scopeKey)` returns the merged view. A project hidden
     * scope must not attribute a same-named profile row's global tool (or an
     * Agent-scoped grant) to the project: those definitions keep the identity
     * of the parent view, while a project's own registration shadows any
     * same-named inherited definition with a fresh object.
     *
     * @param scopeKey - hidden scope to inspect.
     * @returns Definitions owned by that scope.
     */
    const ownDefinitions = (scopeKey) => {
      let visible
      try {
        visible = ctx.tools.definitions(scopeKey)
      } catch {
        return []
      }
      if (!Array.isArray(visible) || visible.length === 0) return []
      let inherited
      try {
        inherited = new Set(ctx.tools.definitions(parentScope))
      } catch {
        inherited = new Set()
      }
      return visible.filter((definition) => !inherited.has(definition))
    }

    /**
     * Every definition one server currently owns.
     *
     * A connected project's hidden scope is single-server, so its namespace
     * prefix is exact there. A profile row shares the global view with every
     * other row, so ownership must come from the resolver; a lazy project that
     * is not connected yet owns no visible definition.
     *
     * @param serverName - stable server name.
     * @returns The definitions in the relevant tool view.
     */
    const definitionsOf = (serverName) => {
      const prefix = toolPrefixOf(serverName)
      const callName = `${prefix}call`
      const connected = connector.connected(serverName)
      if (connected !== undefined) {
        return ownDefinitions(connected.scopeKey).filter((definition) => {
          const name = definition?.name
          return typeof name === 'string' && name.startsWith(prefix) && name !== callName
        })
      }
      if (!lazyGlobalByName.has(serverName)) return []
      return ctx.tools.definitions().filter((definition) => {
        const name = definition?.name
        if (typeof name !== 'string' || name === callName) return false
        return owner.ownerOf(definition)?.serverName === serverName
      })
    }

    /**
     * Read one server's catalog, live when it is connected.
     * @param serverName - stable server name.
     * @returns `{ toolNames, tools }`.
     */
    const catalogOf = (serverName) => catalogFromDefinitions(serverName, definitionsOf(serverName), [
      `${toolPrefixOf(serverName)}call`
    ])

    /**
     * Persist a freshly connected server's catalog with descriptions.
     * @param server - resolved server record.
     * @param entry - its hidden scope entry.
     */
    const recordConnectedCatalog = (server, entry) => {
      if (disposed || typeof dshHome !== 'string' || dshHome.length === 0) return
      try {
        if (disposed) return
        const prefix = toolPrefixOf(server.serverName)
        const catalog = catalogFromDefinitions(server.serverName, ownDefinitions(entry.scopeKey), [
          `${prefix}call`
        ])
        writeCatalog(dshHome, recordFromDefinitions(
          identityOfServer(server, 'project'),
          { kind: server.config?.transport ?? 'unknown' },
          catalog
        ))
        trace(`catalog ${server.serverName}: ${catalog.tools.length} live tool(s)`)
      } catch (error) {
        trace(`catalog ${server.serverName} could not be cached: ${messageOf(error)}`)
      }
    }

    /**
     * Record a failed connection without discarding the last successful tools.
     * @param server - resolved project server.
     * @param detail - already-redacted failure text.
     */
    const recordFailedCatalog = (server, detail) => {
      if (disposed || typeof dshHome !== 'string' || dshHome.length === 0) return
      try {
        const identity = identityOfServer(server, 'project')
        const previous = readCatalog(dshHome, identity)
        writeCatalog(dshHome, recordFromProbe(
          identity,
          { kind: server.config?.transport ?? 'unknown' },
          { ok: false, stage: 'connect', message: detail },
          previous
        ))
      } catch (error) {
        trace(`catalog ${server.serverName} failure could not be cached: ${messageOf(error)}`)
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
        const identity = identityOfServer(server, 'project')
        const cached = live || typeof dshHome !== 'string' ? undefined : readCatalog(dshHome, identity)
        const catalog = live ? catalogOf(server.serverName) : { tools: cached?.tools ?? [] }
        const cachedError = cached?.probeStatus === 'failed'
          ? `${cached.lastProbeStage ?? cached.stage ?? 'probe'}: ${cached.lastProbeError ?? cached.message ?? ''}`
          : null
        sources.push({
          serverName: server.serverName,
          kind: 'project',
          sourcePath: server.sourcePath ?? null,
          serverIdentity: identity.identity,
          description: typeof server.config?.description === 'string' ? server.config.description : null,
          connected: live,
          stale: cached?.stale === true,
          probeStatus: cached?.probeStatus ?? null,
          tools: catalog.tools,
          error: cachedError === null
            ? null
            : redactSensitive(cachedError, sensitiveValuesOf(server.config))
        })
      }
      for (const server of lazyGlobals) {
        const identity = identityOfServer(server, 'global')
        sources.push({
          serverName: server.serverName,
          kind: 'global',
          sourcePath: server.sourcePath ?? null,
          serverIdentity: identity.identity,
          connected: true,
          tools: catalogOf(server.serverName).tools
        })
      }
      return buildIndex(sources)
    }

    /**
     * Find the scope that really holds one public tool name.
     *
     * The longest namespace is tried first, but the definition decides: a raw
     * tool name can itself contain `__`, so the shorter namespace may be the
     * true owner.
     *
     * @param publicName - `mcp__<server>__<tool>`.
     * @returns `{ serverName, definition, kind }`, or `undefined`.
     */
    const definitionOwner = (publicName) => {
      for (const candidate of owner.candidatesOf(publicName)) {
        const definition = definitionsOf(candidate.serverName)
          .find((entry) => entry?.name === publicName)
        if (definition !== undefined) {
          return { serverName: candidate.serverName, definition, kind: candidate.kind }
        }
      }
      return undefined
    }

    /**
     * Every known lazy server whose namespace could own one public tool name,
     * longest namespace first.
     * @param publicName - `mcp__<server>__<tool>`.
     * @returns `{ server, kind }` candidates.
     */
    const candidateServersOfTool = (publicName) => {
      const result = []
      for (const candidate of owner.candidatesOf(publicName)) {
        const project = lazyProjectByName.get(candidate.serverName)
        if (project !== undefined) {
          result.push({ server: project, kind: 'project' })
          continue
        }
        const global = lazyGlobalByName.get(candidate.serverName)
        if (global !== undefined) result.push({ server: global, kind: 'global' })
      }
      return result
    }

    /**
     * Classify one public tool name for session restoration.
     * @param publicName - `mcp__<server>__<tool>`.
     * @returns `{ server, kind }`, or `undefined`.
     */
    const serverOf = (publicName) => candidateServersOfTool(publicName)[0]

    /**
     * Connect one lazy project server, refreshing its cached catalog.
     * @param serverName - stable server name.
     * @returns True when a project server was found (already connected counts).
     */
    const connectServer = async (serverName) => {
      if (disposed) return false
      const server = lazyProjectByName.get(serverName)
      if (server === undefined) return false
      if (connector.connected(serverName) !== undefined) return true
      try {
        const entry = await connector.connect(server)
        /* The Agent can exit while the transport is starting. The connector
           aborts its pending scope, but a rejection that lands after disposal
           must not write a catalog, grant a tool, or diagnose the dead mount. */
        if (disposed) return false
        recordConnectedCatalog(server, entry)
        if (!disposed) {
          try {
            options.onServerReady?.(serverName)
          } catch (error) {
            trace(`cannot report ${serverName} ready: ${messageOf(error)}`)
          }
        }
        return true
      } catch (error) {
        if (disposed) return false
        const detail = redactSensitive(messageOf(error), sensitiveValuesOf(server.config))
        trace(`cannot connect ${serverName}: ${detail}`)
        recordFailedCatalog(server, detail)
        try {
          options.onDiagnostic?.({
            serverName,
            sourcePath: server.sourcePath,
            stage: 'connect',
            level: 'error',
            message: detail
          })
        } catch (failure) {
          trace(`cannot record ${serverName} connection diagnostic: ${messageOf(failure)}`)
        }
        throw new Error(detail)
      }
    }

    /**
     * The known server name that owns one free-standing public tool name.
     * @param publicName - public tool name.
     * @returns Server name, or `undefined`.
     */
    const serverNameOfTool = (publicName) => {
      const definition = definitionOwner(publicName)
      if (definition !== undefined) return definition.serverName
      return serverOf(publicName)?.server.serverName
    }

    /**
     * Grant one deferred definition into this Agent's scope.
     *
     * A recorded disclosure whose source identity no longer matches the current
     * server is never granted.
     * @param publicName - public tool name.
     * @returns True when the tool is callable from the next step on.
     */
    const grantByName = (publicName) => {
      if (grants.has(publicName)) return true
      const found = definitionOwner(publicName)
      if (found === undefined) return false
      const declared = disclosure.entryOf(sessionId, publicName)
      if (declared !== undefined) {
        const current = currentIdentityOf(found.serverName)
        if (declared.serverName !== found.serverName
          || current === undefined
          || declared.serverIdentity !== current) return false
      }
      return grants.grant(publicName, found.definition)
    }

    /**
     * Grant a definition the model has just explicitly searched for.
     *
     * This is the one path allowed to replace a disclosure: the user asked for
     * this tool now, so a stale identity record is dropped and the new source is
     * disclosed afterwards by the search hook.
     * @param publicName - public tool name.
     * @returns True when the tool is callable after the disclosure.
     */
    const grantForSearch = (publicName) => {
      if (disposed) return false
      const found = definitionOwner(publicName)
      if (found === undefined) return false
      const declared = disclosure.entryOf(sessionId, publicName)
      if (declared !== undefined) {
        const current = currentIdentityOf(found.serverName)
        if (current === undefined) return false
        if (declared.serverName !== found.serverName || declared.serverIdentity !== current) {
          grants.revoke(publicName)
          disclosure.forgetTool(sessionId, publicName)
        }
      }
      if (grants.has(publicName) && grants.source(publicName) !== found.definition) {
        grants.revoke(publicName)
      }
      return grants.grant(publicName, found.definition)
    }

    /**
     * Keep grants honest: grant only sources whose identity matches the
     * disclosure, and drop records/grants that a directory switch, a config
     * replacement or a reconnect has invalidated.
     */
    const syncGrants = () => {
      if (syncing) return
      syncing = true
      try {
        for (const name of disclosure.list(sessionId)) {
          const declared = disclosure.entryOf(sessionId, name)
          const candidates = candidateServersOfTool(name)
          if (declared === undefined) {
            grants.revoke(name)
            continue
          }
          const sameName = candidates.find((candidate) =>
            candidate.server.serverName === declared.serverName)
          if (sameName !== undefined) {
            if (currentIdentityOf(sameName.server.serverName) !== declared.serverIdentity) {
              grants.revoke(name)
              disclosure.forgetTool(sessionId, name)
              trace(`revoked ${name}: its disclosed server identity no longer matches`)
              continue
            }
            grantByName(name)
            continue
          }
          const knownLazy = lazyProjectByName.has(declared.serverName)
            || lazyGlobalByName.has(declared.serverName)
          if (knownLazy) {
            /* The recorded server is still part of the lazy mount but the tool
               name does not resolve to it; the record cannot be trusted. */
            grants.revoke(name)
            disclosure.forgetTool(sessionId, name)
            trace(`revoked ${name}: its disclosed server name does not own the tool`)
            continue
          }
          /* The source is absent or eager in this mount. Keep the record for a
             later directory/mode, but never grant it from here. */
          grants.revoke(name)
        }
        for (const name of grants.names()) {
          const current = definitionOwner(name)
          if (current === undefined) {
            grants.revoke(name)
            continue
          }
          const declared = disclosure.entryOf(sessionId, name)
          if (declared === undefined) {
            grants.revoke(name)
            continue
          }
          const currentIdentity = currentIdentityOf(current.serverName)
          if (declared.serverName !== current.serverName
            || currentIdentity === undefined
            || declared.serverIdentity !== currentIdentity) {
            grants.revoke(name)
            disclosure.forgetTool(sessionId, name)
            continue
          }
          if (grants.source(name) !== current.definition) {
            grants.revoke(name)
            grantByName(name)
          }
        }
      } finally {
        syncing = false
      }
    }

    const hooks = {
      /* An in-flight search can outlive the mount; it must not grant a tool
         into a disposed Agent scope or write a disclosure record. */
      getIndex: () => (disposed ? { servers: [], tools: [] } : buildLiveIndex()),
      connect: connectServer,
      grant: (name) => (disposed ? false : grantForSearch(name)),
      beginGrantBatch: () => {
        grantBatchDepth += 1
      },
      endGrantBatch: () => {
        if (grantBatchDepth === 0) return
        grantBatchDepth -= 1
        if (grantBatchDepth > 0 || disposed) return
        try {
          syncGrants()
        } catch (error) {
          trace(`cannot reconcile MCP grants after a search batch: ${messageOf(error)}`)
        }
      },
      disclose: (names) => {
        if (disposed) return []
        const records = []
        for (const name of names ?? []) {
          const serverName = serverNameOfTool(name)
          if (serverName === undefined) continue
          const serverIdentity = currentIdentityOf(serverName)
          if (serverIdentity === undefined) continue
          records.push({ toolName: name, serverName, serverIdentity })
        }
        return disclosure.add(sessionId, records)
      },
      limit: 5
    }

    const onToolsChange = () => {
      if (disposed || grantBatchDepth > 0) return
      syncGrants()
    }
    lifetime.offSync = typeof ctx.on === 'function' ? ctx.on('tools/change', onToolsChange) : undefined

    /* Restore disclosure first: a resumed session must be able to call what it
       unlocked before. Only v2 records carry a source identity; v1 names remain
       readable in the session log but are never connected or granted. Global
       clones can be granted synchronously; project rows need a connection,
       which stays off the activation path as a background promise. */
    const restored = typeof agent.session?.snapshotEvents === 'function'
      ? readDisclosureRecords(agent.session.snapshotEvents())
      : { tools: [], legacyNames: [], invalid: 0 }
    if (restored.legacyNames.length > 0) {
      trace(`ignored ${restored.legacyNames.length} legacy disclosed MCP tool(s) without a source identity for session ${sessionId}`)
    }
    if (restored.tools.length > 0) {
      disclosure.hydrate(sessionId, restored.tools)
      trace(`restored ${restored.tools.length} disclosed MCP tool(s) for session ${sessionId}`)
    }
    deny.apply()
    syncGrants()

    const restoredProjects = new Set()
    for (const entry of disclosure.entries(sessionId)) {
      for (const candidate of candidateServersOfTool(entry.toolName)) {
        if (candidate.kind !== 'project') continue
        if (candidate.server.serverName !== entry.serverName) continue
        if (currentIdentityOf(candidate.server.serverName) !== entry.serverIdentity) continue
        restoredProjects.add(candidate.server.serverName)
      }
    }
    const restoreSecrets = collectSensitiveValues(projectServers.map((server) => server.config))
    plugin.ready = (async () => {
      for (const serverName of restoredProjects) {
        if (disposed) return
        try {
          await connectServer(serverName)
        } catch (error) {
          const detail = redactSensitive(messageOf(error), restoreSecrets)
          trace(`cannot restore ${serverName}: ${detail}`)
        }
      }
      if (!disposed) syncGrants()
    })().catch((error) => {
      trace(`restore failed: ${redactSensitive(messageOf(error), restoreSecrets)}`)
    })

    try {
      lifetime.searchDispose = ctx.tools.register(createSearchTool({
        description: buildSearchDescription(buildLiveIndex()),
        hooks
      }))
    } catch (error) {
      trace(`cannot register mcp_search: ${messageOf(error)}`)
    }

  }
}

/**
 * Collect secret values for redaction without ever throwing.
 * @param config - declared server configuration.
 * @returns Sensitive values.
 */
function sensitiveValuesOf(config) {
  try {
    return collectSensitiveValues(config)
  } catch {
    return []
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
