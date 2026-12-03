/**
 * Runtime MCP diagnostics kept next to the mounts instead of only in the log.
 *
 * `index.js` used to `trace()` MCP resolution warnings and startup failures. The
 * panel assembles its rows from the same files but not from the same live
 * mount, so a server whose configuration is syntactically fine yet cannot start
 * looked identical to a server that was simply never configured. This store
 * keeps the mount's diagnostics per session and directory; the panel merges the
 * records for the directory it is showing.
 *
 * Messages must be redacted by the caller before they reach {@link report}; the
 * panel redacts again against the resolved endpoint secrets as defence in
 * depth.
 *
 * @module dsh-pms/mcp-diagnostics
 */
import { isSamePath } from './platform.js'

/** Diagnostic stages, so the panel can label where a failure happened. */
export const DIAGNOSTIC_STAGES = Object.freeze([
  'resolve',
  'validate',
  'mount',
  'start',
  'connect',
  'probe'
])

/** Longest message kept per record. */
const MESSAGE_LIMIT = 600
/** Most records kept per session. */
const RECORD_LIMIT = 64

/**
 * Create one process-wide MCP diagnostic store.
 * Each `begin` creates a generation. A report or clear carrying a stale
 * generation is ignored, so a pending connection that finishes after its Agent
 * was disposed cannot write into a newer mount or recreate a cleared session.
 *
 * @param options - `{ now }` test seam.
 * @returns `{ begin, generationOf, clear, clearServer, report, listAt,
 *   listForSession }`.
 */
export function createMcpDiagnostics(options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => new Date().toISOString()
  /** sessionId → `{ cwd, generation, records: Map<key, record> }`. */
  const sessions = new Map()

  const bucketOf = (sessionId) => sessions.get(sessionId)?.records

  return {
    /**
     * Start a fresh diagnostic generation for one session. This is also the only
     * place the session's directory is established; a late report may not move
     * a session to another directory.
     * @param sessionId - owning session.
     * @param cwd - directory the mount resolved.
     * @returns The new generation, or `undefined` for an invalid session.
     */
    begin(sessionId, cwd) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
      const generation = (sessions.get(sessionId)?.generation ?? 0) + 1
      sessions.set(sessionId, {
        cwd: typeof cwd === 'string' ? cwd : '',
        generation,
        records: new Map()
      })
      return generation
    },

    /**
     * Read the current generation of one session.
     * @param sessionId - owning session.
     * @returns The generation, or `undefined` when no mount owns the session.
     */
    generationOf(sessionId) {
      return sessions.get(sessionId)?.generation
    },

    /**
     * Drop every record of one session.
     * @param sessionId - owning session.
     * @param generation - only clear when this generation is still current.
     */
    clear(sessionId, generation) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return
      const session = sessions.get(sessionId)
      if (session === undefined) return
      if (typeof generation === 'number' && session.generation !== generation) return
      sessions.delete(sessionId)
    },

    /**
     * Drop the records of one server inside a session.
     * @param sessionId - owning session.
     * @param serverName - recovered server.
     * @param generation - only clear when this generation is still current.
     */
    clearServer(sessionId, serverName, generation) {
      if (typeof generation === 'number' && sessions.get(sessionId)?.generation !== generation) return
      const records = bucketOf(sessionId)
      if (records === undefined || typeof serverName !== 'string') return
      for (const [key, record] of records) {
        if (record.serverName === serverName) records.delete(key)
      }
    },

    /**
     * Record one diagnostic, replacing the previous record for the same
     * session/server/stage so a retry does not accumulate duplicates.
     * @param record - `{ sessionId, cwd, generation?, serverName?, stage,
     *   level?, message }`.
     * @returns True when a record was stored.
     */
    report(record) {
      const sessionId = record?.sessionId
      if (typeof sessionId !== 'string' || sessionId.length === 0) return false
      const message = typeof record.message === 'string' ? record.message.trim() : ''
      if (message.length === 0) return false
      const stage = DIAGNOSTIC_STAGES.includes(record.stage) ? record.stage : 'resolve'
      const serverName = typeof record.serverName === 'string' && record.serverName.length > 0
        ? record.serverName
        : null
      let session = sessions.get(sessionId)
      if (session === undefined && typeof record.generation === 'number') {
        /* A generation-bearing report after `clear`/before `begin` belongs to a
           disposed mount; recreating the session would resurrect it. */
        return false
      }
      if (session === undefined) {
        session = {
          cwd: typeof record.cwd === 'string' ? record.cwd : '',
          generation: 0,
          records: new Map()
        }
        sessions.set(sessionId, session)
      }
      if (typeof record.generation === 'number' && record.generation !== session.generation) return false
      /* Records without a server (parse/resolution warnings) keep one entry
         per distinct message; records with a server replace their previous
         failure for the same stage. */
      const key = serverName !== null
        ? `${serverName}\u0000${stage}`
        : `\u0000${stage}\u0000${message.slice(0, 80)}`
      if (!session.records.has(key) && session.records.size >= RECORD_LIMIT) {
        const oldest = session.records.keys().next()
        if (oldest.done !== true) session.records.delete(oldest.value)
      }
      session.records.set(key, {
        sessionId,
        cwd: session.cwd,
        generation: session.generation,
        serverName,
        sourcePath: typeof record.sourcePath === 'string' && record.sourcePath.length > 0
          ? record.sourcePath
          : null,
        stage,
        level: record.level === 'error' ? 'error' : 'warn',
        message: message.length > MESSAGE_LIMIT ? `${message.slice(0, MESSAGE_LIMIT - 1)}…` : message,
        at: now()
      })
      return true
    },

    /**
     * List the records for one directory, oldest first.
     * @param cwd - directory the panel is showing.
     * @returns Copies of the matching records.
     */
    listAt(cwd) {
      if (typeof cwd !== 'string' || cwd.length === 0) return []
      const matches = []
      for (const session of sessions.values()) {
        if (!isSamePath(session.cwd, cwd)) continue
        for (const record of session.records.values()) matches.push({ ...record })
      }
      return matches
    },

    /**
     * List one session's records, for tests and targeted diagnostics.
     * @param sessionId - owning session.
     * @returns Copies of the matching records.
     */
    listForSession(sessionId) {
      const records = bucketOf(sessionId)
      if (records === undefined) return []
      return [...records.values()].map((record) => ({ ...record }))
    }
  }
}
