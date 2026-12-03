/**
 * The global dsh-pms configuration at `$DSH_HOME/pms.yml`.
 *
 * The per-directory `.dsh/pms.yml` files answer "what does this project
 * inherit"; this one file answers machine-wide questions that must not travel
 * with a repository, such as the default boundary and whether MCP servers load
 * lazily. Explicit fields win over the Cordis plugin configuration, so a user
 * can override a profile patch without editing it.
 *
 * Reads and the compatibility writer are synchronous: the file is small, and a
 * synchronous value keeps `resolveEffectiveConfig` usable from activation and
 * from a filesystem event. The settings panel uses
 * {@link mutateGlobalConfig}, which adds an async per-path queue and an
 * external-edit check around the same strict read. YAML support is resolved
 * lazily through `lib/yaml.js`. A missing or malformed file degrades to defaults
 * for the reader; the writers refuse to overwrite a file they cannot parse.
 *
 * @module dsh-pms/global-config
 */
import { existsSync, mkdirSync, readFileSync, watch } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { atomicWrite } from './atomic-write.js'
import { summarizeParseError } from './parse-error.js'
import { resolveDshHome } from './platform.js'
import { readSettingsFile, updateSettingsFile } from './settings-file.js'
import { loadYamlSync } from './yaml.js'

/** File name under the harness home. */
export const GLOBAL_CONFIG_FILE = 'pms.yml'
/** Delay between a filesystem event and the reload callback. */
const DEFAULT_DEBOUNCE_MS = 75

/**
 * Absolute path of the global configuration file.
 * @param env - environment supplying `DSH_HOME` / `HOME` / `USERPROFILE`.
 * @returns `$DSH_HOME/pms.yml`, absolute.
 */
export function globalConfigPath(env = process.env) {
  return join(resolveDshHome(env), GLOBAL_CONFIG_FILE)
}

/**
 * The configuration a reader always sees, before plugin fallbacks.
 * @returns A fresh object; absent boundary/includeBoundary stay `undefined`.
 */
export function defaultGlobalConfig() {
  return {
    boundary: undefined,
    includeBoundary: undefined,
    mcpLazyLoading: { enabled: true, eagerServers: [] }
  }
}

/**
 * Whether a value is a plain mapping.
 * @param value - candidate.
 * @returns True for non-array objects.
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
 * Normalize a list of server names.
 * @param values - candidate entries.
 * @returns Non-empty, trimmed, de-duplicated strings in input order.
 */
function normalizeNames(values) {
  const seen = new Set()
  const names = []
  for (const value of values) {
    if (typeof value !== 'string') continue
    const name = value.trim()
    if (name.length === 0 || seen.has(name)) continue
    seen.add(name)
    names.push(name)
  }
  return names
}

/**
 * Validate and normalize one parsed document.
 *
 * Unknown keys are preserved in `document` (the writer merges against it) but
 * do not affect `config`: later phases add fields here without making older
 * files invalid.
 *
 * @param document - parsed YAML/JSON value.
 * @param filePath - source path used in warnings.
 * @returns `{ config, explicit, warnings }`.
 */
export function normalizeGlobalDocument(document, filePath = GLOBAL_CONFIG_FILE) {
  const warnings = []
  const warn = (message) => warnings.push(`${filePath}: ${message}`)
  const config = defaultGlobalConfig()
  const explicit = {
    boundary: false,
    includeBoundary: false,
    mcpLazyLoading: { enabled: false, eagerServers: false }
  }
  if (document === undefined || document === null) return { config, explicit, warnings }
  if (!isPlainObject(document)) {
    warn('expected a mapping at the top level; the file is ignored')
    return { config, explicit, warnings }
  }
  if (Object.prototype.hasOwnProperty.call(document, 'boundary')) {
    if (typeof document.boundary === 'string') {
      /* An explicit empty string disables boundary mode; it must not fall
         through to the plugin's `$HOME`, which is the whole point of allowing
         a machine-wide override. */
      config.boundary = document.boundary.trim()
      explicit.boundary = true
    } else {
      warn('"boundary" must be a string; ignored')
    }
  }
  if (Object.prototype.hasOwnProperty.call(document, 'includeBoundary')) {
    if (typeof document.includeBoundary === 'boolean') {
      config.includeBoundary = document.includeBoundary
      explicit.includeBoundary = true
    } else {
      warn('"includeBoundary" must be a boolean; ignored')
    }
  }
  if (Object.prototype.hasOwnProperty.call(document, 'mcpLazyLoading')) {
    const value = document.mcpLazyLoading
    if (!isPlainObject(value)) {
      warn('"mcpLazyLoading" must be a mapping; ignored')
    } else {
      if (Object.prototype.hasOwnProperty.call(value, 'enabled')) {
        if (typeof value.enabled === 'boolean') {
          config.mcpLazyLoading.enabled = value.enabled
          explicit.mcpLazyLoading.enabled = true
        } else {
          warn('"mcpLazyLoading.enabled" must be a boolean; ignored')
        }
      }
      if (Object.prototype.hasOwnProperty.call(value, 'eagerServers')) {
        if (Array.isArray(value.eagerServers)) {
          const valid = value.eagerServers.filter((item) => typeof item === 'string' && item.trim().length > 0)
          if (valid.length !== value.eagerServers.length) {
            warn('"mcpLazyLoading.eagerServers" contains non-string entries; they are ignored')
          }
          config.mcpLazyLoading.eagerServers = normalizeNames(valid)
          explicit.mcpLazyLoading.eagerServers = true
        } else {
          warn('"mcpLazyLoading.eagerServers" must be a list of names; ignored')
        }
      }
    }
  }
  return { config, explicit, warnings }
}

/**
 * A JSON codec used when the `yaml` package cannot be resolved. JSON is valid
 * YAML, so a fallback-written file remains readable by a later YAML-capable run.
 */
const JSON_CODEC = {
  parse: (text) => JSON.parse(text),
  stringify: (value) => JSON.stringify(value, null, 2)
}

/**
 * Resolve the YAML codec for one operation.
 * @param options - optional `yaml` codec injection.
 * @returns `{ codec, warning }`; `warning` is set when the real YAML package is unavailable.
 */
function resolveCodec(options = {}) {
  if (options.yaml !== undefined) return { codec: options.yaml, warning: undefined }
  try {
    return { codec: loadYamlSync(), warning: undefined }
  } catch (error) {
    return {
      codec: JSON_CODEC,
      warning: `YAML support is unavailable (${messageOf(error)}); JSON syntax is the only accepted global configuration`
    }
  }
}

/**
 * Read and parse the file without degrading errors.
 * @param path - absolute file path.
 * @param codec - parse implementation.
 * @returns `{ exists, text, document }`; `document` is `{}` for an empty file.
 * @throws When the file cannot be read or parsed.
 */
function readRaw(path, codec) {
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, text: '', document: {} }
    throw error
  }
  if (text.trim().length === 0) return { exists: true, text, document: {} }
  return { exists: true, text, document: codec.parse(text) ?? {} }
}

/**
 * Read `$DSH_HOME/pms.yml`.
 *
 * A missing, unreadable or malformed file never throws: it reports defaults and
 * one warning per problem, so a broken machine-wide file cannot stop a session
 * from starting.
 *
 * @param env - environment supplying `DSH_HOME`.
 * @param options - optional `yaml` codec injection.
 * @returns `{ path, exists, document, config, explicit, warnings }`.
 */
export function readGlobalConfig(env = process.env, options = {}) {
  const path = globalConfigPath(env)
  if (!existsSync(path)) {
    const normalized = normalizeGlobalDocument({}, path)
    return {
      ...normalized.config,
      path,
      exists: false,
      document: {},
      config: normalized.config,
      explicit: normalized.explicit,
      warnings: []
    }
  }
  const codecResult = resolveCodec(options)
  /* JSON is valid YAML, so a successful JSON read needs no "YAML unavailable"
     warning. The codec warning is only useful when parsing actually failed. */
  const warnings = []
  let raw
  try {
    raw = readRaw(path, codecResult.codec)
  } catch (error) {
    if (codecResult.warning !== undefined) warnings.push(codecResult.warning)
    warnings.push(`${path}: cannot be read (${summarizeParseError(error)}); using plugin configuration`)
    const normalized = normalizeGlobalDocument({}, path)
    return {
      ...normalized.config,
      path,
      exists: existsSync(path),
      document: {},
      config: normalized.config,
      explicit: normalized.explicit,
      warnings
    }
  }
  let document = raw.document
  if (!isPlainObject(document)) {
    warnings.push(`${path}: expected a mapping at the top level; the file is ignored`)
    document = {}
  }
  const normalized = normalizeGlobalDocument(document, path)
  return {
    ...normalized.config,
    path,
    exists: raw.exists,
    document,
    config: normalized.config,
    explicit: normalized.explicit,
    warnings: [...warnings, ...normalized.warnings]
  }
}

/**
 * Deep-merge a patch into an existing document.
 *
 * Objects merge recursively, arrays are replaced whole, and an explicit
 * `undefined` deletes the key (so a caller can remove an override).
 *
 * @param base - current document.
 * @param patch - fields to change.
 * @returns A new document.
 */
export function mergeGlobalDocuments(base, patch) {
  const result = isPlainObject(base) ? { ...base } : {}
  if (!isPlainObject(patch)) return result
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) {
      delete result[key]
      continue
    }
    result[key] = isPlainObject(result[key]) && isPlainObject(value) ? mergeGlobalDocuments(result[key], value) : value
  }
  return result
}

/**
 * Merge `patch` into `$DSH_HOME/pms.yml`, preserving unknown fields.
 *
 * This is the synchronous compatibility writer. The settings panel uses
 * {@link mutateGlobalConfig}, which additionally serializes concurrent writers
 * and re-checks for external edits.
 *
 * @param patch - fields to write; nested objects merge, arrays replace.
 * @param env - environment supplying `DSH_HOME`.
 * @param options - optional `yaml` codec injection.
 * @returns `{ path, exists, document, config, explicit, warnings }`.
 * @throws When the existing file is unreadable/unparseable or the write fails.
 */
export function writeGlobalConfig(patch, env = process.env, options = {}) {
  if (patch !== undefined && !isPlainObject(patch)) throw new TypeError('writeGlobalConfig expects a mapping patch')
  const path = globalConfigPath(env)
  const codecResult = resolveCodec(options)
  const warnings = []
  const existing = readSettingsFile(path, codecResult.codec.parse)
  const document = mergeGlobalDocuments(existing.document, patch ?? {})
  let text
  try {
    text = codecResult.codec.stringify(document)
    if (typeof text !== 'string') throw new Error('the YAML writer returned no text')
  } catch (error) {
    throw new Error(`${path}: cannot be serialized (${messageOf(error)})`)
  }
  if (!text.endsWith('\n')) text += '\n'
  atomicWrite(path, text)
  const normalized = normalizeGlobalDocument(document, path)
  return {
    ...normalized.config,
    path,
    exists: true,
    document,
    config: normalized.config,
    explicit: normalized.explicit,
    warnings: [...warnings, ...normalized.warnings]
  }
}

/**
 * Perform one queued read-modify-write of `$DSH_HOME/pms.yml`.
 *
 * The panel's boundary, lazy-loading and eager-list writes all go through this
 * function. The mutator receives the latest disk document (only `ENOENT` is
 * treated as a new file) and returns the complete next document; an external
 * edit between read and rename is detected and the mutator is re-run against
 * the new text.
 *
 * @param mutator - `({ path, exists, text, document }) => document`.
 * @param env - environment supplying `DSH_HOME`.
 * @param options - optional `yaml` codec injection and `conflictRetries`.
 * @returns `{ path, exists, document, config, explicit, warnings }`.
 * @throws When the file cannot be read/parsed, the mutator rejects, or the
 *   write cannot be completed.
 */
export async function mutateGlobalConfig(mutator, env = process.env, options = {}) {
  if (typeof mutator !== 'function') throw new TypeError('mutateGlobalConfig expects a mutator function')
  const path = globalConfigPath(env)
  const codecResult = resolveCodec(options)
  const updated = await updateSettingsFile(path, {
    parse: (text) => codecResult.codec.parse(text),
    serialize: (document) => {
      let text
      try {
        text = codecResult.codec.stringify(document)
      } catch (error) {
        throw new Error(`${path}: cannot be serialized (${messageOf(error)})`)
      }
      if (typeof text !== 'string') throw new Error(`${path}: cannot be serialized (the YAML writer returned no text)`)
      return text
    },
    mutate: async (read) => mutator(read),
    conflictRetries: options.conflictRetries
  })
  const normalized = normalizeGlobalDocument(updated.document, path)
  return {
    ...normalized.config,
    path,
    exists: true,
    document: updated.document,
    config: normalized.config,
    explicit: normalized.explicit,
    warnings: normalized.warnings
  }
}

/**
 * Choose one value with the required precedence: global file, plugin config,
 * default.
 * @param explicit - whether the global file set the field.
 * @param global - normalized global value.
 * @param plugin - plugin configuration value.
 * @param fallback - value when neither source set it.
 * @returns `{ value, source }`.
 */
function pick(explicit, global, plugin, fallback) {
  if (explicit) return { value: global, source: 'global' }
  if (plugin !== undefined) return { value: plugin, source: 'plugin' }
  return { value: fallback, source: 'default' }
}

/**
 * Resolve the configuration a mount should use.
 *
 * Priority, highest first: explicit `$DSH_HOME/pms.yml` field, Cordis plugin
 * `Config`, built-in default. An empty global `boundary` is explicit and
 * therefore disables boundary mode; it never falls through to the plugin's
 * value.
 *
 * @param pluginConfig - Cordis plugin configuration.
 * @param env - environment supplying `DSH_HOME`.
 * @param options - optional `yaml` codec injection.
 * @returns `{ boundary, includeBoundary, mcpLazyLoading, sources, path, exists, warnings }`.
 */
export function resolveEffectiveConfig(pluginConfig = {}, env = process.env, options = {}) {
  const plugin = isPlainObject(pluginConfig) ? pluginConfig : {}
  const read = readGlobalConfig(env, options)
  const boundary = pick(
    read.explicit.boundary,
    read.config.boundary,
    typeof plugin.boundary === 'string' ? plugin.boundary : undefined,
    ''
  )
  const includeBoundary = pick(
    read.explicit.includeBoundary,
    read.config.includeBoundary,
    typeof plugin.includeBoundary === 'boolean' ? plugin.includeBoundary : undefined,
    false
  )
  const pluginLazy = isPlainObject(plugin.mcpLazyLoading) ? plugin.mcpLazyLoading : {}
  const lazyEnabled = pick(
    read.explicit.mcpLazyLoading.enabled,
    read.config.mcpLazyLoading.enabled,
    typeof pluginLazy.enabled === 'boolean' ? pluginLazy.enabled : undefined,
    true
  )
  const lazyServers = pick(
    read.explicit.mcpLazyLoading.eagerServers,
    read.config.mcpLazyLoading.eagerServers,
    Array.isArray(pluginLazy.eagerServers) ? normalizeNames(pluginLazy.eagerServers) : undefined,
    []
  )
  return {
    boundary: boundary.value,
    includeBoundary: includeBoundary.value,
    mcpLazyLoading: {
      enabled: lazyEnabled.value,
      eagerServers: lazyServers.value
    },
    sources: {
      boundary: boundary.source,
      includeBoundary: includeBoundary.source,
      mcpLazyLoading: { enabled: lazyEnabled.source, eagerServers: lazyServers.source }
    },
    path: read.path,
    exists: read.exists,
    warnings: read.warnings
  }
}

/**
 * Watch the global configuration for creation, replacement and deletion.
 *
 * The directory is watched, not the file: an atomic writer renames a new file
 * into place, which a file watcher would stop following. Events for other files
 * are ignored, and a short debounce coalesces the write/rename pair.
 *
 * @param env - environment supplying `DSH_HOME`.
 * @param onChange - called with `{ path, eventType, filename }` after the debounce.
 * @param options - optional `debounceMs` and `onError`.
 * @returns `{ path, close }`.
 */
export function watchGlobalConfig(env = process.env, onChange, options = {}) {
  const path = globalConfigPath(env)
  const directory = dirname(path)
  const target = basename(path)
  const debounceMs = typeof options.debounceMs === 'number' && options.debounceMs >= 0 ? options.debounceMs : DEFAULT_DEBOUNCE_MS
  const onError = typeof options.onError === 'function' ? options.onError : () => {}
  let watcher
  let timer
  let closed = false

  const fire = (eventType, filename) => {
    if (closed) return
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      if (closed) return
      Promise.resolve()
        .then(() => (typeof onChange === 'function' ? onChange({ path, eventType, filename }) : undefined))
        .catch(onError)
    }, debounceMs)
  }

  try {
    mkdirSync(directory, { recursive: true })
    watcher = watch(directory, { persistent: false }, (eventType, filename) => {
      const name = filename === null || filename === undefined ? undefined : basename(String(filename))
      /* Some platforms report the rename of our own temporary file before the
         destination; treat it as the same event so an atomic write is never
         missed. The debounce collapses a pair into one reload. */
      const temporaryWrite = name !== undefined && name.startsWith(`.${target}.`) && name.endsWith('.tmp')
      if (name !== undefined && name !== target && !temporaryWrite) return
      fire(eventType, name)
    })
    watcher.on?.('error', onError)
  } catch (error) {
    onError(error)
    return { path, close() {} }
  }

  return {
    path,
    close() {
      closed = true
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      try {
        watcher.close()
      } catch {
        /* already closed */
      }
    }
  }
}
