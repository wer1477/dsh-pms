/**
 * Atomic text writes for the files this plugin owns.
 *
 * A reader must never observe a half-written policy document: every writer
 * writes a unique temporary file beside the destination and renames it into
 * place. Replacing an existing destination is delegated to the platform's
 * atomic rename; there is deliberately no "write in place if rename fails"
 * fallback, because that would expose readers to a truncated document and could
 * leave a partially written file behind after a crash.
 *
 * Windows can reject a rename while another program holds the destination open
 * (`EPERM`, `EBUSY`, `EACCES`, `EEXIST`). Those errors are retried with a short
 * bounded backoff. When the budget is exhausted the temporary file is removed,
 * the destination is left untouched, and the rename error is thrown.
 *
 * @module dsh-pms/atomic-write
 */
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

/** Rename failures that commonly mean "another process holds the file". */
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'EEXIST'])
/** Extra attempts after the first rename. */
const DEFAULT_RENAME_RETRIES = 3
/** First backoff delay; later attempts double it. */
const DEFAULT_RETRY_DELAY_MS = 10

/**
 * Block the current thread briefly, so a synchronous retry does not spin.
 * @param milliseconds - non-negative delay.
 */
function sleepSync(milliseconds) {
  if (!(milliseconds > 0)) return
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds)
}

/**
 * Normalize a caller-supplied retry count.
 * @param value - candidate.
 * @returns A non-negative integer, or the default.
 */
function retryCount(value) {
  return Number.isInteger(value) && value >= 0 ? value : DEFAULT_RENAME_RETRIES
}

/**
 * Normalize a caller-supplied backoff delay.
 * @param value - candidate.
 * @returns A non-negative finite number, or the default.
 */
function retryDelay(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : DEFAULT_RETRY_DELAY_MS
}

/**
 * Write a temporary file beside the target and rename it into place.
 *
 * @param path - destination path.
 * @param text - complete file contents.
 * @param options - test seams: `mkdir`, `writeText`, `rename`, `remove`, `sleep`,
 *   `retries` and `retryDelayMs`. Production callers should omit it.
 * @throws When the temporary file cannot be written or the rename cannot
 *   replace the destination before the retry budget is exhausted.
 */
export function atomicWrite(path, text, options = {}) {
  const directory = dirname(path)
  const mkdir = options.mkdir ?? mkdirSync
  const writeText = options.writeText ?? writeFileSync
  const rename = options.rename ?? renameSync
  const remove = options.remove ?? rmSync
  const sleep = options.sleep ?? sleepSync
  const retries = retryCount(options.retries)
  const baseDelay = retryDelay(options.retryDelayMs)
  mkdir(directory, { recursive: true })
  const temporary = join(
    directory,
    `.${basename(path)}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 8)}.tmp`
  )
  try {
    writeText(temporary, text, { encoding: 'utf8', mode: 0o600 })
    for (let attempt = 0; ; attempt += 1) {
      try {
        rename(temporary, path)
        return
      } catch (error) {
        /* Only a transient lock is retried. Anything else (a missing parent, a
           cross-device rename, a directory target) is a real failure and must
           not turn into a non-atomic overwrite. */
        if (!RETRYABLE_RENAME_CODES.has(error?.code) || attempt >= retries) throw error
        sleep(baseDelay * 2 ** attempt)
      }
    }
  } catch (error) {
    try {
      remove(temporary, { force: true })
    } catch {
      /* the write error is more useful than a cleanup error */
    }
    throw error
  }
}
