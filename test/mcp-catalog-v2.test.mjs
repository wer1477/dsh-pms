import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  CATALOG_VERSION,
  catalogFromDefinitions,
  catalogPath,
  readCatalog,
  recordFromDefinitions,
  recordFromProbe,
  writeCatalog
} from '../lib/mcp-catalog.js'
import { serverIdentityOf } from '../lib/mcp-identity.js'

/** A temporary harness home, removed after the test. */
function tempHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-pms-catalog-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return home
}

/** One project server identity. */
function identityOf(serverName = 'arxiv', sourcePath = '/repo/.dsh/mcp.yml', config = { transport: 'stdio', command: 'node' }) {
  return serverIdentityOf({ serverName, sourcePath, config }, 'project')
}

test('a connected catalog carries descriptions and parameter names', () => {
  const catalog = catalogFromDefinitions('arxiv', [
    { name: 'mcp__arxiv__search_papers', description: 'Search\narXiv  papers', parameters: { properties: { query: {}, size: {} } } },
    { name: 'mcp__arxiv__call', description: 'legacy gateway' },
    { name: 'bash', description: 'not ours', parameters: {} }
  ], ['mcp__arxiv__call'])
  assert.deepEqual(catalog.toolNames, ['search_papers'])
  assert.deepEqual(catalog.tools, [
    { name: 'search_papers', description: 'Search arXiv papers', paramKeys: ['query', 'size'] }
  ])
  assert.deepEqual(catalogFromDefinitions('arxiv', [{ name: 'mcp__arxiv__call' }], ['mcp__arxiv__call']).toolNames, [])
})

test('a definitions record round-trips through the identity cache', (t) => {
  const home = tempHome(t)
  const identity = identityOf()
  const catalog = catalogFromDefinitions('arxiv', [
    { name: 'mcp__arxiv__search_papers', description: 'Search papers', parameters: { properties: { query: {} } } }
  ])
  assert.equal(writeCatalog(home, recordFromDefinitions(identity, { kind: 'stdio' }, catalog)), true)
  const read = readCatalog(home, identity)
  assert.equal(read.ok, true)
  assert.equal(read.version, CATALOG_VERSION)
  assert.deepEqual(read.toolNames, ['search_papers'])
  assert.equal(read.tools[0].description, 'Search papers')
  assert.deepEqual(read.tools[0].paramKeys, ['query'])
  assert.deepEqual(read.transport, { kind: 'stdio' })
})

test('a probe record keeps names and leaves descriptions empty', () => {
  const record = recordFromProbe(identityOf('exa'), { kind: 'streamable-http' }, {
    ok: true,
    toolNames: ['web_search_exa']
  })
  assert.deepEqual(record.toolNames, ['web_search_exa'])
  assert.equal(record.tools[0].description, '')
})

test('a failed probe without prior success keeps its stage and no tools', () => {
  const record = recordFromProbe(identityOf('dead'), { kind: 'stdio' }, {
    ok: false,
    stage: 'connect',
    message: 'ENOENT'
  })
  assert.equal(record.ok, false)
  assert.equal(record.probeStatus, 'failed')
  assert.equal(record.lastProbeStage, 'connect')
  assert.match(record.lastProbeError, /ENOENT/)
  assert.deepEqual(record.tools, [])
})

test('a success clears a previous probe failure', (t) => {
  const home = tempHome(t)
  const identity = identityOf('remote')
  writeCatalog(home, recordFromProbe(identity, { kind: 'stdio' }, {
    ok: false,
    stage: 'connect',
    message: 'offline'
  }))
  const failed = readCatalog(home, identity)
  assert.equal(failed.probeStatus, 'failed')
  writeCatalog(home, recordFromProbe(identity, { kind: 'stdio' }, {
    ok: true,
    toolNames: ['search']
  }, failed))
  const recovered = readCatalog(home, identity)
  assert.equal(recovered.probeStatus, 'ok')
  assert.equal(recovered.lastProbeError, null)
  assert.deepEqual(recovered.toolNames, ['search'])
})

test('another server, another identity, an old version or an unreadable file is not returned', (t) => {
  const home = tempHome(t)
  const identity = identityOf('x')
  mkdirSync(join(home, 'cache', 'dsh-pms', 'catalog'), { recursive: true })
  writeFileSync(catalogPath(home, identity), JSON.stringify({
    version: CATALOG_VERSION,
    serverName: 'other',
    kind: identity.kind,
    sourceIdentity: identity.sourceIdentity,
    configHash: identity.configHash,
    identity: identity.identity,
    transport: null,
    fetchedAt: null,
    ok: false,
    probeStatus: 'failed',
    lastProbeAt: null,
    lastProbeError: 'x',
    lastProbeStage: null,
    tools: [],
    toolNames: [],
    truncated: false,
    serverInfo: null
  }), 'utf8')
  assert.equal(readCatalog(home, identity), undefined)

  const y = identityOf('y')
  writeFileSync(catalogPath(home, y), 'not json', 'utf8')
  assert.equal(readCatalog(home, y), undefined)

  const z = identityOf('z')
  writeFileSync(catalogPath(home, z), JSON.stringify({
    version: 2,
    serverName: 'z',
    tools: [],
    toolNames: []
  }), 'utf8')
  assert.equal(readCatalog(home, z), undefined)
  assert.equal(readCatalog(home, identityOf('missing')), undefined)
})

test('the writer refuses a record without a complete identity and leaves no file', (t) => {
  const home = tempHome(t)
  assert.equal(writeCatalog(home, { serverName: 'x', tools: [] }), false)
  assert.equal(writeCatalog(home, { ...recordFromProbe(identityOf('x'), { kind: 'stdio' }, { ok: true, toolNames: [] }), identity: 'bad' }), false)
  assert.equal(readCatalog(home, identityOf('x')), undefined)
})

test('a record with an inconsistent toolNames list is rejected', (t) => {
  const home = tempHome(t)
  const identity = identityOf('bad-list')
  const record = {
    ...recordFromProbe(identity, { kind: 'stdio' }, { ok: true, toolNames: ['a', 'b'] }),
    version: CATALOG_VERSION,
    toolNames: ['a']
  }
  mkdirSync(join(home, 'cache', 'dsh-pms', 'catalog'), { recursive: true })
  writeFileSync(catalogPath(home, identity), JSON.stringify(record), 'utf8')
  assert.equal(readCatalog(home, identity), undefined)
})

test('a cache write does not copy an extra config, endpoint or serverInfo token', (t) => {
  const home = tempHome(t)
  const secret = 'FAKE_CATALOG_WRITE_SECRET'
  const identity = identityOf('safe', '/repo/.dsh/mcp.yml', { transport: 'stdio', command: secret })
  const record = {
    ...recordFromProbe(identity, { kind: 'stdio' }, { ok: true, toolNames: ['search'] }),
    config: { command: secret },
    toolNamesExtra: [secret],
    serverInfo: { name: secret, version: '1', endpoint: secret }
  }
  writeCatalog(home, record)
  const text = readFileSync(catalogPath(home, identity), 'utf8')
  assert.equal(text.includes(secret), false)
  assert.equal(text.includes('"endpoint"'), false)
  assert.equal(text.includes('serverInfo'), false)
})
