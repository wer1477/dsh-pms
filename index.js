/**
 * dsh-pms — layered instructions, MCP servers and skills for the DeepSeek Harness.
 *
 * One package replaces four single-purpose plugins. Three content kinds share a
 * single model: the directory ancestor chain from a configured boundary down to
 * the session working directory, nearest level winning every duplicate. The
 * shipped providers keep what they already own; dsh-pms contributes the chain,
 * the policy layer (`.dsh/pms.yml`) and one settings panel that reports where
 * each contribution came from.
 *
 * Phase 1 exposes the configuration surface and the package shape only; the
 * layer engine, the three adapters and the MCP gateway are mounted in later
 * phases (see DevLog/merge-project-plugins-into-dsh-pms/plan.md).
 *
 * @module dsh-pms
 */
import z from '@deepseek-ai/schemastery'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'pms'

/** The mounters live on the host plane; each Agent mount registers its own. */
export const inject = []

/** Directory entries that bound the upward walk, matching the harness project root. */
export const DEFAULT_ROOT_MARKERS = ['.git']
/** Maximum number of parent directories visited above the working directory. */
export const DEFAULT_MAX_DEPTH = 16
/** Strategy file probed in each level, most specific format first. */
export const DEFAULT_POLICY_FILES = ['.dsh/pms.yml', '.dsh/pms.yaml', '.dsh/pms.json']
/** MCP configuration files probed in each level, most specific format first. */
export const DEFAULT_MCP_FILES = ['.dsh/mcp.yml', '.dsh/mcp.yaml', '.dsh/mcp.json', '.mcp.json']
/** Prompt section name this plugin owns for the boundary-to-project-root segment. */
export const INSTRUCTIONS_SECTION = 'project:pms-instructions'
/** Placement: after the deployment persona, before tool guidance. */
export const DEFAULT_INSTRUCTIONS_ORDER = 100
/** Default byte budget for this plugin's instruction contribution alone. */
export const DEFAULT_MAX_INSTRUCTION_BYTES = 32768

/** User-facing configuration. */
export const Config = z.object({
  boundary: z.string().default(''),
  rootMarkers: z.array(String).default([...DEFAULT_ROOT_MARKERS]),
  maxDepth: z.number().default(DEFAULT_MAX_DEPTH),
  includeBoundary: z.boolean().default(false),
  agents: z.string().default('all'),
  policyFiles: z.array(String).default([...DEFAULT_POLICY_FILES]),
  mcpFiles: z.array(String).default([...DEFAULT_MCP_FILES]),
  watch: z.boolean().default(true),
  debug: z.boolean().default(false),
  instructions: z
    .object({
      enabled: z.boolean().default(true),
      maxBytes: z.number().default(DEFAULT_MAX_INSTRUCTION_BYTES),
      maxSourceBytes: z.number().default(1048576),
      order: z.number().default(DEFAULT_INSTRUCTIONS_ORDER)
    })
    .default({}),
  mcp: z
    .object({
      progressive: z.boolean().default(true),
      idleTtlMs: z.number().default(600000),
      catalogAutoProbe: z.boolean().default(false)
    })
    .default({})
})

/**
 * Resolve the plugin configuration into the shape the mounters consume.
 * @param config - plugin configuration; every field is optional here.
 * @returns Resolved settings with defaults applied.
 */
export function resolveSettings(config = {}) {
  return {
    boundary: config?.boundary ?? '',
    rootMarkers: config?.rootMarkers ?? [...DEFAULT_ROOT_MARKERS],
    maxDepth: config?.maxDepth ?? DEFAULT_MAX_DEPTH,
    includeBoundary: config?.includeBoundary === true,
    agents: config?.agents === 'root' ? 'root' : 'all',
    policyFiles: config?.policyFiles ?? [...DEFAULT_POLICY_FILES],
    mcpFiles: config?.mcpFiles ?? [...DEFAULT_MCP_FILES],
    watch: config?.watch !== false,
    debug: config?.debug === true,
    instructions: {
      enabled: config?.instructions?.enabled !== false,
      maxBytes: config?.instructions?.maxBytes ?? DEFAULT_MAX_INSTRUCTION_BYTES,
      maxSourceBytes: config?.instructions?.maxSourceBytes ?? 1048576,
      order: config?.instructions?.order ?? DEFAULT_INSTRUCTIONS_ORDER
    },
    mcp: {
      progressive: config?.mcp?.progressive !== false,
      idleTtlMs: config?.mcp?.idleTtlMs ?? 600000,
      catalogAutoProbe: config?.mcp?.catalogAutoProbe === true
    }
  }
}

/**
 * Mount the layered configuration plugin.
 * @param ctx - Host plugin context owning the lifecycle.
 * @param config - plugin configuration; every field is optional.
 */
export function apply(ctx, config = {}) {
  const settings = resolveSettings(config)
  const line = `dsh-pms: loaded (boundary=${settings.boundary || '(unset)'}, progressive=${settings.mcp.progressive})`
  ctx.logger.info(line)
  /* A one-shot run (headless) shows no logger output, so a debug profile also
     writes the activation line where the operator sees it. */
  if (settings.debug) process.stderr.write(`${line}\n`)
  ctx.effect(() => () => {}, 'pms.lifecycle')
}
