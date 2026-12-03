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
 * A full `mcp__<server>__<tool>` query can wake a known server on a cold cache;
 * any connection that refreshes a catalog is followed by an index rebuild and a
 * re-match, so one call can return tools the old cache did not know about.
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
  const unknown = []
  /** Exact tool names or `select:<name>` entries that need the current index. */
  const pendingSelects = []
  /** Names that look like `mcp__<server>__<tool>` and may need a connection. */
  const qualifiedNames = new Set()
  const directQualified = serverArg.length === 0 && parsed.server === undefined && parsed.select.length === 0
    ? parseQualifiedToolName(query)
    : undefined
  if (directQualified !== undefined) qualifiedNames.add(directQualified.publicName)

  if (serverArg.length > 0) addServer(explicit, index, serverArg, unknown)
  if (parsed.server !== undefined) addServer(explicit, index, parsed.server, unknown)

  let selectNamedServer = false
  for (const name of parsed.select) {
    if (index.servers.some((server) => server.serverName === name)) {
      explicit.add(name)
      selectNamedServer = true
      continue
    }
    pendingSelects.push(name)
    const qualified = parseQualifiedToolName(name)
    if (qualified !== undefined) qualifiedNames.add(qualified.publicName)
    else {
      const publicName = selectQualifiedPublicName(index, name)
      if (publicName !== undefined) qualifiedNames.add(publicName)
    }
  }

  if (parsed.all && serverArg.length === 0 && parsed.select.length === 0 && parsed.server === undefined) {
    return inventory(index)
  }

  const groupMode = (serverArg.length > 0 || parsed.server !== undefined || selectNamedServer)
    && parsed.tokens.length === 0
  const attempted = new Set()
  const connectErrors = await ensureConnected(explicit, hooks, attempted)
  index = hooks.getIndex()

  /* A full public name on a cold cache carries its server namespace. Connect
     the known candidates, longest namespace first, and only accept the tool
     once the refreshed catalog really contains it. */
  const wakeErrors = await wakeQualified(qualifiedNames, hooks, attempted)
  connectErrors.push(...wakeErrors)
  index = hooks.getIndex()

  const pushUnknown = (name) => {
    if (typeof name === 'string' && name.length > 0 && !unknown.includes(name)) unknown.push(name)
  }

  let mode
  if (groupMode) mode = 'server'
  else if (directQualified !== undefined || pendingSelects.length > 0) mode = 'select'
  else if (parsed.tokens.length === 0) mode = 'select'
  else mode = 'search'

  /**
   * Collect matches from the current index.
   * @returns Deduplicated tool records.
   */
  const collect = async () => {
    if (mode === 'server') {
      const group = index.tools.filter((tool) => explicit.has(tool.serverName))
      const exact = pendingSelects.map((name) => resolveToolName(index, name)).filter(Boolean)
      return dedupe([...group, ...exact])
    }
    if (mode === 'select') {
      const names = directQualified === undefined
        ? pendingSelects
        : [directQualified.publicName, ...pendingSelects]
      return dedupe(names.map((name) => resolveToolName(index, name)).filter(Boolean)).slice(0, limit)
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
    return dedupe(searchIndex(index, query, {
      limit,
      ...explicit.size > 0 ? { servers: [...explicit] } : {}
    }))
  }

  let matches = await collect()
  const ownerErrors = await ensureConnected(new Set(matches.map((match) => match.serverName)), hooks, attempted)
  connectErrors.push(...ownerErrors)
  /* A connection can succeed and replace the cached catalog (new, renamed or
     removed tools). Always rebuild and re-match, not only on a connection
     error, so this same search sees the refreshed directory. */
  index = hooks.getIndex()
  matches = await collect()

  /* Resolve exact requests against the final (possibly refreshed) index. A
     tool that disappeared during the reindex is reported as unknown, not as a
     silent empty grant. */
  for (const name of pendingSelects) {
    if (resolveToolName(index, name) === undefined) pushUnknown(name)
  }
  if (directQualified !== undefined && resolveToolName(index, directQualified.publicName) === undefined) {
    pushUnknown(directQualified.publicName)
  }

  const loaded = []
  const unavailable = []
  let added = []
  /* Granting registers tools synchronously, and that registration can fire the
     host's `tools/change` listener. Without one batch around the whole set, the
     second registration lets the grant store's cleanup see the first clone as
     undisclosed and revoke it. The disclosure is written before the batch ends,
     then the listener runs once with all names present. */
  const beginBatch = typeof hooks.beginGrantBatch === 'function' ? hooks.beginGrantBatch : undefined
  const endBatch = typeof hooks.endGrantBatch === 'function' ? hooks.endGrantBatch : undefined
  const batched = beginBatch !== undefined && endBatch !== undefined
  if (batched) beginBatch()
  try {
    for (const match of matches) {
      if (typeof hooks.grant !== 'function' || hooks.grant(match.publicName) !== true) {
        unavailable.push(match.publicName)
        continue
      }
      loaded.push(match.publicName)
    }
    /* Report only what this call actually unlocked: a repeated search for the
       same server should say "nothing new" rather than re-list known tools. */
    added = loaded.length > 0 ? hooks.disclose?.(loaded) : []
  } finally {
    if (batched) endBatch()
  }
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
 * Parse a full public tool name.
 *
 * Server names may themselves contain `__` (both `foo` and `foo__bar` are legal
 * official names). The regex is deliberately greedy; the search then resolves
 * every known namespace prefix and tries the longest first, so the actual
 * server list decides the owner.
 *
 * @param value - candidate query.
 * @returns `{ publicName, serverName, rawName }`, or `undefined`.
 */
export function parseQualifiedToolName(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  const match = /^mcp__([A-Za-z0-9_-]{1,32})__(\S+)$/u.exec(text)
  if (match === null) return undefined
  return { publicName: text, serverName: match[1], rawName: match[2] }
}

/**
 * Every known server whose namespace prefixes one public name, longest first.
 * @param index - current index.
 * @param publicName - `mcp__<server>__<tool>`.
 * @returns Candidate server names.
 */
export function qualifiedServerCandidates(index, publicName) {
  return (index?.servers ?? [])
    .filter((server) => typeof server?.serverName === 'string'
      && server.serverName.length > 0
      && publicName.startsWith(`mcp__${server.serverName}__`))
    .sort((left, right) =>
      right.serverName.length - left.serverName.length
      || left.serverName.localeCompare(right.serverName))
    .map((server) => server.serverName)
}

/**
 * Map a documented `server__tool` select name onto its public name when a known
 * server namespace matches.
 * @param index - current index.
 * @param value - `select:` entry.
 * @returns `mcp__server__tool`, or `undefined`.
 */
export function selectQualifiedPublicName(index, value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text.length === 0) return undefined
  const candidates = (index?.servers ?? [])
    .filter((server) => typeof server?.serverName === 'string'
      && server.serverName.length > 0
      && text.startsWith(`${server.serverName}__`))
    .sort((left, right) =>
      right.serverName.length - left.serverName.length
      || left.serverName.localeCompare(right.serverName))
  if (candidates.length === 0) return undefined
  return `mcp__${text}`
}

/**
 * Wake the unique known server of a cold-cache public tool name.
 *
 * A cached hit needs no early connection: the normal owner-connect step below
 * still verifies it against the refreshed catalog. When the cache is cold, each
 * candidate is connected longest-namespace first and the index is rebuilt after
 * every attempt; the loop stops as soon as the exact tool appears.
 *
 * @param names - full public names to resolve.
 * @param hooks - effect hooks.
 * @param attempted - server names already attempted in this call.
 * @returns `name: message` connection failures, without aborting other names.
 */
async function wakeQualified(names, hooks, attempted) {
  const failures = []
  for (const name of names) {
    const parsed = parseQualifiedToolName(name)
    if (parsed === undefined) continue
    let index = hooks.getIndex()
    if (resolveToolName(index, parsed.publicName) !== undefined) continue
    for (const candidate of qualifiedServerCandidates(index, parsed.publicName)) {
      if (attempted.has(candidate)) continue
      attempted.add(candidate)
      try {
        await hooks.connect?.(candidate)
      } catch (error) {
        failures.push(`${candidate}: ${error instanceof Error ? error.message : String(error)}`)
        index = hooks.getIndex()
        continue
      }
      index = hooks.getIndex()
      if (resolveToolName(index, parsed.publicName) !== undefined) break
    }
  }
  return failures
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
    ...server.stale === true ? { stale: true } : {},
    ...server.probeStatus === 'failed' ? { probeStatus: 'failed' } : {},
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
