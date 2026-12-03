/**
 * Per-server startup with a single-server error boundary.
 *
 * A bad MCP row used to block the servers after it: configuration validation
 * (`toClientConfig`), the `ctx.plugin` call and the asynchronous startup each
 * threw from a different place, and the eager path could reject before the next
 * server was reached. This helper keeps one server's whole start-up — validation,
 * plugin call, fiber readiness — inside one boundary, records a redacted
 * diagnostic, and returns the fibers that really started so the caller can
 * retract telemetry on teardown.
 *
 * @module dsh-pms/mcp-start
 */
import * as McpClient from '@deepseek-ai/dsh-mcp-client'
import { collectSensitiveValues, redactSensitive } from './endpoint-summary.js'
import { toClientConfig } from './mcp-connect.js'

/**
 * Mount project servers one by one.
 * @param options - `{ ctx, cwd, servers, trace, mount, onServerFiber,
 *   onServerReady, onDiagnostic }`; `mount` is a test seam, defaulting to
 *   `ctx.plugin(McpClient, config)`.
 * @returns The started `{ serverName, fiber }` records.
 */
export function startServerPlugins(options) {
  const { ctx, cwd } = options
  const trace = options.trace ?? (() => {})
  const mount = typeof options.mount === 'function'
    ? options.mount
    : (server, config) => ctx.plugin(McpClient, config)
  const started = []
  for (const server of options.servers ?? []) {
    /* One server's validation, plugin call and startup share this boundary;
       `stage` records which step actually failed for the diagnostic. */
    let stage = 'validate'
    try {
      const config = toClientConfig(server.config, cwd)
      stage = 'mount'
      const fiber = mount(server, config)
      started.push({ serverName: server.serverName, fiber })
      try {
        options.onServerFiber?.(server.serverName, fiber)
      } catch (error) {
        trace(`cannot report ${server.serverName} fiber: ${messageOf(error)}`)
      }
      stage = 'start'
      Promise.resolve(fiber).then(
        () => {
          try {
            options.onServerReady?.(server.serverName)
          } catch (error) {
            trace(`cannot report ${server.serverName} ready: ${messageOf(error)}`)
          }
        },
        (error) => reportServerFailure(ctx, server, 'start', error, options, trace)
      )
    } catch (error) {
      reportServerFailure(ctx, server, stage, error, options, trace)
    }
  }
  return started
}

/**
 * Redact and record one per-server failure.
 * @param ctx - Agent context.
 * @param server - resolved server record.
 * @param stage - `validate`, `mount` or `start`.
 * @param error - thrown value.
 * @param options - diagnostic sink.
 * @param trace - trace sink.
 */
function reportServerFailure(ctx, server, stage, error, options, trace) {
  const detail = redactSensitive(messageOf(error), secretsOf(server.config))
  try {
    ctx.logger?.warn?.(`dsh-pms: ${server.serverName} failed to ${stage}: ${detail}`)
  } catch {
    /* a logger failure must not stop the remaining servers */
  }
  try {
    options.onDiagnostic?.({
      serverName: server.serverName,
      sourcePath: server.sourcePath,
      stage,
      level: 'error',
      message: detail
    })
  } catch (failure) {
    trace(`cannot record ${server.serverName} diagnostic: ${messageOf(failure)}`)
  }
}

/**
 * Collect the secret values of one config without ever throwing.
 * @param config - declared server configuration.
 * @returns Sensitive values usable by {@link redactSensitive}.
 */
function secretsOf(config) {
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
