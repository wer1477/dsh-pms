/**
 * Read and merge per-level strategy files (`.dsh/pms.yml`).
 *
 * A strategy file never carries content: it says whether a level inherits from
 * its ancestors, how its files order, and which declarations it disables. That
 * separation is deliberate — the content of a level stays in `AGENTS.md`,
 * `.dsh/mcp.yml` and `.dsh/skills`, the files other tools and the shipped
 * providers already read.
 *
 * Merging is nearest-wins per knob, with one exception: `disable` lists
 * accumulate and a nearer `enable` cancels a farther `disable`, because a
 * disable is usually a machine-local preference (`$HOME`) that one project has
 * to lift rather than a value that may silently vanish.
 *
 * Parsing never throws on a malformed document: an unusable file contributes
 * nothing and reports a warning, so one bad level cannot strip a session of the
 * rest of its chain.
 *
 * @module dsh-pms/policy
 */
/** Schema version this reader understands. */
export const POLICY_VERSION = 1
/** Keys accepted at the top level; anything else is reported. */
const KNOWN_KEYS = ['version', 'inherit', 'order', 'instructions', 'mcp', 'skills']

/**
 * A policy with every knob unset.
 * @returns A fresh policy object.
 */
export function emptyPolicy() {
  return {
    inherit: undefined,
    /* Legacy alias for `instructions.order`; `parsePolicy` folds it into the
       instructions section so there is one effective field. */
    order: undefined,
    instructions: { disable: undefined, order: undefined },
    mcp: { disable: [], enable: [] },
    skills: { disable: [], enable: [] }
  }
}

/**
 * Normalize one parsed document.
 * @param document - parsed YAML/JSON value, or `undefined` for an empty file.
 * @param options - source path for messages.
 * @returns `{ policy, warnings }`; `warnings` are human-readable lines already
 *   prefixed with the source path.
 */
export function parsePolicy(document, options = {}) {
  const filePath = options.filePath ?? 'pms policy'
  const warnings = []
  const warn = (message) => warnings.push(`${filePath}: ${message}`)
  const policy = emptyPolicy()
  if (document === undefined || document === null) return { policy, warnings }
  if (typeof document !== 'object' || Array.isArray(document)) {
    warn('expected a mapping at the top level; the file is ignored')
    return { policy: emptyPolicy(), warnings }
  }
  for (const key of Object.keys(document)) {
    if (!KNOWN_KEYS.includes(key)) warn(`unknown key "${key}" is ignored`)
  }
  if (document.version !== undefined && document.version !== POLICY_VERSION) {
    warn(`unsupported version ${JSON.stringify(document.version)}; parsing as version ${POLICY_VERSION}`)
  }
  if (document.inherit !== undefined) {
    if (typeof document.inherit === 'boolean') policy.inherit = document.inherit
    else warn('"inherit" must be a boolean; ignored')
  }
  if (document.order !== undefined) {
    if (typeof document.order === 'number' && Number.isFinite(document.order)) policy.order = document.order
    else warn('"order" must be a finite number; ignored')
  }
  if (document.instructions !== undefined) {
    const value = document.instructions
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      warn('"instructions" must be a mapping; ignored')
    } else {
      if (value.disable !== undefined) {
        if (typeof value.disable === 'boolean') policy.instructions.disable = value.disable
        else warn('"instructions.disable" must be a boolean; ignored')
      }
      if (value.order !== undefined) {
        if (typeof value.order === 'number' && Number.isFinite(value.order)) {
          policy.instructions.order = value.order
        } else {
          warn('"instructions.order" must be a finite number; ignored')
        }
      }
    }
  }
  /* The top-level `order` key predates the scoped form. Keep accepting it so an
     existing `.dsh/pms.yml` still reorders its prompt block, but make the
     preferred key explicit when both are present. */
  if (policy.instructions.order === undefined && policy.order !== undefined) {
    policy.instructions.order = policy.order
  } else if (policy.instructions.order !== undefined && policy.order !== undefined) {
    warn('top-level "order" is a legacy alias; "instructions.order" takes precedence')
  }
  for (const kind of ['mcp', 'skills']) {
    const value = document[kind]
    if (value === undefined) continue
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      warn(`"${kind}" must be a mapping; ignored`)
      continue
    }
    for (const list of ['disable', 'enable']) {
      const declared = value[list]
      if (declared === undefined) continue
      if (!Array.isArray(declared)) {
        warn(`"${kind}.${list}" must be a list of names; ignored`)
        continue
      }
      const names = declared.filter((name) => typeof name === 'string' && name.trim().length > 0)
      if (names.length !== declared.length) warn(`"${kind}.${list}" contains non-string entries; they are ignored`)
      policy[kind][list] = names.map((name) => name.trim())
    }
  }
  return { policy, warnings }
}

/**
 * Merge policies from several levels.
 * @param levels - `{ path, policy }` records ordered farthest first.
 * @returns `{ effective, warnings }`, where `effective` is fully resolved:
 *   booleans and numbers have their defaults, lists are plain arrays.
 */
export function mergePolicies(levels) {
  const warnings = []
  let inherit = true
  let order = 0
  let instructionsOrder
  let instructionsDisabled = false
  const mcp = new Set()
  const skills = new Set()
  for (const level of levels) {
    const policy = level.policy ?? emptyPolicy()
    if (policy.inherit !== undefined) inherit = policy.inherit
    if (policy.order !== undefined) order = policy.order
    if (policy.instructions?.order !== undefined) {
      order = policy.instructions.order
      instructionsOrder = policy.instructions.order
    } else if (policy.order !== undefined) {
      instructionsOrder = policy.order
    }
    if (policy.instructions.disable !== undefined) instructionsDisabled = policy.instructions.disable
    applyList(mcp, policy.mcp.disable, policy.mcp.enable)
    applyList(skills, policy.skills.disable, policy.skills.enable)
    for (const warning of level.warnings ?? []) warnings.push(warning)
  }
  return {
    effective: {
      inherit,
      order,
      instructions: { disable: instructionsDisabled, order: instructionsOrder },
      mcp: { disable: [...mcp].sort() },
      skills: { disable: [...skills].sort() }
    },
    warnings
  }
}

/**
 * Apply one level's disable/enable lists to an accumulated set.
 * @param target - names disabled so far.
 * @param disable - names this level disables.
 * @param enable - names this level re-enables.
 */
function applyList(target, disable, enable) {
  for (const name of disable) target.add(name)
  for (const name of enable) target.delete(name)
}
