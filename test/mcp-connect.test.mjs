import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createConnector, toClientConfig, withTimeout } from '../lib/mcp-connect.js'

test('toClientConfig strips pms-only fields and fills a stdio cwd', () => {
  const config = toClientConfig({
    serverName: 'local',
    transport: 'stdio',
    command: 'node',
    args: ['server.js'],
    description: 'local tools',
    progressive: false
  }, '/repo')
  assert.equal(config.cwd, '/repo')
  assert.equal(config.description, undefined)
  assert.equal(config.progressive, undefined)
  assert.equal(config.transport, 'stdio')
})

test('toClientConfig leaves an explicit cwd alone', () => {
  const config = toClientConfig({ serverName: 'local', transport: 'stdio', command: 'node', cwd: '/elsewhere' }, '/repo')
  assert.equal(config.cwd, '/elsewhere')
})

test('withTimeout rejects a startup that never settles', async () => {
  await assert.rejects(() => withTimeout(new Promise(() => {}), 5), /timed out/)
})

test('withTimeout passes a normal fiber through', async () => {
  const fiber = { active: true }
  assert.equal(await withTimeout(Promise.resolve(fiber), 50), fiber)
  assert.equal(await withTimeout(fiber, 0), fiber)
})

test('the connector shares one hidden scope and disposes it', async () => {
  const mounted = []
  const disposed = []
  const connector = createConnector({
    ctx: {},
    cwd: '/repo',
    createScopeFn: () => ({
      ctx: {},
      async dispose() {
        disposed.push(true)
      }
    }),
    scopeKeyOf: () => 'scope-1',
    mountPlugin: async (_ctx, config) => {
      mounted.push(config)
      return { active: true }
    }
  })
  const server = { serverName: 'arxiv', config: { serverName: 'arxiv', transport: 'stdio', command: 'x' } }
  const first = await connector.connect(server)
  const second = await connector.connect(server)
  assert.equal(first, second)
  assert.equal(first.scopeKey, 'scope-1')
  assert.equal(mounted.length, 1)
  assert.equal(mounted[0].cwd, '/repo')
  await connector.dispose()
  assert.deepEqual(disposed, [true])
})

test('a failed mount disposes its scope and can be retried', async () => {
  const disposed = []
  let attempts = 0
  const connector = createConnector({
    ctx: {},
    cwd: '/repo',
    createScopeFn: () => ({
      ctx: {},
      async dispose() {
        disposed.push(true)
      }
    }),
    scopeKeyOf: () => 'scope-1',
    mountPlugin: async () => {
      attempts += 1
      if (attempts === 1) throw new Error('boom')
      return { active: true }
    }
  })
  const server = { serverName: 'arxiv', config: { serverName: 'arxiv', transport: 'stdio', command: 'x' } }
  await assert.rejects(() => connector.connect(server), /boom/)
  assert.deepEqual(disposed, [true])
  const entry = await connector.connect(server)
  assert.equal(entry.scopeKey, 'scope-1')
  assert.equal(attempts, 2)
})

test('the connector reports its mount fiber and retracts it on disposal', async () => {
  const reported = []
  const gone = []
  const connector = createConnector({
    ctx: {},
    cwd: '/repo',
    timeoutMs: 1000,
    createScopeFn: () => ({ ctx: {}, async dispose() {} }),
    scopeKeyOf: () => 'scope-1',
    mountPlugin: async () => ({ active: true }),
    onFiber: (serverName, fiber) => reported.push({ serverName, fiber }),
    onFiberGone: (serverName, fiber) => gone.push({ serverName, fiber })
  })
  await connector.connect({ serverName: 'arxiv', config: { serverName: 'arxiv', transport: 'stdio', command: 'x' } })
  assert.equal(reported.length, 1)
  assert.equal(reported[0].serverName, 'arxiv')
  assert.equal(reported[0].fiber.active, true)
  await connector.dispose()
  assert.equal(gone.length, 1)
  assert.equal(gone[0].serverName, 'arxiv')
  assert.equal(gone[0].fiber, reported[0].fiber)
})

/** One resolved server record. */
function server(name = 'arxiv') {
  return { serverName: name, config: { serverName: name, transport: 'stdio', command: 'x' } }
}

/** Resolve after one macrotask, so pending attempts have started. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

test('the timeout budget starts before the mount promise settles', async () => {
  const disposed = []
  let resolveMount
  const connector = createConnector({
    ctx: {},
    cwd: '/repo',
    connectTimeoutMs: 25,
    createScopeFn: () => ({ ctx: {}, dispose() { disposed.push(true) } }),
    scopeKeyOf: () => 'scope-1',
    mountPlugin: () => new Promise((resolve) => { resolveMount = resolve })
  })
  /* The mount is still pending when the budget expires: rejecting here proves
     the deadline covers `mountPlugin` and not only the fiber after it. */
  await assert.rejects(() => connector.connect(server()), /timed out/)
  assert.equal(disposed.length, 1, 'the pending scope is cleaned at the timeout')
  resolveMount({ active: true })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(disposed.length, 1, 'a late mount must not dispose the scope twice')
  await connector.dispose()
  assert.equal(disposed.length, 1)
})

test('a fiber that never becomes ready times out and disposes once', async () => {
  const disposed = []
  const connector = createConnector({
    ctx: {},
    cwd: '/repo',
    connectTimeoutMs: 20,
    createScopeFn: () => ({ ctx: {}, dispose() { disposed.push(true) } }),
    scopeKeyOf: () => 'scope-1',
    mountPlugin: async () => new Promise(() => {})
  })
  await assert.rejects(() => connector.connect(server()), /timed out/)
  await connector.dispose()
  assert.deepEqual(disposed, [true])
})

test('dispose aborts a pending mount, retracts telemetry, and a late completion disposes once', async () => {
  const disposed = []
  const gone = []
  let resolveMount
  const mountPromise = new Promise((resolve) => { resolveMount = resolve })
  const connector = createConnector({
    ctx: {},
    cwd: '/repo',
    connectTimeoutMs: 5000,
    createScopeFn: () => ({ ctx: {}, dispose() { disposed.push(true) } }),
    scopeKeyOf: () => 'scope-1',
    mountPlugin: () => mountPromise,
    onFiber: () => {},
    onFiberGone: (serverName) => gone.push(serverName)
  })
  const pending = assert.rejects(() => connector.connect(server()), /disposed/)
  await tick()
  const first = connector.dispose()
  const second = connector.dispose()
  assert.equal(first, second, 'repeated dispose must share one completion promise')
  await pending
  resolveMount({ active: true })
  await first
  await tick()
  assert.deepEqual(disposed, [true])
  assert.deepEqual(gone, [])
})

test('a ready scope is disposed exactly once across repeated and entry-level cleanup', async () => {
  const disposed = []
  const connector = createConnector({
    ctx: {},
    cwd: '/repo',
    connectTimeoutMs: 5000,
    createScopeFn: () => ({ ctx: {}, dispose() { disposed.push(true) } }),
    scopeKeyOf: () => 'scope-1',
    mountPlugin: async () => ({ active: true })
  })
  const entry = await connector.connect(server())
  const first = connector.dispose()
  const second = connector.dispose()
  assert.equal(first, second)
  await first
  await entry.dispose()
  await connector.dispose()
  assert.deepEqual(disposed, [true])
})

test('disposing a ready server retracts its telemetry fiber exactly once', async () => {
  const disposed = []
  const gone = []
  const fiber = { active: true }
  const connector = createConnector({
    ctx: {},
    cwd: '/repo',
    connectTimeoutMs: 5000,
    createScopeFn: () => ({ ctx: {}, dispose() { disposed.push(true) } }),
    scopeKeyOf: () => 'scope-1',
    mountPlugin: async () => fiber,
    onFiber: () => {},
    onFiberGone: (serverName, reported) => gone.push({ serverName, fiber: reported })
  })
  await connector.connect(server())
  await connector.dispose()
  await connector.dispose()
  assert.deepEqual(gone.map((entry) => entry.serverName), ['arxiv'])
  assert.equal(gone[0].fiber, fiber)
  assert.deepEqual(disposed, [true])
})
