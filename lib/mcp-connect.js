/**
 * Connection plumbing for the lazy MCP path.
 *
 * A deferred server is mounted into a **child scope** the Agent cannot see: the
 * tools it registers are owned by that scope, so the model never inherits them
 * by accident, and disposing the scope closes the transport. The lazy mount then
 * clones those definitions into gated registrations in the Agent scope.
 *
 * @module dsh-pms/mcp-connect
 */
import * as McpClient from '@deepseek-ai/dsh-mcp-client'
import { createScope, scopeOf } from '@deepseek-ai/dsh-scope'

/** Default budget for the first connection of a server. */
export const DEFAULT_CONNECT_TIMEOUT_MS = 60000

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
 * Mount one server into its own hidden scope, once.
 * @param options - Agent context, working directory, connect budget and trace sink.
 *   Tests may inject `createScopeFn` / `mountPlugin`.
 * @returns A connector with `connect`, `connected` and `dispose`.
 */
export function createConnector(options) {
  const ctx = options.ctx
  const cwd = options.cwd
  const trace = options.trace ?? (() => {})
  const timeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
  const createScopeFn = options.createScopeFn ?? createScope
  const scopeKeyOf = options.scopeKeyOf ?? scopeOf
  const mountPlugin = options.mountPlugin ?? ((scopeCtx, config) => scopeCtx.plugin(McpClient, config))
  /** serverName → `{ ctx, scopeKey, dispose }`. */
  const hidden = new Map()
  /** In-flight first connections, so concurrent callers share one mount. */
  const pending = new Map()
  /** Fibers already reported to telemetry, so disposal can retract them. */
  const reported = new Map()
  let disposed = false
  return {
    /** Connected entries by server name. */
    entries: hidden,

    /**
     * The hidden scope of one already-connected server.
     * @param serverName - stable server name.
     * @returns The entry, or `undefined`.
     */
    connected(serverName) {
      return hidden.get(serverName)
    },

    /**
     * Connect one server, or return the existing mount.
     * @param server - resolved server record.
     * @returns The hidden scope entry.
     */
    async connect(server) {
      if (disposed) throw new Error(`connector for ${server.serverName} is disposed`)
      const existing = hidden.get(server.serverName)
      if (existing !== undefined) return existing
      const inflight = pending.get(server.serverName)
      if (inflight !== undefined) return inflight
      const promise = (async () => {
        let scope
        try {
          /* The key must be an object: the harness uses scope keys as WeakMap
             keys (server reservations, tool layers), and a string throws
             "Invalid value used as weak map key". */
          scope = createScopeFn(ctx, { kind: 'dsh-pms-mcp', serverName: server.serverName })
          trace(`connecting ${server.serverName}`)
          const fiber = await mountPlugin(scope.ctx, toClientConfig(server.config, cwd))
          /* Report the fiber before waiting for startup so the panel can show
             the official `connecting` state during a slow handshake. */
          options.onFiber?.(server.serverName, fiber)
          reported.set(server.serverName, fiber)
          await withTimeout(fiber, timeoutMs)
          if (disposed) {
            await scope.dispose()
            throw new Error(`connector for ${server.serverName} was disposed during startup`)
          }
          const entry = { ...scope, scopeKey: scopeKeyOf(scope.ctx) }
          hidden.set(server.serverName, entry)
          trace(`connected ${server.serverName}`)
          return entry
        } catch (error) {
          if (reported.has(server.serverName)) {
            options.onFiberGone?.(server.serverName, reported.get(server.serverName))
            reported.delete(server.serverName)
          }
          try {
            await scope?.dispose?.()
          } catch {
            /* best effort */
          }
          throw error
        } finally {
          pending.delete(server.serverName)
        }
      })()
      pending.set(server.serverName, promise)
      return promise
    },

    /** Close every hidden scope and refuse later connections. */
    dispose() {
      disposed = true
      for (const [serverName, fiber] of reported) options.onFiberGone?.(serverName, fiber)
      reported.clear()
      for (const entry of hidden.values()) {
        Promise.resolve(entry.dispose?.()).catch(() => {})
      }
      hidden.clear()
    }
  }
}

/**
 * Await a start-up with a budget, so a server that never answers cannot stall a
 * session forever.
 * @param fiber - plugin fiber or thenable.
 * @param timeoutMs - wait budget.
 * @returns The fiber once active.
 * @throws When the timeout expires.
 */
export async function withTimeout(fiber, timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return await fiber
  let timer
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`startup timed out after ${timeoutMs}ms`)), timeoutMs)
  })
  try {
    return await Promise.race([Promise.resolve(fiber), timeout])
  } finally {
    clearTimeout(timer)
  }
}
