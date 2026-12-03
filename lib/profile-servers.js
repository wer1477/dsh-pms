/**
 * The profile's own MCP rows, read for identity only.
 *
 * A profile row is written with `!!js` expressions that the loader resolves at
 * fiber-config time (see `cordis-plugin-loader`), so `entry.options.config`
 * still holds `{ __jsExpr }` placeholders. Handing that tree to the MCP client's
 * schema throws — that is exactly the bug that made `exa` and `tavily`
 * uncataloguable.
 *
 * So this module reads nothing but the server name: everything else (tools,
 * descriptions, connection) comes from the live tool registry or from the
 * chain's own `.dsh/mcp.yml`, both of which are fully resolved by the time they
 * are read.
 *
 * @module dsh-pms/profile-servers
 */

/** Row filter: only the profile's MCP client rows carry a mountable server. */
const MCP_CLIENT_PACKAGE = '@deepseek-ai/dsh-mcp-client'

/**
 * Read the server name of one loader entry without touching its value tree.
 * @param entry - loader entry, or anything else in the tree.
 * @returns The server name, or `undefined` for a row that is not an MCP server.
 */
export function entryServerName(entry) {
  if (entry?.options?.name !== MCP_CLIENT_PACKAGE) return undefined
  const serverName = entry.options.config?.serverName
  if (typeof serverName !== 'string' || serverName.length === 0) return undefined
  return serverName
}

/**
 * Collect the profile's MCP rows.
 * @param entries - loader entries.
 * @param exclude - server names already owned by the directory chain.
 * @returns `{ serverName, entryId, sourcePath }` records, in loader order.
 */
export function profileServerRows(entries, exclude = new Set()) {
  const rows = []
  const seen = new Set()
  for (const entry of entries ?? []) {
    const serverName = entryServerName(entry)
    if (serverName === undefined) continue
    /* A disabled row still names its server: the tools it registered are hidden
       from this Agent either way, so the mount must not present it twice. */
    if (entry.disabled === true) continue
    if (exclude.has(serverName) || seen.has(serverName)) continue
    seen.add(serverName)
    rows.push({ serverName, entryId: entry.id, sourcePath: `profile:${entry.id}` })
  }
  return rows
}
