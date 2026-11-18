/**
 * Mount the MCP servers one directory chain declares.
 *
 * Whole servers, one client each, mounted into the Agent scope: the shipped
 * client registers every tool it discovers, the executor describes them all, and
 * every call runs through `tools/pre-execute` and the guards. dsh-pms decides
 * only *which* servers a chain contributes — the layer merge and its
 * enable/disable policy — never what the model is allowed to see.
 *
 * The profile's own `mcp-client` rows are not touched: they connect when the
 * profile loads and keep their tools, which is the harness default.
 *
 * @module dsh-pms/mcp-mount
 */
import * as McpClient from '@deepseek-ai/dsh-mcp-client'
import { effectiveWorkingDirectory } from './working-directory.js'

/**
 * Build the per-Agent MCP mount.
 * @param options - Agent, resolved server records and trace sink.
 * @returns A Cordis plugin object mounted into an Agent context.
 */
export function createMcpMount(options) {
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
      trace(`mcp: ${servers.length} server(s) from the directory chain`)
    }
  }
}

/**
 * Strip dsh-pms's own fields and apply the transport defaults the client wants.
 * @param config - declared server configuration.
 * @param sessionCwd - session working directory used for stdio servers.
 * @returns A configuration the MCP client accepts.
 */
export function toClientConfig(config, sessionCwd) {
  const { description: _description, progressive: _progressive, ...rest } = config ?? {}
  const next = { ...rest }
  if (next.transport === 'stdio' && (next.cwd === undefined || next.cwd === '')) next.cwd = sessionCwd ?? ''
  return McpClient.Config(next)
}

/**
 * Render an unknown thrown value as one line.
 * @param error - thrown value.
 * @returns Its message.
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
