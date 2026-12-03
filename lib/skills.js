/**
 * The skill half of the chain.
 *
 * The shipped filesystem provider resolves exactly one project root — the nearest
 * ancestor carrying a root marker — and scans only `<root>/.dsh/skills` and
 * `<root>/.agents/skills`. dsh-pms keeps that implementation and overrides only
 * `roots(cwd)`, so discovery, frontmatter parsing, invocation policy, watching
 * and invalidation cannot drift from upstream. The single root becomes the whole
 * ancestor chain; ranks decide a duplicate name, so the nearest level wins.
 *
 * The provider is mounted into each Agent's own scope: the shipped provider is
 * not always in the host layer (the `web` profile mounts it inside every agent
 * preset), and an agent-layer registration is what makes a nearer level beat the
 * shipped project root in every profile layout.
 *
 * @module dsh-pms/skills
 */
import { join } from 'node:path'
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
/** Ranks consumed per ancestor level, so a nearer level beats every farther source. */
export const PROJECT_RANK_STEP = 2

/**
 * Turn a directory chain into ranked skill roots.
 * @param chain - directories ordered boundary-side first.
 * @param cwd - session working directory used to measure distance.
 * @param skillDirs - relative directories a level contributes, in rank order.
 * @returns Roots ordered nearest level first, each level contributing both roots.
 */
export function chainSkillRoots(chain, cwd, skillDirs = DEFAULT_SKILL_DIRS) {
  if (chain.length === 0) return []
  const projectRoot = chain[0]
  const last = chain.length - 1
  const roots = []
  for (let index = 0; index < chain.length; index++) {
    const directory = chain[index]
    const distance = last - index
    const base = distance * PROJECT_RANK_STEP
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
 * @returns Roots ordered nearest level first.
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
class ProjectSkillProvider extends FileSystemSkillProvider {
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
    /** Effective `skills.disable` per working directory. */
    this.disabledCache = new Map()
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
   * @param cwd - session working directory.
   * @returns Disabled skill names; empty when no policy applies.
   */
  disabledFor(cwd) {
    if (typeof cwd !== 'string') return EMPTY_SET
    if (this.usesLayersFor(cwd) && this.layersDisabled !== undefined) return this.layersDisabled
    if (typeof this.parseDocument !== 'function') return EMPTY_SET
    const cached = this.disabledCache.get(cwd)
    if (cached !== undefined) return cached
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
      const disabled = new Set(snapshot.effective.skills.disable)
      this.disabledCache.set(cwd, disabled)
      return disabled
    } catch {
      return EMPTY_SET
    }
  }

  /**
   * List this session's skills, minus the ones the policy disables.
   * @param options - the registry's lookup options.
   * @returns Shipped discovery results without disabled names.
   */
  async list(options) {
    const list = await super.list(options)
    const disabled = this.disabledFor(options?.cwd)
    if (disabled.size === 0) return list
    return list.filter((skill) => !disabled.has(skill.name))
  }

  /**
   * Compose this session's chain roots.
   * @param cwd - session working directory, or `undefined` when none is known.
   * @returns Chain roots, nearest level first; the lowest rank wins a duplicate.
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
