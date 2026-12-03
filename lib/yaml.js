/**
 * Resolve YAML support without adding a hard dependency to the profile.
 *
 * A plugin loaded through a symlinked profile dependency resolves only its
 * declared peers, so the first import can fail even though the harness ships a
 * copy of `yaml`. The fallback reaches that copy through a module the harness
 * definitely resolved, which is the same trick `dsh-mcp-project` uses.
 *
 * @module dsh-pms/yaml
 */
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

/** Cached asynchronous namespace, or the failure that prevented loading it. */
let cached
/** Cached synchronous namespace, or the failure that prevented loading it. */
let cachedSync

/**
 * Load a YAML implementation.
 * @returns The `yaml` module namespace.
 * @throws When neither the package nor the harness copy can be imported.
 */
export async function loadYaml() {
  if (cached !== undefined) {
    if (cached.error !== undefined) throw cached.error
    return cached.module
  }
  try {
    cached = { module: await import('yaml') }
    return cached.module
  } catch (direct) {
    try {
      const require = createRequire(import.meta.resolve('@deepseek-ai/dsh-mcp-client'))
      cached = { module: await import(pathToFileURL(require.resolve('yaml')).href) }
      return cached.module
    } catch (fallback) {
      const error = new Error(
        `dsh-pms: YAML support needs the "yaml" package to be resolvable; install it or use JSON configuration (${messageOf(direct)}; ${messageOf(fallback)})`
      )
      cached = { error }
      throw error
    }
  }
}

/**
 * Load a YAML implementation synchronously.
 *
 * The global configuration is read during plugin activation and during a
 * filesystem event, where a synchronous value keeps `resolveEffectiveConfig`
 * usable without an await. The `yaml` package ships a CommonJS entry, so the
 * same resolution order as {@link loadYaml} works through `createRequire`.
 *
 * @returns The `yaml` module namespace.
 * @throws When neither the package nor the harness copy can be required.
 */
export function loadYamlSync() {
  if (cachedSync !== undefined) {
    if (cachedSync.error !== undefined) throw cachedSync.error
    return cachedSync.module
  }
  try {
    cachedSync = { module: createRequire(import.meta.url)('yaml') }
    return cachedSync.module
  } catch (direct) {
    try {
      const require = createRequire(import.meta.resolve('@deepseek-ai/dsh-mcp-client'))
      cachedSync = { module: require('yaml') }
      return cachedSync.module
    } catch (fallback) {
      const error = new Error(
        `dsh-pms: YAML support needs the "yaml" package to be resolvable; install it or use JSON configuration (${messageOf(direct)}; ${messageOf(fallback)})`
      )
      cachedSync = { error }
      throw error
    }
  }
}

/**
 * Render an unknown thrown value as one line.
 * @param error - thrown value.
 * @returns Its message.
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
