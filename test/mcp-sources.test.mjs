import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import * as McpClient from '@deepseek-ai/dsh-mcp-client'
import { catalogFromDefinitions } from '../lib/mcp-catalog.js'
import { createGlobalDeny } from '../lib/mcp-deny.js'
import {
  SERVER_NAME_PATTERN,
  createToolOwner,
  isValidServerName,
  resolveMcpSources,
  toolPrefixOf
} from '../lib/mcp-sources.js'

/** One project record as `applyPolicy` produces it. */
function project(serverName, extra = {}) {
  return {
    serverName,
    sourcePath: `/repo/.dsh/mcp.yml`,
    layer: 'L0 · /repo',
    layerDepth: 0,
    config: { serverName, transport: 'streamable-http', url: `https://${serverName}.example/mcp` },
    ...extra
  }
}

/** One profile row record. */
function profile(serverName, extra = {}) {
  return {
    serverName,
    sourcePath: `profile:${serverName}`,
    config: { serverName, progressive: undefined },
    ...extra
  }
}

/** A fake global tool registry that records restrictions. */
function fakeTools(definitions) {
  const denyFilters = []
  return {
    denyFilters,
    definitions: () => definitions,
    restrict(filter) {
      denyFilters.push(new Set(filter.deny ?? []))
      return () => denyFilters.pop()
    },
    visible() {
      const denied = new Set()
      for (const filter of denyFilters) for (const name of filter) denied.add(name)
      return definitions.filter((definition) => !denied.has(definition.name)).map((definition) => definition.name)
    }
  }
}

test('every loading mode resolves one winner for a same-named project and profile row', () => {
  const modes = [
    { label: 'master switch off', lazy: { enabled: false, eagerServers: [] }, mode: 'eager' },
    { label: 'all eager', lazy: { enabled: true, eagerServers: ['foo', 'local'] }, mode: 'eager' },
    { label: 'mixed', lazy: { enabled: true, eagerServers: ['local'] }, mode: 'lazy' },
    { label: 'all lazy', lazy: { enabled: true, eagerServers: [] }, mode: 'lazy' }
  ]
  for (const entry of modes) {
    const resolved = resolveMcpSources({
      projects: [project('foo'), project('local')],
      profiles: [profile('foo'), profile('other')],
      disabled: [],
      lazy: entry.lazy
    })
    const foo = resolved.projects.find((server) => server.serverName === 'foo')
    assert.equal(foo.loadingMode, entry.mode, entry.label)
    const loser = resolved.profiles.find((server) => server.serverName === 'foo')
    assert.equal(loser.suppressedBy, 'project', `${entry.label}: the profile row must lose`)
    assert.equal(loser.mounted, false)
    assert.equal(resolved.mounts.eagerProfiles.some((server) => server.serverName === 'foo'), false)
    assert.equal(resolved.mounts.lazyProfiles.some((server) => server.serverName === 'foo'), false)
    /* The deny set is independent of the project's loading mode: only that can
       keep the profile-only tools of the losing row from leaking. */
    assert.ok(resolved.denyNames.includes('foo'), `${entry.label}: the project namespace stays denied`)
    assert.ok(resolved.shadowed.includes('foo'))
    /* A profile-only server keeps its own mode. */
    const other = resolved.profiles.find((server) => server.serverName === 'other')
    assert.equal(other.suppressedBy, null)
    assert.equal(other.mounted, true)
  }
})

test('a disabled project wins its name, stays unmounted, and still denies the profile copy', () => {
  const resolved = resolveMcpSources({
    projects: [project('foo')],
    profiles: [profile('foo')],
    disabled: ['foo'],
    lazy: { enabled: true, eagerServers: [] }
  })
  const foo = resolved.projects[0]
  assert.equal(foo.disabled, true)
  assert.equal(foo.mounted, false)
  assert.deepEqual(resolved.withheld.map((server) => server.serverName), ['foo'])
  assert.deepEqual(resolved.mounts.lazyProjects, [])
  assert.deepEqual(resolved.mounts.eagerProjects, [])
  assert.equal(resolved.profiles[0].suppressedBy, 'project')
  assert.ok(resolved.denyNames.includes('foo'))
})

test('progressive: false fixes one project server eager without changing the mode of the others', () => {
  const resolved = resolveMcpSources({
    projects: [project('pinned', { config: { serverName: 'pinned', progressive: false } }), project('normal')],
    profiles: [],
    disabled: [],
    lazy: { enabled: true, eagerServers: [] }
  })
  assert.deepEqual(resolved.mounts.eagerProjects.map((server) => server.serverName), ['pinned'])
  assert.deepEqual(resolved.mounts.lazyProjects.map((server) => server.serverName), ['normal'])
  assert.ok(resolved.denyNames.includes('pinned'))
  assert.ok(resolved.denyNames.includes('normal'))
})

test('an eager profile row is visible; a lazy or disabled one is denied', () => {
  const resolved = resolveMcpSources({
    projects: [],
    profiles: [profile('always'), profile('deferred'), profile('blocked')],
    disabled: ['blocked'],
    lazy: { enabled: true, eagerServers: ['always'] }
  })
  assert.deepEqual(resolved.mounts.eagerProfiles.map((server) => server.serverName), ['always'])
  assert.deepEqual(resolved.mounts.lazyProfiles.map((server) => server.serverName), ['deferred'])
  assert.deepEqual(resolved.denyNames.sort(), ['blocked', 'deferred'])
  assert.deepEqual(resolved.shadowed.sort(), ['blocked', 'deferred'])
  assert.equal(resolved.profiles.find((server) => server.serverName === 'blocked').disabled, true)

  const masterOff = resolveMcpSources({
    projects: [],
    profiles: [profile('always'), profile('deferred')],
    disabled: [],
    lazy: { enabled: false, eagerServers: [] }
  })
  assert.deepEqual(masterOff.denyNames, [])
  assert.equal(masterOff.profiles.every((server) => server.loadingMode === 'eager'), true)
})

test('a loader-disabled profile row is denied even when the policy list does not name it', () => {
  const resolved = resolveMcpSources({
    projects: [],
    profiles: [profile('disabled-row', { disabled: true }), profile('live-row')],
    disabled: [],
    lazy: { enabled: true, eagerServers: ['live-row'] }
  })
  const disabled = resolved.profiles.find((server) => server.serverName === 'disabled-row')
  assert.equal(disabled.disabled, true)
  assert.equal(disabled.mounted, false)
  assert.ok(resolved.denyNames.includes('disabled-row'))
  assert.ok(resolved.shadowed.includes('disabled-row'))
  assert.equal(resolved.denyNames.includes('live-row'), false, 'an eager healthy profile row stays visible')
})

test('the owner resolver attributes overlapping namespaces by the longest name', () => {
  const owner = createToolOwner({
    servers: [
      { serverName: 'foo', kind: 'global' },
      { serverName: 'foo__bar', kind: 'project' }
    ]
  })
  assert.equal(owner.ownerOf('mcp__foo__x').serverName, 'foo')
  assert.equal(owner.ownerOf('mcp__foo__bar__x').serverName, 'foo__bar')
  assert.deepEqual(owner.candidatesOf('mcp__foo__bar__x').map((entry) => entry.serverName), ['foo__bar', 'foo'])
  assert.equal(owner.ownerOf('mcp__other__x'), undefined)
  assert.equal(owner.ownerOf('not-an-mcp-tool'), undefined)
  assert.equal(owner.prefixOf('foo'), 'mcp__foo__')
})

test('official source metadata wins over the namespace fallback', () => {
  const owner = createToolOwner({
    servers: [{ serverName: 'foo' }, { serverName: 'foo__bar' }],
    metadataOf: (name) => (name === 'mcp__foo__bar__x' ? { serverName: 'foo' } : undefined)
  })
  assert.equal(owner.ownerOf('mcp__foo__bar__x').serverName, 'foo')
  assert.equal(owner.ownerOf('mcp__foo__bar__x').kind, 'project')
  /* Metadata naming an unknown server is still honoured: it is explicit proof. */
  const external = createToolOwner({
    servers: [],
    metadataOf: () => ({ serverName: 'external', kind: 'global' })
  })
  assert.equal(external.ownerOf({ name: 'mcp__external__x' }).serverName, 'external')
})

test('invalid and duplicate project names are reported, not mounted', () => {
  const resolved = resolveMcpSources({
    projects: [
      project('bad name'),
      project('dup'),
      project('dup', { sourcePath: '/repo/near/.dsh/mcp.yml' })
    ],
    profiles: [],
    disabled: [],
    lazy: { enabled: true, eagerServers: [] }
  })
  const invalid = resolved.projects.find((server) => server.serverName === 'bad name')
  assert.equal(invalid.validName, false)
  assert.equal(invalid.mounted, false)
  assert.equal(resolved.mounts.lazyProjects.some((server) => server.serverName === 'bad name'), false)
  assert.equal(resolved.projects.filter((server) => server.serverName === 'dup').length, 1)
  assert.equal(resolved.warnings.some((warning) => /bad name/.test(warning)), true)
  assert.equal(resolved.warnings.some((warning) => /declared more than once/.test(warning)), true)
})

test('a deny filter hides only the denied namespace when namespaces overlap', () => {
  const definitions = [
    { name: 'mcp__foo__alpha' },
    { name: 'mcp__foo__bar__beta' }
  ]
  const registry = fakeTools(definitions)
  const owner = createToolOwner({ servers: [{ serverName: 'foo' }, { serverName: 'foo__bar' }] })
  const deny = createGlobalDeny({ tools: registry, servers: ['foo'], ownerOf: owner.ownerOf })
  deny.apply()
  assert.deepEqual([...registry.denyFilters[0]], ['mcp__foo__alpha'])
  assert.deepEqual(registry.visible(), ['mcp__foo__bar__beta'])
  deny.dispose()
  assert.deepEqual(registry.visible(), ['mcp__foo__alpha', 'mcp__foo__bar__beta'])
})

test('a catalog built from the shared global view uses ownership, not a prefix', () => {
  const definitions = [
    { name: 'mcp__foo__alpha', description: 'alpha', parameters: { type: 'object', properties: {} } },
    { name: 'mcp__foo__bar__beta', description: 'beta', parameters: { type: 'object', properties: {} } }
  ]
  const owner = createToolOwner({ servers: [{ serverName: 'foo' }, { serverName: 'foo__bar' }] })
  assert.deepEqual(catalogFromDefinitions('foo', definitions, [], owner.ownerOf).toolNames, ['alpha'])
  assert.deepEqual(catalogFromDefinitions('foo__bar', definitions, [], owner.ownerOf).toolNames, ['beta'])
})

test('the installed MCP client contract still supports namespace-based ownership', () => {
  /* The package exposes no source metadata on a ToolDefinition: ownership has
     to come from the documented name. Pin the facts the resolver relies on, so
     a client upgrade that changes them fails here instead of silently
     mis-attributing tools. */
  assert.equal(McpClient.SERVER_NAME_PATTERN.source, SERVER_NAME_PATTERN.source)
  assert.equal(typeof McpClient.connectionStatusOf, 'function')
  assert.equal(typeof McpClient.createMcpToolDefinition, 'function')
  const definition = McpClient.createMcpToolDefinition({}, {
    name: 'mcp__foo__x',
    rawName: 'x',
    description: '',
    inputSchema: { type: 'object' },
    call: async () => ({ content: [] })
  })
  for (const field of ['serverName', 'source', 'owner', 'fiber']) {
    assert.equal(Object.hasOwn(definition, field), false, `the installed client must not expose ${field} yet`)
  }
  assert.equal(isValidServerName('foo'), true)
  assert.equal(isValidServerName('foo__bar'), true)
  assert.equal(isValidServerName('a'.repeat(32)), true)
  assert.equal(isValidServerName('a'.repeat(33)), false)
  assert.equal(isValidServerName('foo:bar'), false)

  /* `publicToolName` keeps the namespace prefix and, on lossy normalization,
     appends a 12-hex-char hash after truncating the cleaned name to 51 chars.
     A 32-character server name needs 39 characters of namespace, so the prefix
     can never be cut off by that truncation. This is the invariant that makes
     longest-prefix attribution exact for every legal server name. */
  const require = createRequire(import.meta.url)
  const clientRoot = dirname(require.resolve('@deepseek-ai/dsh-mcp-client/package.json'))
  const source = readFileSync(join(clientRoot, 'src', 'tools.ts'), 'utf8')
  assert.match(source, /export function publicToolName\(serverName: string, rawName: string\): string/)
  assert.match(source, /const joined = `mcp__\$\{serverName\}__\$\{rawName\}`/)
  assert.match(source, /MAX_PUBLIC_NAME_LENGTH = 64/)
  assert.match(source, /HASH_LENGTH = 12/)
  assert.match(source, /normalized\.slice\(0, MAX_PUBLIC_NAME_LENGTH - HASH_LENGTH - 1\)/)
  assert.ok(5 + 32 + 2 <= 64 - 12 - 1)

  /* The official Config validates the transport and the server name; the mount
     relies on that validation to reject a bad server inside its own boundary. */
  assert.doesNotThrow(() => McpClient.Config({ serverName: 'foo__bar', transport: 'stdio', command: 'x' }))
  assert.throws(
    () => McpClient.Config({ serverName: 'foo', transport: 'stdlib', command: 'x' }),
    /transport/u,
    'a legal serverName must not mask the invalid-transport rejection'
  )
  assert.throws(() => McpClient.Config({ serverName: 'bad name', transport: 'stdio', command: 'x' }), /serverName/)
})
