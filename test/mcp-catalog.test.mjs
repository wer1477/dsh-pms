import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { catalogPath, readCatalog, recordFromProbe, writeCatalog } from '../lib/mcp-catalog.js'
import { resolveDshHome } from '../lib/platform.js'

const ROOT = resolve(tmpdir(), 'dsh-pms-tests', 'catalog')

test('the cache path lives under <DSH_HOME>/cache/dsh-pms/catalog', () => {
  assert.equal(catalogPath(ROOT, 'arxiv'), join(ROOT, 'cache', 'dsh-pms', 'catalog', 'arxiv.json'))
})

test('unsafe server names are sanitized, including Windows device names', () => {
  assert.equal(catalogPath(ROOT, 'a/b'), join(ROOT, 'cache', 'dsh-pms', 'catalog', 'a_b.json'))
  assert.equal(catalogPath(ROOT, 'CON'), join(ROOT, 'cache', 'dsh-pms', 'catalog', '_CON.json'))
  assert.equal(catalogPath(ROOT, 'com1'), join(ROOT, 'cache', 'dsh-pms', 'catalog', '_com1.json'))
  assert.equal(catalogPath(ROOT, '..'), join(ROOT, 'cache', 'dsh-pms', 'catalog', '_.json'))
})

test('resolveDshHome honours DSH_HOME and never yields a bare .dsh', () => {
  assert.equal(resolveDshHome({ DSH_HOME: ROOT }), resolve(ROOT))
  const fallback = resolveDshHome({ HOME: '' })
  assert.equal(fallback.endsWith(join('.dsh')), true)
  assert.notEqual(fallback, '.dsh')
})

test('a catalog record round-trips through the cache', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-pms-catalog-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const record = recordFromProbe('arxiv', { kind: 'stdio' }, {
    ok: true,
    toolNames: ['get_abstract', 'search'],
    truncated: false
  })
  assert.equal(writeCatalog(home, record), true)
  const cached = readCatalog(home, 'arxiv')
  assert.equal(cached.serverName, 'arxiv')
  assert.deepEqual(cached.toolNames, ['get_abstract', 'search'])
  assert.equal(cached.ok, true)
  assert.equal(typeof cached.fetchedAt, 'string')
  assert.equal(readCatalog(home, 'missing'), undefined)
})

test('a failed probe is cached as a record with no tools', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-pms-catalog-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const record = recordFromProbe('broken', { kind: 'streamable-http' }, { ok: false, stage: 'connect', message: 'nope' })
  assert.equal(writeCatalog(home, record), true)
  const cached = readCatalog(home, 'broken')
  assert.equal(cached.ok, false)
  assert.equal(cached.stage, 'connect')
  assert.deepEqual(cached.toolNames, [])
})
