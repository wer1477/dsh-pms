import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DISCLOSURE_RECORD, createDisclosureStore, disclosurePayload } from '../lib/mcp-disclosure.js'
import { createProgressiveMount } from '../lib/mcp-progressive.js'
import { catalogPath, legacyCatalogPath, readCatalog, recordFromProbe, writeCatalog } from '../lib/mcp-catalog.js'
import { createMcpDiagnostics } from '../lib/mcp-diagnostics.js'
import { serverIdentityOf } from '../lib/mcp-identity.js'

/** A fake tool registry with global, hidden-scope and agent-scope views. */
function fakeTools(globalDefinitions = []) {
  const global = new Map(globalDefinitions.map((definition) => [definition.name, definition]))
  const scoped = new Map()
  const hidden = new Map()
  const denyFilters = []
  const listeners = []
  return {
    global,
    scoped,
    hidden,
    denyFilters,
    definitions(scopeKey) {
      if (scopeKey !== undefined && hidden.has(scopeKey)) return [...hidden.get(scopeKey).values()]
      return [...global.values()]
    },
    register(definition, options = {}) {
      if (scoped.has(definition.name)) throw new Error(`duplicate ${definition.name}`)
      scoped.set(definition.name, { definition, when: options.when })
      for (const listener of [...listeners]) listener()
      return () => {
        scoped.delete(definition.name)
        for (const listener of [...listeners]) listener()
      }
    },
    restrict(filter) {
      denyFilters.push(new Set(filter.deny ?? []))
      for (const listener of [...listeners]) listener()
      return () => {
        denyFilters.pop()
        for (const listener of [...listeners]) listener()
      }
    },
    onToolsChange(listener) {
      listeners.push(listener)
      return () => listeners.splice(listeners.indexOf(listener), 1)
    },
    /** Simulate a late profile registration and its event. */
    addGlobal(entry) {
      global.set(entry.name, entry)
      for (const listener of [...listeners]) listener()
    },
    /** What the agent may see: global names minus every deny, plus scoped clones. */
    visible() {
      const denied = new Set()
      for (const filter of denyFilters) for (const name of filter) denied.add(name)
      return [
        ...[...global.keys()].filter((name) => !denied.has(name)),
        ...scoped.keys()
      ]
    },
    registration(name) {
      return scoped.get(name)
    }
  }
}

/** An Agent context good enough for the mount. */
function fakeContext(tools) {
  const cleanups = []
  return {
    tools,
    logger: { warn() {} },
    get() {
      return undefined
    },
    on(event, listener) {
      return event === 'tools/change' ? tools.onToolsChange(listener) : () => {}
    },
    effect(factory) {
      const cleanup = factory()
      cleanups.push(cleanup)
      return cleanup
    },
    dispose() {
      while (cleanups.length > 0) cleanups.pop()?.()
    }
  }
}

/** A session shaped like the store-owned one. */
function fakeSession(id = 'session-1', events = []) {
  return { id, header: { cwd: '/repo' }, snapshotEvents: () => events }
}

/** One MCP-shaped definition. */
function definition(name, description = 'does something') {
  const execute = async () => ({ content: [], name })
  return {
    name,
    description,
    parameters: { type: 'object', properties: { query: { type: 'string' } } },
    output: { schema: { type: 'object' }, render: () => [] },
    execute
  }
}

/** A connector that registers fake definitions into a hidden scope. */
function fakeConnector(tools, serverDefinitions) {
  const connected = new Map()
  const connects = []
  return {
    connects,
    connected: (name) => connected.get(name),
    async connect(server) {
      connects.push(server.serverName)
      const scopeKey = Symbol(server.serverName)
      tools.hidden.set(scopeKey, new Map(serverDefinitions[server.serverName].map((entry) => [entry.name, entry])))
      const entry = { scopeKey, dispose() {} }
      connected.set(server.serverName, entry)
      return entry
    },
    dispose() {
      connected.clear()
      tools.hidden.clear()
    }
  }
}

/** A temporary harness home. */
function tempHome(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-pms-lazy-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return home
}

/** Mount one progressive plugin and return its handles. */
function mount(t, options) {
  const tools = fakeTools(options.globals ?? [])
  const connector = options.connector ?? fakeConnector(tools, options.remote ?? {})
  const eager = []
  const disclosure = options.disclosure ?? createDisclosureStore()
  const plugin = createProgressiveMount({
    settings: {
      mcpLazyLoading: {
        enabled: options.enabled !== false,
        eagerServers: options.eagerServers ?? []
      }
    },
    agent: { session: options.session ?? fakeSession() },
    servers: options.servers ?? [],
    globals: options.globalsRows ?? [],
    disabled: options.disabled ?? [],
    dshHome: options.dshHome,
    disclosure,
    trace: options.trace ?? (() => {}),
    reportShadowed: options.reportShadowed,
    onServerFiber: options.onServerFiber,
    onServerUnmount: options.onServerUnmount,
    onServerReady: options.onServerReady,
    onDiagnostic: options.onDiagnostic,
    connector,
    mountEager: options.mountEager ?? ((server) => {
      eager.push(server.serverName)
      return { dispose() {} }
    })
  })
  const ctx = fakeContext(tools)
  plugin.apply(ctx)
  t.after(() => ctx.dispose())
  return { tools, connector, eager, disclosure, plugin, ctx }
}

/** The cache identity of one test server. */
function identityFor(server, kind = 'project') {
  return serverIdentityOf(server, kind)
}

/** Seed one cached catalog for the exact server definition a mount receives. */
function seedCatalog(home, server, toolNames) {
  writeCatalog(home, recordFromProbe(identityFor(server), { kind: 'stdio' }, { ok: true, toolNames }))
}

test('a lazy project server is not connected until a search asks for it', async (t) => {
  const home = tempHome(t)
  const server = { serverName: 'arxiv', sourcePath: '/repo/.dsh/mcp.yml', config: { description: 'Search arXiv papers' } }
  seedCatalog(home, server, ['search_papers', 'download_paper'])
  const { tools, connector, eager, plugin } = mount(t, {
    dshHome: home,
    servers: [server],
    remote: {
      arxiv: [
        definition('mcp__arxiv__search_papers', 'Search papers by keyword'),
        definition('mcp__arxiv__download_paper', 'Download a PDF')
      ]
    }
  })
  assert.deepEqual(eager, [])
  assert.deepEqual(connector.connects, [])
  const search = tools.registration('mcp_search')
  assert.equal(typeof search, 'object')
  assert.equal(search.when, undefined)
  assert.match(search.definition.description, /arxiv/)
  assert.match(search.definition.description, /search_papers/)
  assert.doesNotMatch(search.definition.description, /"properties"/)

  const result = await search.definition.execute({ query: 'download' })
  assert.deepEqual(connector.connects, ['arxiv'])
  assert.deepEqual(result.granted, ['mcp__arxiv__download_paper'])
  assert.equal(result.mode, 'search')
  const granted = tools.registration('mcp__arxiv__download_paper')
  assert.equal(granted.when(), true)
  const hidden = [...tools.hidden.values()][0]
  assert.equal(granted.definition.execute, hidden.get('mcp__arxiv__download_paper').execute)

  const cached = readCatalog(home, identityFor(server))
  assert.equal(cached.ok, true)
  assert.deepEqual(cached.toolNames, ['download_paper', 'search_papers'])
  await plugin.ready
})

test('a cache-less server is indexed by name/description and refreshed after the on-demand connect', async (t) => {
  const home = tempHome(t)
  const server = { serverName: 'arxiv', config: { description: 'Search arXiv papers' } }
  const { tools, connector } = mount(t, {
    dshHome: home,
    servers: [server],
    remote: {
      arxiv: [
        definition('mcp__arxiv__search_papers', 'Search papers by keyword'),
        definition('mcp__arxiv__download_paper', 'Download a PDF')
      ]
    }
  })
  assert.equal(readCatalog(home, identityFor(server)), undefined)
  const search = tools.registration('mcp_search')
  assert.match(search.definition.description, /tools unknown/)

  const result = await search.definition.execute({ query: 'papers' })
  assert.deepEqual(connector.connects, ['arxiv'])
  assert.deepEqual(result.granted, ['mcp__arxiv__search_papers'])
  assert.equal(readCatalog(home, identityFor(server)).tools.length, 2)
})

test('the server argument loads a whole server and only connects once', async (t) => {
  const home = tempHome(t)
  const server = { serverName: 'arxiv', config: {} }
  seedCatalog(home, server, ['search_papers', 'download_paper'])
  const { tools, connector } = mount(t, {
    dshHome: home,
    servers: [server],
    remote: {
      arxiv: [
        definition('mcp__arxiv__search_papers'),
        definition('mcp__arxiv__download_paper')
      ]
    }
  })
  const search = tools.registration('mcp_search')
  const first = await search.definition.execute({ server: 'arxiv' })
  const second = await search.definition.execute({ query: 'select:arxiv' })
  assert.equal(first.mode, 'server')
  assert.deepEqual([...first.granted].sort(), ['mcp__arxiv__download_paper', 'mcp__arxiv__search_papers'])
  for (const name of first.granted) {
    const granted = tools.registration(name)
    assert.ok(granted, `a group load must keep ${name} registered`)
    assert.equal(granted.when(), true)
  }
  assert.equal(second.mode, 'server')
  assert.deepEqual(second.granted, [])
  assert.deepEqual(connector.connects, ['arxiv'])
})

test('a select: list with several tools keeps every clone registered', async (t) => {
  const home = tempHome(t)
  const arxiv = { serverName: 'arxiv', config: {} }
  const { tools } = mount(t, {
    dshHome: home,
    servers: [arxiv],
    remote: {
      arxiv: [
        definition('mcp__arxiv__search_papers'),
        definition('mcp__arxiv__download_paper')
      ]
    }
  })
  const search = tools.registration('mcp_search')
  const result = await search.definition.execute({
    query: 'select:mcp__arxiv__search_papers,mcp__arxiv__download_paper'
  })
  assert.deepEqual(result.granted, ['mcp__arxiv__search_papers', 'mcp__arxiv__download_paper'])
  for (const name of result.granted) {
    const granted = tools.registration(name)
    assert.ok(granted, `${name} must be registered after the batch`)
    assert.equal(granted.when(), true)
  }
})

test('a keyword search that spans two servers keeps every clone registered', async (t) => {
  const home = tempHome(t)
  const arxiv = { serverName: 'arxiv', sourcePath: '/repo/.dsh/mcp.yml', config: { description: 'Search papers' } }
  seedCatalog(home, arxiv, ['search_papers'])
  const exa = definition('mcp__exa__web_search_exa', 'Search the web')
  const { tools } = mount(t, {
    dshHome: home,
    servers: [arxiv],
    remote: {
      arxiv: [
        definition('mcp__arxiv__search_papers', 'Search papers'),
        definition('mcp__arxiv__download_paper', 'Download a paper')
      ]
    },
    globals: [exa],
    globalsRows: [{ serverName: 'exa', sourcePath: 'profile:mcp-exa' }]
  })
  const result = await tools.registration('mcp_search').definition.execute({ query: 'search' })
  assert.deepEqual(
    [...result.granted].sort(),
    ['mcp__arxiv__search_papers', 'mcp__exa__web_search_exa']
  )
  for (const name of result.granted) {
    assert.ok(tools.registration(name), `${name} must stay registered across servers`)
  }
})

test('a lazy profile server is denied and cloned with when gating; execution delegates', async (t) => {
  const original = definition('mcp__exa__web_search_exa', 'Search the web')
  const other = definition('mcp__exa__get_code_context_exa', 'Code context')
  const { tools } = mount(t, {
    globals: [original, other],
    globalsRows: [{ serverName: 'exa', sourcePath: 'profile:mcp-exa' }]
  })
  assert.equal(tools.denyFilters.length, 1)
  assert.deepEqual([...tools.denyFilters[0]].sort(), ['mcp__exa__get_code_context_exa', 'mcp__exa__web_search_exa'])
  assert.deepEqual(tools.visible().filter((name) => name.startsWith('mcp__exa__')), [])
  const clone = tools.registration('mcp__exa__web_search_exa')
  assert.equal(clone, undefined)

  const search = tools.registration('mcp_search')
  const result = await search.definition.execute({ query: 'web' })
  assert.deepEqual(result.granted, ['mcp__exa__web_search_exa'])
  const granted = tools.registration('mcp__exa__web_search_exa')
  assert.equal(granted.when(), true)
  assert.equal(granted.definition.execute, original.execute)
})

test('an eager profile server is not denied and gets no clone', async (t) => {
  const original = definition('mcp__exa__web_search_exa')
  const { tools } = mount(t, {
    eagerServers: ['exa'],
    globals: [original],
    globalsRows: [{ serverName: 'exa', sourcePath: 'profile:mcp-exa' }]
  })
  assert.deepEqual(tools.denyFilters, [])
  assert.equal(tools.registration('mcp_search'), undefined)
  assert.deepEqual(tools.visible(), ['mcp__exa__web_search_exa'])
})

test('a policy-disabled profile server is denied and left out of the index', async (t) => {
  const home = tempHome(t)
  const arxiv = { serverName: 'arxiv', config: { description: 'Papers' } }
  seedCatalog(home, arxiv, ['search_papers'])
  const exa = definition('mcp__exa__web_search_exa')
  const { tools } = mount(t, {
    dshHome: home,
    disabled: ['exa'],
    servers: [arxiv],
    remote: { arxiv: [definition('mcp__arxiv__search_papers')] },
    globals: [exa],
    globalsRows: [{ serverName: 'exa', sourcePath: 'profile:mcp-exa' }]
  })

  assert.deepEqual([...tools.denyFilters[0]], ['mcp__exa__web_search_exa'])
  assert.equal(tools.visible().includes('mcp__exa__web_search_exa'), false)
  const search = tools.registration('mcp_search')
  assert.doesNotMatch(search.definition.description, /exa \(profile/u)
  const result = await search.definition.execute({ server: 'exa' })
  assert.deepEqual(result.unknown, ['exa'])
  assert.deepEqual(result.granted, [])
  assert.equal(tools.registration('mcp__exa__web_search_exa'), undefined)
})

test('a disabled profile server stays hidden even when listed eager', (t) => {
  const exa = definition('mcp__exa__web_search_exa')
  const { tools } = mount(t, {
    disabled: ['exa'],
    eagerServers: ['exa'],
    globals: [exa],
    globalsRows: [{ serverName: 'exa', sourcePath: 'profile:mcp-exa' }]
  })

  assert.deepEqual([...tools.denyFilters[0]], ['mcp__exa__web_search_exa'])
  assert.deepEqual(tools.visible(), [])
  assert.equal(tools.registration('mcp_search'), undefined)
  tools.addGlobal(definition('mcp__exa__late_tool'))
  assert.equal(tools.visible().includes('mcp__exa__late_tool'), false)
})

test('the eager list keeps one project server resident while another stays lazy', async (t) => {
  const home = tempHome(t)
  const arxiv = { serverName: 'arxiv', config: { description: 'Papers' } }
  seedCatalog(home, arxiv, ['search_papers'])
  const { tools, connector, eager } = mount(t, {
    dshHome: home,
    eagerServers: ['local'],
    servers: [
      arxiv,
      { serverName: 'local', config: { serverName: 'local', transport: 'stdio', command: 'node' } }
    ],
    remote: { arxiv: [definition('mcp__arxiv__search_papers')] }
  })
  assert.deepEqual(eager, ['local'])
  assert.deepEqual(connector.connects, [])
  assert.match(tools.registration('mcp_search').definition.description, /arxiv/)
  assert.doesNotMatch(tools.registration('mcp_search').definition.description, /\blocal\b/)
})

test('an eager project server mounts immediately when the master switch is off', (t) => {
  const { tools, connector, eager } = mount(t, {
    enabled: false,
    servers: [{ serverName: 'arxiv', config: { serverName: 'arxiv', transport: 'stdio', command: 'x' } }]
  })
  assert.deepEqual(eager, ['arxiv'])
  assert.deepEqual(connector.connects, [])
  assert.equal(tools.registration('mcp_search'), undefined)
  assert.deepEqual(tools.denyFilters, [])
})

test('a restored session reconnects its disclosed project server and grants the tool', async (t) => {
  const home = tempHome(t)
  const server = { serverName: 'arxiv', config: {} }
  const events = [{
    type: DISCLOSURE_RECORD,
    ignorable: true,
    data: {
      version: 2,
      tools: [{
        toolName: 'mcp__arxiv__search_papers',
        serverName: 'arxiv',
        serverIdentity: identityFor(server).identity
      }]
    }
  }]
  const { tools, connector, plugin } = mount(t, {
    dshHome: home,
    session: fakeSession('resumed', events),
    servers: [server],
    remote: {
      arxiv: [
        definition('mcp__arxiv__search_papers'),
        definition('mcp__arxiv__download_paper')
      ]
    }
  })
  await plugin.ready
  assert.deepEqual(connector.connects, ['arxiv'])
  const granted = tools.registration('mcp__arxiv__search_papers')
  assert.equal(granted.when(), true)
  assert.equal(tools.registration('mcp__arxiv__download_paper'), undefined)
})

test('a restored project connection failure is traced without credentials', async (t) => {
  const secret = 'FAKE_RESTORE_SECRET_123456'
  const traces = []
  const failing = {
    connected: () => undefined,
    async connect() {
      throw new Error(`connect https://user:${secret}@host.example/mcp?key=${secret} --api-key ${secret}`)
    },
    dispose() {}
  }
  const server = {
    serverName: 'remote',
    config: {
      serverName: 'remote',
      transport: 'streamable-http',
      url: `https://user:${secret}@host.example/mcp?key=${secret}`,
      headers: { Authorization: `Bearer ${secret}` }
    }
  }
  const events = [{
    type: DISCLOSURE_RECORD,
    ignorable: true,
    data: {
      version: 2,
      tools: [{
        toolName: 'mcp__remote__search',
        serverName: 'remote',
        serverIdentity: identityFor(server).identity
      }]
    }
  }]
  const { plugin } = mount(t, {
    session: fakeSession('resumed', events),
    servers: [server],
    connector: failing,
    trace: (message) => traces.push(message)
  })
  await plugin.ready
  const text = traces.join('\n')
  assert.match(text, /cannot restore remote/)
  assert.equal(text.includes(secret), false)
  assert.equal(text.includes('user:'), false)
})

test('a restored global tool is granted synchronously without a connection', async (t) => {
  const original = definition('mcp__exa__web_search_exa')
  const row = { serverName: 'exa', sourcePath: 'profile:mcp-exa' }
  const events = [{
    type: DISCLOSURE_RECORD,
    ignorable: true,
    data: {
      version: 2,
      tools: [{
        toolName: 'mcp__exa__web_search_exa',
        serverName: 'exa',
        serverIdentity: identityFor(row, 'global').identity
      }]
    }
  }]
  const { tools, connector, plugin } = mount(t, {
    session: fakeSession('resumed-global', events),
    globals: [original],
    globalsRows: [row]
  })
  await plugin.ready
  assert.deepEqual(connector.connects, [])
  const granted = tools.registration('mcp__exa__web_search_exa')
  assert.equal(granted.when(), true)
  assert.equal(granted.definition.execute, original.execute)
})

test('a later profile registration is denied after the mount installed the filter', (t) => {
  const { tools } = mount(t, {
    globals: [],
    globalsRows: [{ serverName: 'exa', sourcePath: 'profile:mcp-exa' }]
  })
  const late = definition('mcp__exa__late_tool')
  tools.addGlobal(late)
  assert.equal(tools.visible().includes('mcp__exa__late_tool'), false)
  assert.equal(tools.denyFilters.some((filter) => filter.has('mcp__exa__late_tool')), true)
})


test('the progressive mount reports eager fibers and retracts them on disposal', (t) => {
  const reported = []
  const gone = []
  const shadows = []
  const { tools, ctx } = mount(t, {
    globals: [definition('mcp__exa__web_search_exa')],
    globalsRows: [{ serverName: 'exa', sourcePath: 'profile:mcp-exa' }],
    servers: [{ serverName: 'local', config: { serverName: 'local', transport: 'stdio', command: 'x' } }],
    eagerServers: ['local'],
    reportShadowed: (sessionId, names) => shadows.push({ sessionId, names: [...names] }),
    onServerFiber: (serverName, fiber) => reported.push({ serverName, fiber }),
    onServerUnmount: (serverName, fiber) => gone.push({ serverName, fiber })
  })
  assert.deepEqual(reported.map((entry) => entry.serverName), ['local'])
  assert.ok(reported[0].fiber)
  assert.deepEqual(shadows[0], { sessionId: 'session-1', names: ['exa'] })
  assert.deepEqual(tools.denyFilters[0] && [...tools.denyFilters[0]], ['mcp__exa__web_search_exa'])
  ctx.dispose()
  assert.deepEqual(gone.map((entry) => entry.serverName), ['local'])
  assert.equal(gone[0].fiber, reported[0].fiber)
})

/** Seed one project tool into the Agent scope, as the eager mount would. */
function scopedDefinition(tools, definition) {
  tools.scoped.set(definition.name, { definition, when: undefined })
}

/**
 * One same-named project/profile pair, per loading mode: the project row wins
 * and the profile-only tool must never become visible.
 */
const ownershipModes = [
  { label: 'lazy', enabled: true, eagerServers: [] },
  { label: 'project eager via the eager list', enabled: true, eagerServers: ['foo'] },
  { label: 'master switch off', enabled: false, eagerServers: [] }
]

for (const mode of ownershipModes) {
  test(`the same-named project tool wins and the profile-only tool stays hidden (${mode.label})`, (t) => {
    const eagerSeen = []
    const alpha = definition('mcp__foo__alpha')
    const beta = definition('mcp__foo__beta')
    const remoteAlpha = definition('mcp__foo__alpha')
    const { tools, connector } = mount(t, {
      enabled: mode.enabled,
      eagerServers: mode.eagerServers,
      globals: [alpha, beta],
      globalsRows: [{ serverName: 'foo', sourcePath: 'profile:foo' }],
      servers: [{ serverName: 'foo', config: { serverName: 'foo', transport: 'stdio', command: 'x' } }],
      remote: { foo: [remoteAlpha] },
      mountEager: mode.enabled === false || mode.eagerServers.length > 0
        ? (server) => {
          if (server.serverName === 'foo') eagerSeen.push('foo')
          return { dispose() {} }
        }
        : undefined
    })

    const eager = mode.enabled === false || mode.eagerServers.length > 0
    if (eager) {
      assert.deepEqual(eagerSeen, ['foo'])
      scopedDefinition(tools, remoteAlpha)
      assert.deepEqual(tools.visible(), ['mcp__foo__alpha'])
    } else {
      assert.deepEqual(tools.visible().filter((name) => name !== 'mcp_search'), [], 'both profile tools start hidden')
      assert.ok(tools.registration('mcp_search'))
      const granted = tools.registration('mcp_search').definition.execute({ server: 'foo' })
      return granted.then((result) => {
        assert.deepEqual(result.granted, ['mcp__foo__alpha'])
        assert.deepEqual(tools.visible().filter((name) => name !== 'mcp_search'), ['mcp__foo__alpha'])
        assert.equal(tools.visible().includes('mcp__foo__beta'), false)
        assert.deepEqual(connector.connects, ['foo'])
      })
    }
    assert.equal(tools.visible().includes('mcp__foo__beta'), false)
    assert.equal(tools.registration('mcp__foo__beta'), undefined)
  })
}

test('overlapping profile namespaces keep both health check tools and deny only the named server', (t) => {
  const fooTool = definition('mcp__foo__alpha')
  const barTool = definition('mcp__foo__bar__beta')
  const { tools } = mount(t, {
    eagerServers: ['foo__bar'],
    globals: [fooTool, barTool],
    globalsRows: [
      { serverName: 'foo', sourcePath: 'profile:foo' },
      { serverName: 'foo__bar', sourcePath: 'profile:foo__bar' }
    ]
  })
  assert.deepEqual(tools.visible().filter((name) => name !== 'mcp_search'), ['mcp__foo__bar__beta'])
  assert.deepEqual([...tools.denyFilters[0]], ['mcp__foo__alpha'])
  assert.equal(tools.denyFilters.some((filter) => filter.has('mcp__foo__bar__beta')), false)
})

test('a project foo does not deny or hide the lazy project foo__bar tools', async (t) => {
  const home = tempHome(t)
  const bar = { serverName: 'foo__bar', config: { serverName: 'foo__bar', description: 'bar server' } }
  seedCatalog(home, bar, ['beta'])
  const { tools, connector } = mount(t, {
    dshHome: home,
    servers: [
      { serverName: 'foo', config: { serverName: 'foo', description: 'foo server' } },
      bar
    ],
    remote: {
      foo: [definition('mcp__foo__alpha')],
      foo__bar: [definition('mcp__foo__bar__beta')]
    }
  })
  const search = tools.registration('mcp_search')
  const result = await search.definition.execute({ server: 'foo__bar' })
  assert.deepEqual(result.granted, ['mcp__foo__bar__beta'])
  assert.deepEqual(connector.connects, ['foo__bar'])
  assert.deepEqual(tools.visible().filter((name) => name !== 'mcp_search'), ['mcp__foo__bar__beta'])
  assert.equal(tools.denyFilters.some((filter) => filter.has('mcp__foo__bar__beta')), false)
})

test('a bad eager server is isolated from the healthy one and reports a redacted diagnostic', async (t) => {
  const secret = 'FAKE_EAGER_DIAGNOSTIC_SECRET_123'
  const diagnostics = []
  const { tools } = mount(t, {
    eagerServers: ['bad', 'good'],
    servers: [
      { serverName: 'bad', config: { serverName: 'bad', transport: 'stdio', command: 'bad-server' } },
      {
        serverName: 'good',
        config: {
          serverName: 'good',
          transport: 'stdio',
          command: 'good-server',
          args: ['--api-key', secret],
          env: { GOOD_TOKEN: secret }
        }
      }
    ],
    onDiagnostic: (record) => diagnostics.push(record),
    mountEager: (server) => {
      if (server.serverName === 'bad') throw new Error(`cannot start --api-key ${secret}`)
      return { dispose() {} }
    }
  })
  assert.deepEqual(tools.registration('mcp_search'), undefined)
  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0].serverName, 'bad')
  assert.equal(diagnostics[0].stage, 'mount')
  assert.equal(diagnostics[0].message.includes(secret), false)
})

test('overlapping lazy profile namespaces load independently without cross-denial', async (t) => {
  const alpha = definition('mcp__foo__alpha')
  const beta = definition('mcp__foo__bar__beta')
  const { tools } = mount(t, {
    globals: [alpha, beta],
    globalsRows: [
      { serverName: 'foo', sourcePath: 'profile:foo' },
      { serverName: 'foo__bar', sourcePath: 'profile:foo__bar' }
    ]
  })
  assert.deepEqual([...tools.denyFilters[0]].sort(), ['mcp__foo__alpha', 'mcp__foo__bar__beta'])
  const search = tools.registration('mcp_search')
  const first = await search.definition.execute({ server: 'foo' })
  assert.deepEqual(first.granted, ['mcp__foo__alpha'])
  assert.deepEqual(tools.visible().sort(), ['mcp__foo__alpha', 'mcp_search'])
  const second = await search.definition.execute({ server: 'foo__bar' })
  assert.deepEqual(second.granted, ['mcp__foo__bar__beta'])
  assert.deepEqual(tools.visible().sort(), ['mcp__foo__alpha', 'mcp__foo__bar__beta', 'mcp_search'])
})

test('a connect that rejects after the Agent exits does not backfill diagnostics', async (t) => {
  const diagnostics = createMcpDiagnostics()
  const generation = diagnostics.begin('session-1', '/repo')
  const reported = []
  let rejectConnect
  const connector = {
    connected: () => undefined,
    connect: () => new Promise((_resolve, reject) => { rejectConnect = reject }),
    dispose() {
      rejectConnect?.(new Error('connector disposed'))
    }
  }
  const { tools, ctx } = mount(t, {
    connector,
    servers: [{ serverName: 'local', config: { serverName: 'local' } }],
    onDiagnostic: (record) => {
      reported.push(record)
      diagnostics.report({ ...record, sessionId: 'session-1', cwd: '/repo', generation })
    }
  })
  const search = tools.registration('mcp_search')
  const pending = search.definition.execute({ server: 'local' })
  ctx.dispose()
  await pending
  diagnostics.clear('session-1', generation)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(reported, [], 'the disposed mount must not report the aborted connect')
  assert.deepEqual(diagnostics.listForSession('session-1'), [])
  assert.equal(diagnostics.report({
    sessionId: 'session-1',
    generation,
    stage: 'connect',
    message: 'late rejection'
  }), false)
  assert.deepEqual(diagnostics.listForSession('session-1'), [])
})

test('a connect that succeeds after disposal writes no catalog and grants nothing', async (t) => {
  const home = tempHome(t)
  const server = { serverName: 'local', config: { serverName: 'local' } }
  let resolveConnect
  const connector = {
    connected: () => undefined,
    connect: () => new Promise((resolve) => { resolveConnect = resolve }),
    dispose() {}
  }
  const { tools, ctx, plugin } = mount(t, {
    dshHome: home,
    connector,
    servers: [server]
  })
  const search = tools.registration('mcp_search')
  const pending = search.definition.execute({ server: 'local' })
  ctx.dispose()
  resolveConnect({ scopeKey: Symbol('late'), dispose() {} })
  await pending
  await plugin.ready
  assert.equal(readCatalog(home, identityFor(server)), undefined)
  assert.equal(tools.registration('mcp__local__anything'), undefined)
})


/** One v2 disclosure event for a project tool. */
function attestedEvent(server, toolName) {
  return {
    type: DISCLOSURE_RECORD,
    ignorable: true,
    data: {
      version: 2,
      tools: [{ toolName, serverName: server.serverName, serverIdentity: identityFor(server).identity }]
    }
  }
}

test('a replaced same-named project server is never connected or restored from an old disclosure', async (t) => {
  const home = tempHome(t)
  const oldServer = {
    serverName: 'arxiv',
    sourcePath: '/repo-a/.dsh/mcp.yml',
    config: { serverName: 'arxiv', command: 'old-server' }
  }
  const newServer = {
    serverName: 'arxiv',
    sourcePath: '/repo-b/.dsh/mcp.yml',
    config: { serverName: 'arxiv', command: 'new-server' }
  }
  const { tools, connector, disclosure, plugin } = mount(t, {
    dshHome: home,
    session: fakeSession('replaced', [attestedEvent(oldServer, 'mcp__arxiv__search_papers')]),
    servers: [newServer],
    remote: { arxiv: [definition('mcp__arxiv__search_papers')] }
  })
  await plugin.ready
  assert.deepEqual(connector.connects, [])
  assert.equal(tools.registration('mcp__arxiv__search_papers'), undefined)
  assert.deepEqual(disclosure.list('replaced'), [], 'the stale identity record is removed')
})

test('a v1 disclosure is readable but never reconnects or grants', async (t) => {
  const home = tempHome(t)
  const traces = []
  const server = { serverName: 'arxiv', config: {} }
  const { tools, connector, disclosure, plugin } = mount(t, {
    dshHome: home,
    session: fakeSession('legacy', [{
      type: DISCLOSURE_RECORD,
      ignorable: true,
      data: { version: 1, tools: ['mcp__arxiv__search_papers'] }
    }]),
    servers: [server],
    remote: { arxiv: [definition('mcp__arxiv__search_papers')] },
    trace: (message) => traces.push(message)
  })
  await plugin.ready
  assert.deepEqual(connector.connects, [])
  assert.equal(tools.registration('mcp__arxiv__search_papers'), undefined)
  assert.deepEqual(disclosure.list('legacy'), [])
  assert.match(traces.join('\n'), /legacy disclosed MCP tool/)
})

test('a session that switches directories revokes the old source grant and does not auto-connect the new one', async (t) => {
  const home = tempHome(t)
  const disclosure = createDisclosureStore()
  const oldServer = {
    serverName: 'arxiv',
    sourcePath: '/repo-a/.dsh/mcp.yml',
    config: { serverName: 'arxiv', command: 'old-server' }
  }
  const newServer = {
    serverName: 'arxiv',
    sourcePath: '/repo-b/.dsh/mcp.yml',
    config: { serverName: 'arxiv', command: 'new-server' }
  }
  const first = mount(t, {
    dshHome: home,
    disclosure,
    session: fakeSession('moving'),
    servers: [oldServer],
    remote: { arxiv: [definition('mcp__arxiv__search_papers')] }
  })
  const firstSearch = first.tools.registration('mcp_search').definition.execute({ server: 'arxiv' })
  const clicked = await firstSearch
  assert.deepEqual(clicked.granted, ['mcp__arxiv__search_papers'])
  assert.equal(disclosure.list('moving').length, 1)
  first.ctx.dispose()
  assert.equal(first.tools.registration('mcp__arxiv__search_papers'), undefined, 'disposing the old mount revokes its clone')

  const second = mount(t, {
    dshHome: home,
    disclosure,
    session: fakeSession('moving'),
    servers: [newServer],
    remote: { arxiv: [definition('mcp__arxiv__search_papers')] }
  })
  await second.plugin.ready
  assert.deepEqual(second.connector.connects, [])
  assert.equal(second.tools.registration('mcp__arxiv__search_papers'), undefined)
  assert.deepEqual(disclosure.list('moving'), [])
})

test('a semantically identical re-mount restores the disclosed project tool', async (t) => {
  const home = tempHome(t)
  const disclosure = createDisclosureStore()
  const server = {
    serverName: 'arxiv',
    sourcePath: '/repo/.dsh/mcp.yml',
    config: { serverName: 'arxiv', command: 'same-server', args: ['server.js'] }
  }
  const first = mount(t, {
    dshHome: home,
    disclosure,
    session: fakeSession('same'),
    servers: [server],
    remote: { arxiv: [definition('mcp__arxiv__search_papers')] }
  })
  await first.tools.registration('mcp_search').definition.execute({ server: 'arxiv' })
  first.ctx.dispose()

  const second = mount(t, {
    dshHome: home,
    disclosure,
    session: fakeSession('same'),
    servers: [{ ...server, config: { args: ['server.js'], command: 'same-server', serverName: 'arxiv', description: 'renamed presentation only' } }],
    remote: { arxiv: [definition('mcp__arxiv__search_papers')] }
  })
  await second.plugin.ready
  assert.deepEqual(second.connector.connects, ['arxiv'])
  assert.equal(second.tools.registration('mcp__arxiv__search_papers').when(), true)
})

test('a corrupt cache is treated as absent and the server still connects on demand', async (t) => {
  const home = tempHome(t)
  const server = { serverName: 'arxiv', config: { description: 'Search arXiv papers' } }
  mkdirSync(join(home, 'cache', 'dsh-pms', 'catalog'), { recursive: true })
  writeFileSync(catalogPath(home, identityFor(server)), '{"broken":', 'utf8')
  const { tools, connector } = mount(t, {
    dshHome: home,
    servers: [server],
    remote: { arxiv: [definition('mcp__arxiv__search_papers', 'Search papers')] }
  })
  assert.equal(readCatalog(home, identityFor(server)), undefined)
  assert.match(tools.registration('mcp_search').definition.description, /tools unknown/)
  const result = await tools.registration('mcp_search').definition.execute({ query: 'papers' })
  assert.deepEqual(connector.connects, ['arxiv'])
  assert.deepEqual(result.granted, ['mcp__arxiv__search_papers'])
})

test('the old serverName-only cache is not trusted and never supplies tools', async (t) => {
  const home = tempHome(t)
  const server = { serverName: 'arxiv', config: { description: 'Search arXiv papers' } }
  mkdirSync(join(home, 'cache', 'dsh-pms', 'catalog'), { recursive: true })
  writeFileSync(legacyCatalogPath(home, 'arxiv'), JSON.stringify({
    version: 2,
    serverName: 'arxiv',
    ok: true,
    tools: [{ name: 'legacy_tool', description: '', paramKeys: [] }],
    toolNames: ['legacy_tool']
  }), 'utf8')
  const { tools } = mount(t, {
    dshHome: home,
    servers: [server],
    remote: { arxiv: [definition('mcp__arxiv__search_papers')] }
  })
  assert.equal(readCatalog(home, identityFor(server)), undefined)
  assert.doesNotMatch(tools.registration('mcp_search').definition.description, /legacy_tool/)
})

test('a stale cache still searches and is refreshed by the on-demand connection', async (t) => {
  const home = tempHome(t)
  const server = { serverName: 'arxiv', config: { description: 'Search arXiv papers' } }
  const record = recordFromProbe(identityFor(server), { kind: 'stdio' }, {
    ok: true,
    toolNames: ['search_papers', 'download_paper']
  })
  record.fetchedAt = '2020-01-01T00:00:00.000Z'
  writeCatalog(home, record)
  const before = readCatalog(home, identityFor(server))
  assert.equal(before.stale, true)
  const { tools, connector } = mount(t, {
    dshHome: home,
    servers: [server],
    remote: {
      arxiv: [
        definition('mcp__arxiv__search_papers', 'Search papers'),
        definition('mcp__arxiv__download_paper', 'Download a paper')
      ]
    }
  })
  assert.match(tools.registration('mcp_search').definition.description, /search_papers/)
  const result = await tools.registration('mcp_search').definition.execute({ query: 'search' })
  assert.deepEqual(connector.connects, ['arxiv'])
  assert.deepEqual(result.granted, ['mcp__arxiv__search_papers'])
  const after = readCatalog(home, identityFor(server))
  assert.equal(after.stale, false)
  assert.notEqual(after.fetchedAt, before.fetchedAt)
})

test('a failed probe keeps the last successful directory visible and is cleared by a connection', async (t) => {
  const home = tempHome(t)
  const server = { serverName: 'arxiv', config: { description: 'Search arXiv papers' } }
  const identity = identityFor(server)
  writeCatalog(home, recordFromProbe(identity, { kind: 'stdio' }, {
    ok: true,
    toolNames: ['search_papers']
  }))
  const success = readCatalog(home, identity)
  writeCatalog(home, recordFromProbe(identity, { kind: 'stdio' }, {
    ok: false,
    stage: 'connect',
    message: 'temporary outage'
  }, success))
  const failed = readCatalog(home, identity)
  assert.deepEqual(failed.toolNames, ['search_papers'])
  assert.equal(failed.probeStatus, 'failed')

  const { tools } = mount(t, {
    dshHome: home,
    servers: [server],
    remote: { arxiv: [definition('mcp__arxiv__search_papers', 'Search papers')] }
  })
  const inventory = await tools.registration('mcp_search').definition.execute({ query: '*' })
  const row = inventory.servers.find((entry) => entry.server === 'arxiv')
  assert.match(row.error, /temporary outage/)
  assert.deepEqual(row.knownTools, ['search_papers'])

  await tools.registration('mcp_search').definition.execute({ server: 'arxiv' })
  const recovered = readCatalog(home, identity)
  assert.equal(recovered.probeStatus, 'ok')
  assert.equal(recovered.lastProbeError, null)
})

test('catalog files and disclosure payloads never contain connection credentials', async (t) => {
  const home = tempHome(t)
  const secret = 'FAKE_PROGRESSIVE_SECRET_456789'
  const server = {
    serverName: 'remote',
    sourcePath: '/repo/.dsh/mcp.yml',
    config: {
      serverName: 'remote',
      transport: 'streamable-http',
      url: `https://user:${secret}@host.example/mcp?key=${secret}`,
      headers: { Authorization: `Bearer ${secret}` },
      env: { TOKEN: secret }
    }
  }
  const { tools, disclosure } = mount(t, {
    dshHome: home,
    session: fakeSession('secrets'),
    servers: [server],
    remote: { remote: [definition('mcp__remote__search', 'Search')] }
  })
  await tools.registration('mcp_search').definition.execute({ server: 'remote' })
  const cache = readFileSync(catalogPath(home, identityFor(server)), 'utf8')
  assert.equal(cache.includes(secret), false)
  assert.equal(cache.includes('host.example'), false)
  const payload = JSON.stringify(disclosurePayload(disclosure.entries('secrets')))
  assert.equal(payload.includes(secret), false)
  assert.equal(payload.includes('host.example'), false)
  assert.match(payload, /mcp__remote__search/)
})

test('a replaced profile row with the same entry id does not restore the old tool', async (t) => {
  const oldRow = {
    serverName: 'exa',
    sourcePath: 'profile:mcp-exa',
    config: { serverName: 'exa', command: 'old-profile-server' }
  }
  const newRow = {
    serverName: 'exa',
    sourcePath: 'profile:mcp-exa',
    config: { serverName: 'exa', command: 'new-profile-server' }
  }
  const original = definition('mcp__exa__web_search_exa')
  const events = [{
    type: DISCLOSURE_RECORD,
    ignorable: true,
    data: {
      version: 2,
      tools: [{
        toolName: 'mcp__exa__web_search_exa',
        serverName: 'exa',
        serverIdentity: identityFor(oldRow, 'global').identity
      }]
    }
  }]
  const { tools, disclosure, plugin } = mount(t, {
    session: fakeSession('profile-replaced', events),
    globals: [original],
    globalsRows: [newRow]
  })
  await plugin.ready
  assert.equal(tools.registration('mcp__exa__web_search_exa'), undefined)
  assert.deepEqual(disclosure.list('profile-replaced'), [])
})

test('a profile row with the same config hash restores after a semantic re-mount', async (t) => {
  const row = {
    serverName: 'exa',
    sourcePath: 'profile:mcp-exa',
    config: { serverName: 'exa', command: 'profile-server', args: ['one'] }
  }
  const original = definition('mcp__exa__web_search_exa')
  const events = [{
    type: DISCLOSURE_RECORD,
    ignorable: true,
    data: {
      version: 2,
      tools: [{
        toolName: 'mcp__exa__web_search_exa',
        serverName: 'exa',
        serverIdentity: identityFor(row, 'global').identity
      }]
    }
  }]
  const { tools, plugin } = mount(t, {
    session: fakeSession('profile-same', events),
    globals: [original],
    globalsRows: [{ ...row, config: { args: ['one'], command: 'profile-server', serverName: 'exa', description: 'presentation only' } }]
  })
  await plugin.ready
  const granted = tools.registration('mcp__exa__web_search_exa')
  assert.equal(granted.when(), true)
  assert.equal(granted.definition.execute, original.execute)
})

test('a disclosure whose recorded server name disagrees with the owner is not restored', async (t) => {
  const home = tempHome(t)
  const server = { serverName: 'arxiv', config: {} }
  const events = [{
    type: DISCLOSURE_RECORD,
    ignorable: true,
    data: {
      version: 2,
      tools: [{
        toolName: 'mcp__arxiv__search_papers',
        serverName: 'other',
        serverIdentity: identityFor(server).identity
      }]
    }
  }]
  const { tools, connector, disclosure, plugin } = mount(t, {
    dshHome: home,
    session: fakeSession('wrong-server', events),
    servers: [server],
    remote: { arxiv: [definition('mcp__arxiv__search_papers')] }
  })
  await plugin.ready
  assert.deepEqual(connector.connects, [])
  assert.equal(tools.registration('mcp__arxiv__search_papers'), undefined)
  assert.equal(
    disclosure.identityOf('wrong-server', 'mcp__arxiv__search_papers'),
    identityFor(server).identity,
    'the record stays readable but is never granted for a different server name'
  )
})

test('a cold full name resolves to the shorter overlapping namespace when it owns the tool', async (t) => {
  const home = tempHome(t)
  const { tools, connector } = mount(t, {
    dshHome: home,
    servers: [
      { serverName: 'foo', config: { serverName: 'foo', description: 'foo' } },
      { serverName: 'foo__bar', config: { serverName: 'foo__bar', description: 'nested' } }
    ],
    remote: {
      foo: [definition('mcp__foo__bar__beta', 'nested raw name')],
      foo__bar: [definition('mcp__foo__bar__other', 'different tool')]
    }
  })
  const result = await tools.registration('mcp_search').definition.execute({ query: 'mcp__foo__bar__beta' })
  assert.deepEqual(connector.connects, ['foo__bar', 'foo'])
  assert.deepEqual(result.granted, ['mcp__foo__bar__beta'])
  assert.equal(tools.registration('mcp__foo__bar__beta').when(), true)
})

test('two workspaces with the same server name keep separate catalogs and never borrow tools', async (t) => {
  const home = tempHome(t)
  const firstServer = {
    serverName: 'remote',
    sourcePath: '/repo-a/.dsh/mcp.yml',
    config: { serverName: 'remote', command: 'a-server' }
  }
  const secondServer = {
    serverName: 'remote',
    sourcePath: '/repo-b/.dsh/mcp.yml',
    config: { serverName: 'remote', command: 'b-server' }
  }
  const first = mount(t, {
    dshHome: home,
    servers: [firstServer],
    remote: { remote: [definition('mcp__remote__a_tool')] }
  })
  await first.tools.registration('mcp_search').definition.execute({ server: 'remote' })
  assert.deepEqual(readCatalog(home, identityFor(firstServer)).toolNames, ['a_tool'])
  assert.equal(readCatalog(home, identityFor(secondServer)), undefined)

  const second = mount(t, {
    dshHome: home,
    servers: [secondServer],
    remote: { remote: [definition('mcp__remote__b_tool')] }
  })
  assert.doesNotMatch(second.tools.registration('mcp_search').definition.description, /a_tool/)
  await second.tools.registration('mcp_search').definition.execute({ server: 'remote' })
  assert.deepEqual(readCatalog(home, identityFor(firstServer)).toolNames, ['a_tool'])
  assert.deepEqual(readCatalog(home, identityFor(secondServer)).toolNames, ['b_tool'])
})

test('a profile loader expression that resolves to a new environment value does not restore the old disclosure', async (t) => {
  const name = 'PMS_PROGRESSIVE_PROFILE_ENV'
  const previous = process.env[name]
  t.after(() => {
    if (previous === undefined) delete process.env[name]
    else process.env[name] = previous
  })
  const row = {
    serverName: 'exa',
    sourcePath: 'profile:mcp-exa',
    config: {
      serverName: 'exa',
      url: { __jsExpr: `process.env.${name}` }
    }
  }
  process.env[name] = 'https://old.example/mcp'
  const oldIdentity = identityFor(row, 'global')
  assert.equal(JSON.stringify(oldIdentity).includes('old.example'), false)
  const events = [{
    type: DISCLOSURE_RECORD,
    ignorable: true,
    data: {
      version: 2,
      tools: [{
        toolName: 'mcp__exa__web_search_exa',
        serverName: 'exa',
        serverIdentity: oldIdentity.identity
      }]
    }
  }]
  process.env[name] = 'https://new.example/mcp'
  const { tools, disclosure, plugin } = mount(t, {
    session: fakeSession('profile-env-changed', events),
    globals: [definition('mcp__exa__web_search_exa')],
    globalsRows: [row]
  })
  await plugin.ready
  assert.equal(tools.registration('mcp__exa__web_search_exa'), undefined)
  assert.deepEqual(disclosure.list('profile-env-changed'), [])
})
