import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { applyPolicy, collectMcpServers, mergeServerLevels, normalizeServers } from '../lib/mcp.js'

const ROOT = resolve(tmpdir(), 'dsh-pms-tests', 'mcp')
const A = join(ROOT, 'a')
const B = join(A, 'b')
const parseYaml = (text) => JSON.parse(text)

test('a native list is normalized as-is', () => {
  const entries = normalizeServers([{ serverName: 'arxiv', transport: 'stdio', command: 'uvx' }])
  assert.deepEqual(entries, [{ serverName: 'arxiv', config: { serverName: 'arxiv', transport: 'stdio', command: 'uvx' } }])
})

test('a servers mapping and a Claude Code map are both accepted', () => {
  const fromServers = normalizeServers({ servers: { arxiv: { command: 'uvx', args: ['a'] } } })
  assert.equal(fromServers[0].serverName, 'arxiv')
  assert.equal(fromServers[0].config.transport, 'stdio')
  const fromClaude = normalizeServers({ mcpServers: { web: { url: 'https://example.test/mcp' } } })
  assert.equal(fromClaude[0].config.transport, 'streamable-http')
  assert.equal(fromClaude[0].config.url, 'https://example.test/mcp')
})

test('${NAME} references resolve and report missing names', () => {
  const missing = []
  const entries = normalizeServers(
    [{ serverName: 'x', transport: 'stdio', command: 'run', env: { TOKEN: '${TOKEN}' } }],
    { env: { TOKEN: 'secret' }, onMissing: (name) => missing.push(name) }
  )
  assert.equal(entries[0].config.env.TOKEN, 'secret')
  normalizeServers([{ serverName: 'y', transport: 'stdio', command: 'run', env: { TOKEN: '${NOPE}' } }], {
    env: {},
    onMissing: (name) => missing.push(name)
  })
  assert.deepEqual(missing, ['NOPE'])
})

test('unusable documents throw with the source path', () => {
  assert.throws(() => normalizeServers({ nothing: true }, { filePath: 'a.yml' }), /a\.yml/)
  assert.throws(() => normalizeServers([{ transport: 'stdio' }], { filePath: 'a.yml' }), /serverName/)
  assert.throws(() => normalizeServers({ mcpServers: { x: { type: 'sse', url: 'u' } } }, { filePath: 'a.yml' }), /SSE/)
  assert.throws(
    () => normalizeServers([{ serverName: 'x', command: 'a' }, { serverName: 'x', command: 'b' }], { filePath: 'a.yml' }),
    /more than once/
  )
})

test('mergeServerLevels keeps the nearest declaration and records the shadowed one', () => {
  const far = join(A, 'mcp.yml')
  const near = join(B, 'mcp.yml')
  const merged = mergeServerLevels([
    { path: far, entries: [{ serverName: 'x', config: { from: 'far' } }] },
    { path: near, entries: [{ serverName: 'x', config: { from: 'near' } }, { serverName: 'y', config: {} }] }
  ])
  assert.deepEqual(merged.entries.map((entry) => [entry.serverName, entry.config.from, entry.sourcePath]), [
    ['x', 'near', near],
    ['y', undefined, near]
  ])
  assert.deepEqual(merged.shadowed, [{ serverName: 'x', older: far, newer: near }])
})

test('collectMcpServers reads one file per level and merges it', () => {
  const far = join(A, 'mcp.yml')
  const near = join(B, 'mcp.yml')
  const text = {
    [far]: JSON.stringify({ servers: { x: { command: 'far' } } }),
    [near]: JSON.stringify({ servers: { x: { command: 'near' } } })
  }
  const probe = { readText: (path) => text[path] }
  const levels = [
    { id: A, depth: 1, contributions: { mcp: [{ path: far }] } },
    { id: B, depth: 0, contributions: { mcp: [{ path: near }] } }
  ]
  const collected = collectMcpServers(levels, { probe, parseYaml })
  assert.equal(collected.entries[0].config.command, 'near')
  assert.deepEqual(collected.warnings, [])
})

test('a JSON parse warning never quotes the offending file contents', () => {
  const secret = 'FAKE_JSON_SECRET_123456'
  const path = join(A, 'mcp.json')
  const probe = { readText: () => `{"args": ["${secret}"]` }
  const levels = [{ id: A, depth: 0, contributions: { mcp: [{ path }] } }]
  const collected = collectMcpServers(levels, { probe, parseYaml })
  assert.equal(collected.entries.length, 0)
  assert.equal(collected.warnings.length, 1)
  assert.match(collected.warnings[0], /invalid JSON/)
  assert.equal(collected.warnings[0].includes(secret), false)
  assert.equal(collected.warnings[0].includes('args'), false)
})

test('collectMcpServers warns about an unreadable or malformed file', () => {
  const probe = {
    readText: () => {
      throw new Error('denied')
    }
  }
  const levels = [{ id: A, depth: 0, contributions: { mcp: [{ path: join(A, 'mcp.yml') }] } }]
  const collected = collectMcpServers(levels, { probe, parseYaml })
  assert.equal(collected.entries.length, 0)
  assert.match(collected.warnings[0], /cannot be read/)
})

test('applyPolicy withholds disabled servers and keeps the level of each survivor', () => {
  const far = join(A, 'mcp.yml')
  const near = join(B, 'mcp.yml')
  const entries = [
    { serverName: 'arxiv', config: {}, sourcePath: far },
    { serverName: 'paper-search', config: {}, sourcePath: near }
  ]
  const levels = [
    { id: A, depth: 1, contributions: { mcp: [{ path: far }] } },
    { id: B, depth: 0, contributions: { mcp: [{ path: near }] } }
  ]
  const applied = applyPolicy(entries, levels, ['arxiv'])
  assert.deepEqual(applied.disabled, ['arxiv'])
  assert.deepEqual(applied.servers.map((server) => [server.serverName, server.layer, server.layerDepth]), [
    ['paper-search', B, 0]
  ])
})
