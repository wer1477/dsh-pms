/**
 * `mcp_search`: the one always-visible tool of the lazy MCP path.
 *
 * The tool description carries only a light inventory (server names, counts and
 * a short tool-name overview), never the full parameter schemas. One call can
 * either load a whole server (Skill-like) or search tool names and descriptions
 * (Claude Tool Search-like); every side effect — connecting a server, granting a
 * definition, recording disclosure — is injected as a hook so the decision logic
 * stays testable without a live MCP server.
 *
 * @module dsh-pms/mcp-search
 */
import {
  clampLimit,
  matchServers,
  parseQuery,
  resolveToolName,
  searchIndex,
  truncateText
} from './mcp-index.js'

/** Public name of the one always-visible tool this plugin adds. */
export const SEARCH_TOOL_NAME = 'mcp_search'
/** Longest description shown per server in the tool description. */
const DESCRIPTION_LIMIT = 140
/** Longest tool description kept in one result line. */
const RESULT_DESCRIPTION_LIMIT = 160
/** Longest rendered result block. */
const RESULT_TEXT_LIMIT = 8000
/** Server lines shown in an inventory result. */
const INVENTORY_LINE_LIMIT = 40
/** Tool names shown per server in the light inventory. */
const TOOL_NAMES_PER_SERVER = 8
/** How many servers a free-text query may wake before searching. */
const CANDIDATE_SERVER_LIMIT = 3

/**
 * Build the search tool's description: the lazy server inventory plus the query
 * forms. No tool parameter schema is included.
 * @param index - current lazy index.
 * @returns The description text.
 */
export function buildSearchDescription(index) {
  const servers = index?.servers ?? []
  const lines = [
    'Load MCP tools on demand. No tool listed below is callable yet: call this tool first, then use the granted native tools on the next step with their full input schemas.',
    '',
    `lazy servers (${servers.length}):`
  ]
  for (const server of servers.slice(0, INVENTORY_LINE_LIMIT)) {
    const summary = server.description === null || server.description === ''
      ? ''
      : ` — ${truncateText(server.description, DESCRIPTION_LIMIT)}`
    const count = server.toolCount > 0 ? ` · ${server.toolCount} tools` : ' · tools unknown (no cache)'
    const connected = server.connected ? ' · connected' : ''
    const source = server.kind === 'global' ? 'profile' : 'project'
    lines.push(`- ${server.serverName} (${source}${count}${connected})${summary}`)
    const names = (server.toolNames ?? []).slice(0, TOOL_NAMES_PER_SERVER)
    if (names.length > 0) {
      const more = server.toolCount > names.length ? `, … +${server.toolCount - names.length}` : ''
      lines.push(`  tools: ${names.join(', ')}${more}`)
    }
  }
  lines.push(
    '',
    'input forms:',
    '- { "server": "arxiv" } — load every tool of one server (or query "server:arxiv" / "select:arxiv")',
    '- { "query": "search papers by keyword" } — search tool names and descriptions, load the hits',
    '- { "query": "search papers", "server": "arxiv" } — search within one server',
    '- { "query": "select:mcp__exa__web_search_exa" } — load exact tool names',
    '- "*" lists the server inventory without loading anything'
  )
  return lines.join('\n')
}

/**
 * Build the tool definition handed to `ctx.tools.register`.
 * @param options - description and effect hooks.
 * @returns A DSH tool definition.
 */
export function createSearchTool(options) {
  const hooks = options.hooks
  return {
    name: SEARCH_TOOL_NAME,
    description: options.description,
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Free text, "select:<tool or server names>", "server:<name>", or "*" for the server list.'
        },
        server: {
          type: 'string',
          description: 'Load every tool of one server. Combine with query to search within that server.'
        },
        limit: {
          type: 'integer',
          description: `Maximum matches a keyword search returns, clamped to 1-20 (default ${hooks?.limit ?? 5}).`
        }
      },
      additionalProperties: false
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: renderValue(value) }]
    },
    execute: (args) => executeSearch(args, hooks)
  }
}

/**
 * Run one `mcp_search` call.
 * @param args - `{ query?, server?, limit? }`.
 * @param hooks - `{ getIndex, connect, grant, disclose, limit }`.
 * @returns A compact result for the model.
 */
export async function executeSearch(args, hooks) {
  const query = typeof args?.query === 'string' ? args.query.trim() : ''
  const serverArg = typeof args?.server === 'string' ? args.server.trim() : ''
  const limit = clampLimit(args?.limit ?? hooks?.limit)
  if (query.length === 0 && serverArg.length === 0) {
    return { ok: false, error: 'query or server is required' }
  }

  let index = hooks.getIndex()
  const parsed = parseQuery(query)
  const explicit = new Set()
  const selected = []
  const unknown = []

  if (serverArg.length > 0) addServer(explicit, index, serverArg, unknown)
  if (parsed.server !== undefined) addServer(explicit, index, parsed.server, unknown)

  let selectNamedServer = false
  for (const name of parsed.select) {
    if (index.servers.some((server) => server.serverName === name)) {
      explicit.add(name)
      selectNamedServer = true
      continue
    }
    const tool = resolveToolName(index, name)
    if (tool === undefined) unknown.push(name)
    else selected.push(tool)
  }

  if (parsed.all && serverArg.length === 0 && parsed.select.length === 0 && parsed.server === undefined) {
    return inventory(index)
  }

  const groupMode = (serverArg.length > 0 || parsed.server !== undefined || selectNamedServer)
    && parsed.tokens.length === 0
  const attempted = new Set()
  const connectErrors = await ensureConnected(explicit, hooks, attempted)
  index = hooks.getIndex()

  let mode
  if (groupMode) mode = 'server'
  else if (parsed.tokens.length === 0) mode = 'select'
  else mode = 'search'

  /**
   * Collect matches from the current index.
   * @returns Deduplicated tool records.
   */
  const collect = async () => {
    if (mode === 'server') {
      const group = index.tools.filter((tool) => explicit.has(tool.serverName))
      return dedupe([...group, ...selected])
    }
    if (mode === 'select') {
      return dedupe(parsed.select.map((name) => resolveToolName(index, name)).filter(Boolean))
    }
    if (explicit.size === 0) {
      /* A cache-less server can only be found by its name/description, but do
         not wake candidate servers when the cached tools already answer. */
      const preliminary = searchIndex(index, query, { limit })
      if (preliminary.length === 0) {
        const candidates = matchServers(index, query, { limit: CANDIDATE_SERVER_LIMIT })
          .map((server) => server.serverName)
        if (candidates.length > 0) {
          const errors = await ensureConnected(candidates, hooks, attempted)
          connectErrors.push(...errors)
          index = hooks.getIndex()
        }
      }
    }
    return searchIndex(index, query, {
      limit,
      ...explicit.size > 0 ? { servers: [...explicit] } : {}
    })
  }

  let matches = await collect()
  const ownerErrors = await ensureConnected(new Set(matches.map((match) => match.serverName)), hooks, attempted)
  connectErrors.push(...ownerErrors)
  if (ownerErrors.length > 0) index = hooks.getIndex()
  matches = await collect()

  const loaded = []
  const unavailable = []
  for (const match of matches) {
    if (typeof hooks.grant !== 'function' || hooks.grant(match.publicName) !== true) {
      unavailable.push(match.publicName)
      continue
    }
    loaded.push(match.publicName)
  }
  /* Report only what this call actually unlocked: a repeated search for the
     same server should say "nothing new" rather than re-list known tools. */
  const added = loaded.length > 0 ? hooks.disclose?.(loaded) : []
  const granted = Array.isArray(added) ? added : loaded

  const involved = new Set([...explicit, ...matches.map((match) => match.serverName)])
  return {
    ok: true,
    mode,
    granted,
    tools: matches.slice(0, INVENTORY_LINE_LIMIT).map((match) => ({
      tool: match.publicName,
      server: match.serverName,
      description: truncateText(match.description, RESULT_DESCRIPTION_LIMIT)
    })),
    servers: index.servers
      .filter((server) => involved.has(server.serverName))
      .map(briefServer),
    unavailable,
    ...unknown.length > 0 ? { unknown } : {},
    ...connectErrors.length > 0 ? { connectErrors } : {},
    note: granted.length > 0
      ? `loaded ${granted.length} tool(s); call these native mcp__<server>__<tool> names directly on the next step`
      : 'no new tool was loaded; refine the query or name a server explicitly'
  }
}

/**
 * Read one server inventory without loading anything.
 * @param index - current lazy index.
 * @returns The inventory result.
 */
function inventory(index) {
  return {
    ok: true,
    mode: 'inventory',
    granted: [],
    servers: index.servers.slice(0, INVENTORY_LINE_LIMIT).map(briefServer),
    note: 'use { "server": "<name>" } to load a whole server, or { "query": "<keywords>" } to search its tools'
  }
}

/**
 * Add one requested server to the explicit set, reporting an unknown name.
 * @param explicit - set receiving the name.
 * @param index - current index.
 * @param name - requested server.
 * @param unknown - sink for names the index does not know.
 */
function addServer(explicit, index, name, unknown) {
  if (index.servers.some((server) => server.serverName === name)) explicit.add(name)
  else unknown.push(name)
}

/**
 * Connect every named server once per search.
 * @param names - server names.
 * @param hooks - effect hooks.
 * @param attempted - names already attempted in this call.
 * @returns `name: message` failures.
 */
async function ensureConnected(names, hooks, attempted) {
  const failures = []
  for (const name of names) {
    if (typeof name !== 'string' || name.length === 0 || attempted.has(name)) continue
    attempted.add(name)
    try {
      await hooks.connect?.(name)
    } catch (error) {
      failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return failures
}

/**
 * De-duplicate tool records by public name, preserving order.
 * @param matches - candidate records.
 * @returns Unique records.
 */
function dedupe(matches) {
  const seen = new Set()
  const result = []
  for (const match of matches) {
    if (seen.has(match.publicName)) continue
    seen.add(match.publicName)
    result.push(match)
  }
  return result
}

/**
 * Project one index server onto the short record a result carries.
 * @param server - index server record.
 * @returns `{ server, kind, tools, connected, knownTools, error? }`.
 */
function briefServer(server) {
  return {
    server: server.serverName,
    kind: server.kind,
    tools: server.toolCount,
    connected: server.connected,
    knownTools: (server.toolNames ?? []).slice(0, TOOL_NAMES_PER_SERVER),
    ...server.error === null ? {} : { error: server.error }
  }
}

/**
 * Render a search value as text for the model and the transcript.
 * @param value - returned value.
 * @returns A bounded text block.
 */
function renderValue(value) {
  try {
    const text = JSON.stringify(value)
    return text.length > RESULT_TEXT_LIMIT ? `${text.slice(0, RESULT_TEXT_LIMIT)}…` : text
  } catch {
    return String(value)
  }
}
