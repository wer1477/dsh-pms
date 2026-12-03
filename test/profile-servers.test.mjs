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
  assert.deepEqual(profileServerRows(entries), [
    { serverName: 'exa', entryId: 'mcp-exa', sourcePath: 'profile:mcp-exa' }
  ])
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
})
