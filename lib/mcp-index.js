/**
 * The lazy-loading index: what every deferred MCP server offers, kept out of the
 * model's context until it asks for it.
 *
 * Everything here is a pure function over plain records, so retrieval behaviour
 * — including rank order — is unit-testable without a live server. The caller
 * assembles the source records (live registry for a profile row, cached catalog
 * for a project row) and owns every side effect.
 *
 * Two lookup shapes matter for `mcp_search`:
 *
 * - **server**: the model names a server and gets every tool it offers (the
 *   Skill-like group load);
 * - **keywords/tool name**: the model describes a capability and gets the tools
 *   whose names or descriptions match (the Claude Tool Search-like path).
 *
 * @module dsh-pms/mcp-index
 */

/** Default number of matches one query returns. */
export const DEFAULT_SEARCH_LIMIT = 5
/** Hard ceiling on matches, so one query cannot dump the whole library. */
export const MAX_SEARCH_LIMIT = 20
/** Name tokens weighted above description tokens. */
const NAME_WEIGHT = 50
/** A description token is weaker evidence of relevance than a name token. */
const DESCRIPTION_WEIGHT = 10
/** Whole-query substring of the public name. */
const SUBSTRING_WEIGHT = 30
/** An exact raw-name match wins outright. */
const EXACT_WEIGHT = 100
/** Server-name token weight when searching for a server by free text. */
const SERVER_NAME_WEIGHT = 100
/** A server description is weaker evidence than its name. */
const SERVER_DESCRIPTION_WEIGHT = 25
/** Tool names give a server a weak hint that it is the right place to look. */
const SERVER_TOOL_WEIGHT = 8

/**
 * Split text into comparable lowercase tokens.
 * @param text - text to tokenize.
 * @returns Non-empty alphanumeric tokens.
 */
export function tokenize(text) {
  return String(text ?? '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0)
}

/**
 * Assemble the index from resolved sources.
 * @param sources - `{ serverName, kind, sourcePath, description, connected, tools, error }` records.
 * @returns `{ servers, tools }` with the public tool name precomputed.
 */
export function buildIndex(sources) {
  const servers = []
  const tools = []
  for (const source of sources ?? []) {
    const entries = Array.isArray(source?.tools) ? source.tools : []
    const toolNames = []
    for (const entry of entries) {
      const rawName = entry?.name
      if (typeof rawName !== 'string' || rawName.length === 0) continue
      toolNames.push(rawName)
      tools.push({
        publicName: `mcp__${source.serverName}__${rawName}`,
        serverName: String(source?.serverName ?? ''),
        rawName,
        description: typeof entry?.description === 'string' ? entry.description : '',
        paramKeys: Array.isArray(entry?.paramKeys) ? entry.paramKeys.filter((key) => typeof key === 'string') : []
      })
    }
    servers.push({
      serverName: String(source?.serverName ?? ''),
      kind: source?.kind === 'global' ? 'global' : 'project',
      sourcePath: source?.sourcePath ?? null,
      description: typeof source?.description === 'string' ? source.description : null,
      connected: source?.connected === true,
      loadingMode: source?.loadingMode === 'eager' ? 'eager' : 'lazy',
      toolCount: toolNames.length,
      toolNames,
      error: typeof source?.error === 'string' ? source.error : null
    })
  }
  return { servers, tools }
}

/**
 * Parse one search expression.
 *
 * Forms, matching what the model is told in the tool description: free text,
 * `select:<names>` (tool names, unique bare names, or one server name), and
 * `server:<name>`.
 * @param query - raw query string.
 * @returns `{ all, select, tokens, server }`.
 */
export function parseQuery(query) {
  const text = typeof query === 'string' ? query.trim() : ''
  const parsed = { all: false, select: [], tokens: [], server: undefined }
  if (text === '' || text === '*') {
    parsed.all = true
    return parsed
  }
  const serverAlone = /^server:([A-Za-z0-9_.-]+)$/.exec(text)
  if (serverAlone !== null) {
    parsed.server = serverAlone[1]
    return parsed
  }
  const select = /^select:(.*)$/is.exec(text)
  if (select !== null) {
    parsed.select = select[1]
      .split(',')
      .map((name) => name.trim())
      .filter((name) => name.length > 0)
    return parsed
  }
  parsed.tokens = tokenize(text)
  return parsed
}

/**
 * Find the tools one query matches, best first.
 * @param index - result of {@link buildIndex}.
 * @param query - raw query string.
 * @param options - `{ limit, servers }`; `servers` narrows the search to named servers.
 * @returns Matching entries, each with its `score`.
 */
export function searchIndex(index, query, options = {}) {
  const limit = clampLimit(options.limit)
  const parsed = parseQuery(query)
  const names = options.servers === undefined ? undefined : new Set(options.servers)
  const tools = (index?.tools ?? []).filter((tool) => names === undefined || names.has(tool.serverName))
  if (parsed.all) return tools.slice(0, limit).map((tool) => ({ ...tool, score: 0 }))
  if (parsed.server !== undefined) {
    return tools.filter((tool) => tool.serverName === parsed.server).slice(0, limit)
      .map((tool) => ({ ...tool, score: 0 }))
  }
  if (parsed.select.length > 0) return selectTools(tools, parsed.select, limit)
  if (parsed.tokens.length === 0) return []
  const joined = parsed.tokens.join(' ')
  const scored = []
  for (const tool of tools) {
    const score = scoreTool(tool, parsed.tokens, joined)
    if (score > 0) scored.push({ ...tool, score })
  }
  scored.sort((left, right) => right.score - left.score || left.publicName.localeCompare(right.publicName))
  return scored.slice(0, limit)
}

/**
 * Find servers whose name, description or tool names match free text.
 *
 * Used before a keyword search so a cache-less lazy server can still be
 * connected: the server name and its configured description are the only
 * evidence available until it answers.
 * @param index - result of {@link buildIndex}.
 * @param query - free-text query.
 * @param options - `{ limit }`; defaults to 3 candidate servers.
 * @returns Matching servers, best first, each with its `score`.
 */
export function matchServers(index, query, options = {}) {
  const tokens = tokenize(query)
  if (tokens.length === 0) return []
  const limit = clampLimit(options.limit ?? 3)
  const joined = tokens.join(' ')
  const scored = []
  for (const server of index?.servers ?? []) {
    const score = scoreServer(server, tokens, joined)
    if (score > 0) scored.push({ ...server, score })
  }
  scored.sort((left, right) => right.score - left.score || left.serverName.localeCompare(right.serverName))
  return scored.slice(0, limit)
}

/**
 * Resolve one `select:` name without guessing.
 * @param index - result of {@link buildIndex}.
 * @param requested - full public name, `server__tool`, or a unique bare tool name.
 * @returns The matching tool, or `undefined`.
 */
export function resolveToolName(index, requested) {
  const tools = index?.tools ?? []
  const found = tools.filter((tool) =>
    tool.publicName === requested
    || `${tool.serverName}__${tool.rawName}` === requested
    || tool.rawName === requested)
  return found.length === 1 ? found[0] : undefined
}

/**
 * Resolve an explicit `select:` list.
 *
 * A name may be given in full (`mcp__server__tool`), as `server__tool`, or as the
 * bare tool name when exactly one server advertises it.
 * @param tools - indexed tools.
 * @param names - requested names, in the order asked for.
 * @param limit - result ceiling.
 * @returns Matching entries in request order.
 */
function selectTools(tools, names, limit) {
  const matches = []
  const seen = new Set()
  for (const requested of names) {
    const found = tools.filter((tool) =>
      tool.publicName === requested
      || `${tool.serverName}__${tool.rawName}` === requested
      || tool.rawName === requested)
    if (found.length !== 1) continue
    const [only] = found
    if (seen.has(only.publicName)) continue
    seen.add(only.publicName)
    matches.push({ ...only, score: EXACT_WEIGHT })
    if (matches.length >= limit) break
  }
  return matches
}

/**
 * Score one tool against the parsed query tokens.
 * @param tool - indexed tool.
 * @param tokens - query tokens.
 * @param joined - the query tokens rejoined, for substring comparison.
 * @returns A non-negative score; zero means "no match".
 */
function scoreTool(tool, tokens, joined) {
  const nameTokens = tokenize(`${tool.rawName} ${tool.serverName}`)
  const descriptionTokens = tokenize(tool.description)
  let score = 0
  for (const token of tokens) {
    if (nameTokens.some((candidate) => candidate === token)) score += NAME_WEIGHT
    else if (nameTokens.some((candidate) => candidate.includes(token))) score += NAME_WEIGHT / 2
    else if (descriptionTokens.some((candidate) => candidate === token)) score += DESCRIPTION_WEIGHT
    else if (descriptionTokens.some((candidate) => candidate.includes(token))) score += DESCRIPTION_WEIGHT / 2
  }
  if (score === 0) return 0
  if (tool.rawName.toLowerCase() === joined) score += EXACT_WEIGHT
  else if (tool.publicName.toLowerCase().includes(joined)) score += SUBSTRING_WEIGHT
  return Math.round(score)
}

/**
 * Score one server against free-text tokens.
 * @param server - indexed server record.
 * @param tokens - query tokens.
 * @param joined - the query tokens rejoined.
 * @returns A non-negative score; zero means "no match".
 */
function scoreServer(server, tokens, joined) {
  const nameTokens = tokenize(server.serverName)
  const descriptionTokens = tokenize(server.description)
  const toolNameTokens = tokenize((server.toolNames ?? []).join(' '))
  let score = 0
  for (const token of tokens) {
    if (nameTokens.some((candidate) => candidate === token)) score += SERVER_NAME_WEIGHT
    else if (nameTokens.some((candidate) => candidate.includes(token))) score += SERVER_NAME_WEIGHT / 2
    else if (descriptionTokens.some((candidate) => candidate === token)) score += SERVER_DESCRIPTION_WEIGHT
    else if (descriptionTokens.some((candidate) => candidate.includes(token))) score += SERVER_DESCRIPTION_WEIGHT / 2
    else if (toolNameTokens.some((candidate) => candidate === token)) score += SERVER_TOOL_WEIGHT
    else if (toolNameTokens.some((candidate) => candidate.includes(token))) score += SERVER_TOOL_WEIGHT / 2
  }
  if (score === 0) return 0
  if (server.serverName.toLowerCase() === joined) score += EXACT_WEIGHT * 2
  else if (server.serverName.toLowerCase().includes(joined)) score += SUBSTRING_WEIGHT
  return Math.round(score)
}

/**
 * Clamp a requested limit into the accepted range.
 * @param value - requested limit, possibly absent or invalid.
 * @returns An integer between 1 and {@link MAX_SEARCH_LIMIT}.
 */
export function clampLimit(value) {
  const numeric = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : DEFAULT_SEARCH_LIMIT
  return Math.min(MAX_SEARCH_LIMIT, Math.max(1, numeric))
}

/**
 * Collapse whitespace and bound one description for a result line.
 * @param text - description text.
 * @param limit - maximum characters.
 * @returns The bounded single-line text.
 */
export function truncateText(text, limit = 160) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value
}
