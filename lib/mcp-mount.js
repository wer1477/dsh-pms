/**
 * The MCP mount: one entry point, two modes.
 *
 * - **lazy** (`mcpLazyLoading.enabled: true`, the default): deferred project
 *   servers connect on first use, profile tools are denied and cloned behind a
 *   `when` gate, and one constant `mcp_search` advertises the inventory — see
 *   {@link createProgressiveMount}.
 * - **eager** (the master switch off): every project server is mounted whole
 *   into the Agent scope and every profile row keeps its tools visible. This is
 *   the pre-lazy behaviour and the rollback path.
 *
 * @module dsh-pms/mcp-mount
 */
import * as McpClient from '@deepseek-ai/dsh-mcp-client'
import { toClientConfig } from './mcp-connect.js'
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
 * @param options - Agent, project server records and trace sink.
 * @returns A Cordis plugin object.
 */
export function createEagerMount(options) {
  const { agent } = options
  const servers = options.servers ?? []
  const trace = options.trace ?? (() => {})
  return {
    name: 'pms/mcp',
    inject: ['tools'],
    apply(ctx) {
      const cwd = effectiveWorkingDirectory(ctx.get('workingDirectory'), agent.session)
      for (const server of servers) {
        const fiber = ctx.plugin(McpClient, toClientConfig(server.config, cwd))
        Promise.resolve(fiber).catch((error) => {
          ctx.logger.warn(`dsh-pms: ${server.serverName} failed to start: ${messageOf(error)}`)
        })
      }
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
