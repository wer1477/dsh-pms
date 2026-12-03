/**
 * Granting: turning an already-known MCP definition into a tool the model may
 * call **only after it asked for it**.
 *
 * `ctx.tools.register(definition, { when })` is the whole mechanism — the
 * definition is registered, but a false `when` keeps it out of the executor's
 * description (so out of the model's context) and out of execution. The step's
 * admission set is resolved once per model step, so flipping the predicate during
 * a call makes the tool appear on the **next** step, which is exactly the
 * `defer_loading` behaviour the search tool relies on.
 *
 * Two properties make this safe next to a profile row whose real tools are
 * registered globally and denied per Agent:
 *
 * - scoped registrations are exempt from `tools.restrict()`, so the granted copy
 *   stays visible while the inherited original stays hidden;
 * - the nearest registration shadows the farther one, so the call resolves to
 *   this copy and executes the same definition object.
 *
 * @module dsh-pms/mcp-grant
 */

/**
 * Create the per-Agent grant layer.
 * @param options - tools service, disclosure predicate and trace sink.
 * @returns The grant layer.
 */
export function createGrantLayer(options) {
  const tools = options.tools
  const isDisclosed = options.isDisclosed
  const trace = options.trace ?? (() => {})
  /** public tool name → `{ dispose, definition }` of the granted registration. */
  const granted = new Map()
  return {
    /**
     * Whether this name has already been granted.
     * @param name - public tool name.
     * @returns True when a granted registration exists.
     */
    has(name) {
      return granted.has(name)
    },

    /**
     * The definition a grant was cloned from, so a stale grant is recognisable
     * after its server reconnects and replaces every definition object.
     * @param name - public tool name.
     * @returns The source definition, or `undefined`.
     */
    source(name) {
      return granted.get(name)?.definition
    },

    /**
     * Names granted so far.
     * @returns A sorted copy.
     */
    names() {
      return [...granted.keys()].sort()
    },

    /**
     * Register one deferred definition.
     * @param name - public tool name.
     * @param definition - the definition to clone.
     * @returns True when the tool is granted afterwards.
     */
    grant(name, definition) {
      if (granted.has(name)) return true
      if (definition === undefined || definition === null) return false
      /* A fresh closure per name: `when` is called on every model step and must
         read the live disclosure set, not a snapshot taken here. */
      const when = () => isDisclosed(name)
      try {
        /* `when` is a registration option, not a definition field: the registry
           reads it once per model step to admit or withhold this registration. */
        const dispose = tools.register({ ...definition, name }, { when })
        granted.set(name, { dispose, definition })
        return true
      } catch (error) {
        trace(`cannot grant ${name}: ${error instanceof Error ? error.message : String(error)}`)
        return false
      }
    },

    /**
     * Drop one granted registration, used when its definition disappears.
     * @param name - public tool name.
     * @returns True when something was revoked.
     */
    revoke(name) {
      const entry = granted.get(name)
      if (entry === undefined) return false
      granted.delete(name)
      try {
        entry.dispose?.()
      } catch {
        /* already lifted */
      }
      return true
    },

    /**
     * Drop every granted registration.
     */
    dispose() {
      for (const entry of granted.values()) {
        try {
          entry.dispose?.()
        } catch {
          /* already lifted */
        }
      }
      granted.clear()
    }
  }
}
