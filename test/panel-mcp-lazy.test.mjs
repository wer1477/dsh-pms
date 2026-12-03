import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parse as parseYaml } from 'yaml'
import { readGlobalConfig } from '../lib/global-config.js'
import { writeCatalog, recordFromProbe } from '../lib/mcp-catalog.js'
import { PmsPanelGateway } from '../lib/panel.js'

/** A temporary harness home. */
function tempHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-pms-panel-'))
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
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-pms-panel-cwd-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  mkdirSync(join(cwd, '.git'), { recursive: true })
  mkdirSync(join(cwd, '.dsh'), { recursive: true })
  writeFileSync(join(cwd, '.dsh', 'mcp.yml'), JSON.stringify({
    servers: [
      { serverName: 'arxiv', transport: 'streamable-http', url: 'https://arxiv.example/mcp', description: 'Papers' },
      { serverName: 'local', transport: 'stdio', command: 'node', args: ['server.js'] }
    ]
  }))
  writeCatalog(home, recordFromProbe('arxiv', { kind: 'streamable-http' }, { ok: true, toolNames: ['a', 'b', 'c'] }))
  writeCatalog(home, recordFromProbe('exa', { kind: 'streamable-http' }, { ok: true, toolNames: ['old'] }))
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
