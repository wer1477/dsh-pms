/**
 * Connection plumbing for the lazy MCP path.
 *
 * A deferred server is mounted into a **child scope** the Agent cannot see: the
 * tools it registers are owned by that scope, so the model never inherits them
 * by accident, and disposing the scope closes the transport. The lazy mount then
 * clones those definitions into gated registrations in the Agent scope.
 *
 * Every connection attempt is a small state machine so the lifecycle stays
 * correct under a slow mount, an exit and a late completion at the same time:
 *
 * ```text
 * idle ──connect()──▶ mounting ──ready──▶ connected ──dispose()──▶ disposed
 *                       │
 *                       ├── timeout (budget starts before createScope/mount)
 *                       └── connector.dispose() / Agent exit
 * ```
 *
 * The attempt owns one deadline for the whole sequence (scope creation,
 * `ctx.plugin`, fiber startup) instead of starting the clock after the mount
 * returned. Abort rejects every waiter immediately, and the underlying
 * `scope.dispose()` is wrapped in a lazily-created shared promise, so timeout,
 * exit, a late completion and a repeated cleanup all release the scope **once**.
 * `connector.dispose()` returns a promise callers can await.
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
 * Mount one server into its own hidden scope, once, with an awaitable cleanup.
 *
 * @param options - Agent context, working directory, connect budget and trace
 *   sink. Tests may inject `createScopeFn` / `mountPlugin` / `scopeKeyOf` and
 *   `now`.
 * @returns `{ entries, connect, connected, dispose }`.
 */
export function createConnector(options) {
  const ctx = options.ctx
  const cwd = options.cwd
  const trace = options.trace ?? (() => {})
  const timeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
  const createScopeFn = options.createScopeFn ?? createScope
  const scopeKeyOf = options.scopeKeyOf ?? scopeOf
  const mountPlugin = options.mountPlugin ?? ((scopeCtx, config) => scopeCtx.plugin(McpClient, config))
  /* The hidden scope must be a child of the calling Agent scope. A root scope
     would not inherit the Agent's `tools.restrict()` view, so a same-named
     profile row's global tools would look like the project server's own. */
  let parentScope
  if (options.parentScope !== undefined) parentScope = options.parentScope
  else {
    try {
      parentScope = scopeKeyOf(ctx)
    } catch {
      parentScope = undefined
    }
  }
  const scopeOptions = parentScope === undefined ? undefined : { parent: parentScope }
  /** serverName → ready scope entry. */
  const hidden = new Map()
  /** serverName → in-flight attempt, so concurrent callers share one mount. */
  const pending = new Map()
  /** serverName → fiber already reported to telemetry. */
  const reported = new Map()
  /** One shared dispose promise per scope object. */
  const scopeLifecycles = new WeakMap()
  let disposed = false
  let disposePromise

  /**
   * Wrap one scope in a strictly-once disposal lifecycle.
   * @param scope - scope returned by `createScope`.
   * @returns `{ dispose, promise }`; `dispose` always returns the same promise.
   */
  const lifecycleOf = (scope) => {
    const existing = scopeLifecycles.get(scope)
    if (existing !== undefined) return existing
    let promise
    const lifecycle = {
      dispose() {
        if (promise === undefined) {
          promise = Promise.resolve()
            .then(() => scope.dispose?.())
            .then(
              () => undefined,
              (error) => {
                trace(`scope cleanup failed: ${messageOf(error)}`)
                return undefined
              }
            )
        }
        return promise
      },
      get promise() {
        return promise
      }
    }
    scopeLifecycles.set(scope, lifecycle)
    return lifecycle
  }

  /**
   * Create one connection attempt with its own deadline and abort signal.
   * @param server - resolved server record.
   * @returns The attempt.
   */
  const createAttempt = (server) => {
    const serverName = server.serverName
    const waiters = new Set()
    let scope
    let fiber
    let timer
    let timedOut = false
    let abortError
    let aborted = false
    let cleanupPromise

    const clearTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
    }

    const retractFiber = () => {
      if (fiber === undefined) return
      if (reported.get(serverName) === fiber) reported.delete(serverName)
      try {
        options.onFiberGone?.(serverName, fiber)
      } catch (error) {
        trace(`cannot report ${serverName} unmount: ${messageOf(error)}`)
      }
      fiber = undefined
    }

    const cleanup = () => {
      if (scope === undefined) return Promise.resolve()
      if (cleanupPromise === undefined) cleanupPromise = lifecycleOf(scope).dispose()
      return cleanupPromise
    }

    const abort = (error) => {
      if (aborted) return
      aborted = true
      abortError = error
      clearTimer()
      retractFiber()
      void cleanup()
      for (const waiter of [...waiters]) {
        waiters.delete(waiter)
        waiter.reject(error)
      }
    }

    const attempt = {
      serverName,
      get scope() {
        return scope
      },
      get aborted() {
        return aborted
      },
      get error() {
        return abortError
      },
      /** Attach the scope synchronously, before any await can be aborted. */
      attach(value) {
        scope = value
        if (aborted) void cleanup()
      },
      /** Remember the fiber telemetry reported, so abort can retract it. */
      report(value) {
        fiber = value
      },
      /**
       * Await one step, rejecting as soon as the deadline fires or the
       * connector is disposed.
       * @param work - promise for the current step.
       * @returns The step's value.
       */
      waitFor(work) {
        if (aborted) return Promise.reject(abortError)
        return new Promise((resolve, reject) => {
          const waiter = { resolve, reject }
          waiters.add(waiter)
          Promise.resolve(work).then(
            (value) => {
              if (!waiters.delete(waiter)) return
              resolve(value)
            },
            (error) => {
              if (!waiters.delete(waiter)) return
              reject(error)
            }
          )
        })
      },
      /** Abort the attempt with a diagnostic reason. */
      abort,
      /** Whether the whole attempt exceeded its budget. */
      get timedOut() {
        return timedOut
      },
      cleanup,
      clearTimer,
      retractFiber
    }

    /* The budget covers scope creation, the plugin call and fiber startup: it
       starts before `createScopeFn` runs, not after the mount promise settles. */
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true
        abort(new Error(`startup timed out after ${timeoutMs}ms`))
      }, timeoutMs)
    }
    return attempt
  }

  /**
   * Run one attempt to completion.
   * @param attempt - attempt created by {@link createAttempt}.
   * @param server - resolved server record.
   * @returns The ready hidden scope entry.
   */
  const runAttempt = async (attempt, server) => {
    const serverName = server.serverName
    let scope
    try {
      scope = createScopeFn(ctx, { kind: 'dsh-pms-mcp', serverName }, scopeOptions)
      attempt.attach(scope)
      trace(`connecting ${serverName}`)
      /* Validation (`toClientConfig`) and the plugin call share the attempt's
         boundary and deadline; either a synchronous throw or a slow startup
         rejects the same way. */
      const mounted = mountPlugin(scope.ctx, toClientConfig(server.config, cwd))
      const fiber = await attempt.waitFor(mounted)
      attempt.report(fiber)
      try {
        options.onFiber?.(serverName, fiber)
      } catch (error) {
        trace(`cannot report ${serverName} fiber: ${messageOf(error)}`)
      }
      reported.set(serverName, fiber)
      await attempt.waitFor(fiber)
      if (attempt.aborted || disposed) {
        throw attempt.error ?? new Error(`connector for ${serverName} was disposed during startup`)
      }
      const entry = {
        ...scope,
        scopeKey: scopeKeyOf(scope.ctx),
        dispose: () => lifecycleOf(scope).dispose()
      }
      hidden.set(serverName, entry)
      trace(`connected ${serverName}`)
      return entry
    } catch (error) {
      attempt.retractFiber()
      await attempt.cleanup()
      throw error
    } finally {
      attempt.clearTimer()
      if (pending.get(serverName)?.attempt === attempt) pending.delete(serverName)
    }
  }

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
    connect(server) {
      if (disposed) return Promise.reject(new Error(`connector for ${server.serverName} is disposed`))
      const existing = hidden.get(server.serverName)
      if (existing !== undefined) return Promise.resolve(existing)
      const inflight = pending.get(server.serverName)
      if (inflight !== undefined) return inflight.promise
      const attempt = createAttempt(server)
      const record = { attempt, promise: undefined }
      pending.set(server.serverName, record)
      record.promise = runAttempt(attempt, server)
      return record.promise
    },

    /**
     * Close every pending and ready scope.
     * @returns A promise that settles after every scope cleanup completed.
     */
    dispose() {
      if (disposePromise !== undefined) return disposePromise
      disposed = true
      const reason = (serverName) => new Error(`connector for ${serverName} was disposed`)
      for (const [serverName, record] of pending) record.attempt.abort(reason(serverName))
      const tasks = []
      for (const [serverName, record] of pending) {
        tasks.push(record.attempt.cleanup())
        /* Wait for the attempt itself as well: a scope attached after the abort
           signal is disposed inside the attempt's own catch, and this keeps
           `dispose()` an honest completion signal for that late attachment. */
        if (record.promise !== undefined) tasks.push(record.promise.catch(() => {}))
      }
      pending.clear()
      for (const [serverName, entry] of hidden) {
        if (reported.has(serverName)) {
          const fiber = reported.get(serverName)
          reported.delete(serverName)
          try {
            options.onFiberGone?.(serverName, fiber)
          } catch (error) {
            trace(`cannot report ${serverName} unmount: ${messageOf(error)}`)
          }
        }
        tasks.push(entry.dispose())
      }
      hidden.clear()
      disposePromise = Promise.allSettled(tasks).then(() => undefined)
      return disposePromise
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

/**
 * Render an unknown thrown value as one line.
 * @param error - thrown value.
 * @returns Its message.
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
