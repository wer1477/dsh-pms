/**
 * Stable identities for MCP server definitions.
 *
 * A server name alone is not an identity: two workspaces can declare the same
 * `remote`, and replacing that row's command or URL changes what the model
 * would actually connect to. Every catalog record and every disclosure event is
 * therefore keyed by a hash of:
 *
 * - the canonical source of the declaration (a project file path or a profile
 *   entry id), so two workspaces can never share a cache;
 * - the server name and origin kind;
 * - a fingerprint of the connection-relevant configuration, so a semantic
 *   re-mount keeps its identity while a changed command, URL, argument, header
 *   or environment-derived value does not.
 *
 * Only the digest leaves this module. The source identity is a path or a profile
 * row id, and the configuration itself is never stored: no credentials, no
 * expanded environment values and no full resolved configuration enter a cache
 * key, a cache file or a session disclosure event.
 *
 * @module dsh-pms/mcp-identity
 */
import { createHash } from 'node:crypto'
import { canonicalizePath } from './platform.js'

/** Description and loading mode are presentation only; they do not connect. */
const NON_CONNECTION_FIELDS = new Set(['description', 'progressive'])

/** Identity digest shape accepted by caches and disclosure events. */
export const SERVER_IDENTITY_PATTERN = /^[a-f0-9]{64}$/

/**
 * Render a configuration value into a stable JSON string.
 *
 * Object keys are sorted recursively and `undefined` values are dropped, so two
 * equivalent declarations produce the same text regardless of key order. Array
 * order is preserved because it changes the argv a process receives.
 *
 * @param value - parsed configuration fragment.
 * @returns Canonical JSON text.
 */
export function stableStringify(value) {
  return JSON.stringify(canonicalizeValue(value))
}

/**
 * Convert one value to its canonical JSON-compatible shape.
 * @param value - arbitrary configuration value.
 * @returns A recursively sorted copy.
 */
function canonicalizeValue(value) {
  if (Array.isArray(value)) return value.map((item) => canonicalizeValue(item))
  if (value === null || typeof value !== 'object') {
    return typeof value === 'function' || typeof value === 'symbol' ? undefined : value
  }
  /* A bare `{}` would make every instance of these types collide. Serialize
     the value-bearing part explicitly; none of it is a secret by itself, and
     it is only ever hashed. */
  if (value instanceof URL) return { $url: value.href }
  if (value instanceof Date) {
    return { $date: Number.isFinite(value.getTime()) ? value.toISOString() : 'invalid' }
  }
  if (value instanceof RegExp) return { $regexp: value.source, $flags: value.flags }
  if (value instanceof Map) {
    return {
      $map: [...value.entries()].map(([key, item]) => [
        canonicalizeValue(key),
        canonicalizeValue(item)
      ])
    }
  }
  if (value instanceof Set) {
    return { $set: [...value].map((item) => canonicalizeValue(item)) }
  }
  const result = {}
  for (const key of Object.keys(value).sort()) {
    const item = value[key]
    if (item === undefined) continue
    const canonical = canonicalizeValue(item)
    if (canonical !== undefined) result[key] = canonical
  }
  return result
}

/** `process.env.NAME` or `process.env["NAME"]` inside a loader expression. */
const PROCESS_ENV_REFERENCE = /\bprocess\s*\.\s*env\s*(?:\.\s*([A-Za-z_$][\w$]*)|\[\s*(['"`])([^'"`]+)\2\s*\])/g

/**
 * Collect the current values referenced by `{ __jsExpr: "..." }` fragments.
 *
 * A profile row keeps loader expressions unevaluated. Hashing only the text
 * would make a changed `process.env.MCP_URL` keep the old identity; the current
 * value is therefore folded into the hash input. Only names and values enter the
 * hash — they are never returned or persisted.
 *
 * @param value - configuration fragment.
 * @param result - accumulator map.
 * @param seen - cycle guard.
 * @returns Map of variable name to `{ value }` or `{ missing: true }`.
 */
function collectJsEnvBindings(value, result = new Map(), seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return result
  if (seen.has(value)) return result
  seen.add(value)
  if (Array.isArray(value)) {
    for (const item of value) collectJsEnvBindings(item, result, seen)
    return result
  }
  if (typeof value.__jsExpr === 'string') {
    for (const match of value.__jsExpr.matchAll(PROCESS_ENV_REFERENCE)) {
      const name = match[1] ?? match[3]
      if (typeof name !== 'string' || name.length === 0) continue
      const current = process.env?.[name]
      result.set(name, current === undefined ? { missing: true } : { value: current })
    }
  }
  for (const [key, item] of Object.entries(value)) {
    if (key === '__jsExpr') continue
    collectJsEnvBindings(item, result, seen)
  }
  return result
}

/**
 * Return the connection-relevant view of a server configuration.
 *
 * A project row's config was already environment-expanded by the reader, so the
 * fingerprint changes when a resolved value changes. A profile row can still
 * carry loader expressions; hashing their deterministic text keeps the identity
 * stable without ever copying the value into a cache.
 *
 * @param config - declared server configuration.
 * @returns A config copy with presentation-only fields removed.
 */
function connectionView(config) {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) return config
  const result = {}
  for (const [key, value] of Object.entries(config)) {
    if (NON_CONNECTION_FIELDS.has(key)) continue
    result[key] = value
  }
  return result
}

/**
 * SHA-256 of the connection-relevant configuration.
 * @param config - declared server configuration.
 * @returns 64 lowercase hexadecimal characters.
 */
export function configFingerprint(config) {
  const view = connectionView(config)
  const text = stableStringify(view)
  const hash = createHash('sha256').update(text === undefined ? 'undefined' : text)
  const bindings = collectJsEnvBindings(view)
  if (bindings.size > 0) {
    const ordered = [...bindings.entries()].sort(([left], [right]) => left.localeCompare(right))
    hash.update('\u0000js-env\u0000').update(stableStringify(ordered))
  }
  return hash.digest('hex')
}

/**
 * Normalize the origin kind.
 * @param kind - `'project'`, `'global'` or anything else.
 * @returns `'global'` only for the profile origin; otherwise `'project'`.
 */
function normalizeKind(kind) {
  return kind === 'global' ? 'global' : 'project'
}

/**
 * Canonical source identity of one declaration.
 *
 * Project rows are identified by their canonical source file path. A profile
 * row is identified by its loader entry path (`profile:<id>`), not by the
 * display path of any workspace. The fallback keeps in-memory or fixture rows
 * addressable without ever colliding across origins.
 *
 * @param server - `{ serverName, sourcePath }` record.
 * @param kind - `'project'` or `'global'`.
 * @returns A stable source string.
 */
export function sourceIdentityOf(server, kind = 'project') {
  const origin = normalizeKind(kind)
  const sourcePath = typeof server?.sourcePath === 'string' && server.sourcePath.length > 0
    ? server.sourcePath
    : undefined
  if (origin === 'global') {
    return `global:${sourcePath ?? `profile:unbound:${String(server?.serverName ?? '')}`}`
  }
  if (sourcePath === undefined) return `project:unbound:${String(server?.serverName ?? '')}`
  return `project:${canonicalizePath(sourcePath) ?? sourcePath}`
}

/**
 * Build the stable identity of one server definition.
 *
 * @param server - `{ serverName, sourcePath, config }` record.
 * @param kind - `'project'` or `'global'`.
 * @returns `{ serverName, kind, sourceIdentity, configHash, identity }`.
 */
export function serverIdentityOf(server, kind = 'project') {
  const serverName = String(server?.serverName ?? '')
  const origin = normalizeKind(kind)
  const sourceIdentity = sourceIdentityOf(server, origin)
  const precomputed = origin === 'global' ? server?.configHash : undefined
  /* A row without a config still has its server name; treat it like the
     minimal `{ serverName }` config so identity helpers used by tests and the
     panel agree with a loader row that only carries a name. */
  const config = server?.config ?? (serverName.length > 0 ? { serverName } : undefined)
  const configHash = typeof precomputed === 'string' && isIdentityDigest(precomputed)
    ? precomputed
    : configFingerprint(config)
  const identity = createHash('sha256')
    .update('dsh-pms-server-identity\u0000')
    .update(origin)
    .update('\u0000')
    .update(sourceIdentity)
    .update('\u0000')
    .update(serverName)
    .update('\u0000')
    .update(configHash)
    .digest('hex')
  return { serverName, kind: origin, sourceIdentity, configHash, identity }
}

/**
 * Whether a value is a complete server identity object.
 * @param value - candidate.
 * @returns True when every field is present and the digest has the right shape.
 */
export function isServerIdentity(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  if (typeof value.serverName !== 'string' || value.serverName.length === 0) return false
  if (value.kind !== 'project' && value.kind !== 'global') return false
  if (typeof value.sourceIdentity !== 'string' || value.sourceIdentity.length === 0) return false
  if (typeof value.configHash !== 'string' || !SERVER_IDENTITY_PATTERN.test(value.configHash)) return false
  return typeof value.identity === 'string' && SERVER_IDENTITY_PATTERN.test(value.identity)
}

/**
 * Whether a string is a well-formed identity digest.
 * @param value - candidate.
 * @returns True for 64 lowercase hexadecimal characters.
 */
export function isIdentityDigest(value) {
  return typeof value === 'string' && SERVER_IDENTITY_PATTERN.test(value)
}
