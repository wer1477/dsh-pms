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
  connector.dispose()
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
  connector.dispose()
  assert.equal(gone.length, 1)
  assert.equal(gone[0].serverName, 'arxiv')
  assert.equal(gone[0].fiber, reported[0].fiber)
})
