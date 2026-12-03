import assert from 'node:assert/strict'
import { test } from 'node:test'
import { entryServerName, profileServerRows } from '../lib/profile-servers.js'

/** One loader entry shaped like a profile MCP row. */
function row(id, serverName, extra = {}) {
  return {
    id,
    options: { name: '@deepseek-ai/dsh-mcp-client', config: { serverName, transport: 'streamable-http' } },
    ...extra
  }
}

test('a profile MCP row is reduced to its identity', () => {
  const entries = [row('mcp-exa', 'exa')]
  const [only] = profileServerRows(entries)
  assert.deepEqual(
    { serverName: only.serverName, entryId: only.entryId, sourcePath: only.sourcePath },
    { serverName: 'exa', entryId: 'mcp-exa', sourcePath: 'profile:mcp-exa' }
  )
  assert.match(only.configHash, /^[a-f0-9]{64}$/)
})

test('other plugin rows are ignored', () => {
  const entries = [{ id: 'x', options: { name: '@deepseek-ai/dsh-tools', config: { serverName: 'nope' } } }]
  assert.deepEqual(profileServerRows(entries), [])
  assert.equal(entryServerName(entries[0]), undefined)
})

test('a row without a server name is ignored', () => {
  assert.deepEqual(profileServerRows([{ id: 'x', options: { name: '@deepseek-ai/dsh-mcp-client', config: {} } }]), [])
})

test('disabled rows and names already owned by the chain are skipped', () => {
  const entries = [row('mcp-exa', 'exa', { disabled: true }), row('mcp-dup', 'arxiv')]
  assert.deepEqual(profileServerRows(entries, new Set(['arxiv'])), [])
})

test('the value tree is never copied', () => {
  const entries = [row('mcp-exa', 'exa')]
  const [only] = profileServerRows(entries)
  assert.equal(Object.hasOwn(only, 'config'), false)
  assert.equal(typeof only.configHash, 'string')
})

test('a loader expression environment value is part of the profile config fingerprint', (t) => {
  const name = 'PMS_PROFILE_SERVERS_ENV'
  const previous = process.env[name]
  t.after(() => {
    if (previous === undefined) delete process.env[name]
    else process.env[name] = previous
  })
  const entries = [{
    id: 'mcp-remote',
    options: {
      name: '@deepseek-ai/dsh-mcp-client',
      config: { serverName: 'remote', url: { __jsExpr: `process.env.${name}` } }
    }
  }]
  process.env[name] = 'https://one.example/mcp'
  const first = profileServerRows(entries)[0]
  process.env[name] = 'https://two.example/mcp'
  const second = profileServerRows(entries)[0]
  assert.equal(Object.hasOwn(first, 'config'), false)
  assert.match(first.configHash, /^[a-f0-9]{64}$/)
  assert.equal(JSON.stringify(first).includes('one.example'), false)
  assert.notEqual(first.configHash, second.configHash)
})
