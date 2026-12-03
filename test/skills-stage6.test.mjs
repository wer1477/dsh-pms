import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parse as parseYaml } from 'yaml'
import { Context } from '@deepseek-ai/cordis'
import SkillRegistry, { isModelInvocable } from '@deepseek-ai/dsh-skill'
import { FileSystemSkillProvider } from '@deepseek-ai/dsh-skill-filesystem'
import { createScope, scopeOf } from '@deepseek-ai/dsh-scope'
import { nodeProbe } from '../lib/chain.js'
import { buildLayers } from '../lib/layers.js'
import {
  POLICY_SKILL_PROVIDER,
  ProjectSkillProvider,
  chainSkillRoots,
  createSkillsMount,
  filterSkillObservation,
  skillRankStep,
  skillRootsFor
} from '../lib/skills.js'

/** Resolve the next macrotask; plugin fibers apply synchronously but the
 * registry service is installed by a fiber that may settle on the microtask. */
const tick = () => new Promise((resolve) => setImmediate(resolve))

/** A temporary workspace with an isolated harness home. */
function workspace(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-pms-skills6-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const cwd = join(root, 'repo')
  const home = join(root, 'home')
  const dshHome = join(root, 'dsh')
  mkdirSync(join(cwd, '.git'), { recursive: true })
  mkdirSync(join(cwd, '.dsh'), { recursive: true })
  mkdirSync(home, { recursive: true })
  mkdirSync(dshHome, { recursive: true })
  return { root, cwd, home, dshHome, env: { HOME: home, DSH_HOME: dshHome } }
}

/** Write one directory-bundle skill. */
function writeSkill(directory, name, description = `${name} description`, body = name) {
  mkdirSync(join(directory, name), { recursive: true })
  writeFileSync(
    join(directory, name, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`
  )
}

/** Resolved settings used by both the mount and a preview. */
function settingsFor(tree) {
  return {
    boundary: '',
    rootMarkers: ['.git'],
    maxDepth: 8,
    includeBoundary: false,
    policyFiles: ['.dsh/pms.yml'],
    mcpFiles: ['.dsh/mcp.yml'],
    skillDirs: ['.dsh/skills', '.agents/skills'],
    parseDocument: (text) => parseYaml(text),
    env: tree.env
  }
}

/** Wait until a service is visible. */
async function waitForService(ctx, name) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (ctx.get(name) !== undefined) return
    await tick()
  }
  throw new Error(`service ${name} did not appear`)
}

/** A deterministic in-memory filesystem for the provider's `ctx.fs` seam. */
function fakeFileSystem(entriesByPath, textsByPath, failures) {
  const read = (path) => {
    if (failures.has(path)) {
      const error = new Error(`permission denied: ${path}`)
      error.code = 'EACCES'
      throw error
    }
    if (!(path in textsByPath)) {
      const error = new Error(`missing: ${path}`)
      error.code = 'ENOENT'
      throw error
    }
    return textsByPath[path]
  }
  return {
    async resolve(path) {
      return { displayPath: path }
    },
    async listDir(target) {
      if (failures.has(target.displayPath)) {
        const error = new Error(`permission denied: ${target.displayPath}`)
        error.code = 'EACCES'
        throw error
      }
      const value = entriesByPath[target.displayPath]
      if (value instanceof Error) throw value
      if (value === undefined) {
        const error = new Error(`missing: ${target.displayPath}`)
        error.code = 'ENOENT'
        throw error
      }
      return value.map((entry) => ({
        name: entry.name,
        type: entry.type,
        target: { displayPath: entry.path }
      }))
    },
    async stat(target) {
      return { type: 'file' }
    },
    processPath(target) {
      return target.displayPath
    },
    async readText(target) {
      return read(target.displayPath)
    }
  }
}

test('the observation filter preserves both provider protocols and partial-result fields', () => {
  const disabled = new Set(['beta'])
  const array = [{ name: 'alpha' }, { name: 'beta' }]
  assert.deepEqual(filterSkillObservation(array, disabled), [{ name: 'alpha' }])
  assert.deepEqual(filterSkillObservation(array, new Set()), array)

  const partial = { candidates: array, complete: false, protocolRevision: 7 }
  const filtered = filterSkillObservation(partial, disabled)
  assert.deepEqual(filtered, {
    candidates: [{ name: 'alpha' }],
    complete: false,
    protocolRevision: 7
  })
  assert.notEqual(filtered, partial, 'the partial observation must be copied, not mutated')
  assert.equal(filterSkillObservation(partial, new Set()), partial)
})

test('one failed skill root keeps healthy candidates, filters disabled names and preserves complete:false', async (t) => {
  const tree = workspace(t)
  const settings = settingsFor(tree)
  writeFileSync(join(tree.cwd, '.dsh', 'pms.yml'), JSON.stringify({ skills: { disable: ['beta'] } }))

  const badRoot = join(tree.cwd, '.dsh', 'skills')
  const goodRoot = join(tree.cwd, '.agents', 'skills')
  const skillText = (name) => `---\nname: ${name}\ndescription: ${name} description\n---\n\n${name}\n`
  const texts = {
    [join(goodRoot, 'alpha', 'SKILL.md')]: skillText('alpha'),
    [join(goodRoot, 'beta', 'SKILL.md')]: skillText('beta'),
    [join(goodRoot, 'gamma', 'SKILL.md')]: skillText('gamma')
  }
  const entries = {
    [goodRoot]: [
      { name: 'alpha', type: 'directory', path: join(goodRoot, 'alpha') },
      { name: 'beta', type: 'directory', path: join(goodRoot, 'beta') },
      { name: 'gamma', type: 'directory', path: join(goodRoot, 'gamma') }
    ]
  }
  const failures = new Set([badRoot])
  const ctx = new Context()
  const removeFs = ctx.provide('fs', fakeFileSystem(entries, texts, failures))
  t.after(removeFs)

  const controller = new AbortController()
  const provider = new ProjectSkillProvider(ctx, {
    signal: controller.signal,
    invalidate() {}
  }, {
    providerName: 'filesystem-pms',
    ...settings,
    watch: false
  })
  t.after(async () => provider.dispose())

  const partial = await provider.list({ cwd: tree.cwd })
  assert.equal(Array.isArray(partial), false, 'a failed root must return the partial observation object')
  assert.equal(partial.complete, false)
  assert.deepEqual(partial.candidates.map((candidate) => candidate.name), ['alpha', 'gamma'])

  failures.clear()
  const complete = await provider.list({ cwd: tree.cwd })
  assert.equal(Array.isArray(complete), true, 'a healthy discovery must keep the array protocol')
  assert.deepEqual(complete.map((candidate) => candidate.name), ['alpha', 'gamma'])

  /* A policy edit must be visible on the next discovery, not only after a
     remount: no permanent per-cwd disabled cache. */
  writeFileSync(join(tree.cwd, '.dsh', 'pms.yml'), JSON.stringify({ skills: { disable: ['alpha'] } }))
  const staleAlpha = complete.find((candidate) => candidate.name === 'alpha')
  assert.equal(await provider.get(staleAlpha, { cwd: tree.cwd }), undefined, 'get must re-check the current policy')
  const edited = await provider.list({ cwd: tree.cwd })
  assert.deepEqual(edited.map((candidate) => candidate.name), ['beta', 'gamma'])
  const beta = edited.find((candidate) => candidate.name === 'beta')
  assert.match((await provider.get(beta, { cwd: tree.cwd }))?.content ?? '', /beta/)
})

test('dynamic rank steps keep every nearer level ahead of every farther level', () => {
  const fourDirs = ['.dsh/skills', '.agents/skills', '.extra/one', '.extra/two']
  assert.ok(skillRankStep(fourDirs) > fourDirs.length)
  const chain = ['/far', '/middle-a', '/middle-b', '/near'].map((part) => join(tmpdir(), 'dsh-pms-rank', part))
  const roots = chainSkillRoots(chain, chain.at(-1), fourDirs)
  assert.equal(roots.length, chain.length * fourDirs.length)
  const groups = chain.map((_directory, index) => roots.slice(
    index * fourDirs.length,
    (index + 1) * fourDirs.length
  ))
  for (let level = 0; level < groups.length; level += 1) {
    const group = groups[level]
    for (let order = 0; order < fourDirs.length; order += 1) {
      assert.equal(group[order].path, join(chain[level], fourDirs[order]))
      assert.equal(group[order].rank, group[0].rank + order)
    }
  }
  for (let index = 0; index + 1 < groups.length; index += 1) {
    assert.ok(
      Math.max(...groups[index + 1].map((root) => root.rank))
        < Math.min(...groups[index].map((root) => root.rank)),
      `level ${index + 1} must be strictly nearer than level ${index}`
    )
  }

  const fiveDirs = ['.roots/a', '.roots/b', '.roots/c', '.roots/d', '.roots/e']
  const fiveLevels = ['/a', '/b', '/c', '/d', '/e'].map((part) => join(tmpdir(), 'dsh-pms-rank', part))
  const fiveRoots = chainSkillRoots(fiveLevels, fiveLevels.at(-1), fiveDirs)
  for (let index = 0; index + 1 < fiveLevels.length; index += 1) {
    const far = fiveRoots.slice(index * fiveDirs.length, (index + 1) * fiveDirs.length)
    const near = fiveRoots.slice((index + 1) * fiveDirs.length, (index + 2) * fiveDirs.length)
    assert.ok(Math.max(...near.map((root) => root.rank)) < Math.min(...far.map((root) => root.rank)))
  }
})

test('skillRootsFor uses the dynamic step across a real three-level chain', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-pms-rank-chain-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const middle = join(project, 'middle')
  const cwd = join(middle, 'cwd')
  mkdirSync(join(project, '.git'), { recursive: true })
  mkdirSync(cwd, { recursive: true })
  const skillDirs = ['.dsh/skills', '.agents/skills', '.roots/one', '.roots/two']
  const roots = skillRootsFor(cwd, {
    boundary: '',
    rootMarkers: ['.git'],
    maxDepth: 8,
    includeBoundary: false,
    skillDirs,
    parseDocument: (text) => JSON.parse(text),
    probe: nodeProbe(),
    env: { HOME: join(root, 'home'), DSH_HOME: join(root, 'dsh') }
  })
  assert.equal(roots.length, 12)
  const groups = [roots.slice(0, 4), roots.slice(4, 8), roots.slice(8, 12)]
  assert.deepEqual(groups.map((group) => group[0].path), [
    join(project, skillDirs[0]),
    join(middle, skillDirs[0]),
    join(cwd, skillDirs[0])
  ])
  for (const group of groups) {
    for (let order = 0; order < skillDirs.length; order += 1) {
      assert.equal(group[order].rank, group[0].rank + order)
    }
  }
  assert.ok(Math.max(...groups[2].map((root) => root.rank)) < Math.min(...groups[1].map((root) => root.rank)))
  assert.ok(Math.max(...groups[1].map((root) => root.rank)) < Math.min(...groups[0].map((root) => root.rank)))
})

test('the real registry accepts array and partial-observation providers', async (t) => {
  const ctx = new Context()
  const registryFiber = ctx.plugin(SkillRegistry)
  await waitForService(ctx, 'skills')
  t.after(async () => {
    await registryFiber.dispose()
  })

  const candidate = (name, provider, rank) => ({
    name,
    description: `${name} description`,
    invocation: { modelInvocable: true, userInvocable: true },
    source: 'custom',
    provider,
    rank,
    locator: { name }
  })
  const definition = (name, provider) => ({
    ...candidate(name, provider, 100),
    content: `${name} body`,
    locator: undefined
  })

  const arrayFiber = ctx.plugin({
    name: 'test/array-skills',
    inject: ['skills'],
    apply(scope) {
      scope.skills.registerProvider(() => ({
        name: 'array-provider',
        async list() {
          return [candidate('array-skill', 'array-provider', 100)]
        },
        async get() {
          return definition('array-skill', 'array-provider')
        }
      }))
    }
  })
  const objectFiber = ctx.plugin({
    name: 'test/object-skills',
    inject: ['skills'],
    apply(scope) {
      scope.skills.registerProvider(() => ({
        name: 'object-provider',
        async list() {
          return {
            candidates: [candidate('partial-skill', 'object-provider', 200)],
            complete: false
          }
        },
        async get() {
          return definition('partial-skill', 'object-provider')
        }
      }))
    }
  })
  t.after(async () => {
    await arrayFiber.dispose()
    await objectFiber.dispose()
  })

  const observed = await ctx.skills.snapshot({ cwd: join(tmpdir(), 'dsh-pms-contract') })
  assert.deepEqual(observed.skills.map((skill) => skill.name), ['array-skill', 'partial-skill'])
  assert.equal(observed.complete, false, 'an incomplete provider must make the catalog incomplete')
  assert.equal((await ctx.skills.get('array-skill', { cwd: join(tmpdir(), 'dsh-pms-contract') }))?.content, 'array-skill body')
  assert.equal((await ctx.skills.get('partial-skill', { cwd: join(tmpdir(), 'dsh-pms-contract') }))?.content, 'partial-skill body')
})

test('the real registry retries an incomplete discovery and caches only the completed result', async (t) => {
  const ctx = new Context()
  const registryFiber = ctx.plugin(SkillRegistry)
  await waitForService(ctx, 'skills')
  t.after(async () => {
    await registryFiber.dispose()
  })

  const candidate = {
    name: 'retry-skill',
    description: 'retry-skill description',
    invocation: { modelInvocable: true, userInvocable: true },
    source: 'custom',
    provider: 'retry-provider',
    rank: 100,
    locator: { name: 'retry-skill' }
  }
  let calls = 0
  const providerFiber = ctx.plugin({
    name: 'test/retry-skills',
    inject: ['skills'],
    apply(scope) {
      scope.skills.registerProvider(() => ({
        name: 'retry-provider',
        async list() {
          calls += 1
          /* The first observation is incomplete, so the registry must not cache
             it and must ask again on the next request boundary. */
          if (calls === 1) return { candidates: [candidate], complete: false }
          return [candidate]
        },
        async get() {
          return { ...candidate, content: 'retry body', locator: undefined }
        }
      }))
    }
  })
  t.after(async () => {
    await providerFiber.dispose()
  })

  const lookup = { cwd: join(tmpdir(), 'dsh-pms-retry') }
  const first = await ctx.skills.snapshot(lookup)
  assert.equal(first.complete, false)
  assert.deepEqual(first.skills.map((skill) => skill.name), ['retry-skill'])
  assert.equal(calls, 1)

  const second = await ctx.skills.snapshot(lookup)
  assert.equal(second.complete, true, 'the completed observation must be reported complete')
  assert.deepEqual(second.skills.map((skill) => skill.name), ['retry-skill'])
  assert.equal(calls, 2, 'an incomplete observation must be retried instead of cached')

  const third = await ctx.skills.snapshot(lookup)
  assert.equal(third.complete, true)
  assert.equal(calls, 2, 'a completed observation may be cached')
})

test('the real registry scopes PMS skills and blocks a disabled default-provider copy', async (t) => {
  const tree = workspace(t)
  const projectSkills = join(tree.cwd, '.dsh', 'skills')
  const agentSkills = join(tree.cwd, '.agents', 'skills')
  const extraRoot = join(tree.root, 'default-extra')
  writeSkill(projectSkills, 'alpha')
  writeSkill(projectSkills, 'legacy')
  writeSkill(agentSkills, 'pms-only')
  writeSkill(extraRoot, 'default-only')
  writeFileSync(
    join(tree.cwd, '.dsh', 'pms.yml'),
    JSON.stringify({ skills: { disable: ['legacy'] } })
  )

  const ctx = new Context()
  const registryFiber = ctx.plugin(SkillRegistry)
  await waitForService(ctx, 'skills')
  t.after(async () => registryFiber.dispose())

  const defaultFiber = ctx.plugin({
    name: 'test/default-file-system-skills',
    inject: ['skills'],
    apply(scope) {
      scope.skills.registerProvider((control) => new FileSystemSkillProvider(scope, control, {
        providerName: 'filesystem-default',
        includeDefaultRoots: false,
        customSkillDirs: [projectSkills, extraRoot],
        watch: false,
        dshHome: tree.dshHome,
        agentsHome: join(tree.root, 'agents')
      }))
    }
  })
  t.after(async () => defaultFiber.dispose())

  const settings = settingsFor(tree)
  const layerSnapshot = buildLayers(tree.cwd, {
    ...settings,
    probe: nodeProbe()
  })
  const agent = { session: { id: 'skill-contract-agent', header: { cwd: tree.cwd } } }
  const agentScope = createScope(ctx, agent)
  t.after(async () => agentScope.dispose())
  assert.equal(scopeOf(agentScope.ctx), agent, 'the Agent object is the registry scope key')

  const mountFiber = agentScope.ctx.plugin(createSkillsMount(settings, {
    layers: layerSnapshot.layers,
    cwd: tree.cwd,
    disabled: layerSnapshot.effective.skills.disable
  }))
  t.after(async () => mountFiber.dispose())
  await tick()

  const lookup = { cwd: tree.cwd, scope: agent }
  const globalList = await ctx.skills.list({ cwd: tree.cwd })
  assert.deepEqual(globalList.map((skill) => skill.name), ['alpha', 'default-only', 'legacy'])
  assert.ok(globalList.every((skill) => skill.provider === 'filesystem-default'))

  const scoped = await ctx.skills.snapshot(lookup)
  assert.equal(scoped.complete, true)
  const byName = new Map(scoped.skills.map((skill) => [skill.name, skill]))

  assert.equal(byName.get('alpha')?.provider, 'filesystem-pms', 'the PMS layer beats the default project copy')
  assert.equal(byName.get('alpha')?.source, 'project-dsh')
  assert.equal(byName.get('pms-only')?.provider, 'filesystem-pms', 'an agent-only skill is visible in the agent scope')
  assert.equal(byName.get('default-only')?.provider, 'filesystem-default', 'other providers still coexist')
  assert.equal(byName.get('legacy')?.provider, POLICY_SKILL_PROVIDER)
  assert.equal(byName.get('legacy')?.invocation.modelInvocable, false)
  assert.equal(byName.get('legacy')?.invocation.userInvocable, false)
  assert.equal(isModelInvocable(byName.get('legacy')), false)
  assert.equal(await ctx.skills.get('legacy', lookup), undefined, 'the default-provider copy must not be loadable')
  assert.equal((await ctx.skills.get('alpha', lookup))?.provider, 'filesystem-pms')
  assert.equal((await ctx.skills.get('default-only', lookup))?.provider, 'filesystem-default')

  /* `enable` cancels `disable` at the next provider invalidation. A temporary
     registration is a supported invalidation boundary and forces a re-list. */
  writeFileSync(
    join(tree.cwd, '.dsh', 'pms.yml'),
    JSON.stringify({ skills: { disable: ['alpha'], enable: ['legacy'] } })
  )
  /* The registry still holds the pre-edit catalog here; the provider's own
     get() must refuse the stale winner before any invalidation happens. */
  assert.equal(await ctx.skills.get('alpha', lookup), undefined)

  const off = ctx.skills.registerProvider(() => ({
    name: 'cache-buster',
    async list() {
      return []
    },
    async get() {
      return undefined
    }
  }))
  off()

  const refreshed = await ctx.skills.snapshot(lookup)
  const refreshedByName = new Map(refreshed.skills.map((skill) => [skill.name, skill]))
  assert.equal(refreshedByName.get('alpha')?.provider, POLICY_SKILL_PROVIDER, 'the edited disable list takes effect')
  assert.equal(refreshedByName.get('alpha')?.invocation.modelInvocable, false)
  assert.equal(refreshedByName.get('legacy')?.provider, 'filesystem-pms', 'enable restores the chain candidate')
  assert.equal(isModelInvocable(refreshedByName.get('legacy')), true)
  assert.equal((await ctx.skills.get('legacy', lookup))?.content.includes('legacy'), true)
})

test('the declared peer range covers the installed skill protocol packages', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const registryPkg = JSON.parse(readFileSync(new URL('../node_modules/@deepseek-ai/dsh-skill/package.json', import.meta.url), 'utf8'))
  const filesystemPkg = JSON.parse(readFileSync(new URL('../node_modules/@deepseek-ai/dsh-skill-filesystem/package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.peerDependencies['@deepseek-ai/dsh-skill'], '^0.2.2-rc.3')
  assert.equal(pkg.peerDependencies['@deepseek-ai/dsh-skill-filesystem'], '^0.2.2-rc.3')
  for (const installed of [registryPkg.version, filesystemPkg.version]) {
    const match = /^0\.2\.2-rc\.(\d+)$/.exec(installed)
    assert.ok(match, `installed version ${installed} must fit ^0.2.2-rc.3`)
    assert.ok(Number(match[1]) >= 3)
  }
})
