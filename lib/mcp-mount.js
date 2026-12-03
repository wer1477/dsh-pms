/**
 * The MCP mount: one entry point, two modes, one ownership model.
 *
 * - **lazy** (`mcpLazyLoading.enabled: true`, the default): deferred project
 *   servers connect on first use, deferred profile tools are denied and cloned
 *   behind a `when` gate, and one constant `mcp_search` advertises the inventory
 *   — see {@link createProgressiveMount}.
 * - **eager** (the master switch off): every project server is mounted whole
 *   into the Agent scope and every profile row keeps its tools visible unless a
 *   policy `mcp.disable` removed it. This is the pre-lazy behaviour and the
 *   rollback path.
 *
 * Both modes resolve their sources through `mcp-sources` and install the same
 * deny list: every project namespace is hidden from the global profile view,
 * even when the project copy is eager, because the profile row may register
 * tools the project does not have. Otherwise "who owns `mcp__foo__x`" would
 * depend on the loading mode.
 *
 * A single server is fully isolated: its configuration validation, `ctx.plugin`
 * call and asynchronous startup each fail inside the same per-server boundary,
 * produce a redacted diagnostic, and let every later server mount.
 *
 * @module dsh-pms/mcp-mount
 */
import { collectSensitiveValues, redactSensitive } from './endpoint-summary.js'
import { createGlobalDeny } from './mcp-deny.js'
import { createProgressiveMount } from './mcp-progressive.js'
import { resolveMcpSources } from './mcp-sources.js'
import { startServerPlugins } from './mcp-start.js'
import { effectiveWorkingDirectory } from './working-directory.js'

export { toClientConfig } from './mcp-connect.js'
export { startServerPlugins } from './mcp-start.js'

/**
 * Build the per-Agent MCP mount.
 * @param options - settings, Agent, project server records, profile rows,
 *   disclosure store, resolution and trace sink.
 * @returns A Cordis plugin object mounted into an Agent context.
 */
export function createMcpMount(options) {
  if (options.settings?.mcpLazyLoading?.enabled === false) return createEagerMount(options)
  return createProgressiveMount(options)
}

/**
 * Mount every project server whole, the way the harness did before lazy loading.
 *
 * The deny list is still built from the unified resolution: a policy
 * `mcp.disable` applies to every server origin, and a project server that wins a
 * name over a profile row must not leave the profile's extra tools visible.
 *
 * @param options - Agent, project server records, profile rows, disabled names,
 *   an optional precomputed resolution, and trace/diagnostic sinks.
 * @returns A Cordis plugin object.
 */
export function createEagerMount(options) {
  const { agent } = options
  const trace = options.trace ?? (() => {})
  return {
    name: 'pms/mcp',
    inject: ['tools'],
    apply(ctx) {
      const cwd = effectiveWorkingDirectory(ctx.get?.('workingDirectory'), agent.session)
      const sessionId = agent.session?.id
      const resolved = options.resolution ?? resolveMcpSources({
        projects: options.servers ?? [],
        profiles: options.globals ?? [],
        disabled: options.disabled ?? [],
        lazy: { enabled: false, eagerServers: [] },
        metadataOf: options.metadataOf
      })
      /* The master switch is off, so every server that is not policy-disabled
         stays resident regardless of a per-row `progressive` flag. */
      const servers = resolved.projects.filter((server) => server.mounted)
      let resolutionSecrets = []
      try {
        resolutionSecrets = collectSensitiveValues(resolved.projects.map((server) => server.config))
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
      const reportShadowed = options.reportShadowed
      try {
        reportShadowed?.(sessionId, resolved.shadowed)
      } catch (error) {
        trace(`cannot report MCP shadow state: ${messageOf(error)}`)
      }
      let deny
      let offChange
      if (resolved.denyNames.length > 0) {
        deny = createGlobalDeny({
          tools: ctx.tools,
          servers: resolved.denyNames,
          ownerOf: resolved.owner.ownerOf,
          trace
        })
        deny.apply()
        offChange = typeof ctx.on === 'function'
          ? ctx.on('tools/change', () => deny.apply())
          : undefined
      }
      /** True once the mount is going away; a late startup must not diagnose. */
      let disposing = false
      const started = startServerPlugins({
        ctx,
        cwd,
        servers,
        trace,
        onServerFiber: options.onServerFiber,
        onServerReady: (serverName) => {
          if (!disposing) options.onServerReady?.(serverName)
        },
        onDiagnostic: (record) => {
          if (!disposing) options.onDiagnostic?.(record)
        }
      })
      ctx.effect(() => () => {
        disposing = true
        try {
          reportShadowed?.(sessionId, [])
        } catch (error) {
          trace(`cannot clear MCP shadow state: ${messageOf(error)}`)
        }
        try {
          offChange?.()
        } catch {
          /* already detached */
        }
        deny?.dispose()
        while (started.length > 0) {
          const entry = started.pop()
          try {
            options.onServerUnmount?.(entry.serverName, entry.fiber)
          } catch (error) {
            trace(`cannot retract ${entry.serverName} telemetry: ${messageOf(error)}`)
          }
        }
        return undefined
      }, 'dsh-pms mcp eager')
      trace(`eager mcp: ${servers.length} project server(s); profile namespaces shadowed: ${resolved.denyNames.length}`)
    }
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
