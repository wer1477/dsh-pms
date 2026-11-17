/**
 * Read the session working directory.
 *
 * The harness exposes a `workingDirectory` projection because a session does not
 * always run where its header says: a delegation child is created in its parent's
 * directory and moved to its own `cwd` during setup, and any session can move
 * later through the working-directory tool. Reading the projection on every
 * assembly follows both cases without a watcher.
 *
 * @module dsh-pms/working-directory
 */
/**
 * Resolve the directory a session works in.
 * @param service - the `workingDirectory` service, or `undefined` when the
 *   profile does not mount it.
 * @param session - the session whose directory is wanted.
 * @returns The live directory, falling back to the session header, or
 *   `undefined` when neither is usable.
 */
export function effectiveWorkingDirectory(service, session) {
  try {
    const live = service?.get?.(session)
    if (typeof live === 'string' && live.length > 0) return live
  } catch {
    /* fall through to the header */
  }
  const header = session?.header?.cwd
  return typeof header === 'string' && header.length > 0 ? header : undefined
}
