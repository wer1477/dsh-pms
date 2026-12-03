/**
 * Safe read-modify-write support for the configuration files the panel owns.
 *
 * Panel writes are small but concurrent: two RPCs (or an RPC and the host's
 * filesystem watcher) can arrive while another write is in flight. This module
 * gives every target path one asynchronous queue that spans the whole
 * "read → mutate → serialize → rename" interval, so two writes to the same file
 * cannot both start from the same stale document.
 *
 * Reading is strict. A missing file is the only case treated as a fresh
 * document; an unreadable file, invalid YAML/JSON, or a top-level value that is
 * not a mapping is reported and left byte-for-byte untouched. Before replacing
 * the file, the original text is read once more; an external edit triggers a
 * bounded re-read/mutate cycle instead of silently dropping either side. If the
 * budget is exhausted the operation reports a conflict and refuses to write.
 *
 * @module dsh-pms/settings-file
 */
import { readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { atomicWrite } from './atomic-write.js'
import { summarizeParseError } from './parse-error.js'

/** Re-read/mutate cycles allowed after an external edit. */
const DEFAULT_CONFLICT_RETRIES = 2
/** In-process queues keyed by the canonical target path. */
const queues = new Map()

/**
 * Whether a value is a plain mapping (not an array, `null`, or a class instance).
 * @param value - candidate.
 * @returns True for objects with `Object.prototype` or a null prototype.
 */
export function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/**
 * Whether a value is an array containing only strings.
 * @param value - candidate.
 * @returns True for an array of strings.
 */
export function isStringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

/**
 * Render an unknown thrown value as one line.
 * @param error - thrown value.
 * @returns Its message.
 */
export function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Resolve symlinked parents so two lexical paths to one file share a queue.
 * @param path - target path.
 * @returns An absolute, if possible canonical, path.
 */
function canonicalPath(path) {
  const absolute = resolve(path)
  try {
    return realpathSync(absolute)
  } catch (error) {
    if (error?.code !== 'ENOENT') return absolute
    try {
      return join(realpathSync(dirname(absolute)), basename(absolute))
    } catch {
      return absolute
    }
  }
}

/**
 * The queue key for one target file.
 *
 * Windows paths compare case-insensitively, so the key is folded there; POSIX
 * paths stay case-sensitive.
 * @param path - target path.
 * @returns A canonical comparison key.
 */
export function settingsLockKey(path) {
  const canonical = canonicalPath(path)
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical
}

/**
 * Run one operation after every earlier operation for the same target.
 *
 * The queue stores a settled promise, so a failed operation does not reject the
 * next one. The entry is removed when the last queued operation settles.
 *
 * @param path - target file path.
 * @param operation - async function to run exclusively.
 * @returns The operation's result.
 */
export function withSettingsLock(path, operation) {
  if (typeof operation !== 'function') throw new TypeError('withSettingsLock expects an operation function')
  const key = settingsLockKey(path)
  const previous = queues.get(key) ?? Promise.resolve()
  const run = previous.then(() => operation())
  const settled = run.then(
    () => undefined,
    () => undefined
  )
  queues.set(key, settled)
  settled.then(() => {
    if (queues.get(key) === settled) queues.delete(key)
  })
  return run
}

/**
 * Whether non-comment YAML content is present.
 *
 * `yaml.parse` returns `null` both for an explicit `null`/`~` and for a file
 * that only contains comments or document markers. The former must be rejected;
 * the latter is an empty document and stays writable.
 *
 * @param text - file contents.
 * @returns True when a meaningful token other than `---`/`...` exists.
 */
function hasDocumentContent(text) {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    const withoutComment = trimmed.split('#')[0].trim()
    if (withoutComment.length === 0) continue
    if (withoutComment === '---' || withoutComment === '...') continue
    return true
  }
  return false
}

/**
 * Read one settings document without degrading errors.
 *
 * @param path - target file path.
 * @param parse - `(text, path) => document`; may throw.
 * @returns `{ path, exists, text, document }`.
 * @throws When the file cannot be read, parsed, or does not hold a mapping.
 */
export function readSettingsFile(path, parse) {
  if (typeof parse !== 'function') throw new TypeError('readSettingsFile expects a parse function')
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { path, exists: false, text: '', document: {} }
    throw new Error(`${path}: cannot be read (${messageOf(error)}); refusing to overwrite`)
  }
  let document = {}
  if (text.trim().length > 0) {
    let parsed
    try {
      parsed = parse(text, path)
    } catch (error) {
      throw new Error(`${path}: cannot be parsed (${summarizeParseError(error)}); refusing to overwrite`)
    }
    if (parsed === null) {
      /* Explicit `null`/`~` is not a mapping. A comment-only or empty YAML
         document is equivalent to an empty file and remains writable. */
      if (hasDocumentContent(text)) {
        throw new Error(`${path}: expected a mapping at the top level; refusing to overwrite`)
      }
    } else if (parsed !== undefined) {
      document = parsed
    }
  }
  if (!isPlainObject(document)) {
    throw new Error(`${path}: expected a mapping at the top level; refusing to overwrite`)
  }
  return { path, exists: true, text, document }
}

/**
 * Read the current text for the pre-write conflict check.
 * @param path - target file path.
 * @returns `{ exists, text }`.
 * @throws When the file exists but cannot be read.
 */
function readSnapshot(path) {
  try {
    return { exists: true, text: readFileSync(path, 'utf8') }
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, text: '' }
    throw new Error(`${path}: cannot be read (${messageOf(error)}); refusing to overwrite`)
  }
}

/**
 * Perform one queued read-modify-write.
 *
 * @param path - target file path.
 * @param options - `{ parse, serialize, mutate, conflictRetries }`.
 *   `mutate({ path, exists, text, document })` returns the complete next
 *   document or throws to refuse the write. `serialize(document, path)` returns
 *   its text form.
 * @returns `{ path, exists, document }` for the committed document.
 * @throws On a malformed/unsupported document, a serialization failure, a
 *   persistent external edit, or an atomic-write failure.
 */
export async function updateSettingsFile(path, options = {}) {
  const { parse, serialize, mutate } = options
  if (typeof parse !== 'function') throw new TypeError('updateSettingsFile expects a parse function')
  if (typeof serialize !== 'function') throw new TypeError('updateSettingsFile expects a serialize function')
  if (typeof mutate !== 'function') throw new TypeError('updateSettingsFile expects a mutate function')
  const conflictRetries = Number.isInteger(options.conflictRetries) && options.conflictRetries >= 0
    ? options.conflictRetries
    : DEFAULT_CONFLICT_RETRIES
  const target = resolve(path)
  return await withSettingsLock(target, async () => {
    for (let attempt = 0; ; attempt += 1) {
      const read = readSettingsFile(target, parse)
      const document = await mutate(read)
      if (!isPlainObject(document)) {
        throw new Error(`${target}: writer produced a non-mapping document; refusing to overwrite`)
      }
      let text = await serialize(document, target)
      if (typeof text !== 'string') throw new Error(`${target}: serializer returned no text`)
      if (!text.endsWith('\n')) text += '\n'
      /* The queue protects panel writers from each other; this check protects
         the file from an editor that saved while the mutation was running. */
      const current = readSnapshot(target)
      if (current.exists !== read.exists || current.text !== read.text) {
        if (attempt >= conflictRetries) {
          throw new Error(`${target}: changed on disk while writing; refusing to overwrite (re-read and retry)`)
        }
        continue
      }
      atomicWrite(target, text)
      return { path: target, exists: read.exists, document }
    }
  })
}
