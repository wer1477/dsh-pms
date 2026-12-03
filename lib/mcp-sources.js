/**
 * One resolution of every MCP source an Agent (or the panel) can see.
 *
 * Mounting used to recompute project/profile ownership, the loading mode and the
 * deny list in three different places, and the answers disagreed: a deferred
 * server hid the same-named profile row, while an all-eager Agent still saw the
 * profile-only tools of that row. This module resolves those questions once, so
 * `mcp-mount`, `mcp-progressive` and `panel` share one model:
 *
 * - a project entry always wins its server name over a profile row (nearer
 *   source wins, and the losing row is not shown at all);
 * - `mcp.disable` wins over the loading mode, for both origins;
 * - the loading mode is a per-server property (`lazy` | `eager`), decided by the
 *   master switch, the eager list, and `progressive: false`;
 * - the deny list is the union of every project namespace, every disabled name
 *   and every deferred profile name — it does not depend on whether the mount
 *   happens to take the eager or the lazy branch.
 *
 * The second job is tool ownership. The official client names a tool
 * `mcp__<serverName>__<rawName>`, and the installed version exposes no source
 * field on a `ToolDefinition`, so {@link createToolOwner} resolves ownership by
 * the **longest** matching server namespace among every known server. That keeps
 * two legal overlapping namespaces (`foo` and `foo__bar`) from shadowing each
 * other, and it offers a `metadataOf` injection point for the day the official
 * registry starts reporting a real source.
 *
 * @module dsh-pms/mcp-sources
 */

/** Official `@deepseek-ai/dsh-mcp-client` server-name contract, pinned by a test. */
export const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/

/** Prefix every MCP tool name starts with. */
export const MCP_TOOL_PREFIX = 'mcp__'

/**
 * Whether one string is a legal MCP server name.
 * @param value - candidate name.
 * @returns True for the official `[A-Za-z0-9_-]{1,32}` shape.
 */
export function isValidServerName(value) {
  return typeof value === 'string' && SERVER_NAME_PATTERN.test(value)
}

/**
 * Public namespace prefix of one server.
 * @param serverName - legal server name.
 * @returns `mcp__<serverName>__`.
 */
export function toolPrefixOf(serverName) {
  return `${MCP_TOOL_PREFIX}${serverName}__`
}

/**
 * Normalize the lazy-loading section.
 * @param lazy - `{ enabled, eagerServers }`, possibly partial.
 * @returns `{ enabled, eagerServers }` with unique, trimmed names.
 */
export function normalizeLazySettings(lazy) {
  const eagerServers = Array.isArray(lazy?.eagerServers)
    ? [...new Set(lazy.eagerServers
      .filter((name) => typeof name === 'string' && name.trim().length > 0)
      .map((name) => name.trim()))]
    : []
  return { enabled: lazy?.enabled !== false, eagerServers }
}

/**
 * Normalize a policy disable list.
 * @param disabled - raw list.
 * @returns Unique non-empty names.
 */
export function normalizeDisabledNames(disabled) {
  return [...new Set((Array.isArray(disabled) ? disabled : [])
    .filter((name) => typeof name === 'string' && name.trim().length > 0)
    .map((name) => name.trim()))]
}

/**
 * Resolve the loading mode of one server.
 * @param server - `{ serverName, config }` record.
 * @param lazy - normalized lazy settings.
 * @returns `'lazy'` or `'eager'`.
 */
export function loadingModeOf(server, lazy) {
  if (lazy.enabled !== true) return 'eager'
  if (lazy.eagerServers.includes(server.serverName)) return 'eager'
  if (server.config?.progressive === false) return 'eager'
  return 'lazy'
}

/**
 * Build a tool-ownership resolver over a known server set.
 *
 * Resolution order:
 * 1. official source metadata supplied through `metadataOf(publicName, definition)`;
 * 2. the longest known `mcp__<serverName>__` namespace prefix;
 * 3. `undefined` when no known server owns the name.
 *
 * @param options - `{ servers, metadataOf }`; `servers` is a list of
 *   `{ serverName, kind }` records or bare server names.
 * @returns `{ entries, names, has, ownerOf, candidatesOf, prefixOf }`.
 */
export function createToolOwner(options = {}) {
  const metadataOf = typeof options.metadataOf === 'function' ? options.metadataOf : undefined
  const byName = new Map()
  for (const server of options.servers ?? []) {
    const name = typeof server === 'string' ? server : server?.serverName
    if (typeof name !== 'string' || name.length === 0) continue
    const existing = byName.get(name)
    /* A project identity wins a duplicate name in the resolver, mirroring the
       mount rule; profile rows are only added when the name is still free. */
    if (existing !== undefined && existing.kind === 'project') continue
    byName.set(name, { serverName: name, kind: server?.kind === 'global' ? 'global' : 'project' })
  }
  const entries = [...byName.values()].sort((left, right) =>
    right.serverName.length - left.serverName.length
    || left.serverName.localeCompare(right.serverName))
  const nameOf = (value) => (typeof value === 'string' ? value : value?.name)

  const metadataOwner = (publicName, definition) => {
    if (metadataOf === undefined) return undefined
    let metadata
    try {
      metadata = metadataOf(publicName, definition)
    } catch {
      return undefined
    }
    if (metadata === undefined || metadata === null) return undefined
    const serverName = typeof metadata === 'string' ? metadata : metadata.serverName
    if (typeof serverName !== 'string' || serverName.length === 0) return undefined
    const known = byName.get(serverName)
    if (known !== undefined) return known
    return {
      serverName,
      kind: metadata?.kind === 'global' ? 'global' : 'project'
    }
  }

  return {
    /** Known identities, longest server name first. */
    entries,

    /** Known server names, longest first. */
    get names() {
      return entries.map((entry) => entry.serverName)
    },

    /**
     * Whether a name is a known identity.
     * @param serverName - candidate.
     * @returns True for a known server name.
     */
    has(serverName) {
      return typeof serverName === 'string' && byName.has(serverName)
    },

    /**
     * Resolve the owning server of one public tool name or definition.
     * @param value - public name or a `ToolDefinition`.
     * @returns `{ serverName, kind }`, or `undefined`.
     */
    ownerOf(value) {
      if (value === undefined || value === null) return undefined
      const publicName = nameOf(value)
      const fromMetadata = metadataOwner(publicName, typeof value === 'string' ? undefined : value)
      if (fromMetadata !== undefined) return fromMetadata
      if (typeof publicName !== 'string') return undefined
      return entries.find((entry) => publicName.startsWith(toolPrefixOf(entry.serverName))) ?? undefined
    },

    /**
     * Every known identity whose namespace prefixes this name, longest first.
     * The mount uses it to find the scope that really holds a definition when a
     * raw tool name itself contains `__`.
     * @param value - public name or a `ToolDefinition`.
     * @returns Matching identities, longest namespace first.
     */
    candidatesOf(value) {
      const publicName = nameOf(value)
      if (typeof publicName !== 'string') return []
      return entries.filter((entry) => publicName.startsWith(toolPrefixOf(entry.serverName)))
    },

    /**
     * The namespace prefix of one known server.
     * @param serverName - server name.
     * @returns `mcp__<name>__`.
     */
    prefixOf(serverName) {
      return toolPrefixOf(serverName)
    }
  }
}

/**
 * Resolve every MCP source once.
 * @param options - `{ projects, profiles, disabled, lazy, metadataOf }`:
 *   `projects` are chain entries (`{ serverName, config, sourcePath, layer,
 *   layerDepth }`), `profiles` are profile rows (`{ serverName, config,
 *   sourcePath }`), `disabled` is the merged policy list, `lazy` the normalized
 *   (or raw) `mcpLazyLoading` section.
 * @returns `{ projects, profiles, mounts, denyNames, withheld, shadowed,
 *   disabledNames, owner, warnings }`.
 */
export function resolveMcpSources(options = {}) {
  const lazy = normalizeLazySettings(options.lazy)
  const disabledNames = normalizeDisabledNames(options.disabled)
  const disabled = new Set(disabledNames)
  const warnings = []
  const seenProjects = new Set()
  const seenProfiles = new Set()
  const projects = []

  for (const source of options.projects ?? []) {
    const serverName = source?.serverName
    if (typeof serverName !== 'string' || serverName.length === 0) {
      warnings.push(`${source?.sourcePath ?? 'mcp configuration'}: server without a name is skipped`)
      continue
    }
    if (seenProjects.has(serverName)) {
      warnings.push(`${source?.sourcePath ?? 'mcp configuration'}: server "${serverName}" is declared more than once; the first declaration wins`)
      continue
    }
    seenProjects.add(serverName)
    const validName = isValidServerName(serverName)
    if (!validName) {
      warnings.push(
        `${source?.sourcePath ?? 'mcp configuration'}: "${serverName}" is not a valid MCP serverName `
        + '(must match [A-Za-z0-9_-]{1,32}); the server is not mounted'
      )
    }
    const isDisabled = disabled.has(serverName) || source?.disabled === true
    const loadingMode = loadingModeOf({ serverName, config: source?.config }, lazy)
    projects.push({
      ...source,
      serverName,
      config: source?.config,
      sourcePath: source?.sourcePath,
      disabled: isDisabled,
      validName,
      loadingMode,
      mounted: validName && !isDisabled
    })
  }

  const projectNames = new Set(projects.map((server) => server.serverName))
  const profiles = []
  for (const source of options.profiles ?? []) {
    const serverName = source?.serverName
    if (typeof serverName !== 'string' || serverName.length === 0) continue
    if (seenProfiles.has(serverName)) continue
    seenProfiles.add(serverName)
    const validName = isValidServerName(serverName)
    if (!validName) {
      warnings.push(
        `${source?.sourcePath ?? 'profile MCP row'}: "${serverName}" is not a valid MCP serverName; the row is not used`
      )
    }
    const isDisabled = disabled.has(serverName) || source?.disabled === true
    const suppressedBy = projectNames.has(serverName) ? 'project' : null
    profiles.push({
      ...source,
      serverName,
      config: source?.config,
      sourcePath: source?.sourcePath,
      disabled: isDisabled,
      validName,
      suppressedBy,
      loadingMode: loadingModeOf({ serverName, config: source?.config }, lazy),
      mounted: validName && !isDisabled && suppressedBy === null
    })
  }

  const mounts = {
    eagerProjects: projects.filter((server) => server.mounted && server.loadingMode === 'eager'),
    lazyProjects: projects.filter((server) => server.mounted && server.loadingMode === 'lazy'),
    eagerProfiles: profiles.filter((server) => server.mounted && server.loadingMode === 'eager'),
    lazyProfiles: profiles.filter((server) => server.mounted && server.loadingMode === 'lazy')
  }

  /* Every project name stays denied even when no profile row exists today: a
     profile row can finish loading later and must not leak its extra tools.
     A profile entry that the loader itself marked `disabled` is denied too,
     even when the merged policy list does not name it. */
  const denyNames = [...new Set([
    ...projectNames,
    ...disabledNames,
    ...profiles.filter((server) => server.disabled).map((server) => server.serverName),
    ...mounts.lazyProfiles.map((server) => server.serverName)
  ])].sort()

  const owner = createToolOwner({
    servers: [
      ...projects.map((server) => ({ serverName: server.serverName, kind: 'project' })),
      ...profiles.map((server) => ({ serverName: server.serverName, kind: 'global' })),
      /* A policy can name a profile server whose row is already filtered out of
         the loader list; its namespace still has to be attributable so the
         deny list can hide the tools it registered globally. */
      ...disabledNames.map((serverName) => ({ serverName, kind: 'global' }))
    ],
    metadataOf: options.metadataOf
  })

  return {
    lazy,
    disabledNames,
    projects,
    profiles,
    mounts,
    denyNames,
    withheld: projects.filter((server) => server.disabled),
    shadowed: profiles
      .filter((server) => server.suppressedBy !== null || server.disabled || server.loadingMode === 'lazy')
      .map((server) => server.serverName),
    owner,
    warnings
  }
}
