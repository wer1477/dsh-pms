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
 * Every new name is additionally appended as an `ignorable` plugin record, which
 * never enters the model-visible surface but survives a restore. A reader that
 * does not recognize the record type simply retains and skips it.
 *
 * @module dsh-pms/mcp-disclosure
 */

/** Session record type owned by this plugin. */
export const DISCLOSURE_RECORD = 'plugin:dsh-pms/mcp-disclosure'
/** Payload version accepted by {@link readDisclosedNames}. */
export const DISCLOSURE_VERSION = 1

/**
 * Create one process-wide disclosure store.
 * @param options - optional `persist(sessionId, addedNames)` sink and `onError`.
 * @returns The store.
 */
export function createDisclosureStore(options = {}) {
  const persist = typeof options.persist === 'function' ? options.persist : undefined
  const onError = typeof options.onError === 'function' ? options.onError : () => {}
  /** session id → disclosed public tool names. */
  const bySession = new Map()
  return {
    /**
     * The set backing one session, created on first use.
     * @param sessionId - session identity.
     * @returns A live Set; callers may read it but must add through {@link add}.
     */
    of(sessionId) {
      const key = String(sessionId ?? '')
      let set = bySession.get(key)
      if (set === undefined) {
        set = new Set()
        bySession.set(key, set)
      }
      return set
    },

    /**
     * Disclose names, reporting only the ones that were new.
     * @param sessionId - session identity.
     * @param names - public tool names.
     * @returns The names actually added.
     */
    add(sessionId, names) {
      const set = this.of(sessionId)
      const added = []
      for (const name of names ?? []) {
        if (typeof name !== 'string' || name.length === 0) continue
        if (set.has(name)) continue
        set.add(name)
        added.push(name)
      }
      if (added.length > 0 && persist !== undefined) {
        try {
          persist(String(sessionId ?? ''), added)
        } catch (error) {
          onError(error)
        }
      }
      return added
    },

    /**
     * Union already-known names into one session, used when replaying a session
     * log. No persistence callback runs: the record is the source, not a new
     * disclosure.
     * @param sessionId - session identity.
     * @param names - public tool names.
     * @returns The names actually added.
     */
    hydrate(sessionId, names) {
      const set = this.of(sessionId)
      const added = []
      for (const name of names ?? []) {
        if (typeof name !== 'string' || name.length === 0) continue
        if (set.has(name)) continue
        set.add(name)
        added.push(name)
      }
      return added
    },

    /**
     * Disclosed names of one session.
     * @param sessionId - session identity.
     * @returns A sorted copy.
     */
    list(sessionId) {
      return [...this.of(sessionId)].sort()
    },

    /**
     * How many tools one session has disclosed.
     * @param sessionId - session identity.
     * @returns The count.
     */
    size(sessionId) {
      return this.of(sessionId).size
    },

    /**
     * Replace a session's set, used when replaying a known outcome.
     * @param sessionId - session identity.
     * @param names - public tool names.
     */
    replace(sessionId, names) {
      bySession.set(String(sessionId ?? ''), new Set((names ?? []).filter((name) => typeof name === 'string')))
    },

    /**
     * Drop one session's state.
     * @param sessionId - session identity.
     */
    forget(sessionId) {
      bySession.delete(String(sessionId ?? ''))
    }
  }
}

/**
 * Read every disclosed tool name from a restored session log.
 *
 * Only `ignorable` plugin records of {@link DISCLOSURE_RECORD} with a valid
 * payload count: a required event with the same type was not written by this
 * plugin and a malformed payload is ignored rather than trusted.
 * @param events - `session.snapshotEvents()` or any event list.
 * @returns A sorted, de-duplicated name list.
 */
export function readDisclosedNames(events) {
  const names = new Set()
  for (const event of events ?? []) {
    if (event?.ignorable !== true || event?.type !== DISCLOSURE_RECORD) continue
    const data = event.data
    if (data === null || typeof data !== 'object' || Array.isArray(data)) continue
    if (data.version !== undefined && data.version !== DISCLOSURE_VERSION) continue
    if (!Array.isArray(data.tools)) continue
    for (const name of data.tools) {
      if (typeof name === 'string' && name.length > 0) names.add(name)
    }
  }
  return [...names].sort()
}

/**
 * Build the payload of one disclosure record.
 * @param added - names added in this disclosure.
 * @returns `{ version, tools }`.
 */
export function disclosurePayload(added) {
  return {
    version: DISCLOSURE_VERSION,
    tools: (added ?? []).filter((name) => typeof name === 'string' && name.length > 0)
  }
}
