/**
 * The skill half of the chain.
 *
 * The shipped filesystem provider resolves exactly one project root — the nearest
 * ancestor carrying a root marker — and scans only `<root>/.dsh/skills` and
 * `<root>/.agents/skills`. dsh-pms keeps that implementation and overrides only
 * `roots(cwd)`, so discovery, frontmatter parsing, invocation policy, watching
 * and invalidation cannot drift from upstream. The single root becomes the whole
 * ancestor chain; ranks decide a duplicate name, so the nearest level wins.
 * It also wraps discovery to drop policy-disabled names and registers a
 * lowest-priority policy candidate so a disabled name cannot fall back to a
 * same-named skill from another provider.
 *
 * The provider is mounted into each Agent's own scope: the shipped provider is
 * not always in the host layer (the `web` profile mounts it inside every agent
 * preset), and an agent-layer registration is what makes a nearer level beat the
 * shipped project root in every profile layout.
 *
 * @module dsh-pms/skills
 */
import { join } from 'node:path'
import { isSkillName } from '@deepseek-ai/dsh-skill'
import { FileSystemSkillProvider } from '@deepseek-ai/dsh-skill-filesystem'
import { DEFAULT_MAX_DEPTH, DEFAULT_ROOT_MARKERS, nodeProbe } from './chain.js'
import { DEFAULT_SKILL_DIRS, buildLayers } from './layers.js'
import { isSamePath } from './platform.js'

/** Shared empty set, so the no-policy path allocates nothing. */
const EMPTY_SET = new Set()

/** Rank of `<dir>/.dsh/skills` for the working directory itself. */
export const PROJECT_DSH_RANK = 100
/** Rank of `<dir>/.agents/skills` at the same level: one above `.dsh`. */
export const PROJECT_AGENTS_RANK = 101
/** Default ranks one ancestor level consumes: two roots plus one spare rank. */
export const PROJECT_RANK_STEP = DEFAULT_SKILL_DIRS.length + 1
/** Name of the policy candidate provider that prevents fallback to a disabled name. */
export const POLICY_SKILL_PROVIDER = 'filesystem-pms-policy'
/** Lowest possible finite rank: a policy candidate wins every same-name collision. */
export const POLICY_SKILL_RANK = Number.MIN_SAFE_INTEGER

/**
 * Ranks one ancestor level may consume.
 *
 * A level contributes one root per configured skill directory, so the step is
 * that count plus one spare rank. The spare rank means adjacent levels can
 * never tie even if a custom `skillDirs` list has three, four or more entries.
 *
 * @param skillDirs - relative directories one level contributes.
 * @returns A positive step strictly larger than the number of roots per level.
 */
export function skillRankStep(skillDirs = DEFAULT_SKILL_DIRS) {
  const count = Array.isArray(skillDirs) ? skillDirs.length : 0
  return Math.max(1, count + 1)
}

/**
 * Turn a directory chain into ranked skill roots.
 * @param chain - directories ordered boundary-side first.
 * @param cwd - session working directory used to measure distance.
 * @param skillDirs - relative directories a level contributes, in rank order.
 * @returns Roots in chain order (farther levels first); each level contributes
 *   one root per `skillDirs` entry. The nearest level has the lowest ranks.
 */
export function chainSkillRoots(chain, cwd, skillDirs = DEFAULT_SKILL_DIRS) {
  if (chain.length === 0) return []
  const projectRoot = chain[0]
  const last = chain.length - 1
  const step = skillRankStep(skillDirs)
  const roots = []
  for (let index = 0; index < chain.length; index++) {
    const directory = chain[index]
    const distance = last - index
    const base = distance * step
    skillDirs.forEach((relative, order) => {
      roots.push({
        path: join(directory, relative),
        source: relative.startsWith('.dsh') ? 'project-dsh' : 'project-agents',
        rank: PROJECT_DSH_RANK + base + order,
        projectRoot
      })
    })
  }
  return roots
}

/**
 * Keep the upstream discovery protocol while filtering disabled names.
 *
 * `FileSystemSkillProvider.list()` returns either an array (complete discovery)
 * or `{ candidates, complete }` (some root or watcher failed). The partial
 * object is the signal the registry uses to avoid caching and to retry; the
 * filter therefore must preserve it rather than coercing every result to an
 * array.
 *
 * @param output - provider discovery result.
 * @param disabled - disabled skill names.
 * @returns The same protocol shape with disabled candidates removed.
 */
export function filterSkillObservation(output, disabled) {
  const names = disabled instanceof Set ? disabled : new Set(disabled ?? [])
  if (names.size === 0) return output
  const keep = (skill) => !names.has(skill?.name)
  if (Array.isArray(output)) return output.filter(keep)
  if (output !== null && typeof output === 'object' && Array.isArray(output.candidates)) {
    return { ...output, candidates: output.candidates.filter(keep) }
  }
  return output
}

/**
 * Candidates carried by a provider observation or a registry snapshot.
 * @param output - provider discovery result or `{ skills, complete }` snapshot.
 * @returns The candidate list.
 */
export function skillObservationCandidates(output) {
  if (Array.isArray(output)) return output
  if (Array.isArray(output?.skills)) return output.skills
  return Array.isArray(output?.candidates) ? output.candidates : []
}

/**
 * Whether either discovery protocol reports a complete observation.
 * @param output - provider discovery result.
 * @returns True for an array or an object with `complete: true`.
 */
export function skillObservationComplete(output) {
  if (Array.isArray(output)) return true
  return output?.complete === true
}

/**
 * Ranked skill roots for one working directory.
 *
 * The skill adapter shares the layer engine with instructions and MCP, so
 * `inherit: false` truncates skills exactly as it truncates the other two.
 * Reading `snapshot.layers` (already sliced at the cutoff) rather than the raw
 * `projectChain` walk is what makes the three kinds agree.
 *
 * @param cwd - absolute session working directory.
 * @param options - boundary, markers, depth cap, skill dirs, policy files,
 *   probe, parser and environment.
 * @returns Roots in chain order; the nearest level carries the lowest ranks.
 */
export function skillRootsFor(cwd, options = {}) {
  if (typeof cwd !== 'string' || cwd.length === 0) return []
  const skillDirs = options.skillDirs ?? DEFAULT_SKILL_DIRS
  const snapshot = buildLayers(cwd, {
    boundary: options.boundary ?? '',
    rootMarkers: options.rootMarkers ?? DEFAULT_ROOT_MARKERS,
    maxDepth: options.maxDepth ?? DEFAULT_MAX_DEPTH,
    includeBoundary: options.includeBoundary === true,
    policyFiles: options.policyFiles,
    skillDirs,
    probe: options.probe ?? nodeProbe(),
    parseDocument: options.parseDocument,
    env: options.env
  })
  return chainSkillRoots(snapshot.layers.map((layer) => layer.id), cwd, skillDirs)
}

/**
 * The shipped provider with the project root replaced by the ancestor chain.
 */
export class ProjectSkillProvider extends FileSystemSkillProvider {
  /**
   * @param ctx - Agent-scoped plugin context owning the lifecycle.
   * @param control - registry control handle supplied to `registerProvider`.
   * @param config - resolved plugin configuration.
   */
  constructor(ctx, control, config = {}) {
    super(ctx, control, config)
    /* The loader validates Config, but the shipped constructor reads its keys raw
       and would fall back to its own name; naming this provider keeps the agent
       layer distinct even when a configuration reaches the mount unvalidated. */
    this.name = config.providerName ?? 'filesystem-pms'
    this.rootMarkers = config.rootMarkers ?? [...DEFAULT_ROOT_MARKERS]
    this.maxDepth = config.maxDepth ?? DEFAULT_MAX_DEPTH
    this.boundary = config.boundary ?? ''
    this.includeBoundary = config.includeBoundary === true
    this.skillDirs = config.skillDirs ?? [...DEFAULT_SKILL_DIRS]
    this.trace = typeof config.trace === 'function' ? config.trace : undefined
    this.policyFiles = config.policyFiles
    this.parseDocument = config.parseDocument
    this.env = config.env
    /** Layer snapshot built for the Agent's cwd, shared with instructions/MCP. */
    this.layers = Array.isArray(config.layers) ? config.layers : undefined
    this.layersCwd = typeof config.cwd === 'string' ? config.cwd : undefined
    this.layersDisabled = Array.isArray(config.disabled) ? new Set(config.disabled) : undefined
  }

  /**
   * Whether the prebuilt snapshot belongs to this lookup directory.
   * @param cwd - session working directory.
   * @returns True when the snapshot can answer without another walk.
   */
  usesLayersFor(cwd) {
    return this.layers !== undefined
      && typeof this.layersCwd === 'string'
      && typeof cwd === 'string'
      && isSamePath(cwd, this.layersCwd)
  }

  /**
   * Names the merged policy disables for one directory.
   *
   * The answer is deliberately recomputed instead of cached: a layer policy
   * edit, an `inherit: false` change or an `enable` entry must take effect at
   * the next provider discovery. The prebuilt mount snapshot is only a
   * fallback for a context without a document parser.
   *
   * @param cwd - session working directory.
   * @returns Disabled skill names; empty when no policy applies.
   */
  disabledFor(cwd) {
    if (typeof cwd !== 'string') return EMPTY_SET
    if (typeof this.parseDocument === 'function') {
      try {
        const snapshot = buildLayers(cwd, {
          boundary: this.boundary,
          rootMarkers: this.rootMarkers,
          maxDepth: this.maxDepth,
          includeBoundary: this.includeBoundary,
          skillDirs: this.skillDirs,
          policyFiles: this.policyFiles,
          probe: nodeProbe(),
          parseDocument: this.parseDocument,
          env: this.env
        })
        return new Set(snapshot.effective.skills.disable)
      } catch {
        /* A broken chain must not turn into an exception for the registry. */
      }
    }
    if (this.usesLayersFor(cwd) && this.layersDisabled !== undefined) return this.layersDisabled
    return EMPTY_SET
  }

  /**
   * List this session's skills, minus the ones the policy disables.
   * @param options - the registry's lookup options.
   * @returns Shipped discovery results without disabled names, in the same
   *   array or partial-observation protocol the provider used.
   */
  async list(options) {
    const output = await super.list(options)
    return filterSkillObservation(output, this.disabledFor(options?.cwd))
  }

  /**
   * Refuse a body the current policy disables.
   *
   * The registry caches a complete catalog; a layer-policy edit that arrives
   * without a provider invalidation must still not load a now-disabled skill
   * from the stale entry. The next discovery removes the summary as well.
   *
   * @param candidate - the candidate selected by the registry.
   * @param options - the registry's lookup options.
   * @returns The body, or `undefined` when the current policy disables it.
   */
  async get(candidate, options) {
    if (this.disabledFor(options?.cwd).has(candidate?.name)) return undefined
    return await super.get(candidate, options)
  }

  /**
   * Compose this session's chain roots.
   * @param cwd - session working directory, or `undefined` when none is known.
   * @returns Chain roots in chain order; the lowest rank wins a duplicate and
   *   belongs to the nearest level.
   */
  async roots(cwd) {
    if (typeof cwd !== 'string' || cwd.length === 0) return []
    if (this.usesLayersFor(cwd)) {
      const roots = chainSkillRoots(this.layers.map((layer) => layer.id), cwd, this.skillDirs)
      this.trace?.(`session skills cwd=${cwd} roots=${roots.length} source=snapshot`)
      return roots
    }
    const roots = skillRootsFor(cwd, {
      boundary: this.boundary,
      rootMarkers: this.rootMarkers,
      maxDepth: this.maxDepth,
      includeBoundary: this.includeBoundary,
      skillDirs: this.skillDirs,
      policyFiles: this.policyFiles,
      parseDocument: this.parseDocument,
      env: this.env
    })
    this.trace?.(`session skills cwd=${cwd} roots=${roots.length}`)
    return roots
  }
}

/**
 * A lowest-priority candidate that keeps a disabled name from falling back to
 * another provider.
 *
 * Filtering only this provider's candidates is not enough: the registry keeps
 * one candidate per name, so removing the PMS copy would let a same-named
 * default, user or bundled skill become the winner. Returning a policy
 * candidate at the lowest finite rank makes the disabled name win every
 * same-name collision; its invocation policy is false on both surfaces and
 * `get()` never yields a body.
 */
class PolicySkillProvider {
  /**
   * @param source - the chain provider whose policy decides the disabled set.
   */
  constructor(source) {
    this.name = POLICY_SKILL_PROVIDER
    this.source = source
  }

  /**
   * List one non-invocable candidate per disabled skill name.
   * @param options - the registry's lookup options.
   * @returns Candidates at the lowest finite rank.
   */
  async list(options) {
    const disabled = this.source?.disabledFor(options?.cwd) ?? EMPTY_SET
    const candidates = []
    for (const name of disabled) {
      if (!isSkillName(name)) continue
      candidates.push({
        name,
        description: 'Disabled by dsh-pms policy for this directory chain.',
        invocation: { modelInvocable: false, userInvocable: false },
        source: 'pms-policy',
        provider: this.name,
        rank: POLICY_SKILL_RANK,
        locator: { name }
      })
    }
    return candidates
  }

  /**
   * A policy candidate has no loadable body.
   * @returns Always `undefined`.
   */
  async get() {
    return undefined
  }
}

/**
 * Preview the skills a PMS session would discover in one directory.
 *
 * The panel uses this for a manually entered directory that is not backed by a
 * live Agent. It reuses the mounted provider implementation (frontmatter,
 * bundle/flat layout, dynamic ranks, disable filtering) but disables watchers
 * and owns no long-lived registration.
 *
 * @param cwd - directory to scan.
 * @param settings - resolved plugin settings.
 * @param snapshot - layer snapshot for that directory, when available.
 * @returns The provider's array or `{ candidates, complete }` discovery result.
 */
export async function previewSkills(cwd, settings = {}, snapshot = undefined) {
  const controller = new AbortController()
  const provider = new ProjectSkillProvider(PREVIEW_CONTEXT, {
    signal: controller.signal,
    invalidate() {}
  }, {
    providerName: 'filesystem-pms-preview',
    rootMarkers: settings.rootMarkers,
    maxDepth: settings.maxDepth,
    boundary: settings.boundary,
    includeBoundary: settings.includeBoundary,
    skillDirs: settings.skillDirs,
    policyFiles: settings.policyFiles,
    parseDocument: settings.parseDocument,
    env: settings.env,
    layers: snapshot?.layers,
    cwd,
    disabled: snapshot?.effective?.skills?.disable,
    watch: false
  })
  try {
    return await provider.list({ cwd })
  } finally {
    await provider.dispose()
  }
}

/**
 * Minimal context for the read-only preview provider. No `fs` service is
 * exposed, so discovery and body parsing use the host filesystem directly.
 */
const PREVIEW_CONTEXT = {
  logger: {
    warn() {},
    info() {}
  },
  get() {
    return undefined
  }
}

/**
 * Register one chain provider in the scope it is mounted into.
 * @param ctx - Agent-scoped plugin context carrying `skills`.
 * @param settings - resolved plugin settings.
 * @param options - prebuilt `{ layers, cwd, disabled }` snapshot from the host.
 */
export function mountSkillProvider(ctx, settings, options = {}) {
  let provider
  ctx.skills.registerProvider((control) => {
    provider = new ProjectSkillProvider(ctx, control, {
      providerName: 'filesystem-pms',
      rootMarkers: settings.rootMarkers,
      maxDepth: settings.maxDepth,
      boundary: settings.boundary,
      includeBoundary: settings.includeBoundary,
      skillDirs: settings.skillDirs,
      policyFiles: settings.policyFiles,
      parseDocument: settings.parseDocument,
      env: settings.env,
      layers: options.layers,
      cwd: options.cwd,
      disabled: options.disabled,
      trace: settings.trace
    })
    return provider
  })
  /* The policy provider is registered after the chain provider so it can read
     the current disabled set lazily, once per registry collection. */
  ctx.skills.registerProvider(() => new PolicySkillProvider(provider))
  ctx.effect(function* () {
    yield async () => {
      await provider?.dispose()
    }
  }, 'dsh-pms skill watcher')
  /* A first-party write is a mutation the watcher may not have settled on yet;
     invalidating here makes a model-authored skill visible at once. */
  ctx.on('fs/observed', (target, _observation, actor) => {
    if (mutationToolName(actor) === undefined) return
    provider?.observeHostMutation(target.displayPath)
  })
}

/**
 * The per-Agent provider mount: a plugin, because an Agent scope is the layer.
 * @param settings - resolved plugin settings.
 * @param options - prebuilt `{ layers, cwd, disabled }` snapshot from the host.
 * @returns A Cordis plugin object mounted into an Agent context.
 */
export function createSkillsMount(settings, options = {}) {
  return {
    name: 'pms/skills',
    inject: ['skills'],
    apply(ctx) {
      mountSkillProvider(ctx, settings, options)
    }
  }
}

/**
 * Name of the first-party mutation tool behind an observation, if any.
 * @param actor - the actor recorded on an `fs/observed` event.
 * @returns `'write'`, `'edit'`, or `undefined` for any other actor.
 */
function mutationToolName(actor) {
  if (typeof actor !== 'object' || actor === null || !('name' in actor)) return undefined
  const value = actor.name
  return value === 'edit' || value === 'write' ? value : undefined
}
