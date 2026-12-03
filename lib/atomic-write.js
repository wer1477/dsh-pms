/**
 * Atomic text writes for the files this plugin owns.
 *
 * A reader must never observe a half-written policy document: every writer
 * writes a unique temporary file beside the destination and renames it into
 * place. Windows can reject replacing an existing destination, so the helper
 * falls back to an in-place write there rather than losing the update.
 *
 * @module dsh-pms/atomic-write
 */
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

/**
 * Write a temporary file beside the target and rename it into place.
 * @param path - destination path.
 * @param text - complete file contents.
 */
export function atomicWrite(path, text) {
  const directory = dirname(path)
  mkdirSync(directory, { recursive: true })
  const temporary = join(
    directory,
    `.${basename(path)}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 8)}.tmp`
  )
  try {
    writeFileSync(temporary, text, { encoding: 'utf8', mode: 0o600 })
    try {
      renameSync(temporary, path)
    } catch (error) {
      /* Windows can reject replacing an existing destination (EPERM/EEXIST).
         Fall back to an in-place write rather than losing the update. */
      if (!['EPERM', 'EEXIST', 'EACCES', 'EBUSY'].includes(error?.code)) throw error
      writeFileSync(path, text, { encoding: 'utf8', mode: 0o600 })
      rmSync(temporary, { force: true })
    }
  } catch (error) {
    try {
      rmSync(temporary, { force: true })
    } catch {
      /* the original error is more useful */
    }
    throw error
  }
}
