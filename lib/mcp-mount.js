/**
 * The MCP mount: one entry point, two modes.
 *
 * - **lazy** (`mcpLazyLoading.enabled: true`, the default): deferred project
 *   servers connect on first use, profile tools are denied and cloned behind a
 *   `when` gate, and one constant `mcp_search` advertises the inventory — see
 *   {@link createProgressiveMount}. Profile rows disabled by a policy are denied
 *   outright and stay out of the index.
 * - **eager** (the master switch off): every project server is mounted whole
 *   into the Agent scope and every profile row keeps its tools visible unless a
 *   policy `mcp.disable` removed it. This is the pre-lazy behaviour and the
 *   rollback path.
 *
 * @module dsh-pms/mcp-mount
 */
import * as McpClient from '@deepseek-ai/dsh-mcp-client'
import { collectSensitiveValues, redactSensitive } from './endpoint-summary.js'
import { toClientConfig } from './mcp-connect.js'
import { createGlobalDeny } from './mcp-deny.js'
import { createProgressiveMount } from './mcp-progressive.js'
import { effectiveWorkingDirectory } from './working-directory.js'

export { toClientConfig } from './mcp-connect.js'

/**
 * Build the per-Agent MCP mount.
 * @param options - settings, Agent, project server records, profile rows,
 *   disclosure store and trace sink.
 * @returns A Cordis plugin object mounted into an Agent context.
 */
export function createMcpMount(options) {
  if (options.settings?.mcpLazyLoading?.enabled === false) return createEagerMount(options)
  return createProgressiveMount(options)
}

/**
 * Mount every project server whole, the way the harness did before lazy loading.
 * Disabled profile rows are still removed from this Agent's view: a policy
 * `mcp.disable` applies to every server origin, not only to the chain.
 * @param options - Agent, project server records, disabled profile names and
 *   trace sink.
 * @returns A Cordis plugin object.
 */
export function createEagerMount(options) {
  const { agent } = options
  const servers = options.servers ?? []
  const disabled = options.disabled ?? []
  const trace = options.trace ?? (() => {})
  const reportShadowed = options.reportShadowed
  return {
    name: 'pms/mcp',
    inject: ['tools'],
    apply(ctx) {
      const cwd = effectiveWorkingDirectory(ctx.get('workingDirectory'), agent.session)
      const sessionId = agent.session?.id
      const started = []
      reportShadowed?.(sessionId, disabled)
      ctx.effect(() => () => {
        reportShadowed?.(sessionId, [])
        return undefined
      }, 'dsh-pms mcp shadow')
      if (disabled.length > 0) {
        const deny = createGlobalDeny({ tools: ctx.tools, servers: disabled, trace })
        deny.apply()
        const offChange = typeof ctx.on === 'function' ? ctx.on('tools/change', () => deny.apply()) : undefined
        ctx.effect(() => () => {
          try {
            offChange?.()
          } catch {
            /* already detached */
          }
          deny.dispose()
        }, 'dsh-pms mcp disabled')
      }
      for (const server of servers) {
        try {
          const fiber = ctx.plugin(McpClient, toClientConfig(server.config, cwd))
          started.push({ serverName: server.serverName, fiber })
          options.onServerFiber?.(server.serverName, fiber)
          Promise.resolve(fiber).catch((error) => {
            const detail = redactSensitive(messageOf(error), collectSensitiveValues(server.config))
            ctx.logger?.warn?.(`dsh-pms: ${server.serverName} failed to start: ${detail}`)
          })
        } catch (error) {
          const detail = redactSensitive(messageOf(error), collectSensitiveValues(server.config))
          ctx.logger?.warn?.(`dsh-pms: ${server.serverName} failed to start: ${detail}`)
        }
      }
      ctx.effect(() => () => {
        while (started.length > 0) {
          const entry = started.pop()
          options.onServerUnmount?.(entry.serverName, entry.fiber)
        }
        return undefined
      }, 'dsh-pms mcp telemetry')
      trace(`eager mcp: ${servers.length} project server(s); profile rows stay visible`)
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
