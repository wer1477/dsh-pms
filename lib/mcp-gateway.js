/**
 * The MCP gateway: one tool per server, real tools kept out of the context.
 *
 * The shipped `@deepseek-ai/dsh-mcp-client` connects at activation and registers
 * every tool it finds, and it offers no filter, no description override and no
 * deferral. So dsh-pms does not mount it for project servers at all: it registers
 * one gateway tool per server, whose description carries the purpose and the tool
 * names from the catalog cache, and connects only when that gateway is first
 * called.
 *
 * Global servers (the profile's own `mcp-client` rows) are reused rather than
 * duplicated: their tools are hidden from this Agent with `ctx.tools.restrict()`,
 * and the gateway dispatches to the still-registered definition. Nothing about
 * their connection, transport or lifecycle changes.
 *
 * Both paths end in `definition.execute(args, exec)`. That call bypasses
 * `tools/pre-execute` and guards, which is a deliberate v1 trade-off recorded in
 * the plugin's detail document: routing the nested dispatch through the tool
 * pipeline is a later enhancement, not a silent difference.
 *
 * @module dsh-pms/mcp-gateway
 */
import * as McpClient from '@deepseek-ai/dsh-mcp-client'
import { createScope, scopeOf } from '@deepseek-ai/dsh-scope'
import { readCatalog, recordFromProbe, writeCatalog } from './mcp-catalog.js'
import { effectiveWorkingDirectory } from './working-directory.js'

/** Default budget for the first connection of a lazily mounted project server. */
const DEFAULT_CONNECT_TIMEOUT_MS = 60000
/** Tool names shown in a gateway description before the list is elided. */
const DESCRIBE_TOOL_LIMIT = 40

/**
 * Build the per-Agent MCP gateway mount.
 * @param options - resolved settings, Agent, servers, global rows and cache home.
 * @returns A Cordis plugin object mounted into an Agent context.
 */
export function createMcpMount(options) {
  const { settings, agent } = options
  const projectServers = options.servers ?? []
  const globalServers = options.globals ?? []
  const dshHome = options.dshHome
  const trace = options.trace ?? (() => {})
  return {
    name: 'pms/mcp',
    inject: ['tools'],
    apply(ctx) {
      const workingDirectory = ctx.get('workingDirectory')
      const cwd = effectiveWorkingDirectory(workingDirectory, agent.session)
      const disposers = []
      /** Hidden scopes: serverName → `{ ctx, scopeKey, dispose }`. */
      const hidden = new Map()
      /** In-flight first connections, so concurrent calls share one mount. */
      const pending = new Map()
      /** Global tool names already denied to this Agent. */
      const denied = new Set()
      const restrictionDisposers = []
      const managedPrefixes = globalServers.map((server) => `mcp__${server.serverName}__`)

      ctx.effect(() => () => {
        for (const dispose of restrictionDisposers) {
          try {
            dispose()
          } catch {
            /* already lifted */
          }
        }
        for (const entry of hidden.values()) {
          Promise.resolve(entry.dispose?.()).catch(() => {})
        }
        hidden.clear()
      }, 'dsh-pms mcp gateway')

      /**
       * Deny every global tool of a managed server, including tools that appear
       * after the restriction was installed — a slow server connects later, and
       * the model must not see its tools in the window before the next call.
       */
      const denyGlobalTools = () => {
        if (managedPrefixes.length === 0) return
        const names = []
        for (const definition of ctx.tools.definitions()) {
          const name = definition.name
          if (denied.has(name)) continue
          if (managedPrefixes.some((prefix) => name.startsWith(prefix))) names.push(name)
        }
        if (names.length === 0) return
        try {
          restrictionDisposers.push(ctx.tools.restrict({ deny: names }))
          for (const name of names) denied.add(name)
          trace(`denied ${names.length} global MCP tool(s)`)
        } catch (error) {
          trace(`cannot deny global MCP tools: ${messageOf(error)}`)
        }
      }
      denyGlobalTools()
      ctx.on('tools/change', denyGlobalTools)

      /**
       * Connect one project server into a scope this Agent cannot see.
       * @param server - resolved project server record.
       * @returns The hidden scope entry.
       */
      const mountProjectServer = async (server) => {
        const existing = hidden.get(server.serverName)
        if (existing !== undefined) return existing
        const inflight = pending.get(server.serverName)
        if (inflight !== undefined) return inflight
        const promise = (async () => {
          /* The key must be an object: the harness uses scope keys as WeakMap
             keys (server reservations, tool layers), and a string throws
             "Invalid value used as weak map key". */
          const scope = createScope(ctx, { kind: 'dsh-pms-mcp', serverName: server.serverName })
          try {
            const config = toClientConfig(server.config, cwd)
            trace(`connecting ${server.serverName} on first use`)
            const fiber = await scope.ctx.plugin(McpClient, config)
            await withTimeout(fiber, settings.mcp.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS)
            const entry = { ...scope, scopeKey: scopeOf(scope.ctx) }
            hidden.set(server.serverName, entry)
            trace(`connected ${server.serverName} in a hidden scope`)
            return entry
          } catch (error) {
            try {
              await scope.dispose()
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
      }

      /**
       * Refresh one server's catalog through a one-shot probe.
       * @param server - resolved server record.
       * @returns A gateway value describing the outcome.
       */
      const refreshCatalog = async (server) => {
        try {
          const probe = await McpClient.probeServer(ctx, toClientConfig(server.config, cwd), {
            timeoutMs: settings.mcp.probeTimeoutMs ?? 15000
          })
          const transport = describeTransport(server.config)
          const record = recordFromProbe(server.serverName, transport, probe)
          writeCatalog(dshHome, record)
          trace(`catalog ${server.serverName}: ${record.toolNames?.length ?? 0} tool(s)`)
          return { ok: true, server: server.serverName, catalog: record }
        } catch (error) {
          return { ok: false, server: server.serverName, error: messageOf(error) }
        }
      }

      /**
       * Execute one real MCP tool through the gateway.
       * @param server - resolved server record.
       * @param kind - `'project'` for a lazily mounted server, `'global'` for a
       *   profile row this Agent reuses.
       * @param args - gateway arguments.
       * @param exec - the gateway call's execution context.
       * @returns The gateway value.
       */
      const dispatch = async (server, kind, args, exec) => {
        if (args?.action === 'list') return refreshCatalog(server)
        const toolName = args?.tool
        if (typeof toolName !== 'string' || toolName.length === 0) {
          return {
            ok: false,
            server: server.serverName,
            error: 'the "tool" field is required; use { "action": "list" } to see the tool names'
          }
        }
        const argumentsValue = isPlainObject(args?.arguments) ? args.arguments : {}
        const publicName = `mcp__${server.serverName}__${toolName}`
        denyGlobalTools()
        let definition
        try {
          if (kind === 'global') {
            definition = ctx.tools.executable(publicName)
          } else {
            const mount = await mountProjectServer(server)
            definition = ctx.tools.executable(publicName, mount.scopeKey)
          }
        } catch (error) {
          return { ok: false, server: server.serverName, tool: toolName, stage: 'connect', error: messageOf(error) }
        }
        if (definition === undefined) {
          return {
            ok: false,
            server: server.serverName,
            tool: toolName,
            stage: 'unavailable',
            error: `tool "${toolName}" is not available on ${server.serverName}`,
            catalog: readCatalog(dshHome, server.serverName)?.toolNames ?? null
          }
        }
        try {
          const value = await definition.execute(argumentsValue, {
            ...exec,
            name: publicName,
            arguments: argumentsValue
          })
          return { ok: true, server: server.serverName, tool: toolName, value }
        } catch (error) {
          return { ok: false, server: server.serverName, tool: toolName, stage: 'tool', error: messageOf(error) }
        }
      }

      /**
       * Register one gateway tool.
       * @param server - resolved server record.
       * @param kind - `'project'` or `'global'`.
       */
      const registerGateway = (server, kind) => {
        const definition = {
          name: `mcp__${server.serverName}__call`,
          description: describeGateway(server, kind, readCatalog(dshHome, server.serverName)),
          parameters: {
            type: 'object',
            properties: {
              action: { type: 'string', enum: ['list'], description: 'Probe the server and refresh the tool catalog instead of calling a tool.' },
              tool: { type: 'string', description: 'Raw tool name as advertised by the server.' },
              arguments: { type: 'object', description: 'Arguments for that tool, matching its input schema.' }
            },
            additionalProperties: false
          },
          output: {
            schema: { type: 'object', properties: {}, additionalProperties: true },
            render: (_args, value) => [{ type: 'text', text: renderGatewayValue(value) }]
          },
          execute: (args, exec) => dispatch(server, kind, args, exec)
        }
        try {
          disposers.push(ctx.tools.register(definition))
        } catch (error) {
          trace(`cannot register ${definition.name}: ${messageOf(error)}`)
        }
      }

      for (const server of projectServers) {
        if (server.progressive === false) {
          /* Opted out of the gateway: mount the shipped client into the Agent
             scope, which is exactly the pre-dsh-pms behaviour. */
          const fiber = ctx.plugin(McpClient, toClientConfig(server.config, cwd))
          Promise.resolve(fiber).catch((error) => {
            ctx.logger.warn(`dsh-pms: ${server.serverName} failed to start: ${messageOf(error)}`)
          })
          continue
        }
        registerGateway(server, 'project')
      }
      for (const server of globalServers) registerGateway(server, 'global')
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
 * Describe one server for its gateway tool.
 * @param server - resolved server record.
 * @param kind - `'project'` or `'global'`.
 * @param catalog - cached catalog record, when one exists.
 * @returns The tool description.
 */
function describeGateway(server, kind, catalog) {
  const summary =
    typeof server.config?.description === 'string' && server.config.description.trim().length > 0
      ? server.config.description.trim()
      : `MCP server "${server.serverName}"`
  const lines = [`${summary} (${kind === 'project' ? 'project' : 'global'} level: ${server.sourcePath ?? 'profile'})`]
  lines.push(`transport: ${describeTransport(server.config)}`)
  const names = catalog?.toolNames ?? []
  if (names.length === 0) {
    lines.push('tools: not catalogued yet — call with { "action": "list" } to probe the server')
  } else {
    const shown = names.slice(0, DESCRIBE_TOOL_LIMIT)
    const suffix = names.length > shown.length || catalog?.truncated === true ? ', …' : ''
    lines.push(`tools (${names.length}): ${shown.join(', ')}${suffix}`)
  }
  lines.push('call a tool with { "tool": "<raw name>", "arguments": { … } }')
  if (catalog?.ok === false) lines.push(`last probe failed at ${catalog.stage ?? 'unknown'}: ${catalog.message ?? ''}`)
  return lines.join('\n')
}

/**
 * One-line transport description.
 * @param config - declared server configuration.
 * @returns A human-readable endpoint.
 */
function describeTransport(config) {
  if (config?.transport === 'stdio') {
    return ['stdio', config.command ?? '?', ...(config.args ?? [])].join(' ')
  }
  return `streamable-http ${config?.url ?? '?'}`
}

/**
 * Render a gateway value as text for the model and the transcript.
 * @param value - gateway returned value.
 * @returns A bounded text block.
 */
function renderGatewayValue(value) {
  try {
    const text = JSON.stringify(value)
    return text.length > 8000 ? `${text.slice(0, 8000)}…` : text
  } catch {
    return String(value)
  }
}

/**
 * Await a start-up with a budget, so a server that never answers cannot stall a
 * tool call forever.
 * @param fiber - plugin fiber or thenable.
 * @param timeoutMs - wait budget.
 * @returns The fiber once active.
 * @throws When the timeout expires.
 */
async function withTimeout(fiber, timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return await fiber
  let timer
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`startup timed out after ${timeoutMs}ms`)), timeoutMs)
    timer.unref?.()
  })
  try {
    return await Promise.race([Promise.resolve(fiber), timeout])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Whether a value is a non-array object.
 * @param value - candidate value.
 * @returns True for plain mappings.
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Render an unknown thrown value as one line.
 * @param error - thrown value.
 * @returns Its message.
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
