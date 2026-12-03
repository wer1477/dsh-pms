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

/** A definition-shaped record. */
function definition(name) {
  return { name }
}

/** An Agent context that records plugin configs and accepts overrides. */
function recordingContext(tools, options = {}) {
  const mounted = []
  const cleanups = []
  const ctx = {
    tools,
    logger: { warn: options.warn ?? (() => {}) },
    get() {
      return undefined
    },
    on() {
      return () => {}
    },
    effect(factory) {
      const cleanup = factory()
      cleanups.push(cleanup)
      return cleanup
    },
    plugin(_plugin, config) {
      mounted.push(config)
      return options.start?.(config) ?? { dispose() {} }
    }
  }
  return { ctx, mounted, cleanups }
}

test('an invalid transport in the first eager server does not block the healthy one', () => {
  const registry = fakeTools([])
  const diagnostics = []
  const ready = []
  const { ctx, mounted } = recordingContext(registry.tools)
  createEagerMount({
    agent: { session: { id: 'session-1', header: { cwd: '/repo' } } },
    servers: [
      { serverName: 'bad', sourcePath: '/repo/.dsh/mcp.yml', config: { serverName: 'bad', transport: 'ftp' } },
      { serverName: 'good', config: { serverName: 'good', transport: 'stdio', command: 'node' } }
    ],
    disabled: [],
    trace: () => {},
    onServerReady: (serverName) => ready.push(serverName),
    onDiagnostic: (record) => diagnostics.push(record)
  }).apply(ctx)
  assert.deepEqual(mounted.map((config) => config.serverName), ['good'])
  assert.deepEqual(diagnostics.map((record) => record.serverName), ['bad'])
  assert.equal(diagnostics[0].stage, 'validate')
  assert.equal(diagnostics[0].level, 'error')
})

test('a synchronous plugin failure in the first eager server does not block the healthy one', () => {
  const registry = fakeTools([])
  const diagnostics = []
  const secret = 'FAKE_SYNC_MOUNT_SECRET_123'
  const { ctx, mounted } = recordingContext(registry.tools, {
    start(config) {
      if (config.serverName === 'bad') throw new Error(`spawn failed --api-key ${secret}`)
      return { dispose() {} }
    }
  })
  createEagerMount({
    agent: { session: { id: 'session-1', header: { cwd: '/repo' } } },
    servers: [
      {
        serverName: 'bad',
        config: { serverName: 'bad', transport: 'stdio', command: 'bad', args: ['--api-key', secret] }
      },
      { serverName: 'good', config: { serverName: 'good', transport: 'stdio', command: 'node' } }
    ],
    disabled: [],
    trace: () => {},
    onDiagnostic: (record) => diagnostics.push(record)
  }).apply(ctx)
  assert.deepEqual(mounted.map((config) => config.serverName), ['bad', 'good'])
  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0].stage, 'mount')
  assert.equal(diagnostics[0].message.includes(secret), false)
})

test('an asynchronous startup failure is isolated and redacted', async () => {
  const registry = fakeTools([])
  const diagnostics = []
  const secret = 'FAKE_ASYNC_START_SECRET_456'
  const { ctx } = recordingContext(registry.tools, {
    start(config) {
      if (config.serverName === 'bad') return Promise.reject(new Error(`URL https://user:${secret}@host.example/x`))
      return { dispose() {} }
    }
  })
  createEagerMount({
    agent: { session: { id: 'session-1', header: { cwd: '/repo' } } },
    servers: [
      {
        serverName: 'bad',
        config: { serverName: 'bad', transport: 'streamable-http', url: `https://user:${secret}@host.example/x` }
      },
      { serverName: 'good', config: { serverName: 'good', transport: 'stdio', command: 'node' } }
    ],
    disabled: [],
    trace: () => {},
    onDiagnostic: (record) => diagnostics.push(record)
  }).apply(ctx)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0].stage, 'start')
  assert.equal(diagnostics[0].message.includes(secret), false)
  assert.equal(diagnostics[0].message.includes('user:'), false)
})

test('the eager mount denies a profile row that a same-named project wins', () => {
  const registry = fakeTools([
    definition('mcp__foo__alpha'),
    definition('mcp__foo__profile_only')
  ])
  const { ctx } = recordingContext(registry.tools)
  createEagerMount({
    agent: { session: { id: 'session-1', header: { cwd: '/repo' } } },
    servers: [{ serverName: 'foo', config: { serverName: 'foo', transport: 'stdio', command: 'node' } }],
    globals: [{ serverName: 'foo', sourcePath: 'profile:foo' }],
    disabled: [],
    trace: () => {}
  }).apply(ctx)
  assert.deepEqual(
    [...registry.denyFilters[0]].sort(),
    ['mcp__foo__alpha', 'mcp__foo__profile_only'],
    'the profile-only tool must not leak just because the project copy is eager'
  )
})

test('an eager project foo does not deny the profile foo__bar namespace', () => {
  const registry = fakeTools([
    definition('mcp__foo__alpha'),
    definition('mcp__foo__bar__beta')
  ])
  const { ctx } = recordingContext(registry.tools)
  createEagerMount({
    agent: { session: { id: 'session-1', header: { cwd: '/repo' } } },
    servers: [{ serverName: 'foo', config: { serverName: 'foo', transport: 'stdio', command: 'node' } }],
    globals: [{ serverName: 'foo__bar', sourcePath: 'profile:foo__bar' }],
    disabled: [],
    trace: () => {}
  }).apply(ctx)
  assert.deepEqual([...registry.denyFilters[0]], ['mcp__foo__alpha'])
  assert.deepEqual(registry.tools.definitions(), [
    definition('mcp__foo__alpha'),
    definition('mcp__foo__bar__beta')
  ])
})

test('eager startup success clears the per-server startup diagnostic', async () => {
  const registry = fakeTools([])
  const diagnostics = []
  const ready = []
  const { ctx } = recordingContext(registry.tools)
  createEagerMount({
    agent: { session: { id: 'session-1', header: { cwd: '/repo' } } },
    servers: [{ serverName: 'good', config: { serverName: 'good', transport: 'stdio', command: 'node' } }],
    disabled: [],
    trace: () => {},
    onServerReady: (serverName) => ready.push(serverName),
    onDiagnostic: (record) => diagnostics.push(record)
  }).apply(ctx)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(ready, ['good'])
  assert.deepEqual(diagnostics, [])
})

test('with the master switch off a bad first server leaves the healthy one mounted and callable', () => {
  const scoped = new Map()
  const tools = {
    definitions: () => [],
    restrict: () => () => {},
    register(definition) {
      scoped.set(definition.name, definition)
      return () => scoped.delete(definition.name)
    }
  }
  const diagnostics = []
  const fibers = []
  const ctx = {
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
    plugin(_plugin, config) {
      if (config.serverName === 'good') tools.register({ name: 'mcp__good__tool' })
      const fiber = { serverName: config.serverName, dispose() {} }
      fibers.push(fiber)
      return fiber
    }
  }
  createEagerMount({
    agent: { session: { id: 'session-1', header: { cwd: '/repo' } } },
    servers: [
      { serverName: 'bad', config: { serverName: 'bad', transport: 'unsupported' } },
      { serverName: 'good', config: { serverName: 'good', transport: 'stdio', command: 'node' } }
    ],
    disabled: [],
    trace: () => {},
    onServerFiber: (serverName, fiber) => fibers.push({ serverName, fiber }),
    onDiagnostic: (record) => diagnostics.push(record)
  }).apply(ctx)
  assert.deepEqual([...scoped.keys()], ['mcp__good__tool'], 'the healthy server tool must be registered and visible')
  assert.equal(fibers.some((fiber) => fiber.serverName === 'bad'), false)
  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0].serverName, 'bad')
  assert.equal(diagnostics[0].stage, 'validate')
})
