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

test('the eager mount reports each started fiber and keeps mounting after a sync failure', () => {
  const registry = fakeTools([])
  const ctx = fakeContext(registry.tools)
  const reported = []
  ctx.plugin = (_plugin, config) => {
    if (config.serverName === 'bad') throw new Error('sync startup failure')
    return { dispose() {}, serverName: config.serverName }
  }
  createEagerMount({
    agent: { session: { id: 'session-1', header: { cwd: '/repo' } } },
    servers: [
      { serverName: 'bad', config: { serverName: 'bad', transport: 'stdio', command: 'x' } },
      { serverName: 'good', config: { serverName: 'good', transport: 'stdio', command: 'x' } }
    ],
    disabled: [],
    trace: () => {},
    onServerFiber: (serverName, fiber) => reported.push({ serverName, fiber })
  }).apply(ctx)
  assert.deepEqual(reported.map((entry) => entry.serverName), ['good'])
  assert.equal(reported[0].fiber.serverName, 'good')
})

test('the eager mount retracts its telemetry fiber when the agent mount is disposed', () => {
  const registry = fakeTools([])
  const cleanups = []
  const ctx = fakeContext(registry.tools)
  ctx.effect = (factory) => {
    const cleanup = factory()
    if (typeof cleanup === 'function') cleanups.push(cleanup)
    return cleanup
  }
  const gone = []
  createEagerMount({
    agent: { session: { id: 'session-1', header: { cwd: '/repo' } } },
    servers: [{ serverName: 'arxiv', config: { serverName: 'arxiv', transport: 'stdio', command: 'node' } }],
    disabled: [],
    trace: () => {},
    onServerUnmount: (serverName, fiber) => gone.push({ serverName, fiber })
  }).apply(ctx)
  while (cleanups.length > 0) cleanups.pop()()
  assert.equal(gone.length, 1)
  assert.equal(gone[0].serverName, 'arxiv')
})
