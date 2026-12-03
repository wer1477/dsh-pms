/**
 * The MCP tool catalog: what each server offers, cached so the lazy index can
 * answer without connecting.
 *
 * A probe (`probeServer`) connects, lists, and closes without reserving the
 * server namespace or registering anything, so it is safe to run from a settings
 * page. Its result is cached on disk because the whole point of lazy loading is
 * that session start does not pay for a connection.
 *
 * A profile row needs no probe: its client is already connected and its tools
 * are on `ctx.tools`, so {@link catalogFromDefinitions} reads the live registry
 * instead of re-using a configuration that still holds unevaluated `!!js`
 * expressions.
 *
 * ## Cache identity
 *
 * A cache is addressed by {@link serverIdentityOf}, never by a bare server name:
 * two workspaces can both declare `remote`, and a replaced row can point at a
 * different command or URL. The file name is a portable prefix plus a digest,
 * and the record carries the same identity. A read that does not match the
 * requested identity is treated as absent, so an old cache can never attach
 * itself to a new source.
 *
 * Records use `version: 3`. The pre-identity format (`version: 1` / `2`, stored
 * as `<serverName>.json`) is deliberately **not read and not migrated**: it has
 * no source binding, so trusting it would reintroduce the cross-workspace leak.
 * New writes only go to the identity-addressed path.
 *
 * A failed probe is a state of the same record, not a replacement catalog: the
 * last successful tools stay available while `probeStatus`, `lastProbeAt`,
 * `lastProbeError` and `lastProbeStage` describe the failed attempt. A complete
 * first failure still has `ok: false` and no tools.
 *
 * @module dsh-pms/mcp-catalog
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWrite } from './atomic-write.js'
import { isServerIdentity } from './mcp-identity.js'
import { sanitizeCacheName } from './platform.js'

/* Kept for callers of the pre-platform API; the implementation lives in platform. */
export { resolveDshHome } from './platform.js'
/* The cache API is identity-addressed; re-export the builder for its callers. */
export { configFingerprint, isServerIdentity, serverIdentityOf, sourceIdentityOf } from './mcp-identity.js'

/** Cache format version; pre-identity versions are not read. */
export const CATALOG_VERSION = 3
/** Internal alias used by every record builder. */
const CACHE_VERSION = CATALOG_VERSION
/** Longest description kept per tool, so one verbose server cannot fill the cache. */
const DESCRIPTION_LIMIT = 256
/** Most tools kept per server. */
const TOOL_LIMIT = 512
/** Longest unbound server-name prefix in one cache file name. */
const CACHE_PREFIX_LIMIT = 64
/** Characters of the identity digest kept in one cache file name. */
const CACHE_DIGEST_LIMIT = 32
/** Longest probe error kept, so one verbose failure cannot fill the cache. */
const ERROR_LIMIT = 1024
/** A catalog older than this is still usable but marked stale. */
export const DEFAULT_CATALOG_TTL_MS = 7 * 24 * 60 * 60 * 1000
/** Transport names a cache may retain; anything else is reduced to `unknown`. */
const KNOWN_TRANSPORTS = new Set(['stdio', 'streamable-http', 'sse', 'http', 'https', 'websocket', 'ws', 'wss', 'unknown'])

/**
 * Cache file of one server identity.
 *
 * The prefix is lowercased after sanitization, so `Foo` and `foo` share a
 * prefix but never a complete path: the identity digest incorporates the exact
 * server name and source. The digest also prevents a Windows reserved name from
 * being the whole stem, and keeps the path portable.
 *
 * @param dshHome - absolute harness home.
 * @param identity - `serverIdentityOf` result, or a digest string.
 * @returns Absolute cache path.
 */
export function catalogPath(dshHome, identity) {
  const parts = identity !== null && typeof identity === 'object' ? identity : { identity }
  const prefix = Array.from(sanitizeCacheName(String(parts.serverName ?? 'server').toLowerCase()))
    .slice(0, CACHE_PREFIX_LIMIT)
    .join('')
    .replace(/[. ]+$/u, '') || 'server'
  const digest = typeof parts.identity === 'string' && /^[a-f0-9]{64}$/i.test(parts.identity)
    ? parts.identity.toLowerCase()
    : 'invalid'
  return join(
    dshHome,
    'cache',
    'dsh-pms',
    'catalog',
    `${prefix}-${digest.slice(0, CACHE_DIGEST_LIMIT)}.json`
  )
}

/**
 * The pre-identity cache path, kept only so migration tests and docs can refer
 * to the file this version deliberately ignores.
 * @param dshHome - absolute harness home.
 * @param serverName - server name.
 * @returns Absolute legacy path.
 */
export function legacyCatalogPath(dshHome, serverName) {
  return join(dshHome, 'cache', 'dsh-pms', 'catalog', `${sanitizeCacheName(serverName)}.json`)
}

/**
 * Read a cached catalog record.
 *
 * The complete structure and every identity field are validated. A record for a
 * different identity, an old version, a truncated write or an unsupported shape
 * is indistinguishable from a missing cache to callers.
 *
 * @param dshHome - absolute harness home.
 * @param identity - `serverIdentityOf` result.
 * @param options - `{ now, ttlMs }` for deterministic staleness checks.
 * @returns The record with a `stale` flag, or `undefined` when unusable.
 */
export function readCatalog(dshHome, identity, options = {}) {
  if (typeof dshHome !== 'string' || dshHome.length === 0) return undefined
  if (!isServerIdentity(identity)) return undefined
  let raw
  try {
    raw = JSON.parse(readFileSync(catalogPath(dshHome, identity), 'utf8'))
  } catch {
    return undefined
  }
  const record = validateRecord(raw, identity)
  if (record === undefined) return undefined
  return { ...record, stale: isCatalogStale(record, options) }
}

/**
 * Write a catalog record, ignoring an unwritable cache.
 *
 * Only known fields are projected onto disk. In particular, no configuration,
 * endpoint, command, argument, header or environment value can be written even
 * if a caller accidentally passes one in the record.
 *
 * @param dshHome - absolute harness home.
 * @param record - record to persist.
 * @returns True when the record reached the disk.
 */
export function writeCatalog(dshHome, record) {
  try {
    if (typeof dshHome !== 'string' || dshHome.length === 0) return false
    const normalized = normalizeRecord(record)
    if (normalized === undefined) return false
    atomicWrite(catalogPath(dshHome, normalized), `${JSON.stringify(normalized, null, 2)}\n`)
    return true
  } catch {
    return false
  }
}

/**
 * Whether a record's last successful catalog is older than its budget.
 * @param record - validated catalog record.
 * @param options - `{ now, ttlMs }`.
 * @returns True when a successful fetch exists and is older than the budget.
 */
export function isCatalogStale(record, options = {}) {
  if (typeof record?.fetchedAt !== 'string') return false
  const fetched = Date.parse(record.fetchedAt)
  if (!Number.isFinite(fetched)) return false
  const now = options.now ?? Date.now()
  const ttl = typeof options.ttlMs === 'number' && Number.isFinite(options.ttlMs)
    ? options.ttlMs
    : DEFAULT_CATALOG_TTL_MS
  return now - fetched > ttl
}

/**
 * Read one server's catalog off already-registered definitions.
 *
 * A profile row's real client connects at activation and registers its tools on
 * `ctx.tools`, so the live registry is the authoritative catalog for those rows —
 * no probe, and above all no re-mount: their configuration still carries
 * unevaluated `!!js` expressions that only the loader can resolve.
 *
 * @param serverName - stable server name.
 * @param definitions - definitions from the relevant tool view.
 * @param reserved - extra names to ignore (legacy gateway tools or plugin tools).
 * @param ownerOf - optional resolver used for a mixed global view; a hidden
 *   single-server scope is already exact and needs no resolver.
 * @returns `{ toolNames, tools }` in name order.
 */
export function catalogFromDefinitions(serverName, definitions, reserved = [], ownerOf) {
  const prefix = `mcp__${serverName}__`
  const skip = new Set(reserved)
  const tools = []
  for (const definition of definitions ?? []) {
    const name = definition?.name
    if (typeof name !== 'string' || !name.startsWith(prefix)) continue
    if (skip.has(name)) continue
    if (typeof ownerOf === 'function') {
      const owner = ownerOf(definition)
      const ownerName = typeof owner === 'string' ? owner : owner?.serverName
      if (ownerName !== serverName) continue
    }
    const rawName = name.slice(prefix.length)
    if (rawName.length === 0) continue
    tools.push(toolRecord(rawName, definition.description, definition.parameters))
  }
  tools.sort((left, right) => left.name.localeCompare(right.name))
  const kept = tools.slice(0, TOOL_LIMIT)
  return { toolNames: kept.map((tool) => tool.name), tools: kept }
}

/**
 * Build a cache record from a probe outcome.
 *
 * A failure never erases the last successful catalog. When `previous` belongs to
 * the same identity, its tools and `fetchedAt` are kept and the failure is
 * recorded in the separate probe-status fields. A probe reports names only, so
 * descriptions stay empty until the server is connected once and
 * {@link recordFromDefinitions} replaces the record.
 *
 * @param identity - `serverIdentityOf` result.
 * @param transport - `{ kind }` description of the transport.
 * @param result - `probeServer` outcome.
 * @param previous - a previously read record for the same identity.
 * @returns The record to cache.
 */
export function recordFromProbe(identity, transport, result, previous) {
  const header = identityHeader(identity)
  const transportSummary = transportRecord(transport)
  const now = new Date().toISOString()
  if (result?.ok === true) {
    const tools = namesToTools(result.toolNames)
    const truncated = result.truncated === true
      || (Array.isArray(result.toolNames) && result.toolNames.length > TOOL_LIMIT)
    return successRecord(header, transportSummary, tools, truncated, now)
  }
  const kept = sameIdentity(previous, header) ? previous : undefined
  const fetchedAt = typeof kept?.fetchedAt === 'string' ? kept.fetchedAt : null
  const tools = fetchedAt === null ? [] : cloneTools(kept?.tools)
  const message = boundedError(result?.message ?? result?.lastProbeError ?? 'probe failed')
  const stage = typeof result?.stage === 'string'
    ? result.stage
    : typeof result?.lastProbeStage === 'string' ? result.lastProbeStage : null
  return {
    ...header,
    transport: transportSummary,
    fetchedAt,
    ok: fetchedAt !== null,
    probeStatus: 'failed',
    lastProbeAt: now,
    lastProbeError: message,
    lastProbeStage: stage,
    stage,
    message,
    tools,
    toolNames: tools.map((tool) => tool.name),
    truncated: fetchedAt !== null && kept?.truncated === true
  }
}

/**
 * Build a cache record from a connected server's definitions.
 * @param identity - `serverIdentityOf` result.
 * @param transport - `{ kind }` description of the transport.
 * @param catalog - `{ tools }` as returned by {@link catalogFromDefinitions}.
 * @returns The record to cache.
 */
export function recordFromDefinitions(identity, transport, catalog) {
  const header = identityHeader(identity)
  const tools = cloneTools(Array.isArray(catalog?.tools) ? catalog.tools.slice(0, TOOL_LIMIT) : [])
  return successRecord(header, transportRecord(transport), tools, tools.length >= TOOL_LIMIT, new Date().toISOString())
}

/**
 * Build the successful half of a record.
 * @param header - identity fields.
 * @param transport - normalized transport.
 * @param tools - validated tools.
 * @param truncated - whether the list was bounded.
 * @param now - fetch timestamp.
 * @returns A complete success record.
 */
function successRecord(header, transport, tools, truncated, now) {
  return {
    ...header,
    transport,
    fetchedAt: now,
    ok: true,
    probeStatus: 'ok',
    lastProbeAt: now,
    lastProbeError: null,
    lastProbeStage: null,
    stage: null,
    message: null,
    tools,
    toolNames: tools.map((tool) => tool.name),
    truncated
  }
}

/**
 * Validate and normalize the identity fields of a builder input.
 * @param identity - candidate `serverIdentityOf` result.
 * @returns A shallow copy with only the identity fields.
 * @throws When the identity is incomplete.
 */
function identityHeader(identity) {
  if (!isServerIdentity(identity)) throw new TypeError('a complete MCP server identity is required')
  return {
    serverName: identity.serverName,
    kind: identity.kind,
    sourceIdentity: identity.sourceIdentity,
    configHash: identity.configHash,
    identity: identity.identity
  }
}

/**
 * Whether a previous record belongs to the same identity.
 * @param record - previous read record.
 * @param header - current identity fields.
 * @returns True when every identity field agrees.
 */
function sameIdentity(record, header) {
  return record !== null && typeof record === 'object'
    && record.serverName === header.serverName
    && record.kind === header.kind
    && record.identity === header.identity
    && record.sourceIdentity === header.sourceIdentity
    && record.configHash === header.configHash
}

/**
 * Project a transport description onto the only field a cache may keep.
 * @param transport - `{ kind }`, a string, or anything else.
 * @returns `{ kind }` with a string kind, or null.
 */
function transportRecord(transport) {
  const kind = typeof transport === 'string'
    ? transport
    : typeof transport?.kind === 'string' ? transport.kind : undefined
  if (kind === undefined || kind.length === 0) return null
  return { kind: KNOWN_TRANSPORTS.has(kind) ? kind : 'unknown' }
}

/**
 * Bound a probe error to one redacted-looking line.
 * @param value - error text or Error.
 * @returns A bounded string.
 */
function boundedError(value) {
  const text = value instanceof Error ? value.message : String(value ?? 'probe failed')
  const collapsed = text.replace(/\s+/g, ' ').trim() || 'probe failed'
  return collapsed.length > ERROR_LIMIT ? `${collapsed.slice(0, ERROR_LIMIT - 1)}…` : collapsed
}

/**
 * Copy owned tool records, dropping anything that is not a string-named entry.
 * @param tools - candidate records.
 * @returns A bounded, normalized copy.
 */
function cloneTools(tools) {
  const result = []
  for (const tool of Array.isArray(tools) ? tools : []) {
    if (result.length >= TOOL_LIMIT) break
    if (tool === null || typeof tool !== 'object') continue
    if (typeof tool.name !== 'string' || tool.name.length === 0) continue
    result.push({
      name: tool.name,
      description: typeof tool.description === 'string' ? tool.description : '',
      paramKeys: Array.isArray(tool.paramKeys)
        ? tool.paramKeys.filter((key) => typeof key === 'string').slice(0, 24)
        : []
    })
  }
  return result
}

/**
 * Validate one parsed record against the requested identity.
 * @param raw - parsed JSON value.
 * @param identity - requested identity.
 * @returns A normalized record, or `undefined` when any field is invalid.
 */
function validateRecord(raw, identity) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  if (raw.version !== CACHE_VERSION) return undefined
  if (!isServerIdentity(raw)) return undefined
  if (raw.serverName !== identity.serverName
    || raw.kind !== identity.kind
    || raw.identity !== identity.identity
    || raw.sourceIdentity !== identity.sourceIdentity
    || raw.configHash !== identity.configHash) return undefined
  if (raw.fetchedAt !== null && !isTimestamp(raw.fetchedAt)) return undefined
  if (raw.probeStatus !== 'ok' && raw.probeStatus !== 'failed') return undefined
  if (raw.lastProbeAt !== null && !isTimestamp(raw.lastProbeAt)) return undefined
  if (raw.lastProbeError !== null && typeof raw.lastProbeError !== 'string') return undefined
  if (raw.lastProbeStage !== null && typeof raw.lastProbeStage !== 'string') return undefined
  if (typeof raw.ok !== 'boolean' || raw.ok !== (raw.fetchedAt !== null)) return undefined
  if (raw.truncated !== true && raw.truncated !== false) return undefined
  if (!Array.isArray(raw.tools) || raw.tools.length > TOOL_LIMIT) return undefined
  const tools = []
  for (const tool of raw.tools) {
    if (tool === null || typeof tool !== 'object' || Array.isArray(tool)) return undefined
    if (typeof tool.name !== 'string' || tool.name.length === 0) return undefined
    if (typeof tool.description !== 'string') return undefined
    if (!Array.isArray(tool.paramKeys) || tool.paramKeys.some((key) => typeof key !== 'string')) return undefined
    tools.push({
      name: tool.name,
      description: tool.description,
      paramKeys: tool.paramKeys.slice(0, 24)
    })
  }
  if (!Array.isArray(raw.toolNames)) return undefined
  const toolNames = tools.map((tool) => tool.name)
  if (raw.toolNames.length !== toolNames.length) return undefined
  if (raw.toolNames.some((name, index) => name !== toolNames[index])) return undefined
  const transport = raw.transport === null
    ? null
    : raw.transport !== null && typeof raw.transport === 'object'
      && typeof raw.transport.kind === 'string' ? { kind: raw.transport.kind } : undefined
  if (transport === undefined) return undefined
  if (raw.probeStatus === 'failed' && typeof raw.lastProbeError !== 'string') return undefined
  if (raw.probeStatus === 'ok' && raw.lastProbeError !== null) return undefined
  const failed = raw.probeStatus === 'failed'
  return {
    version: CACHE_VERSION,
    serverName: raw.serverName,
    kind: raw.kind,
    sourceIdentity: raw.sourceIdentity,
    configHash: raw.configHash,
    identity: raw.identity,
    transport,
    fetchedAt: raw.fetchedAt,
    ok: raw.ok,
    probeStatus: raw.probeStatus,
    lastProbeAt: raw.lastProbeAt,
    lastProbeError: raw.lastProbeError,
    lastProbeStage: raw.lastProbeStage,
    stage: failed ? raw.lastProbeStage : null,
    message: failed ? raw.lastProbeError : null,
    tools,
    toolNames,
    truncated: raw.truncated
  }
}

/**
 * Project a builder record onto the exact on-disk shape.
 * @param record - builder output.
 * @returns A normalized record ready to serialize, or `undefined`.
 */
function normalizeRecord(record) {
  if (!isServerIdentity(record)) return undefined
  if (record.version !== undefined && record.version !== CACHE_VERSION) return undefined
  const transport = transportRecord(record.transport)
  const requestedStatus = record.probeStatus === 'ok' || record.probeStatus === 'failed'
    ? record.probeStatus
    : undefined
  const hasRawTools = Array.isArray(record.tools) && record.tools.length > 0
  const fetchedAt = record.fetchedAt === undefined
    ? (requestedStatus === 'ok' || hasRawTools ? new Date().toISOString() : null)
    : record.fetchedAt === null ? null : record.fetchedAt
  if (fetchedAt !== null && !isTimestamp(fetchedAt)) return undefined
  const probeStatus = fetchedAt === null
    ? 'failed'
    : requestedStatus === 'failed' ? 'failed' : 'ok'
  const hasTools = Array.isArray(record.tools) && record.tools.length > 0
  const tools = hasTools ? cloneTools(record.tools) : namesToTools(record.toolNames)
  if (hasTools && Array.isArray(record.toolNames)) {
    const names = tools.map((tool) => tool.name)
    if (record.toolNames.length < names.length
      || names.some((name, index) => record.toolNames[index] !== name)) return undefined
  }
  const lastProbeAt = record.lastProbeAt === undefined
    ? fetchedAt ?? new Date().toISOString()
    : record.lastProbeAt === null || isTimestamp(record.lastProbeAt) ? record.lastProbeAt : undefined
  if (lastProbeAt === undefined) return undefined
  const lastProbeError = record.lastProbeError === null || record.lastProbeError === undefined
    ? probeStatus === 'failed' ? boundedError(record.message ?? record.stage ?? 'probe failed') : null
    : boundedError(record.lastProbeError)
  if (probeStatus === 'failed' && lastProbeError === null) return undefined
  const stageValue = record.lastProbeStage === undefined ? record.stage : record.lastProbeStage
  const lastProbeStage = typeof stageValue === 'string'
    ? stageValue
    : stageValue === null || stageValue === undefined ? null : undefined
  if (lastProbeStage === undefined) return undefined
  return {
    version: CACHE_VERSION,
    serverName: record.serverName,
    kind: record.kind,
    sourceIdentity: record.sourceIdentity,
    configHash: record.configHash,
    identity: record.identity,
    transport,
    fetchedAt,
    ok: fetchedAt !== null,
    probeStatus,
    lastProbeAt,
    lastProbeError: probeStatus === 'ok' ? null : lastProbeError,
    lastProbeStage: probeStatus === 'ok' ? null : lastProbeStage,
    tools,
    toolNames: tools.map((tool) => tool.name),
    truncated: record.truncated === true
      || (Array.isArray(record.tools) && record.tools.length > TOOL_LIMIT)
      || (Array.isArray(record.toolNames) && record.toolNames.length > TOOL_LIMIT)
  }
}

/**
 * Whether a value is an ISO timestamp parsable by `Date`.
 * @param value - candidate.
 * @returns True for a non-empty parseable string.
 */
function isTimestamp(value) {
  return typeof value === 'string' && value.length > 0 && Number.isFinite(Date.parse(value))
}

/**
 * Turn a bare name list into catalog entries.
 * @param names - tool names.
 * @returns Entries with empty descriptions.
 */
function namesToTools(names) {
  return cloneTools((Array.isArray(names) ? names : [])
    .filter((name) => typeof name === 'string' && name.length > 0)
    .slice(0, TOOL_LIMIT)
    .map((name) => ({ name, description: '', paramKeys: [] })))
}

/**
 * Project one tool onto a bounded catalog entry.
 * @param name - raw tool name.
 * @param description - server-provided description.
 * @param parameters - JSON schema of the input, when the definition carries one.
 * @returns `{ name, description, paramKeys }`.
 */
function toolRecord(name, description, parameters) {
  const text = typeof description === 'string' ? description.replace(/\s+/g, ' ').trim() : ''
  return {
    name,
    description: text.length > DESCRIPTION_LIMIT ? `${text.slice(0, DESCRIPTION_LIMIT - 1)}…` : text,
    paramKeys: parameterKeys(parameters)
  }
}

/**
 * Read the declared input parameter names of one tool definition.
 * @param parameters - JSON schema object, or anything else.
 * @returns The property names, in declaration order.
 */
function parameterKeys(parameters) {
  const properties = parameters?.properties
  if (properties === null || typeof properties !== 'object' || Array.isArray(properties)) return []
  return Object.keys(properties).slice(0, 24)
}
