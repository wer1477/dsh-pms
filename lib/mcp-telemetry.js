/**
 * Runtime telemetry shared by the per-Agent MCP mounts and the panel.
 *
 * The mount owns the actual MCP fiber: an eager project server is a direct
 * `ctx.plugin(McpClient, …)` fiber, while a deferred project server lives in a
 * hidden child scope. Both expose the official MCP client's connection status
 * handle, so the panel reads the same state the supervisor publishes rather
 * than inferring connectivity from tool counts.
 *
 * The mount also reports which server namespaces it currently hides from the
 * Agent. The panel uses that for profile rows: a profile row is only "released"
 * once no live mount still denies its tools.
 *
 * @module dsh-pms/mcp-telemetry
 */
import * as McpClient from '@deepseek-ai/dsh-mcp-client'

/**
 * Create one process-wide telemetry collector.
 * @returns `{ track, untrack, connectionOf, setShadowed, isShadowed }`.
 */
export function createMcpTelemetry() {
  /** Latest MCP fiber per server name. */
  const fibers = new Map()
  /** session id → the server names that mount currently hides. */
  const shadowedBySession = new Map()

  return {
    /**
     * Record the fiber that owns one server's connection.
     * @param serverName - stable server name.
     * @param fiber - Cordis fiber or plugin handle, when known.
     */
    track(serverName, fiber) {
      if (typeof serverName !== 'string' || serverName.length === 0) return
      if (fiber === undefined || fiber === null) return
      fibers.set(serverName, fiber)
    },

    /**
     * Forget the fiber that owned one server, if it is still the latest one.
     * @param serverName - stable server name.
     * @param fiber - the fiber being unmounted.
     */
    untrack(serverName, fiber) {
      if (typeof serverName !== 'string' || serverName.length === 0) return
      if (fibers.get(serverName) === fiber) fibers.delete(serverName)
    },

    /**
     * Read the official connection status for one server.
     * @param serverName - stable server name.
     * @returns The current status object, or `null`.
     */
    connectionOf(serverName) {
      const fiber = fibers.get(serverName)
      if (fiber === undefined) return null
      try {
        const handle = typeof McpClient.connectionStatusOf === 'function'
          ? McpClient.connectionStatusOf(fiber)
          : undefined
        return handle?.current?.() ?? null
      } catch {
        return null
      }
    },

    /**
     * Replace the set of names one Agent mount currently denies.
     * @param sessionId - owning session.
     * @param names - server names hidden from the Agent.
     */
    setShadowed(sessionId, names) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return
      const values = Array.isArray(names)
        ? names.filter((name) => typeof name === 'string' && name.length > 0)
        : []
      if (values.length === 0) shadowedBySession.delete(sessionId)
      else shadowedBySession.set(sessionId, new Set(values))
    },

    /**
     * Whether any live mount still hides this profile server.
     * @param serverName - stable server name.
     * @returns True when at least one Agent mount denies it.
     */
    isShadowed(serverName) {
      for (const names of shadowedBySession.values()) {
        if (names.has(serverName)) return true
      }
      return false
    }
  }
}
