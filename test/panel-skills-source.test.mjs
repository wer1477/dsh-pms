import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parse as parseYaml } from 'yaml'
import { Context } from '@deepseek-ai/cordis'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import { FileSystemSkillProvider } from '@deepseek-ai/dsh-skill-filesystem'
import { createScope } from '@deepseek-ai/dsh-scope'
import { nodeProbe } from '../lib/chain.js'
import { buildLayers } from '../lib/layers.js'
import { PmsPanelGateway } from '../lib/panel.js'
import { createSkillsMount } from '../lib/skills.js'

/** A temporary workspace with two marked directories and an isolated home. */
function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-pms-panel-skills-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const live = join(root, 'live')
  const other = join(root, 'other')
  const manual = join(root, 'manual')
  for (const directory of [live, other, manual]) {
    mkdirSync(join(directory, '.git'), { recursive: true })
    mkdirSync(join(directory, '.dsh'), { recursive: true })
  }
  const home = join(root, 'home')
  const dshHome = join(root, 'dsh')
  mkdirSync(home, { recursive: true })
  mkdirSync(dshHome, { recursive: true })
  return { root, live, other, manual, home, dshHome, env: { HOME: home, DSH_HOME: dshHome } }
}

/** Write one directory-bundle skill. */
function writeSkill(directory, name) {
  const skillDirectory = join(directory, 'skills', name)
  mkdirSync(skillDirectory, { recursive: true })
  writeFileSync(
    join(skillDirectory, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${name} description\n---\n\n${name}\n`
  )
}

/** Panel settings for the fixture. */
function settingsFor(tree) {
  return {
    boundary: '',
    rootMarkers: ['.git'],
    maxDepth: 6,
    includeBoundary: false,
    policyFiles: ['.dsh/pms.yml'],
    mcpFiles: ['.dsh/mcp.yml'],
    skillDirs: ['.dsh/skills', '.agents/skills'],
    parseDocument: (text) => parseYaml(text),
    mcpLazyLoading: { enabled: true, eagerServers: [] },
    instructions: { enabled: false, maxBytes: 1000 },
    env: tree.env
  }
}

/** One live Agent shape the panel reads. */
function agent(id, cwd) {
  return { session: { id, header: { cwd } } }
}

/** A skills registry double that records lookup scopes. */
function fakeSkills(handler) {
  const calls = []
  return {
    calls,
    async snapshot(lookup) {
      calls.push({ method: 'snapshot', ...lookup })
      if (typeof handler === 'function') return await handler(lookup)
      return {
        skills: [{
          name: 'scoped-skill',
          description: 'scoped',
          source: 'project-dsh',
          provider: 'filesystem-pms',
          invocation: { modelInvocable: true, userInvocable: true },
          path: join(lookup.cwd, '.dsh', 'skills', 'scoped-skill', 'SKILL.md')
        }],
        complete: true
      }
    }
  }
}

/** Build a gateway without running a Cordis registry. */
function gatewayFor({ tree, agents = [], skills }) {
  const gateway = Object.create(PmsPanelGateway.prototype)
  gateway.settings = settingsFor(tree)
  gateway.env = tree.env
  gateway.dshHome = tree.dshHome
  gateway.parseDocument = (text, path) => (/\.json$/i.test(path) ? JSON.parse(text) : parseYaml(text))
  gateway.ctx = {
    get(name) {
      if (name === 'agents') return { list: () => agents }
      if (name === 'workingDirectory') return { get: (session) => session?.header?.cwd }
      if (name === 'skills') return skills
      return undefined
    },
    loader: { entries: () => [] }
  }
  gateway.getApplyState = () => ({ state: 'idle' })
  gateway.getConnectionStatus = () => null
  gateway.getMcpDiagnostics = () => []
  gateway.isShadowed = () => null
  return gateway
}

test('a live directory is queried through its own Agent scope', async (t) => {
  const tree = fixture(t)
  const liveAgent = agent('live-1', tree.live)
  const skills = fakeSkills()
  const gateway = gatewayFor({ tree, agents: [liveAgent], skills })

  const status = await gateway.status()
  assert.equal(status.ok, true)
  assert.equal(status.scope.cwd, tree.live)
  assert.deepEqual(status.skillDiscovery, {
    mode: 'live',
    source: 'agent-registry',
    live: true,
    cwd: tree.live,
    scope: 'agent',
    sessionId: 'live-1',
    complete: true,
    error: null
  })
  assert.equal(status.skills.length, 1)
  assert.equal(status.skills[0].name, 'scoped-skill')
  assert.equal(status.skills[0].provider, 'filesystem-pms')
  assert.equal(status.skills[0].discovery, 'live')
  assert.equal(status.skills[0].disabled, false)
  assert.equal(skills.calls.length, 1)
  assert.equal(skills.calls[0].cwd, tree.live)
  assert.equal(skills.calls[0].scope, liveAgent, 'the registry must receive the Agent scope key')

  const atLive = await gateway.statusAt(tree.live)
  assert.equal(atLive.skillDiscovery.mode, 'live')
  assert.equal(skills.calls.at(-1).scope, liveAgent)
})

test('a manual directory is a preview and never borrows the live scope', async (t) => {
  const tree = fixture(t)
  writeSkill(join(tree.manual, '.dsh'), 'manual-skill')
  const liveAgent = agent('live-1', tree.live)
  const skills = fakeSkills()
  const gateway = gatewayFor({ tree, agents: [liveAgent], skills })

  const manual = await gateway.statusAt(tree.manual)
  assert.equal(manual.ok, true)
  assert.equal(manual.scope.requested, 'manual')
  assert.deepEqual(manual.skillDiscovery, {
    mode: 'preview',
    source: 'directory-scan',
    live: false,
    cwd: tree.manual,
    scope: null,
    sessionId: null,
    complete: true,
    error: null
  })
  assert.equal(skills.calls.length, 0, 'a manual directory must not query the live registry')
  const row = manual.skills.find((entry) => entry.name === 'manual-skill')
  assert.ok(row)
  assert.equal(row.discovery, 'preview')
  assert.equal(row.provider, 'filesystem-pms-preview')
  assert.equal(row.modelInvocable, true)
  assert.equal(row.disabled, false)
  assert.equal(row.layer, tree.manual)
})

test('multiple live Agents are matched by their effective directory', async (t) => {
  const tree = fixture(t)
  const first = agent('live-1', tree.live)
  const second = agent('live-2', tree.other)
  const skills = fakeSkills()
  const gateway = gatewayFor({ tree, agents: [first, second], skills })

  await gateway.statusAt(tree.live)
  assert.equal(skills.calls.at(-1).scope, first)
  assert.equal(skills.calls.at(-1).cwd, tree.live)

  await gateway.statusAt(tree.other)
  assert.equal(skills.calls.at(-1).scope, second)
  assert.equal(skills.calls.at(-1).cwd, tree.other)

  /* No explicit directory follows the most recently registered Agent. */
  await gateway.status()
  assert.equal(skills.calls.at(-1).scope, second)
})

test('a disabled preview skill stays visible as disabled and is not live', async (t) => {
  const tree = fixture(t)
  writeSkill(join(tree.manual, '.dsh'), 'manual-skill')
  writeFileSync(
    join(tree.manual, '.dsh', 'pms.yml'),
    JSON.stringify({ skills: { disable: ['manual-skill'] } })
  )
  const skills = fakeSkills()
  const gateway = gatewayFor({ tree, agents: [agent('live-1', tree.live)], skills })

  const manual = await gateway.statusAt(tree.manual)
  assert.equal(manual.skillDiscovery.mode, 'preview')
  const row = manual.skills.find((entry) => entry.name === 'manual-skill')
  assert.ok(row, 'the panel must keep a row so the skill can be re-enabled')
  assert.equal(row.disabled, true)
  assert.equal(row.modelInvocable, null)
  assert.equal(row.discovery, 'preview')
  assert.equal(skills.calls.length, 0)
})

test('a preview uses the panel parser and environment, not the resolved settings object', async (t) => {
  const tree = fixture(t)
  writeSkill(join(tree.manual, '.dsh'), 'manual-skill')
  writeFileSync(
    join(tree.manual, '.dsh', 'pms.yml'),
    'skills:\n  disable:\n    - manual-skill\n'
  )
  const gateway = gatewayFor({ tree, agents: [agent('live-1', tree.live)], skills: fakeSkills() })
  /* `resolveSettings()` returns no parser or env; those belong to the panel.
     A settings object that would throw proves the preview no longer uses it. */
  gateway.settings = {
    ...gateway.settings,
    parseDocument: () => {
      throw new Error('the resolved settings parser must not run')
    },
    env: {}
  }

  const manual = await gateway.statusAt(tree.manual)
  assert.equal(manual.ok, true)
  assert.equal(manual.skillDiscovery.mode, 'preview')
  assert.equal(manual.skillDiscovery.error, null)
  const row = manual.skills.find((entry) => entry.name === 'manual-skill')
  assert.ok(row)
  assert.equal(row.disabled, true)
})

test('a live registry failure is reported instead of looking like an empty catalog', async (t) => {
  const tree = fixture(t)
  const skills = fakeSkills(() => {
    throw new Error('registry unavailable')
  })
  const gateway = gatewayFor({ tree, agents: [agent('live-1', tree.live)], skills })

  const status = await gateway.status()
  assert.equal(status.skillDiscovery.mode, 'live')
  assert.match(status.skillDiscovery.error, /registry unavailable/)
  assert.deepEqual(status.skills, [])
})

test('a live disabled name is shown once as disabled and keeps its live source', async (t) => {
  const tree = fixture(t)
  writeFileSync(
    join(tree.live, '.dsh', 'pms.yml'),
    JSON.stringify({ skills: { disable: ['scoped-skill'] } })
  )
  const liveAgent = agent('live-1', tree.live)
  const skills = fakeSkills()
  const gateway = gatewayFor({ tree, agents: [liveAgent], skills })

  const status = await gateway.status()
  assert.equal(status.skillDiscovery.mode, 'live')
  const rows = status.skills.filter((entry) => entry.name === 'scoped-skill')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].disabled, true)
  assert.equal(rows[0].modelInvocable, null)
  assert.equal(rows[0].discovery, 'live')
  assert.equal(skills.calls.length, 1, 'the live registry is still queried; the policy is applied on top')
})

test('the panel integrates with the real registry and the real preview provider', async (t) => {
  const tree = fixture(t)
  writeSkill(join(tree.live, '.dsh'), 'alpha')
  writeSkill(join(tree.live, '.dsh'), 'legacy')
  writeSkill(join(tree.live, '.agents'), 'pms-only')
  writeSkill(join(tree.manual, '.dsh'), 'manual-only')
  writeFileSync(
    join(tree.live, '.dsh', 'pms.yml'),
    JSON.stringify({ skills: { disable: ['legacy'] } })
  )

  const ctx = new Context()
  const registryFiber = ctx.plugin(SkillRegistry)
  for (let attempt = 0; attempt < 50 && ctx.get('skills') === undefined; attempt += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }
  const defaultFiber = ctx.plugin({
    name: 'test/panel-default-skills',
    inject: ['skills'],
    apply(scope) {
      scope.skills.registerProvider((control) => new FileSystemSkillProvider(scope, control, {
        providerName: 'filesystem-default',
        includeDefaultRoots: false,
        customSkillDirs: [join(tree.live, '.dsh', 'skills')],
        watch: false,
        dshHome: tree.dshHome,
        agentsHome: join(tree.root, 'agents')
      }))
    }
  })
  const liveAgent = agent('live-real', tree.live)
  const agentScope = createScope(ctx, liveAgent)
  const settings = settingsFor(tree)
  const layerSnapshot = buildLayers(tree.live, { ...settings, probe: nodeProbe() })
  const mountFiber = agentScope.ctx.plugin(createSkillsMount(settings, {
    layers: layerSnapshot.layers,
    cwd: tree.live,
    disabled: layerSnapshot.effective.skills.disable
  }))
  await new Promise((resolve) => setImmediate(resolve))
  t.after(async () => {
    await mountFiber.dispose()
    await agentScope.dispose()
    await defaultFiber.dispose()
    await registryFiber.dispose()
  })

  const gateway = Object.create(PmsPanelGateway.prototype)
  gateway.settings = settings
  gateway.env = tree.env
  gateway.dshHome = tree.dshHome
  gateway.parseDocument = (text, path) => (/^.*\.json$/i.test(path) ? JSON.parse(text) : parseYaml(text))
  gateway.ctx = {
    get(name) {
      if (name === 'agents') return { list: () => [liveAgent] }
      if (name === 'workingDirectory') return { get: (session) => session?.header?.cwd }
      if (name === 'skills') return ctx.skills
      return undefined
    },
    loader: { entries: () => [] }
  }
  gateway.getApplyState = () => ({ state: 'idle' })
  gateway.getConnectionStatus = () => null
  gateway.getMcpDiagnostics = () => []
  gateway.isShadowed = () => null

  const live = await gateway.statusAt(tree.live)
  assert.equal(live.skillDiscovery.mode, 'live')
  assert.equal(live.skillDiscovery.source, 'agent-registry')
  assert.equal(live.skillDiscovery.complete, true)
  const liveNames = new Map(live.skills.map((row) => [row.name, row]))
  assert.equal(liveNames.get('alpha')?.provider, 'filesystem-pms')
  assert.equal(liveNames.get('pms-only')?.provider, 'filesystem-pms')
  assert.equal(liveNames.get('legacy')?.disabled, true)
  assert.equal(liveNames.get('legacy')?.discovery, 'live')
  assert.equal(await ctx.skills.get('legacy', { cwd: tree.live, scope: liveAgent }), undefined)

  const preview = await gateway.statusAt(tree.manual)
  assert.equal(preview.skillDiscovery.mode, 'preview')
  assert.equal(preview.skillDiscovery.source, 'directory-scan')
  assert.equal(preview.skills.some((row) => row.name === 'manual-only' && row.discovery === 'preview'), true)
})
