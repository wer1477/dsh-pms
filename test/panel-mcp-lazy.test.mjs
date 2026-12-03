import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parse as parseYaml } from 'yaml'
import { readGlobalConfig } from '../lib/global-config.js'
import { writeCatalog, recordFromProbe } from '../lib/mcp-catalog.js'
import { serverIdentityOf } from '../lib/mcp-identity.js'
import { createProgressiveMount } from '../lib/mcp-progressive.js'
import { PmsPanelGateway } from '../lib/panel.js'

/** A temporary harness home. */
function tempHome(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-pms-panel-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return home
}

/** A gateway-shaped object: the RPC helpers do not need a live Typert service. */
function gatewayFor(options) {
  const gateway = Object.create(PmsPanelGateway.prototype)
  gateway.settings = options.settings
  gateway.env = options.env
  gateway.dshHome = options.dshHome
  gateway.ctx = options.ctx ?? {}
  gateway.parseDocument = (text) => parseYaml(text)
  gateway.onConfigChanged = options.onConfigChanged
  return gateway
}

/** A minimal tool registry with live profile definitions. */
function fakeTools(definitions) {
  return { definitions: () => definitions }
}

/**
 * A profile tool registry that records the deny filters an Agent mount installs.
 * @param definitions - global definitions, as a loaded profile row registers them.
 * @returns `{ tools, denyFilters }`.
 */
function fakeProfileTools(definitions) {
  const denyFilters = []
  return {
    denyFilters,
    tools: {
      definitions: () => definitions,
      restrict(filter) {
        denyFilters.push(new Set(filter.deny ?? []))
        return () => {
          denyFilters.pop()
        }
      },
      visible() {
        const denied = new Set()
        for (const filter of denyFilters) for (const name of filter) denied.add(name)
        return definitions.filter((definition) => !denied.has(definition.name)).map((definition) => definition.name)
      }
    }
  }
}

test('setLazyLoading writes pms.yml and triggers a reload', async (t) => {
  const home = tempHome(t)
  const env = { DSH_HOME: home }
  writeFileSync(join(home, 'pms.yml'), JSON.stringify({
    mcpLazyLoading: { enabled: true, eagerServers: ['exa'] }
  }))
  let reloads = 0
  const gateway = gatewayFor({
    env,
    dshHome: home,
    settings: { mcpLazyLoading: { enabled: true, eagerServers: ['exa'] } },
    onConfigChanged: async () => {
      reloads += 1
    }
  })
  const result = await gateway.setLazyLoading(false)
  assert.equal(result.ok, true)
  assert.equal(result.path, join(home, 'pms.yml'))
  assert.equal(reloads, 1)
  const read = readGlobalConfig(env)
  assert.equal(read.config.mcpLazyLoading.enabled, false)
  assert.deepEqual(read.config.mcpLazyLoading.eagerServers, ['exa'])
  assert.equal(gateway.settings.mcpLazyLoading.enabled, false)
})

test('setServerEager adds and removes one name without dropping the others', async (t) => {
  const home = tempHome(t)
  const env = { DSH_HOME: home }
  writeFileSync(join(home, 'pms.yml'), JSON.stringify({
    mcpLazyLoading: { enabled: true, eagerServers: ['exa'] }
  }))
  let reloads = 0
  const gateway = gatewayFor({
    env,
    dshHome: home,
    settings: { mcpLazyLoading: { enabled: true, eagerServers: ['exa'] } },
    onConfigChanged: async () => {
      reloads += 1
    }
  })
  const added = await gateway.setServerEager('tavily', true)
  assert.equal(added.ok, true)
  assert.deepEqual(added.eagerServers, ['exa', 'tavily'])
  const removed = await gateway.setServerEager('exa', false)
  assert.equal(removed.ok, true)
  assert.deepEqual(removed.eagerServers, ['tavily'])
  assert.equal(reloads, 2)
  const read = readGlobalConfig(env)
  assert.deepEqual(read.config.mcpLazyLoading.eagerServers, ['tavily'])
  assert.equal(read.config.mcpLazyLoading.enabled, true)
})

test('invalid RPC arguments are rejected before writing', async (t) => {
  const home = tempHome(t)
  const env = { DSH_HOME: home }
  const gateway = gatewayFor({ env, dshHome: home, settings: { mcpLazyLoading: { enabled: true, eagerServers: [] } } })
  assert.equal((await gateway.setLazyLoading('yes')).ok, false)
  assert.equal((await gateway.setServerEager('', true)).ok, false)
  assert.equal((await gateway.setServerEager('exa', 'yes')).ok, false)
})

test('statusAt reports the master switch, row modes and cached/live counts', async (t) => {
  const home = tempHome(t)
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-pms-panel-cwd-')))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  mkdirSync(join(cwd, '.git'), { recursive: true })
  mkdirSync(join(cwd, '.dsh'), { recursive: true })
  writeFileSync(join(cwd, '.dsh', 'mcp.yml'), JSON.stringify({
    servers: [
      { serverName: 'arxiv', transport: 'streamable-http', url: 'https://arxiv.example/mcp', description: 'Papers' },
      { serverName: 'local', transport: 'stdio', command: 'node', args: ['server.js'] },
      { serverName: 'pinned', transport: 'streamable-http', url: 'https://pinned.example/mcp', progressive: false }
    ]
  }))
  const arxivServer = {
    serverName: 'arxiv',
    sourcePath: join(cwd, '.dsh', 'mcp.yml'),
    config: {
      serverName: 'arxiv',
      transport: 'streamable-http',
      url: 'https://arxiv.example/mcp',
      description: 'Papers'
    }
  }
  const exaRow = {
    serverName: 'exa',
    sourcePath: 'profile:mcp-exa',
    config: {
      serverName: 'exa',
      transport: 'streamable-http',
      url: 'https://exa.example/mcp'
    }
  }
  writeCatalog(home, recordFromProbe(serverIdentityOf(arxivServer, 'project'), { kind: 'streamable-http' }, { ok: true, toolNames: ['a', 'b', 'c'] }))
  writeCatalog(home, recordFromProbe(serverIdentityOf(exaRow, 'global'), { kind: 'streamable-http' }, { ok: true, toolNames: ['old'] }))
  const settings = {
    boundary: '',
    rootMarkers: ['.git'],
    maxDepth: 4,
    includeBoundary: false,
    policyFiles: ['.dsh/pms.yml'],
    mcpFiles: ['.dsh/mcp.yml'],
    skillDirs: ['.dsh/skills'],
    mcpLazyLoading: { enabled: true, eagerServers: ['arxiv'] },
    instructions: { enabled: false, maxBytes: 1000 }
  }
  const gateway = gatewayFor({
    env: { DSH_HOME: home },
    dshHome: home,
    settings,
    ctx: {
      get(name) {
        if (name === 'tools') return fakeTools([
          { name: 'mcp__exa__web_search_exa', description: 'web' },
          { name: 'mcp__exa__get_code_context_exa', description: 'code' }
        ])
        if (name === 'agents') return { list: () => [] }
        return undefined
      },
      loader: {
        entries: () => [{
          id: 'mcp-exa',
          options: {
            name: '@deepseek-ai/dsh-mcp-client',
            config: { serverName: 'exa', transport: 'streamable-http', url: 'https://exa.example/mcp' }
          }
        }]
      }
    }
  })
  const snapshot = await gateway.statusAt(cwd)
  assert.equal(snapshot.ok, true)
  assert.deepEqual(snapshot.mcpLazyLoading, { enabled: true, eagerServers: ['arxiv'] })
  const arxiv = snapshot.mcp.find((row) => row.server === 'arxiv')
  assert.equal(arxiv.loadingMode, 'eager')
  assert.equal(arxiv.toolCount, 3)
  assert.equal(arxiv.cachedToolCount, 3)
  assert.equal(arxiv.liveToolCount, null)
  assert.equal(arxiv.catalogSource, 'cache')
  const local = snapshot.mcp.find((row) => row.server === 'local')
  assert.equal(local.loadingMode, 'lazy')
  assert.equal(local.toolCount, null)
  const pinned = snapshot.mcp.find((row) => row.server === 'pinned')
  assert.equal(pinned.loadingMode, 'eager', 'progressive: false must report eager')
  const exa = snapshot.mcp.find((row) => row.server === 'exa')
  assert.equal(exa.kind, 'global')
  assert.equal(exa.loadingMode, 'lazy')
  assert.equal(exa.toolCount, 2)
  assert.equal(exa.liveToolCount, 2)
  assert.equal(exa.cachedToolCount, 1)
  assert.equal(exa.catalogSource, 'live')
})

test('a failed reload is reported but the write stays committed', async (t) => {
  const home = tempHome(t)
  const env = { DSH_HOME: home }
  const gateway = gatewayFor({
    env,
    dshHome: home,
    settings: { mcpLazyLoading: { enabled: true, eagerServers: [] } },
    onConfigChanged: async () => {
      throw new Error('remount failed')
    }
  })
  const result = await gateway.setLazyLoading(false)
  assert.equal(result.ok, true)
  assert.match(result.reloadError, /remount failed/)
  assert.equal(readGlobalConfig(env).config.mcpLazyLoading.enabled, false)
})

test('setDisabled on a profile row writes the policy, reports disabled, and hides its tools', async (t) => {
  const home = tempHome(t)
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-pms-panel-profile-')))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  mkdirSync(join(cwd, '.git'), { recursive: true })
  const definitions = [
    { name: 'mcp__exa__web_search_exa', description: 'web' },
    { name: 'mcp__exa__get_code_context_exa', description: 'code' }
  ]
  const gateway = gatewayFor({
    env: { DSH_HOME: home },
    dshHome: home,
    settings: {
      boundary: '',
      rootMarkers: ['.git'],
      maxDepth: 4,
      includeBoundary: false,
      policyFiles: ['.dsh/pms.yml'],
      mcpFiles: ['.dsh/mcp.yml'],
      skillDirs: ['.dsh/skills'],
      mcpLazyLoading: { enabled: true, eagerServers: [] },
      instructions: { enabled: false, maxBytes: 1000 }
    },
    ctx: {
      get(name) {
        if (name === 'tools') return fakeTools(definitions)
        if (name === 'agents') return { list: () => [] }
        return undefined
      },
      loader: {
        entries: () => [{
          id: 'mcp-exa',
          options: {
            name: '@deepseek-ai/dsh-mcp-client',
            config: { serverName: 'exa', transport: 'streamable-http', url: 'https://exa.example/mcp' }
          }
        }]
      }
    }
  })

  const written = await gateway.setDisabled('mcp', 'exa', true, cwd)
  assert.equal(written.ok, true)
  assert.equal(written.path, join(cwd, '.dsh', 'pms.yml'))
  const document = parseYaml(readFileSync(written.path, 'utf8'))
  assert.deepEqual(document.mcp.disable, ['exa'])

  const snapshot = await gateway.statusAt(cwd)
  assert.deepEqual(snapshot.effective.mcp.disable, ['exa'])
  const exa = snapshot.mcp.find((row) => row.server === 'exa')
  assert.equal(exa.kind, 'global')
  assert.equal(exa.disabled, true)

  /* The same effective disable list is what index.js hands the Agent mount;
     the profile tools must disappear from that Agent's view. */
  const profile = fakeProfileTools(definitions)
  const mount = createProgressiveMount({
    settings: { mcpLazyLoading: { enabled: true, eagerServers: [] } },
    agent: { session: { id: 'agent-1', header: { cwd }, snapshotEvents: () => [] } },
    servers: [],
    globals: [{ serverName: 'exa', sourcePath: 'profile:mcp-exa' }],
    disabled: snapshot.effective.mcp.disable,
    dshHome: home,
    trace: () => {}
  })
  const cleanups = []
  mount.apply({
    tools: profile.tools,
    logger: { warn() {} },
    get() {
      return undefined
    },
    on() {
      return () => {}
    },
    effect(factory) {
      cleanups.push(factory())
    }
  })
  assert.deepEqual(
    [...profile.denyFilters[0]].sort(),
    ['mcp__exa__get_code_context_exa', 'mcp__exa__web_search_exa']
  )
  assert.deepEqual(profile.tools.visible(), [])
  for (const cleanup of cleanups) cleanup()
})

test('statusAt reports apply, connection, shadow and fixed-mode state', async (t) => {
  const home = tempHome(t)
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-pms-panel-state-')))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  mkdirSync(join(cwd, '.git'), { recursive: true })
  mkdirSync(join(cwd, '.dsh'), { recursive: true })
  writeFileSync(join(cwd, '.dsh', 'mcp.yml'), JSON.stringify({
    servers: [
      { serverName: 'pinned', transport: 'streamable-http', url: 'https://pinned.example/mcp', progressive: false },
      { serverName: 'remote', transport: 'streamable-http', url: 'https://remote.example/mcp' }
    ]
  }))
  const settings = {
    boundary: '',
    rootMarkers: ['.git'],
    maxDepth: 4,
    includeBoundary: false,
    policyFiles: ['.dsh/pms.yml'],
    mcpFiles: ['.dsh/mcp.yml'],
    skillDirs: ['.dsh/skills'],
    mcpLazyLoading: { enabled: true, eagerServers: [] },
    instructions: { enabled: false, maxBytes: 1000 }
  }
  const gateway = gatewayFor({
    env: { DSH_HOME: home },
    dshHome: home,
    settings,
    onConfigChanged: async () => {},
    ctx: {
      get(name) {
        if (name === 'agents') return { list: () => [] }
        return undefined
      },
      loader: {
        entries: () => [{
          id: 'mcp-exa',
          options: { name: '@deepseek-ai/dsh-mcp-client', config: { serverName: 'exa' } }
        }]
      }
    }
  })
  gateway.getApplyState = () => ({ state: 'applying', kinds: ['mcp'] })
  gateway.getConnectionStatus = (name) => (name === 'remote' ? { state: 'connecting', attempt: 0 } : null)
  gateway.isShadowed = (name) => name === 'exa'

  const snapshot = await gateway.statusAt(cwd)
  assert.deepEqual(snapshot.apply, { state: 'applying', kinds: ['mcp'] })
  const pinned = snapshot.mcp.find((row) => row.server === 'pinned')
  assert.equal(pinned.modeLocked, true)
  assert.equal(pinned.canToggleMode, false)
  assert.match(pinned.modeReason, /progressive: false/)
  const remote = snapshot.mcp.find((row) => row.server === 'remote')
  assert.equal(remote.connection.state, 'connecting')
  const exa = snapshot.mcp.find((row) => row.server === 'exa')
  assert.equal(exa.shadowed, true)

  settings.mcpLazyLoading.enabled = false
  const disabled = await gateway.statusAt(cwd)
  for (const row of disabled.mcp) {
    assert.equal(row.canToggleMode, false)
    assert.equal(row.modeLocked, true)
    assert.match(row.modeReason, /总开关/)
  }
})

test('every write returns the saved/apply split and the viewed snapshot', async (t) => {
  const home = tempHome(t)
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-pms-panel-write-')))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  mkdirSync(join(cwd, '.git'), { recursive: true })
  const settings = {
    boundary: '',
    rootMarkers: ['.git'],
    maxDepth: 4,
    includeBoundary: false,
    policyFiles: ['.dsh/pms.yml'],
    mcpFiles: ['.dsh/mcp.yml'],
    skillDirs: ['.dsh/skills'],
    mcpLazyLoading: { enabled: true, eagerServers: [] },
    instructions: { enabled: false, maxBytes: 1000 }
  }
  const calls = []
  const gateway = gatewayFor({
    env: { DSH_HOME: home },
    dshHome: home,
    settings,
    onConfigChanged: async (options) => {
      calls.push(options)
      return { state: 'applied', kinds: options.kinds }
    },
    ctx: {
      get(name) {
        if (name === 'agents') return { list: () => [{ session: { id: 's', header: { cwd } } }] }
        return undefined
      },
      loader: {
        entries: () => [{
          id: 'mcp-exa',
          options: { name: '@deepseek-ai/dsh-mcp-client', config: { serverName: 'exa' } }
        }]
      }
    }
  })
  const eager = await gateway.setServerEager('exa', true, cwd)
  assert.equal(eager.saved, true)
  assert.equal(eager.apply.state, 'applied')
  assert.deepEqual(eager.apply.kinds, ['mcp'])
  assert.equal(eager.snapshot.ok, true)
  assert.equal(eager.snapshot.mcp.find((row) => row.server === 'exa').loadingMode, 'eager')
  assert.deepEqual(calls.at(-1), { kinds: ['mcp'], reason: 'panel' })

  const lazy = await gateway.setLazyLoading(false, cwd)
  assert.equal(lazy.saved, true)
  assert.equal(lazy.snapshot.ok, true)
  assert.equal(lazy.snapshot.mcp.find((row) => row.server === 'exa').loadingMode, 'eager')

  const disabled = await gateway.setDisabled('skills', 'legacy', true, cwd)
  assert.equal(disabled.saved, true)
  assert.deepEqual(disabled.apply.kinds, ['skills'])
  assert.equal(disabled.snapshot.ok, true)
  assert.ok(calls.some((call) => call.force === true && call.kinds?.[0] === 'skills'))
})

test('a failed apply keeps saved=true, reloadError and the returned snapshot', async (t) => {
  const home = tempHome(t)
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-pms-panel-apply-fail-')))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  mkdirSync(join(cwd, '.git'), { recursive: true })
  const gateway = gatewayFor({
    env: { DSH_HOME: home },
    dshHome: home,
    settings: {
      boundary: '',
      rootMarkers: ['.git'],
      maxDepth: 4,
      includeBoundary: false,
      policyFiles: ['.dsh/pms.yml'],
      mcpFiles: ['.dsh/mcp.yml'],
      skillDirs: ['.dsh/skills'],
      mcpLazyLoading: { enabled: true, eagerServers: [] },
      instructions: { enabled: false, maxBytes: 1000 }
    },
    onConfigChanged: async () => ({ state: 'failed', kinds: ['mcp'], error: 'remount failed' }),
    ctx: { get: () => undefined, loader: { entries: () => [] } }
  })
  const result = await gateway.setLazyLoading(false, cwd)
  assert.equal(result.ok, true)
  assert.equal(result.saved, true)
  assert.equal(result.apply.state, 'failed')
  assert.equal(result.reloadError, 'remount failed')
  assert.equal(result.snapshot.ok, true)
})

test('retryApply forces the saved version to apply again and returns a snapshot', async (t) => {
  const home = tempHome(t)
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-pms-panel-retry-')))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  mkdirSync(join(cwd, '.git'), { recursive: true })
  const calls = []
  const gateway = gatewayFor({
    env: { DSH_HOME: home },
    dshHome: home,
    settings: {
      boundary: '',
      rootMarkers: ['.git'],
      maxDepth: 4,
      includeBoundary: false,
      policyFiles: ['.dsh/pms.yml'],
      mcpFiles: ['.dsh/mcp.yml'],
      skillDirs: ['.dsh/skills'],
      mcpLazyLoading: { enabled: true, eagerServers: [] },
      instructions: { enabled: false, maxBytes: 1000 }
    },
    onConfigChanged: async (options) => {
      calls.push(options)
      return { state: 'applied', kinds: ['mcp'] }
    },
    ctx: {
      get(name) {
        if (name === 'agents') return { list: () => [{ session: { id: 's', header: { cwd } } }] }
        return undefined
      },
      loader: { entries: () => [] }
    }
  })
  const result = await gateway.retryApply(cwd)
  assert.equal(result.ok, true)
  assert.equal(result.apply.state, 'applied')
  assert.equal(result.snapshot.ok, true)
  assert.deepEqual(calls.at(-1), { force: true, retry: true, reason: 'panel-retry' })
})
