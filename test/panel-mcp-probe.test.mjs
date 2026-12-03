import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parse as parseYaml } from 'yaml'
import { PmsPanelGateway } from '../lib/panel.js'

/** A temporary fixture with a Git marker, an MCP directory and an isolated home. */
function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-pms-probe-')))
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

/** Panel settings for one fixture. */
function settingsFor() {
  return {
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
}

/** One profile loader entry. */
function profileEntry(serverName) {
  return {
    id: `mcp-${serverName}`,
    options: {
      name: '@deepseek-ai/dsh-mcp-client',
      config: { serverName }
    }
  }
}

/**
 * Build a gateway-shaped object with a configurable loader/tools/context.
 * @param options - fixture, settings, entries, definitions, diagnostics.
 * @returns The gateway plus its probe spy.
 */
function gatewayFor(options) {
  const gateway = Object.create(PmsPanelGateway.prototype)
  const probes = []
  gateway.settings = options.settings ?? settingsFor()
  gateway.env = options.env
  gateway.dshHome = options.dshHome
  gateway.parseDocument = (text, path) => (/\.json$/i.test(path) ? JSON.parse(text) : parseYaml(text))
  gateway.ctx = {
    get(name) {
      if (name === 'tools') return { definitions: () => options.definitions ?? [] }
      if (name === 'agents') return { list: () => [] }
      return undefined
    },
    loader: { entries: () => options.entries ?? [] }
  }
  gateway.getMcpDiagnostics = options.getMcpDiagnostics
  gateway.probeServer = async (_ctx, config, probeOptions) => {
    probes.push({ config, probeOptions })
    if (typeof options.probe === 'function') return await options.probe(config)
    return { ok: true, toolNames: ['alpha'], serverInfo: { name: 'fake' } }
  }
  return { gateway, probes }
}

/** Write the directory's MCP document. */
function writeMcp(tree, servers) {
  writeFileSync(join(tree.cwd, '.dsh', 'mcp.yml'), JSON.stringify({ servers }, null, 2))
}

/** Write the directory's policy document. */
function writePolicy(tree, document) {
  writeFileSync(join(tree.cwd, '.dsh', 'pms.yml'), JSON.stringify(document, null, 2))
}

/** One project server row. */
function projectServer(serverName, extra = {}) {
  return { serverName, transport: 'streamable-http', url: `https://${serverName}.example/mcp`, ...extra }
}

test('a disabled project is refused even when a same-named profile row exists', async (t) => {
  const tree = fixture(t)
  writeMcp(tree, [projectServer('remote')])
  writePolicy(tree, { mcp: { disable: ['remote'] } })
  const { gateway, probes } = gatewayFor({
    env: tree.env,
    dshHome: tree.dshHome,
    entries: [profileEntry('remote')]
  })
  const result = await gateway.probe(tree.cwd, 'remote')
  assert.equal(result.ok, false)
  assert.equal(result.connected, false)
  assert.equal(result.catalogWritten, false)
  assert.match(result.error, /disabled/)
  assert.equal(probes.length, 0, 'a disabled target must not start a connection')
  assert.ok(result.snapshot)
  const rows = result.snapshot.mcp.filter((row) => row.server === 'remote')
  assert.equal(rows.length, 1, 'only the winning project row is displayed')
  assert.equal(rows[0].kind, 'project')
  assert.equal(rows[0].disabled, true)
  assert.equal(rows[0].canProbe, false)
})

test('a profile-only row is refused instead of being probed', async (t) => {
  const tree = fixture(t)
  const { gateway, probes } = gatewayFor({
    env: tree.env,
    dshHome: tree.dshHome,
    entries: [profileEntry('exa')]
  })
  const result = await gateway.probe(tree.cwd, 'exa')
  assert.equal(result.ok, false)
  assert.equal(result.connected, false)
  assert.equal(result.catalogWritten, false)
  assert.match(result.error, /profile server/)
  assert.equal(probes.length, 0)
  const row = result.snapshot.mcp.find((entry) => entry.server === 'exa')
  assert.equal(row.kind, 'global')
  assert.equal(row.canProbe, false)
})

test('an unknown name is refused without a connection', async (t) => {
  const tree = fixture(t)
  const { gateway, probes } = gatewayFor({ env: tree.env, dshHome: tree.dshHome })
  const result = await gateway.probe(tree.cwd, 'missing')
  assert.equal(result.ok, false)
  assert.match(result.error, /unknown server/)
  assert.equal(probes.length, 0)
})

test('an invalid server name is refused without a connection', async (t) => {
  const tree = fixture(t)
  writeMcp(tree, [{ serverName: 'bad name', transport: 'stdio', command: 'node' }])
  const { gateway, probes } = gatewayFor({ env: tree.env, dshHome: tree.dshHome })
  const result = await gateway.probe(tree.cwd, 'bad name')
  assert.equal(result.ok, false)
  assert.match(result.error, /valid MCP server name/)
  assert.equal(probes.length, 0)
  const snapshot = await gateway.statusAt(tree.cwd)
  const row = snapshot.mcp.find((entry) => entry.server === 'bad name')
  assert.equal(row.canProbe, false)
  assert.equal(row.validName, undefined)
  assert.ok(snapshot.warnings.some((warning) => /not a valid MCP serverName/.test(warning)))
})

test('a successful probe reports connection/catalog state and returns the snapshot', async (t) => {
  const tree = fixture(t)
  writeMcp(tree, [projectServer('remote')])
  const { gateway, probes } = gatewayFor({
    env: tree.env,
    dshHome: tree.dshHome,
    probe: () => ({ ok: true, toolNames: ['alpha', 'beta'], serverInfo: { name: 'fake' } })
  })
  const result = await gateway.probe(tree.cwd, 'remote')
  assert.equal(probes.length, 1)
  assert.equal(result.ok, true)
  assert.equal(result.connected, true)
  assert.equal(result.catalogWritten, true)
  assert.equal(result.toolCount, 2)
  assert.equal(result.serverName, 'remote')
  assert.equal(result.error, undefined)
  assert.ok(result.snapshot)
  const row = result.snapshot.mcp.find((entry) => entry.server === 'remote')
  assert.equal(row.catalogOk, true)
  assert.equal(row.cachedToolCount, 2)
})

test('an inner probe failure is not hidden behind ok: true and reaches the snapshot', async (t) => {
  const tree = fixture(t)
  writeMcp(tree, [projectServer('remote')])
  const { gateway } = gatewayFor({
    env: tree.env,
    dshHome: tree.dshHome,
    probe: () => ({ ok: false, stage: 'connect', message: new Error('connection refused') })
  })
  const result = await gateway.probe(tree.cwd, 'remote')
  assert.equal(result.ok, false)
  assert.equal(result.connected, false)
  assert.equal(result.catalogWritten, true, 'the failure record is still cached')
  assert.equal(result.stage, 'connect')
  assert.match(result.error, /connection refused/)
  const row = result.snapshot.mcp.find((entry) => entry.server === 'remote')
  assert.equal(row.catalogOk, false)
  assert.equal(row.catalogStage, 'connect')
  assert.match(row.catalogMessage, /connection refused/)
})

test('runtime MCP diagnostics are merged into warnings, rows, and the structured list', async (t) => {
  const tree = fixture(t)
  writeMcp(tree, [projectServer('remote')])
  const { gateway } = gatewayFor({
    env: tree.env,
    dshHome: tree.dshHome,
    getMcpDiagnostics: () => [{
      serverName: 'remote',
      stage: 'start',
      level: 'error',
      message: 'startup timed out after 1000ms',
      at: '2026-12-04T00:00:00.000Z'
    }]
  })
  const snapshot = await gateway.statusAt(tree.cwd)
  assert.equal(snapshot.mcpDiagnostics.length, 1)
  assert.equal(snapshot.mcpDiagnostics[0].stage, 'start')
  const row = snapshot.mcp.find((entry) => entry.server === 'remote')
  assert.equal(row.runtimeStage, 'start')
  assert.match(row.runtimeError, /startup timed out/)
  assert.ok(snapshot.warnings.some((warning) => /remote: startup timed out after 1000ms \(start\)/.test(warning)))
})

test('runtime diagnostics are redacted against the resolved endpoint secrets', async (t) => {
  const tree = fixture(t)
  const secret = 'FAKE_DIAGNOSTIC_SECRET_789'
  writeMcp(tree, [{
    serverName: 'remote',
    transport: 'streamable-http',
    url: `https://user:${secret}@host.example/mcp?key=${secret}`
  }])
  const { gateway } = gatewayFor({
    env: tree.env,
    dshHome: tree.dshHome,
    getMcpDiagnostics: () => [{
      serverName: 'remote',
      stage: 'connect',
      level: 'error',
      message: `connect failed https://user:${secret}@host.example/mcp?key=${secret} --api-key ${secret}`,
      at: null
    }]
  })
  const snapshot = await gateway.statusAt(tree.cwd)
  const text = JSON.stringify(snapshot)
  assert.equal(text.includes(secret), false)
  assert.equal(text.includes('user:'), false)
  assert.equal(text.includes('?key='), false)
  assert.ok(snapshot.mcpDiagnostics[0].message.includes('[已隐藏]'))
})

test('live tool counts use exact ownership for overlapping namespaces', async (t) => {
  const tree = fixture(t)
  const { gateway } = gatewayFor({
    env: tree.env,
    dshHome: tree.dshHome,
    entries: [profileEntry('foo'), profileEntry('foo__bar')],
    definitions: [
      { name: 'mcp__foo__alpha', description: 'a' },
      { name: 'mcp__foo__bar__beta', description: 'b' }
    ]
  })
  const snapshot = await gateway.statusAt(tree.cwd)
  const foo = snapshot.mcp.find((entry) => entry.server === 'foo')
  const bar = snapshot.mcp.find((entry) => entry.server === 'foo__bar')
  assert.equal(foo.liveToolCount, 1)
  assert.equal(bar.liveToolCount, 1)
  assert.equal(foo.catalogSource, 'live')
  assert.equal(bar.catalogSource, 'live')
})

test('an unresolved environment reference becomes a visible warning instead of silence', async (t) => {
  const tree = fixture(t)
  writeFileSync(join(tree.cwd, '.dsh', 'mcp.yml'), `servers:
  - serverName: remote
    transport: streamable-http
    url: "https://host.example/\${PMS_TEST_UNSET_VARIABLE}/mcp"
`)
  const { gateway } = gatewayFor({ env: tree.env, dshHome: tree.dshHome })
  const snapshot = await gateway.statusAt(tree.cwd)
  assert.ok(snapshot.warnings.some((warning) => /PMS_TEST_UNSET_VARIABLE/.test(warning)))
  assert.equal(JSON.stringify(snapshot).includes('undefined'), false)
})

test('a malformed MCP document still leaves a visible resolve diagnostic', async (t) => {
  const tree = fixture(t)
  writeFileSync(join(tree.cwd, '.dsh', 'mcp.yml'), 'servers: [unclosed\n')
  const { gateway } = gatewayFor({ env: tree.env, dshHome: tree.dshHome })
  const snapshot = await gateway.statusAt(tree.cwd)
  assert.equal(snapshot.ok, true)
  assert.ok(snapshot.warnings.length > 0)
  assert.equal(readFileSync(join(tree.cwd, '.dsh', 'mcp.yml'), 'utf8'), 'servers: [unclosed\n')
})

test('a failed probe keeps the last successful catalog and exposes the separate failure state', async (t) => {
  const tree = fixture(t)
  writeMcp(tree, [projectServer('remote')])
  let toolNames = ['alpha', 'beta']
  const { gateway } = gatewayFor({
    env: tree.env,
    dshHome: tree.dshHome,
    probe: () => toolNames.length > 0
      ? { ok: true, toolNames }
      : { ok: false, stage: 'connect', message: 'temporary outage' }
  })
  const success = await gateway.probe(tree.cwd, 'remote')
  assert.equal(success.ok, true)
  assert.equal(success.toolCount, 2)
  toolNames = []
  const failed = await gateway.probe(tree.cwd, 'remote')
  assert.equal(failed.ok, false)
  assert.equal(failed.connected, false)
  assert.equal(failed.catalogWritten, true)
  assert.equal(failed.toolCount, 2, 'the preserved directory is still counted')
  const row = failed.snapshot.mcp.find((entry) => entry.server === 'remote')
  assert.equal(row.cachedToolCount, 2, 'the failed probe does not erase the last successful tools')
  assert.equal(row.catalogOk, true)
  assert.equal(row.catalogProbeStatus, 'failed')
  assert.equal(row.catalogStage, 'connect')
  assert.match(row.catalogMessage, /temporary outage/)

  toolNames = ['alpha', 'beta', 'gamma']
  const recovered = await gateway.probe(tree.cwd, 'remote')
  assert.equal(recovered.ok, true)
  const recoveredRow = recovered.snapshot.mcp.find((entry) => entry.server === 'remote')
  assert.equal(recoveredRow.cachedToolCount, 3)
  assert.equal(recoveredRow.catalogProbeStatus, 'ok')
  assert.equal(recoveredRow.catalogMessage, null)
})

test('a probe that throws records a failure state while preserving the last directory', async (t) => {
  const tree = fixture(t)
  writeMcp(tree, [projectServer('remote')])
  let fail = false
  const { gateway } = gatewayFor({
    env: tree.env,
    dshHome: tree.dshHome,
    probe: () => {
      if (fail) throw new Error('spawn failed suddenly')
      return { ok: true, toolNames: ['alpha'] }
    }
  })
  await gateway.probe(tree.cwd, 'remote')
  fail = true
  const thrown = await gateway.probe(tree.cwd, 'remote')
  assert.equal(thrown.ok, false)
  assert.equal(thrown.catalogWritten, true)
  assert.equal(thrown.toolCount, 1)
  assert.match(thrown.error, /spawn failed suddenly/)
  const row = thrown.snapshot.mcp.find((entry) => entry.server === 'remote')
  assert.equal(row.cachedToolCount, 1)
  assert.equal(row.catalogProbeStatus, 'failed')
  assert.equal(row.catalogStage, 'connect')
})

test('two workspaces with the same server name keep separate catalogs', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-pms-probe-scope-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const dshHome = join(root, 'dsh')
  mkdirSync(home, { recursive: true })
  mkdirSync(dshHome, { recursive: true })
  const env = { HOME: home, DSH_HOME: dshHome }
  const first = fixture(t)
  const second = fixture(t)
  writeMcp(first, [projectServer('remote', { url: 'https://one.example/mcp' })])
  writeMcp(second, [projectServer('remote', { url: 'https://two.example/mcp' })])
  const { gateway } = gatewayFor({
    env,
    dshHome,
    probe: (config) => ({
      ok: true,
      toolNames: [String(config.url).includes('one') ? 'one_tool' : 'two_tool']
    })
  })
  const firstProbe = await gateway.probe(first.cwd, 'remote')
  const secondProbe = await gateway.probe(second.cwd, 'remote')
  assert.deepEqual(firstProbe.record.toolNames, ['one_tool'])
  assert.deepEqual(secondProbe.record.toolNames, ['two_tool'])
  const secondRow = secondProbe.snapshot.mcp.find((entry) => entry.server === 'remote')
  const firstRow = firstProbe.snapshot.mcp.find((entry) => entry.server === 'remote')
  assert.equal(firstRow.cachedToolCount, 1)
  assert.equal(secondRow.cachedToolCount, 1)
  const firstAgain = await gateway.statusAt(first.cwd)
  assert.equal(firstAgain.mcp.find((entry) => entry.server === 'remote').cachedToolCount, 1)
})
