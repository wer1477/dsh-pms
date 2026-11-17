import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyPolicy, collectMcpServers, mergeServerLevels, normalizeServers } from '../lib/mcp.js'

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
  const merged = mergeServerLevels([
    { path: '/a/mcp.yml', entries: [{ serverName: 'x', config: { from: 'far' } }] },
    { path: '/a/b/mcp.yml', entries: [{ serverName: 'x', config: { from: 'near' } }, { serverName: 'y', config: {} }] }
  ])
  assert.deepEqual(merged.entries.map((entry) => [entry.serverName, entry.config.from, entry.sourcePath]), [
    ['x', 'near', '/a/b/mcp.yml'],
    ['y', undefined, '/a/b/mcp.yml']
  ])
  assert.deepEqual(merged.shadowed, [{ serverName: 'x', older: '/a/mcp.yml', newer: '/a/b/mcp.yml' }])
})

test('collectMcpServers reads one file per level and merges it', () => {
  const text = {
    '/a/mcp.yml': JSON.stringify({ servers: { x: { command: 'far' } } }),
    '/a/b/mcp.yml': JSON.stringify({ servers: { x: { command: 'near' } } })
  }
  const probe = { readText: (path) => text[path] }
  const levels = [
    { id: '/a', depth: 1, contributions: { mcp: [{ path: '/a/mcp.yml' }] } },
    { id: '/a/b', depth: 0, contributions: { mcp: [{ path: '/a/b/mcp.yml' }] } }
  ]
  const collected = collectMcpServers(levels, { probe, parseYaml })
  assert.equal(collected.entries[0].config.command, 'near')
  assert.deepEqual(collected.warnings, [])
})

test('collectMcpServers warns about an unreadable or malformed file', () => {
  const probe = {
    readText: () => {
      throw new Error('denied')
    }
  }
  const levels = [{ id: '/a', depth: 0, contributions: { mcp: [{ path: '/a/mcp.yml' }] } }]
  const collected = collectMcpServers(levels, { probe, parseYaml })
  assert.equal(collected.entries.length, 0)
  assert.match(collected.warnings[0], /cannot be read/)
})

test('applyPolicy withholds disabled servers and keeps the level of each survivor', () => {
  const entries = [
    { serverName: 'arxiv', config: {}, sourcePath: '/a/mcp.yml' },
    { serverName: 'paper-search', config: {}, sourcePath: '/a/b/mcp.yml' }
  ]
  const levels = [
    { id: '/a', depth: 1, contributions: { mcp: [{ path: '/a/mcp.yml' }] } },
    { id: '/a/b', depth: 0, contributions: { mcp: [{ path: '/a/b/mcp.yml' }] } }
  ]
  const applied = applyPolicy(entries, levels, ['arxiv'])
  assert.deepEqual(applied.disabled, ['arxiv'])
  assert.deepEqual(applied.servers.map((server) => [server.serverName, server.layer, server.layerDepth]), [
    ['paper-search', '/a/b', 0]
  ])
})
