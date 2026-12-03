import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  catalogFromDefinitions,
  catalogPath,
  readCatalog,
  recordFromDefinitions,
  recordFromProbe,
  writeCatalog
} from '../lib/mcp-catalog.js'

/** A temporary harness home, removed after the test. */
function tempHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-pms-catalog-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return home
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

test('a definitions record round-trips through the cache', (t) => {
  const home = tempHome(t)
  const catalog = catalogFromDefinitions('arxiv', [
    { name: 'mcp__arxiv__search_papers', description: 'Search papers', parameters: { properties: { query: {} } } }
  ])
  writeCatalog(home, recordFromDefinitions('arxiv', { kind: 'stdio' }, catalog))
  const read = readCatalog(home, 'arxiv')
  assert.equal(read.ok, true)
  assert.deepEqual(read.toolNames, ['search_papers'])
  assert.equal(read.tools[0].description, 'Search papers')
  assert.deepEqual(read.tools[0].paramKeys, ['query'])
  assert.equal(read.version, 2)
})

test('a version-1 record is upgraded on read, keeping its names', (t) => {
  const home = tempHome(t)
  const path = catalogPath(home, 'legacy')
  mkdirSync(join(home, 'cache', 'dsh-pms', 'catalog'), { recursive: true })
  writeFileSync(path, JSON.stringify({
    version: 1,
    serverName: 'legacy',
    ok: true,
    fetchedAt: '2026-01-01T00:00:00.000Z',
    toolNames: ['alpha', 'beta']
  }), 'utf8')
  const read = readCatalog(home, 'legacy')
  assert.equal(read.version, 2)
  assert.deepEqual(read.toolNames, ['alpha', 'beta'])
  assert.deepEqual(read.tools.map((tool) => tool.name), ['alpha', 'beta'])
  assert.deepEqual(read.tools[0].paramKeys, [])
})

test('a probe record keeps names and leaves descriptions empty', () => {
  const record = recordFromProbe('exa', { kind: 'streamable-http' }, { ok: true, toolNames: ['web_search_exa'] })
  assert.deepEqual(record.toolNames, ['web_search_exa'])
  assert.equal(record.tools[0].description, '')
})

test('a failed probe is cached with its stage', () => {
  const record = recordFromProbe('dead', { kind: 'stdio' }, { ok: false, stage: 'connect', message: 'ENOENT' })
  assert.equal(record.ok, false)
  assert.equal(record.stage, 'connect')
  assert.deepEqual(record.tools, [])
})

test('another server record or an unreadable file is not returned', (t) => {
  const home = tempHome(t)
  mkdirSync(join(home, 'cache', 'dsh-pms', 'catalog'), { recursive: true })
  writeFileSync(catalogPath(home, 'x'), JSON.stringify({ version: 2, serverName: 'other', tools: [] }), 'utf8')
  assert.equal(readCatalog(home, 'x'), undefined)
  writeFileSync(catalogPath(home, 'y'), 'not json', 'utf8')
  assert.equal(readCatalog(home, 'y'), undefined)
  assert.equal(readCatalog(home, 'missing'), undefined)
})
