/**
 * Per-Agent denial of profile MCP tools.
 *
 * A profile row registers its tools globally at profile load time. A lazy mount
 * and a policy disable both need those tools removed from this Agent's view
 * while leaving scoped registrations alone: `tools.restrict()` does exactly
 * that, so a granted clone can still appear after the model asks for it.
 *
 * Which tools belong to which server is the delicate part. A raw prefix test
 * (`mcp__foo__`) also matches the legal namespace `foo__bar`, so denying `foo`
 * used to hide a different, healthy server's tools. The installer therefore
 * takes an ownership resolver from `mcp-sources` and only denies names whose
 * resolved owner is in the deny set; without a resolver (legacy callers) it
 * falls back to the old prefix behaviour.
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
 * @param options - `{ tools, servers, trace, ownerOf }`; `servers` names the MCP
 *   servers whose profile tools must disappear from this Agent, `ownerOf`
 *   resolves a public tool name to its owning server.
 * @returns `{ apply, dispose }`; `apply` installs one filter for every newly
 *   seen tool and `dispose` lifts every filter it installed.
 */
export function createGlobalDeny(options) {
  const tools = options.tools
  const trace = options.trace ?? (() => {})
  const names = new Set(
    (options.servers ?? [])
      .filter((name) => typeof name === 'string' && name.length > 0)
  )
  const ownerOf = typeof options.ownerOf === 'function' ? options.ownerOf : undefined
  const prefixes = [...names].map((name) => `mcp__${name}__`)
  /** Global tool names already covered by a filter. */
  const denied = new Set()
  const restrictionDisposers = []
  /** Guard against a `tools/change` cascade from our own restriction. */
  let denying = false

  /**
   * Whether one global tool belongs to a denied server.
   * @param name - public tool name.
   * @returns True when the tool must be hidden from this Agent.
   */
  const isDenied = (name) => {
    if (names.size === 0) return false
    if (ownerOf === undefined) return prefixes.some((prefix) => name.startsWith(prefix))
    let owner
    try {
      owner = ownerOf(name)
    } catch {
      return false
    }
    const serverName = typeof owner === 'string' ? owner : owner?.serverName
    return typeof serverName === 'string' && names.has(serverName)
  }

  /**
   * Deny every currently visible tool belonging to one of the named servers.
   */
  const apply = () => {
    if (denying || names.size === 0) return
    let definitions
    try {
      definitions = tools.definitions()
    } catch (error) {
      trace(`cannot list global MCP tools: ${messageOf(error)}`)
      return
    }
    const matched = []
    for (const definition of definitions ?? []) {
      const name = definition?.name
      if (typeof name !== 'string' || denied.has(name)) continue
      if (isDenied(name)) matched.push(name)
    }
    if (matched.length === 0) return
    denying = true
    try {
      /* `restrict` validates against the current global names; add the names
         only after it accepts them so a failure can be retried next change. */
      const dispose = tools.restrict({ deny: matched })
      restrictionDisposers.push(dispose)
      for (const name of matched) denied.add(name)
      trace(`denied ${matched.length} global MCP tool(s)`)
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
