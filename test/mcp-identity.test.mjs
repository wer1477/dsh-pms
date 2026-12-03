import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  configFingerprint,
  isIdentityDigest,
  isServerIdentity,
  serverIdentityOf,
  sourceIdentityOf,
  stableStringify
} from '../lib/mcp-identity.js'

/** A temporary directory removed after the test. */
function tempDir(t) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-pms-identity-')))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

/** One project server. */
function project(sourcePath, config = { transport: 'stdio', command: 'node', args: ['server.js'] }, serverName = 'remote') {
  return { serverName, sourcePath, config }
}

test('project and profile sources never share a source identity', () => {
  const projectSource = sourceIdentityOf(project('/repo/.dsh/mcp.yml'), 'project')
  const profileSource = sourceIdentityOf({ serverName: 'remote', sourcePath: 'profile:mcp-remote' }, 'global')
  assert.match(projectSource, /^project:/)
  assert.match(profileSource, /^global:/)
  assert.notEqual(projectSource, profileSource)
})

test('the same source and config yield the same identity, including key order', () => {
  const left = serverIdentityOf(project('/repo/.dsh/mcp.yml', {
    transport: 'stdio',
    command: 'node',
    args: ['server.js'],
    env: { A: '1', B: '2' }
  }))
  const right = serverIdentityOf(project('/repo/.dsh/mcp.yml', {
    env: { B: '2', A: '1' },
    args: ['server.js'],
    command: 'node',
    transport: 'stdio'
  }))
  assert.equal(left.identity, right.identity)
  assert.equal(left.configHash, right.configHash)
})

test('presentation-only fields do not change identity, connection fields do', () => {
  const base = project('/repo/.dsh/mcp.yml', { transport: 'stdio', command: 'node' })
  const described = {
    ...base,
    config: { ...base.config, description: 'a friendly row', progressive: false }
  }
  assert.equal(serverIdentityOf(base).identity, serverIdentityOf(described).identity)
  for (const config of [
    { transport: 'stdio', command: 'node', args: ['other.js'] },
    { transport: 'stdio', command: 'other' },
    { transport: 'streamable-http', url: 'https://one.example/mcp' },
    { transport: 'streamable-http', url: 'https://two.example/mcp' },
    { transport: 'stdio', command: 'node', env: { TOKEN: 'changed' } }
  ]) {
    assert.notEqual(configFingerprint(config), configFingerprint(base.config), JSON.stringify(config))
  }
})

test('array order is connection-relevant and therefore part of the fingerprint', () => {
  assert.notEqual(
    configFingerprint({ transport: 'stdio', command: 'node', args: ['a', 'b'] }),
    configFingerprint({ transport: 'stdio', command: 'node', args: ['b', 'a'] })
  )
})

test('a different workspace path changes the identity even with identical config', () => {
  const first = serverIdentityOf(project('/repo-a/.dsh/mcp.yml'))
  const second = serverIdentityOf(project('/repo-b/.dsh/mcp.yml'))
  assert.notEqual(first.identity, second.identity)
  assert.notEqual(first.sourceIdentity, second.sourceIdentity)
})

test('a symlinked source path keeps one canonical identity', (t) => {
  const root = tempDir(t)
  const directory = join(root, 'real')
  mkdirSync(join(directory, '.dsh'), { recursive: true })
  writeFileSync(join(directory, '.dsh', 'mcp.yml'), 'servers: []\n')
  const link = join(root, 'link')
  symlinkSync(directory, link, process.platform === 'win32' ? 'junction' : 'dir')
  const real = serverIdentityOf(project(join(directory, '.dsh', 'mcp.yml')))
  const linked = serverIdentityOf(project(join(link, '.dsh', 'mcp.yml')))
  assert.equal(real.identity, linked.identity)
})

test('identity objects and digests never contain the resolved connection values', () => {
  const secret = 'FAKE_IDENTITY_SECRET_987654'
  const server = project('/repo/.dsh/mcp.yml', {
    transport: 'streamable-http',
    url: `https://user:${secret}@host.example/mcp?key=${secret}`,
    headers: { Authorization: `Bearer ${secret}` },
    env: { TOKEN: secret }
  })
  const identity = serverIdentityOf(server)
  const text = JSON.stringify(identity)
  assert.equal(text.includes(secret), false)
  assert.equal(text.includes('host.example'), false)
  assert.match(identity.identity, /^[a-f0-9]{64}$/)
  assert.match(identity.configHash, /^[a-f0-9]{64}$/)
  assert.equal(isServerIdentity(identity), true)
  assert.equal(isIdentityDigest(identity.identity), true)
  assert.equal(isServerIdentity({ ...identity, identity: 'short' }), false)
  assert.equal(isServerIdentity({ ...identity, kind: 'other' }), false)
})

test('stableStringify sorts keys and drops undefined values', () => {
  assert.equal(stableStringify({ b: 1, a: undefined, c: { d: 2, e: 3 } }), '{"b":1,"c":{"d":2,"e":3}}')
  assert.equal(stableStringify(undefined), undefined)
  assert.equal(stableStringify([3, 1, 2]), '[3,1,2]')
})

test('URL, Date, Map, Set and RegExp values never collide as empty objects', () => {
  assert.notEqual(configFingerprint({ url: new URL('https://a.example/mcp') }), configFingerprint({ url: new URL('https://b.example/mcp') }))
  assert.notEqual(configFingerprint({ at: new Date('2026-01-01T00:00:00Z') }), configFingerprint({ at: new Date('2026-01-02T00:00:00Z') }))
  assert.notEqual(
    configFingerprint({ map: new Map([['a', 'one']]) }),
    configFingerprint({ map: new Map([['a', 'two']]) })
  )
  assert.notEqual(
    configFingerprint({ set: new Set(['a']) }),
    configFingerprint({ set: new Set(['b']) })
  )
  assert.notEqual(configFingerprint({ re: /one/ }), configFingerprint({ re: /two/ }))
  assert.notEqual(configFingerprint({ re: /one/i }), configFingerprint({ re: /one/ }))
})

test('loader expressions include the current referenced environment value in the hash', (t) => {
  const name = 'PMS_IDENTITY_ENV_TEST_VALUE'
  const previous = process.env[name]
  t.after(() => {
    if (previous === undefined) delete process.env[name]
    else process.env[name] = previous
  })
  const dot = { __jsExpr: `process.env.${name}` }
  const bracket = { __jsExpr: `process.env['${name}']` }
  process.env[name] = 'https://one.example/mcp'
  const dotOne = configFingerprint(dot)
  const bracketOne = configFingerprint(bracket)
  assert.match(dotOne, /^[a-f0-9]{64}$/)
  assert.match(bracketOne, /^[a-f0-9]{64}$/)
  process.env[name] = 'https://two.example/mcp'
  const dotTwo = configFingerprint(dot)
  const bracketTwo = configFingerprint(bracket)
  assert.notEqual(dotTwo, dotOne)
  assert.notEqual(bracketTwo, bracketOne)
  delete process.env[name]
  const missing = configFingerprint(dot)
  assert.notEqual(missing, dotOne, 'missing and present values are distinguishable')
  process.env[name] = ''
  const empty = configFingerprint(dot)
  assert.notEqual(empty, missing, 'an empty value is not the same as a missing variable')
  process.env[name] = ''
  assert.equal(configFingerprint(dot), empty, 'the hash is deterministic')
})
