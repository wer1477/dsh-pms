import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createEagerMount } from '../lib/mcp-mount.js'

/** A tool registry that records deny filters. */
function fakeTools(definitions) {
  const denyFilters = []
  return {
    denyFilters,
    tools: {
      definitions: () => definitions,
      restrict(filter) {
        denyFilters.push(new Set(filter.deny ?? []))
        return () => {
          denyFilters.pop()
        }
      }
    }
  }
}

/** An Agent context good enough for the eager mount. */
function fakeContext(tools) {
  return {
    tools,
    logger: { warn() {} },
    get() {
      return undefined
    },
    on() {
      return () => {}
    },
    effect(factory) {
      factory()
    },
    plugin() {
      return { dispose() {} }
    }
  }
}

test('the eager mount still hides a policy-disabled profile server', () => {
  const registry = fakeTools([{ name: 'mcp__exa__web_search_exa' }])
  const ctx = fakeContext(registry.tools)
  createEagerMount({
    agent: { session: { id: 'session-1', header: { cwd: '/repo' } } },
    servers: [],
    disabled: ['exa'],
    trace: () => {}
  }).apply(ctx)

  assert.deepEqual([...registry.denyFilters[0]], ['mcp__exa__web_search_exa'])
})

test('a failed eager server log is redacted', async () => {
  const secret = 'FAKE_EAGER_LOG_SECRET_123456'
  const warnings = []
  const registry = fakeTools([])
  const ctx = fakeContext(registry.tools)
  ctx.logger = { warn: (message) => warnings.push(message) }
  ctx.plugin = () => Promise.reject(new Error(
    `spawn failed --api-key ${secret} https://user:${secret}@host.example/token/${secret}?key=${secret}`
  ))
  createEagerMount({
    agent: { session: { id: 'session-1', header: { cwd: '/repo' } } },
    servers: [{
      serverName: 'local',
      config: {
        serverName: 'local',
        transport: 'stdio',
        command: 'local-server',
        args: ['--api-key', secret],
        env: { LOCAL_TOKEN: secret }
      }
    }],
    disabled: [],
    trace: () => {}
  }).apply(ctx)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0].includes(secret), false)
  assert.equal(warnings[0].includes('user:'), false)
  assert.equal(warnings[0].includes('?key='), false)
})
