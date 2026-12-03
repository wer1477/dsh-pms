/**
 * Which MCP tools this session has already asked for, and the session-log record
 * that keeps the answer across `--resume`.
 *
 * Disclosure is the only state the lazy path keeps: a tool is callable exactly
 * while its name is in this set. The store lives on the host plane and is keyed
 * by **session id**, not by Agent mount, so a working-directory change (which
 * disposes and remounts the Agent's adapters) does not silently take the tools
 * away again.
 *
 * ## Source identity
 *
 * A public tool name is not enough to authorize a tool after a restore. Holding
 * the session id constant, replacing the same-named project server (or moving
 * the working directory) would otherwise reconnect the new source and grant its
 * same-named tool. Every v2 disclosure therefore carries
 * `{ toolName, serverName, serverIdentity }`: the hash computed by
 * `mcp-identity` from the canonical source and the connection-relevant config.
 * Only a tool whose current server identity exactly matches this record may be
 * reconnected or granted.
 *
 * Version 1 (names only) remains parseable so an old session log can still be
 * inspected, but it is never hydrated, never reconnected and never granted. It
 * has no reliable source; the user must disclose again through `mcp_search`.
 *
 * The records contain no configuration, command, URL, header, environment value
 * or credential — only the public tool name, the server name and an irreversible
 * digest.
 *
 * @module dsh-pms/mcp-disclosure
 */
import { isIdentityDigest } from './mcp-identity.js'

/** Session record type owned by this plugin. */
export const DISCLOSURE_RECORD = 'plugin:dsh-pms/mcp-disclosure'
/** Payload version written by this plugin. */
export const DISCLOSURE_VERSION = 2
/** Version accepted only for parsing, never for authorization. */
export const LEGACY_DISCLOSURE_VERSION = 1

/**
 * Create one process-wide disclosure store.
 * @param options - optional `persist(sessionId, addedEntries)` sink and `onError`.
 * @returns The store.
 */
export function createDisclosureStore(options = {}) {
  const persist = typeof options.persist === 'function' ? options.persist : undefined
  const onError = typeof options.onError === 'function' ? options.onError : () => {}
  /** session id → Map(public tool name → entry). */
  const bySession = new Map()
  /** session id → live name Set handed to the `when` predicate. */
  const namesBySession = new Map()

  /**
   * The entry map of one session, created on first use.
   * @param sessionId - session identity.
   * @returns A live Map owned by the store.
   */
  const mapOf = (sessionId) => {
    const key = String(sessionId ?? '')
    let map = bySession.get(key)
    if (map === undefined) {
      map = new Map()
      bySession.set(key, map)
    }
    if (!namesBySession.has(key)) namesBySession.set(key, new Set())
    return map
  }

  /**
   * The live name Set of one session, kept in sync with its entry Map.
   * @param sessionId - session identity.
   * @returns A live Set.
   */
  const namesOf = (sessionId) => {
    mapOf(sessionId)
    return namesBySession.get(String(sessionId ?? ''))
  }

  /**
   * Merge identity-bearing entries into one session without persistence.
   * @param sessionId - session identity.
   * @param entries - disclosure entries.
   * @param options - `{ requireIdentity }`; restoration must not accept a bare name.
   * @returns Names that were newly added or whose identity changed.
   */
  const merge = (sessionId, entries, options = {}) => {
    const requireIdentity = options.requireIdentity === true
    const map = mapOf(sessionId)
    const changed = []
    for (const raw of entries ?? []) {
      const entry = normalizeEntry(raw)
      if (entry === undefined) continue
      if (requireIdentity && entry.serverIdentity === undefined) continue
      const names = namesOf(sessionId)
      const existing = map.get(entry.toolName)
      if (existing === undefined) {
        map.set(entry.toolName, entry)
        names.add(entry.toolName)
        changed.push(entry.toolName)
        continue
      }
      if (entry.serverIdentity === undefined) continue
      if (existing.serverIdentity === entry.serverIdentity
        && existing.serverName === entry.serverName) continue
      map.set(entry.toolName, entry)
      names.add(entry.toolName)
      changed.push(entry.toolName)
    }
    return changed
  }

  return {
    /**
     * The name Set backing one session, created on first use.
     * @param sessionId - session identity.
     * @returns A live Set; callers may read it but must add through {@link add}.
     */
    of(sessionId) {
      return namesOf(sessionId)
    },

    /**
     * Disclose tools, reporting only the names that were new or re-bound.
     * @param sessionId - session identity.
     * @param entries - public names or `{ toolName, serverName, serverIdentity }` records.
     * @returns The names actually added or re-bound.
     */
    add(sessionId, entries) {
      const added = merge(sessionId, entries)
      if (added.length > 0 && persist !== undefined) {
        const records = added
          .map((name) => this.entryOf(sessionId, name))
          .filter((entry) => entry !== undefined && entry.serverName !== undefined && entry.serverIdentity !== undefined)
        if (records.length > 0) {
          try {
            persist(String(sessionId ?? ''), records)
          } catch (error) {
            onError(error)
          }
        }
      }
      return added
    },

    /**
     * Union already-known v2 records into one session, used when replaying a
     * session log. No persistence callback runs: the record is the source, not
     * a new disclosure. Entries without a source identity are ignored.
     * @param sessionId - session identity.
     * @param entries - v2 disclosure records.
     * @returns The names actually added or re-bound.
     */
    hydrate(sessionId, entries) {
      return merge(sessionId, entries, { requireIdentity: true })
    },

    /**
     * Disclosed names of one session.
     * @param sessionId - session identity.
     * @returns A sorted copy.
     */
    list(sessionId) {
      return [...mapOf(sessionId).keys()].sort()
    },

    /**
     * Complete identity-bearing records of one session.
     * @param sessionId - session identity.
     * @returns A sorted copy.
     */
    entries(sessionId) {
      return [...mapOf(sessionId).values()]
        .filter((entry) => entry.serverName !== undefined && entry.serverIdentity !== undefined)
        .sort((left, right) => left.toolName.localeCompare(right.toolName))
    },

    /**
     * How many tools one session has disclosed.
     * @param sessionId - session identity.
     * @returns The count.
     */
    size(sessionId) {
      return mapOf(sessionId).size
    },

    /**
     * The source identity recorded for one tool.
     * @param sessionId - session identity.
     * @param toolName - public tool name.
     * @returns The digest, or `undefined` when unknown or legacy.
     */
    identityOf(sessionId, toolName) {
      return mapOf(sessionId).get(String(toolName ?? ''))?.serverIdentity
    },

    /**
     * The complete entry recorded for one tool.
     * @param sessionId - session identity.
     * @param toolName - public tool name.
     * @returns `{ toolName, serverName, serverIdentity }`, or `undefined`.
     */
    entryOf(sessionId, toolName) {
      const entry = mapOf(sessionId).get(String(toolName ?? ''))
      if (entry === undefined || entry.serverName === undefined || entry.serverIdentity === undefined) {
        return undefined
      }
      return { ...entry }
    },

    /**
     * Drop the disclosure of one tool, used when its source identity changes.
     * @param sessionId - session identity.
     * @param toolName - public tool name.
     * @returns True when a record was removed.
     */
    forgetTool(sessionId, toolName) {
      const name = String(toolName ?? '')
      namesOf(sessionId).delete(name)
      return mapOf(sessionId).delete(name)
    },

    /**
     * Replace a session's set, used when replaying a known outcome.
     * @param sessionId - session identity.
     * @param entries - public names or disclosure records.
     */
    replace(sessionId, entries) {
      const key = String(sessionId ?? '')
      const map = new Map()
      const names = new Set()
      for (const raw of entries ?? []) {
        const entry = normalizeEntry(raw)
        if (entry === undefined) continue
        map.set(entry.toolName, entry)
        names.add(entry.toolName)
      }
      bySession.set(key, map)
      namesBySession.set(key, names)
    },

    /**
     * Drop one session's state.
     * @param sessionId - session identity.
     */
    forget(sessionId) {
      const key = String(sessionId ?? '')
      bySession.delete(key)
      namesBySession.delete(key)
    }
  }
}

/**
 * Normalize one store entry.
 *
 * A bare string keeps the in-process set working for tests and older callers,
 * but it has no `serverIdentity` and is never persisted or restored.
 *
 * @param value - string or object entry.
 * @returns A normalized entry, or `undefined` when it has no usable name.
 */
function normalizeEntry(value) {
  if (typeof value === 'string') {
    return value.length === 0 ? undefined : { toolName: value }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const toolName = value.toolName ?? value.name ?? value.tool
  if (typeof toolName !== 'string' || toolName.length === 0) return undefined
  const serverName = value.serverName ?? value.server
  const serverIdentity = value.serverIdentity
  return {
    toolName,
    ...typeof serverName === 'string' && serverName.length > 0 ? { serverName } : {},
    ...isIdentityDigest(serverIdentity) ? { serverIdentity } : {}
  }
}

/**
 * Read every v2 disclosure record and the legacy names from a restored log.
 *
 * - v2 records are validated field by field; a later record for the same tool
 *   wins, so a re-disclosure after a source change is the effective one.
 * - v1 records contribute names only to `legacyNames`; the caller must not
 *   hydrate, connect or grant them.
 * - Required records, foreign types, future versions and malformed payloads are
 *   ignored rather than trusted.
 *
 * @param events - `session.snapshotEvents()` or any event list.
 * @returns `{ tools, legacyNames, invalid }`.
 */
export function readDisclosureRecords(events) {
  const tools = new Map()
  const legacyNames = new Set()
  let invalid = 0
  for (const event of events ?? []) {
    if (event?.ignorable !== true || event?.type !== DISCLOSURE_RECORD) continue
    const data = event.data
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
      invalid += 1
      continue
    }
    if (data.version === LEGACY_DISCLOSURE_VERSION || data.version === undefined) {
      if (!Array.isArray(data.tools)) {
        invalid += 1
        continue
      }
      for (const name of data.tools) {
        if (typeof name === 'string' && name.length > 0) legacyNames.add(name)
      }
      continue
    }
    if (data.version !== DISCLOSURE_VERSION || !Array.isArray(data.tools)) {
      invalid += 1
      continue
    }
    for (const item of data.tools) {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) {
        invalid += 1
        continue
      }
      const toolName = item.toolName
      const serverName = item.serverName
      const serverIdentity = item.serverIdentity
      if (typeof toolName !== 'string' || toolName.length === 0
        || typeof serverName !== 'string' || serverName.length === 0
        || !isIdentityDigest(serverIdentity)) {
        invalid += 1
        continue
      }
      tools.set(toolName, { toolName, serverName, serverIdentity })
    }
  }
  return {
    tools: [...tools.values()].sort((left, right) => left.toolName.localeCompare(right.toolName)),
    legacyNames: [...legacyNames].sort(),
    invalid
  }
}

/**
 * Read every disclosed tool name from a restored session log.
 *
 * This is a compatibility reader: it includes v1 names so an old log remains
 * inspectable. It is **not** an authorization source — the progressive mount
 * restores only {@link readDisclosureRecords}.tools.
 *
 * @param events - event list.
 * @returns A sorted, de-duplicated name list.
 */
export function readDisclosedNames(events) {
  const { tools, legacyNames } = readDisclosureRecords(events)
  return [...new Set([...legacyNames, ...tools.map((tool) => tool.toolName)])].sort()
}

/**
 * Build the payload of one disclosure record.
 *
 * Complete identity-bearing entries are written as v2. A caller that only has
 * bare names falls back to the historical v1 payload so an old integration can
 * still append a readable (never restorable) event; production disclosure always
 * passes v2 records.
 *
 * @param entries - disclosure records, or legacy names.
 * @returns A v2 payload, or a v1 payload when no record carries an identity.
 */
export function disclosurePayload(entries) {
  const byName = new Map()
  const legacy = new Set()
  for (const raw of entries ?? []) {
    const entry = normalizeEntry(raw)
    if (entry === undefined) continue
    if (entry.serverName === undefined || entry.serverIdentity === undefined) {
      legacy.add(entry.toolName)
      continue
    }
    byName.set(entry.toolName, {
      toolName: entry.toolName,
      serverName: entry.serverName,
      serverIdentity: entry.serverIdentity
    })
  }
  if (byName.size === 0 && legacy.size > 0) {
    return { version: LEGACY_DISCLOSURE_VERSION, tools: [...legacy].sort() }
  }
  return {
    version: DISCLOSURE_VERSION,
    tools: [...byName.values()].sort((left, right) => left.toolName.localeCompare(right.toolName))
  }
}

/**
 * Convenience reader for the restorable half of a session log.
 * @param events - event list.
 * @returns Validated v2 records, sorted by tool name.
 */
export function readDisclosedTools(events) {
  return readDisclosureRecords(events).tools
}
