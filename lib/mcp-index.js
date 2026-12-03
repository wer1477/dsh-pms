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

/** CJK character ranges: kana, unified ideographs, compatibility and extensions. */
const CJK_CHARACTER = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]|[\u{20000}-\u{2fa1f}]/u
/** One ASCII word or one contiguous CJK run. */
const TOKEN_PATTERN = /[a-z0-9]+|[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u{20000}-\u{2fa1f}]+/giu

/**
 * Split text into comparable lowercase tokens.
 *
 * English, digits and underscores keep the historical behaviour: punctuation
 * separates words, the whole lowercase run is kept, and a camelCase run also
 * contributes its boundary parts (`webSearch` adds `web` and `search`). The
 * whole token still participates in substring and raw-name matches.
 *
 * A contiguous CJK run contributes its single characters, every adjacent
 * bigram, and the run itself. That makes pure Chinese queries match Chinese
 * descriptions (`搜索` vs `搜索论文`) without a dictionary dependency, while a
 * mixed query keeps its ASCII terms.
 *
 * @param text - text to tokenize.
 * @returns Non-empty tokens in text order.
 */
export function tokenize(text) {
  const raw = String(text ?? '')
  const tokens = []
  const seen = new Set()
  const push = (token) => {
    if (token.length === 0 || seen.has(token)) return
    seen.add(token)
    tokens.push(token)
  }
  for (const match of raw.matchAll(TOKEN_PATTERN)) {
    const run = match[0]
    if (!CJK_CHARACTER.test(run)) {
      const lower = run.toLowerCase()
      push(lower)
      for (const part of camelParts(run)) {
        const token = part.toLowerCase()
        if (token !== lower) push(token)
      }
      continue
    }
    const characters = Array.from(run)
    for (const character of characters) push(character)
    for (let index = 0; index + 1 < characters.length; index += 1) {
      push(characters[index] + characters[index + 1])
    }
    if (characters.length > 2) push(run)
  }
  return tokens
}

/**
 * Split one ASCII run at camel boundaries.
 *
 * A short lowercase prefix is left attached so a name like `arXiv` keeps its
 * existing token; normal identifiers (`webSearch`, `getCodeContext`,
 * `URLParser`) yield their parts in addition to the whole lowercased run.
 * @param run - one ASCII run.
 * @returns The whole run is added by the caller; these are its parts.
 */
function camelParts(run) {
  const prepared = run.replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
  const parts = []
  for (const chunk of prepared.split(' ')) {
    let start = 0
    for (let index = 1; index < chunk.length; index += 1) {
      const character = chunk[index]
      const previous = chunk[index - 1]
      const boundary = character >= 'A' && character <= 'Z'
        && ((previous >= 'a' && previous <= 'z') || (previous >= '0' && previous <= '9'))
        && index - start >= 3
      if (!boundary) continue
      parts.push(chunk.slice(start, index))
      start = index
    }
    parts.push(chunk.slice(start))
  }
  return parts.filter((part) => part.length > 0)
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
    const serverIdentity = typeof source?.serverIdentity === 'string'
      ? source.serverIdentity
      : typeof source?.serverIdentity?.identity === 'string' ? source.serverIdentity.identity : undefined
    const toolNames = []
    for (const entry of entries) {
      const rawName = entry?.name
      if (typeof rawName !== 'string' || rawName.length === 0) continue
      toolNames.push(rawName)
      const serverName = String(source?.serverName ?? '')
      tools.push({
        publicName: `mcp__${serverName}__${rawName}`,
        serverName,
        rawName,
        ...serverIdentity === undefined ? {} : { serverIdentity },
        description: typeof entry?.description === 'string' ? entry.description : '',
        paramKeys: Array.isArray(entry?.paramKeys) ? entry.paramKeys.filter((key) => typeof key === 'string') : []
      })
    }
    servers.push({
      serverName: String(source?.serverName ?? ''),
      kind: source?.kind === 'global' ? 'global' : 'project',
      sourcePath: source?.sourcePath ?? null,
      ...serverIdentity === undefined ? {} : { serverIdentity },
      description: typeof source?.description === 'string' ? source.description : null,
      connected: source?.connected === true,
      ...source?.stale === true ? { stale: true } : {},
      ...(source?.probeStatus === 'ok' || source?.probeStatus === 'failed' ? { probeStatus: source.probeStatus } : {}),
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
