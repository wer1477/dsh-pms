import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import {
  CATALOG_VERSION,
  catalogPath,
  legacyCatalogPath,
  readCatalog,
  recordFromProbe,
  writeCatalog
} from '../lib/mcp-catalog.js'
import { serverIdentityOf } from '../lib/mcp-identity.js'
import { resolveDshHome } from '../lib/platform.js'

const ROOT = resolve(tmpdir(), 'dsh-pms-tests', 'catalog')

/** One project server definition. */
function projectServer(serverName = 'arxiv', sourcePath = '/repo/.dsh/mcp.yml', config = { transport: 'stdio', command: 'node' }) {
  return { serverName, sourcePath, config }
}

/** A temporary harness home, removed after the test. */
function tempHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-pms-catalog-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return home
}

test('the cache path lives under <DSH_HOME>/cache/dsh-pms/catalog and carries identity', () => {
  const identity = serverIdentityOf(projectServer())
  const path = catalogPath(ROOT, identity)
  assert.equal(path.startsWith(join(ROOT, 'cache', 'dsh-pms', 'catalog')), true)
  assert.match(path, /arxiv-[a-f0-9]{32}\.json$/)
  assert.notEqual(path, legacyCatalogPath(ROOT, 'arxiv'))
})

test('two workspaces with the same server name never share a cache path', () => {
  const first = serverIdentityOf(projectServer('remote', '/repo-a/.dsh/mcp.yml', { transport: 'stdio', command: 'a' }))
  const second = serverIdentityOf(projectServer('remote', '/repo-b/.dsh/mcp.yml', { transport: 'stdio', command: 'a' }))
  assert.notEqual(first.identity, second.identity)
  assert.notEqual(catalogPath(ROOT, first), catalogPath(ROOT, second))
})


test('two workspaces with the same server name write and read fully isolated caches', (t) => {
  const home = tempHome(t)
  const first = serverIdentityOf(projectServer('remote', '/repo-a/.dsh/mcp.yml', { transport: 'stdio', command: 'a' }))
  const second = serverIdentityOf(projectServer('remote', '/repo-b/.dsh/mcp.yml', { transport: 'stdio', command: 'b' }))
  writeCatalog(home, recordFromProbe(first, { kind: 'stdio' }, { ok: true, toolNames: ['from_a'] }))
  writeCatalog(home, recordFromProbe(second, { kind: 'stdio' }, { ok: true, toolNames: ['from_b'] }))
  assert.deepEqual(readCatalog(home, first).toolNames, ['from_a'])
  assert.deepEqual(readCatalog(home, second).toolNames, ['from_b'])
  writeCatalog(home, recordFromProbe(second, { kind: 'stdio' }, { ok: true, toolNames: ['from_b_2'] }))
  assert.deepEqual(readCatalog(home, first).toolNames, ['from_a'], 'the other workspace is untouched')
  assert.deepEqual(readCatalog(home, second).toolNames, ['from_b_2'])
})

test('case-only server names and unsafe names stay distinct and portable', () => {
  const upper = serverIdentityOf(projectServer('Foo', '/repo/.dsh/mcp.yml', { transport: 'stdio', command: 'x' }))
  const lower = serverIdentityOf(projectServer('foo', '/repo/.dsh/mcp.yml', { transport: 'stdio', command: 'x' }))
  assert.notEqual(catalogPath(ROOT, upper).toLowerCase(), catalogPath(ROOT, lower).toLowerCase())
  const unsafe = serverIdentityOf(projectServer('CON', '/repo/.dsh/mcp.yml', { transport: 'stdio', command: 'x' }))
  const unsafePath = catalogPath(ROOT, unsafe)
  assert.match(unsafePath, /_con-[a-f0-9]{32}\.json$/)
  const slash = serverIdentityOf(projectServer('a/b', '/repo/.dsh/mcp.yml', { transport: 'stdio', command: 'x' }))
  assert.match(catalogPath(ROOT, slash), /a_b-[a-f0-9]{32}\.json$/)
})

test('resolveDshHome honours DSH_HOME and never yields a bare .dsh', () => {
  assert.equal(resolveDshHome({ DSH_HOME: ROOT }), resolve(ROOT))
  const fallback = resolveDshHome({ HOME: '' })
  assert.equal(fallback.endsWith(join('.dsh')), true)
  assert.notEqual(fallback, '.dsh')
})

test('a catalog record round-trips through the identity-addressed cache', (t) => {
  const home = tempHome(t)
  const identity = serverIdentityOf(projectServer())
  const record = recordFromProbe(identity, { kind: 'stdio' }, {
    ok: true,
    toolNames: ['get_abstract', 'search'],
    truncated: false
  })
  assert.equal(writeCatalog(home, record), true)
  const cached = readCatalog(home, identity)
  assert.equal(cached.serverName, 'arxiv')
  assert.deepEqual(cached.toolNames, ['get_abstract', 'search'])
  assert.equal(cached.ok, true)
  assert.equal(cached.probeStatus, 'ok')
  assert.equal(typeof cached.fetchedAt, 'string')
  assert.equal(cached.stale, false)
  assert.equal(readCatalog(home, serverIdentityOf(projectServer('missing'))), undefined)
  assert.equal(readCatalog('', identity), undefined)
  assert.equal(writeCatalog('', record), false)
})

test('a failed probe with no prior success is cached as an empty failed record', (t) => {
  const home = tempHome(t)
  const identity = serverIdentityOf(projectServer('broken'))
  const record = recordFromProbe(identity, { kind: 'streamable-http' }, { ok: false, stage: 'connect', message: 'nope' })
  assert.equal(writeCatalog(home, record), true)
  const cached = readCatalog(home, identity)
  assert.equal(cached.ok, false)
  assert.equal(cached.probeStatus, 'failed')
  assert.equal(cached.lastProbeStage, 'connect')
  assert.match(cached.lastProbeError, /nope/)
  assert.deepEqual(cached.toolNames, [])
  assert.equal(cached.fetchedAt, null)
})

test('a failed probe keeps the last successful catalog instead of erasing it', (t) => {
  const home = tempHome(t)
  const identity = serverIdentityOf(projectServer())
  assert.equal(writeCatalog(home, recordFromProbe(identity, { kind: 'stdio' }, {
    ok: true,
    toolNames: ['search', 'download']
  })), true)
  const previous = readCatalog(home, identity)
  assert.equal(writeCatalog(home, recordFromProbe(identity, { kind: 'stdio' }, {
    ok: false,
    stage: 'connect',
    message: 'server went away'
  }, previous)), true)
  const cached = readCatalog(home, identity)
  assert.deepEqual(cached.toolNames, ['search', 'download'])
  assert.equal(cached.ok, true, 'the last successful directory is still usable')
  assert.equal(cached.probeStatus, 'failed')
  assert.equal(cached.fetchedAt, previous.fetchedAt)
  assert.match(cached.lastProbeError, /server went away/)
  assert.equal(cached.stale, false)
  const onDisk = JSON.parse(readFileSync(catalogPath(home, identity), 'utf8'))
  assert.equal(Object.hasOwn(onDisk, 'stage'), false, 'derived aliases are not persisted')
  assert.equal(Object.hasOwn(onDisk, 'message'), false, 'derived aliases are not persisted')
  assert.equal(onDisk.lastProbeStage, 'connect')
  assert.match(onDisk.lastProbeError, /server went away/)
})

test('a failed probe from a different identity cannot borrow the old tools', (t) => {
  const home = tempHome(t)
  const oldIdentity = serverIdentityOf(projectServer('remote', '/repo-a/.dsh/mcp.yml', { transport: 'stdio', command: 'a' }))
  const newIdentity = serverIdentityOf(projectServer('remote', '/repo-b/.dsh/mcp.yml', { transport: 'stdio', command: 'b' }))
  writeCatalog(home, recordFromProbe(oldIdentity, { kind: 'stdio' }, { ok: true, toolNames: ['old'] }))
  const previous = readCatalog(home, oldIdentity)
  writeCatalog(home, recordFromProbe(newIdentity, { kind: 'stdio' }, {
    ok: false,
    stage: 'connect',
    message: 'new source is down'
  }, previous))
  const cached = readCatalog(home, newIdentity)
  assert.deepEqual(cached.toolNames, [])
  assert.equal(cached.ok, false)
})

test('old cache versions and the old serverName-only path are not trusted', (t) => {
  const home = tempHome(t)
  const identity = serverIdentityOf(projectServer('legacy'))
  const directory = join(home, 'cache', 'dsh-pms', 'catalog')
  mkdirSync(directory, { recursive: true })
  writeFileSync(legacyCatalogPath(home, 'legacy'), JSON.stringify({
    version: 2,
    serverName: 'legacy',
    ok: true,
    tools: [{ name: 'old_tool', description: '', paramKeys: [] }],
    toolNames: ['old_tool']
  }), 'utf8')
  assert.equal(readCatalog(home, identity), undefined, 'the pre-identity path is ignored')
  writeFileSync(catalogPath(home, identity), JSON.stringify({
    version: 2,
    serverName: 'legacy',
    ok: true,
    tools: [],
    toolNames: []
  }), 'utf8')
  assert.equal(readCatalog(home, identity), undefined, 'the new path still requires version 3')
})

test('a damaged, truncated or identity-mismatched record is absent, never half-used', (t) => {
  const home = tempHome(t)
  const identity = serverIdentityOf(projectServer('damaged'))
  mkdirSync(join(home, 'cache', 'dsh-pms', 'catalog'), { recursive: true })
  writeFileSync(catalogPath(home, identity), '{"version": 3, "serverName":', 'utf8')
  assert.equal(readCatalog(home, identity), undefined)
  writeFileSync(catalogPath(home, identity), JSON.stringify({
    version: CATALOG_VERSION,
    serverName: 'other',
    kind: identity.kind,
    sourceIdentity: identity.sourceIdentity,
    configHash: identity.configHash,
    identity: identity.identity,
    fetchedAt: null,
    ok: false,
    probeStatus: 'failed',
    lastProbeAt: null,
    lastProbeError: 'x',
    lastProbeStage: null,
    tools: [],
    toolNames: [],
    truncated: false,
    transport: null,
    serverInfo: null
  }), 'utf8')
  assert.equal(readCatalog(home, identity), undefined)
})

test('atomic cache writes leave no temporary file behind', (t) => {
  const home = tempHome(t)
  const identity = serverIdentityOf(projectServer())
  writeCatalog(home, recordFromProbe(identity, { kind: 'stdio' }, { ok: true, toolNames: ['search'] }))
  const directory = join(home, 'cache', 'dsh-pms', 'catalog')
  const names = readdirSync(directory)
  assert.equal(names.some((name) => name.endsWith('.tmp')), false)
  assert.equal(names.some((name) => name.startsWith('.')), false)
})

test('identity keys and cache files never contain credentials or full connection config', (t) => {
  const home = tempHome(t)
  const secret = 'FAKE_CATALOG_SECRET_123456'
  const server = projectServer('remote', '/repo/.dsh/mcp.yml', {
    serverName: 'remote',
    transport: 'streamable-http',
    url: `https://user:${secret}@host.example/mcp?key=${secret}`,
    headers: { Authorization: `Bearer ${secret}` },
    env: { TOKEN: secret },
    description: `uses ${secret}`
  })
  const identity = serverIdentityOf(server)
  assert.equal(JSON.stringify(identity).includes(secret), false)
  const record = {
    ...recordFromProbe(identity, { kind: 'streamable-http' }, { ok: true, toolNames: ['search'] }),
    config: server.config,
    endpoint: server.config.url
  }
  assert.equal(writeCatalog(home, record), true)
  const text = readFileSync(catalogPath(home, identity), 'utf8')
  assert.equal(text.includes(secret), false)
  assert.equal(text.includes('host.example'), false)
  assert.equal(text.includes('Authorization'), false)
  assert.equal(text.includes('"config":'), false)
  assert.equal(text.includes('"endpoint":'), false)
  assert.match(text, /"probeStatus": "ok"/)
  const oddTransport = recordFromProbe(identity, { kind: secret }, { ok: true, toolNames: [] })
  assert.deepEqual(oddTransport.transport, { kind: 'unknown' })
})

test('a stale successful cache is readable and marked, while a fresh one is not', (t) => {
  const home = tempHome(t)
  const identity = serverIdentityOf(projectServer('stale'))
  const record = recordFromProbe(identity, { kind: 'stdio' }, { ok: true, toolNames: ['search'] })
  assert.equal(writeCatalog(home, record), true)
  const cached = readCatalog(home, identity)
  const fetched = Date.parse(cached.fetchedAt)
  const stale = readCatalog(home, identity, { now: fetched + 8 * 24 * 60 * 60 * 1000 })
  assert.equal(stale.stale, true)
  assert.deepEqual(stale.toolNames, ['search'], 'stale tools remain available until a refresh succeeds')
  const fresh = readCatalog(home, identity, { now: fetched + 60_000 })
  assert.equal(fresh.stale, false)
})
