/**
 * Per-Agent denial of profile MCP tools.
 *
 * A profile row registers its tools globally at profile load time. A lazy mount
 * and a policy disable both need those tools removed from this Agent's view
 * while leaving scoped registrations alone: `tools.restrict()` does exactly
 * that, so a granted clone can still appear after the model asks for it.
 *
 * The filter is installed incrementally because a profile row may register more
 * tools after the mount; every `tools/change` event retries the names that are
 * still visible. A failed restriction is not recorded, so it can be retried on
 * the next change instead of silently leaving tools exposed.
 *
 * @module dsh-pms/mcp-deny
 */

/**
 * Build a deny installer for MCP server names.
 * @param options - `{ tools, servers, trace }`; `servers` names the MCP servers
 *   whose profile tools must disappear from this Agent.
 * @returns `{ apply, dispose }`; `apply` installs one filter for every newly
 *   seen tool and `dispose` lifts every filter it installed.
 */
export function createGlobalDeny(options) {
  const tools = options.tools
  const trace = options.trace ?? (() => {})
  const prefixes = [...new Set(
    (options.servers ?? [])
      .filter((name) => typeof name === 'string' && name.length > 0)
      .map((name) => `mcp__${name}__`)
  )]
  /** Global tool names already covered by a filter. */
  const denied = new Set()
  const restrictionDisposers = []
  /** Guard against a `tools/change` cascade from our own restriction. */
  let denying = false

  /**
   * Deny every currently visible tool belonging to one of the named servers.
   */
  const apply = () => {
    if (denying || prefixes.length === 0) return
    const names = []
    for (const definition of tools.definitions()) {
      const name = definition?.name
      if (typeof name !== 'string' || denied.has(name)) continue
      if (prefixes.some((prefix) => name.startsWith(prefix))) names.push(name)
    }
    if (names.length === 0) return
    denying = true
    try {
      /* `restrict` validates against the current global names; add the names
         only after it accepts them so a failure can be retried next change. */
      const dispose = tools.restrict({ deny: names })
      restrictionDisposers.push(dispose)
      for (const name of names) denied.add(name)
      trace(`denied ${names.length} global MCP tool(s)`)
    } catch (error) {
      trace(`cannot deny global MCP tools: ${messageOf(error)}`)
    } finally {
      denying = false
    }
  }

  /**
   * Lift every filter this installer registered.
   */
  const dispose = () => {
    for (const disposeFilter of restrictionDisposers) {
      try {
        disposeFilter()
      } catch {
        /* already lifted */
      }
    }
    restrictionDisposers.length = 0
  }

  return { apply, dispose }
}

/**
 * Render an unknown thrown value as one line.
 * @param error - thrown value.
 * @returns Its message.
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
