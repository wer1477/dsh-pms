/**
 * The MCP tool catalog: what each server offers, cached so a gateway tool can
 * describe itself without connecting.
 *
 * A probe (`probeServer`) connects, lists, and closes without reserving the
 * server namespace or registering anything, so it is safe to run from a settings
 * page. Its result is cached on disk because the whole point of progressive
 * loading is that the session start does not pay for a connection.
 *
 * @module dsh-pms/mcp-catalog
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Cache format version; a mismatch discards the record. */
const CACHE_VERSION = 1

/**
 * Resolve the harness home the way the rest of the harness does.
 * @param env - environment supplying `DSH_HOME` and `HOME`.
 * @returns Absolute harness home.
 */
export function resolveDshHome(env = process.env) {
  const configured = env?.DSH_HOME
  if (typeof configured === 'string' && configured.trim().length > 0) return configured.trim()
  return join(env?.HOME ?? '', '.dsh')
}

/**
 * Cache file of one server.
 * @param dshHome - absolute harness home.
 * @param serverName - stable server name.
 * @returns Absolute cache path.
 */
export function catalogPath(dshHome, serverName) {
  return join(dshHome, 'cache', 'dsh-pms', 'catalog', `${sanitize(serverName)}.json`)
}

/**
 * Read a cached catalog record.
 * @param dshHome - absolute harness home.
 * @param serverName - stable server name.
 * @returns The record, or `undefined` when absent or unusable.
 */
export function readCatalog(dshHome, serverName) {
  try {
    const record = JSON.parse(readFileSync(catalogPath(dshHome, serverName), 'utf8'))
    if (record?.version !== CACHE_VERSION || record.serverName !== serverName) return undefined
    if (!Array.isArray(record.toolNames)) return undefined
    return record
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
 * Build a cache record from a probe outcome.
 * @param serverName - stable server name.
 * @param transport - `{kind, endpoint}` description of the transport.
 * @param result - `probeServer` outcome.
 * @returns The record to cache.
 */
export function recordFromProbe(serverName, transport, result) {
  const fetchedAt = new Date().toISOString()
  if (result?.ok === true) {
    return {
      serverName,
      transport,
      fetchedAt,
      ok: true,
      toolNames: result.toolNames,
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
    toolNames: []
  }
}

/**
 * Replace every character a file name must not carry.
 * @param name - server name.
 * @returns A safe file stem.
 */
function sanitize(name) {
  return String(name).replace(/[^A-Za-z0-9_.-]/g, '_')
}
