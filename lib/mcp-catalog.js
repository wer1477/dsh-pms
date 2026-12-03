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
 * @module dsh-pms/mcp-catalog
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { sanitizeCacheName } from './platform.js'

/* Kept for callers of the pre-platform API; the implementation lives in platform. */
export { resolveDshHome } from './platform.js'

/** Cache format version; a version-1 record is upgraded on read. */
const CACHE_VERSION = 2
/** Longest description kept per tool, so one verbose server cannot fill the cache. */
const DESCRIPTION_LIMIT = 256
/** Most tools kept per server. */
const TOOL_LIMIT = 512

/**
 * Cache file of one server.
 * @param dshHome - absolute harness home.
 * @param serverName - stable server name.
 * @returns Absolute cache path.
 */
export function catalogPath(dshHome, serverName) {
  return join(dshHome, 'cache', 'dsh-pms', 'catalog', `${sanitizeCacheName(serverName)}.json`)
}

/**
 * Read a cached catalog record.
 *
 * A version-1 record (names only) is upgraded in place on read, so an existing
 * cache keeps working and gains descriptions the next time the server connects
 * or is probed.
 * @param dshHome - absolute harness home.
 * @param serverName - stable server name.
 * @returns The record, or `undefined` when absent or unusable.
 */
export function readCatalog(dshHome, serverName) {
  try {
    const record = JSON.parse(readFileSync(catalogPath(dshHome, serverName), 'utf8'))
    if (record?.serverName !== serverName) return undefined
    if (record.version === 1 && Array.isArray(record.toolNames)) {
      const tools = namesToTools(record.toolNames)
      return { ...record, version: CACHE_VERSION, tools, toolNames: tools.map((tool) => tool.name) }
    }
    if (record?.version !== CACHE_VERSION || !Array.isArray(record.tools)) return undefined
    return { ...record, toolNames: record.tools.map((tool) => tool.name) }
  } catch {
    return undefined
  }
}

/**
 * Write a catalog record, ignoring an unwritable cache.
 * @param dshHome - absolute harness home.
 * @param record - record to persist.
 * @returns True when the record reached the disk.
 */
export function writeCatalog(dshHome, record) {
  try {
    const path = catalogPath(dshHome, record.serverName)
    mkdirSync(join(dshHome, 'cache', 'dsh-pms', 'catalog'), { recursive: true })
    writeFileSync(path, `${JSON.stringify({ version: CACHE_VERSION, ...record }, null, 2)}\n`, 'utf8')
    return true
  } catch {
    return false
  }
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
 * A probe reports names only, so descriptions stay empty until the server is
 * connected once and {@link recordFromDefinitions} replaces the record.
 * @param serverName - stable server name.
 * @param transport - `{kind, endpoint}` description of the transport.
 * @param result - `probeServer` outcome.
 * @returns The record to cache.
 */
export function recordFromProbe(serverName, transport, result) {
  const fetchedAt = new Date().toISOString()
  if (result?.ok === true) {
    const tools = namesToTools(result.toolNames)
    return {
      serverName,
      transport,
      fetchedAt,
      ok: true,
      tools,
      toolNames: tools.map((tool) => tool.name),
      truncated: result.truncated === true,
      serverInfo: result.serverInfo
    }
  }
  return {
    serverName,
    transport,
    fetchedAt,
    ok: false,
    stage: result?.stage,
    message: result?.message,
    tools: [],
    toolNames: []
  }
}

/**
 * Build a cache record from a connected server's definitions.
 * @param serverName - stable server name.
 * @param transport - `{kind, endpoint}` description of the transport.
 * @param catalog - `{ tools }` as returned by {@link catalogFromDefinitions}.
 * @returns The record to cache.
 */
export function recordFromDefinitions(serverName, transport, catalog) {
  const tools = Array.isArray(catalog?.tools) ? catalog.tools.slice(0, TOOL_LIMIT) : []
  return {
    serverName,
    transport,
    fetchedAt: new Date().toISOString(),
    ok: true,
    tools,
    toolNames: tools.map((tool) => tool.name),
    truncated: tools.length >= TOOL_LIMIT
  }
}

/**
 * Turn a bare name list into catalog entries.
 * @param names - tool names.
 * @returns Entries with empty descriptions.
 */
function namesToTools(names) {
  return (Array.isArray(names) ? names : [])
    .filter((name) => typeof name === 'string' && name.length > 0)
    .slice(0, TOOL_LIMIT)
    .map((name) => ({ name, description: '', paramKeys: [] }))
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
