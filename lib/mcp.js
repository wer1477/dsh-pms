/**
 * Read the MCP declarations of a session's level chain.
 *
 * The document shapes and the near-wins merge are the ones `dsh-mcp-project`
 * already used, so existing `.dsh/mcp.yml` files keep working unchanged:
 *
 * - a top-level list, or `servers:` / `mcpServers:` as a list or a mapping;
 * - the native entries carry `serverName` + `transport`, the Claude Code shorthand
 *   carries `command`/`args`/`env` or `url`/`headers`;
 * - `${NAME}` references resolve against the Host environment;
 * - a nearer file replaces a whole same-named server, nothing is field-merged.
 *
 * The level list is produced by the layer engine, so `inherit: false` and the
 * boundary apply to MCP exactly as they do to instructions and skills.
 *
 * @module dsh-pms/mcp
 */
import { summarizeParseError } from './parse-error.js'

/** `${NAME}` reference resolved against the Host environment. */
const ENV_REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g

/**
 * Recursively resolve `${NAME}` references in every string of a value.
 * @param value - parsed configuration fragment.
 * @param env - environment map used for lookup.
 * @param onMissing - called once per undefined variable name.
 * @returns A copy with references replaced; an unresolved reference becomes empty.
 */
export function expandEnvReferences(value, env = process.env, onMissing) {
  if (typeof value === 'string') {
    return value.replace(ENV_REFERENCE, (_match, name) => {
      const resolved = env[name]
      if (resolved === undefined) {
        onMissing?.(name)
        return ''
      }
      return resolved
    })
  }
  if (Array.isArray(value)) return value.map((item) => expandEnvReferences(item, env, onMissing))
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expandEnvReferences(item, env, onMissing)]))
  }
  return value
}

/**
 * Parse one MCP document.
 * @param text - file contents.
 * @param path - source path for messages.
 * @param parseYaml - YAML parser; JSON files bypass it.
 * @returns The parsed document, or `undefined` for an empty file.
 * @throws When the contents cannot be parsed.
 */
export function parseMcpDocument(text, path, parseYaml) {
  if (text.trim().length === 0) return undefined
  if (/\.json$/i.test(path)) {
    try {
      return JSON.parse(text)
    } catch (error) {
      throw new Error(`${path}: invalid JSON: ${summarizeParseError(error)}`)
    }
  }
  if (typeof parseYaml !== 'function') throw new Error(`${path}: no YAML parser is configured`)
  try {
    return parseYaml(text)
  } catch (error) {
    throw new Error(`${path}: invalid YAML: ${summarizeParseError(error)}`)
  }
}

/**
 * Normalize one parsed document into mountable server entries.
 * @param document - parsed YAML or JSON value.
 * @param options - source path, environment, and missing-variable sink.
 * @returns Ordered `{ serverName, config }` entries.
 * @throws When the document shape or one entry is unusable.
 */
export function normalizeServers(document, options = {}) {
  const filePath = options.filePath ?? 'mcp configuration'
  const env = options.env ?? process.env
  const onMissing = options.onMissing
  if (document === undefined || document === null) return []
  const entries = collectEntries(document, filePath)
  const seen = new Set()
  return entries.map((entry) => {
    if (seen.has(entry.serverName)) throw new Error(`${filePath}: server name "${entry.serverName}" is declared more than once`)
    seen.add(entry.serverName)
    return { serverName: entry.serverName, config: expandEnvReferences(entry.config, env, onMissing) }
  })
}

/**
 * Merge normalized entries from several levels, nearest winning.
 * @param levels - `{ path, entries }` records ordered farthest first.
 * @returns `{ entries, shadowed }`, entries sorted by name and carrying
 *   `sourcePath`; `shadowed` records every declaration a nearer file replaced.
 */
export function mergeServerLevels(levels) {
  const byName = new Map()
  const shadowed = []
  for (const level of levels) {
    for (const entry of level.entries) {
      const previous = byName.get(entry.serverName)
      if (previous !== undefined) shadowed.push({ serverName: entry.serverName, older: previous.sourcePath, newer: level.path })
      byName.set(entry.serverName, { ...entry, sourcePath: level.path })
    }
  }
  return {
    entries: [...byName.values()].sort((left, right) => left.serverName.localeCompare(right.serverName)),
    shadowed
  }
}

/**
 * Read every MCP file the kept levels declare and merge them.
 * @param levels - kept layers, farthest first, each with `contributions.mcp`.
 * @param options - probe, YAML parser, environment, and warning sink.
 * @returns `{ entries, shadowed, warnings }`.
 */
export function collectMcpServers(levels, options = {}) {
  const probe = options.probe
  const warnings = options.warnings ?? []
  const warningsSink = (message) => warnings.push(message)
  const parsed = []
  for (const level of levels) {
    const file = level.contributions.mcp[0]
    if (file === undefined) continue
    let text
    try {
      text = probe.readText(file.path)
    } catch (error) {
      warningsSink(`${file.path}: cannot be read (${messageOf(error)}); skipped`)
      continue
    }
    let document
    try {
      document = parseMcpDocument(text, file.path, options.parseYaml)
    } catch (error) {
      warningsSink(messageOf(error))
      continue
    }
    try {
      const entries = normalizeServers(document, {
        filePath: file.path,
        env: options.env,
        onMissing: (variable) => options.onMissing?.(variable, file.path)
      })
      parsed.push({ path: file.path, entries })
    } catch (error) {
      warningsSink(messageOf(error))
    }
  }
  const merged = mergeServerLevels(parsed)
  return { ...merged, warnings }
}

/**
 * Drop disabled servers and annotate the survivors with their level.
 * @param entries - merged entries ordered by name.
 * @param levels - kept layers, farthest first.
 * @param disabled - names disabled by the merged policy.
 * @returns `{ servers, disabled }`, each server carrying `serverName`, `config`,
 *   `sourcePath`, `layer`, and `layerDepth`.
 */
export function applyPolicy(entries, levels, disabled) {
  const layerOf = new Map()
  for (const level of levels) {
    for (const file of level.contributions.mcp) layerOf.set(file.path, level)
  }
  const blocked = new Set(disabled ?? [])
  const servers = []
  const withheld = []
  const withheldRecords = []
  for (const entry of entries) {
    const layer = layerOf.get(entry.sourcePath)
    const record = {
      serverName: entry.serverName,
      config: entry.config,
      sourcePath: entry.sourcePath,
      layer: layer?.id,
      layerDepth: layer?.depth,
      disabled: blocked.has(entry.serverName)
    }
    if (record.disabled) {
      withheld.push(record.serverName)
      withheldRecords.push(record)
    } else servers.push(record)
  }
  return { servers, disabled: withheld, withheld: withheldRecords }
}

/**
 * Whether a value is a non-array object.
 * @param value - candidate value.
 * @returns True for plain mappings.
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Render an unknown thrown value as one line.
 * @param error - thrown value.
 * @returns Its message.
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Select the entry list from either accepted document shape.
 * @param document - parsed document.
 * @param filePath - source path for messages.
 * @returns Raw `{ serverName, config }` entries.
 */
function collectEntries(document, filePath) {
  if (Array.isArray(document)) return document.map((entry, index) => nativeEntry(entry, index, filePath))
  if (!isPlainObject(document)) throw new Error(`${filePath}: expected a list of servers or a mapping with "servers" or "mcpServers"`)
  if (document.servers !== undefined) {
    if (Array.isArray(document.servers)) return document.servers.map((entry, index) => nativeEntry(entry, index, filePath))
    if (isPlainObject(document.servers)) return claudeEntries(document.servers, filePath)
    throw new Error(`${filePath}: "servers" must be a list or a mapping`)
  }
  if (document.mcpServers !== undefined) {
    if (Array.isArray(document.mcpServers)) return document.mcpServers.map((entry, index) => nativeEntry(entry, index, filePath))
    if (isPlainObject(document.mcpServers)) return claudeEntries(document.mcpServers, filePath)
    throw new Error(`${filePath}: "mcpServers" must be a list or a mapping`)
  }
  throw new Error(`${filePath}: expected a top-level list, "servers", or "mcpServers"`)
}

/**
 * Read one native entry, which already speaks the client's transport vocabulary.
 * @param entry - candidate mapping.
 * @param index - position for messages.
 * @param filePath - source path for messages.
 * @returns The normalized entry.
 */
function nativeEntry(entry, index, filePath) {
  if (!isPlainObject(entry)) throw new Error(`${filePath}: server #${index + 1} must be a mapping`)
  const serverName = entry.serverName ?? entry.name
  if (typeof serverName !== 'string' || serverName.length === 0) throw new Error(`${filePath}: server #${index + 1} requires a "serverName"`)
  const { name: _alias, ...rest } = entry
  return { serverName, config: { ...rest, serverName } }
}

/**
 * Read a Claude Code `mcpServers` map, translating its transport shorthand.
 * @param map - server-name keyed mapping.
 * @param filePath - source path for messages.
 * @returns The normalized entries.
 */
function claudeEntries(map, filePath) {
  return Object.entries(map).map(([serverName, entry]) => {
    if (!isPlainObject(entry)) throw new Error(`${filePath}: mcpServers.${serverName} must be a mapping`)
    const hasCommand = typeof entry.command === 'string'
    const hasUrl = typeof entry.url === 'string'
    if (hasCommand && hasUrl) throw new Error(`${filePath}: mcpServers.${serverName} declares both "command" and "url"`)
    if (hasCommand) {
      const config = {
        serverName,
        transport: 'stdio',
        command: entry.command,
        args: Array.isArray(entry.args) ? entry.args : [],
        env: isPlainObject(entry.env) ? entry.env : {}
      }
      if (typeof entry.cwd === 'string') config.cwd = entry.cwd
      return { serverName, config }
    }
    if (hasUrl) {
      if (entry.type === 'sse') throw new Error(`${filePath}: mcpServers.${serverName} uses the SSE transport, which @deepseek-ai/dsh-mcp-client does not support`)
      return {
        serverName,
        config: {
          serverName,
          transport: 'streamable-http',
          url: entry.url,
          headers: isPlainObject(entry.headers) ? entry.headers : {}
        }
      }
    }
    throw new Error(`${filePath}: mcpServers.${serverName} requires "command" (stdio) or "url" (streamable-http)`)
  })
}
