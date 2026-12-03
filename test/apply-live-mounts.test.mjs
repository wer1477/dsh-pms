import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../index.js'
import { PmsPanelGateway } from '../lib/panel.js'

/** One tick for promise continuations. */
const tick = () => new Promise((resolve) => setImmediate(resolve))

/** A temporary workspace with a Git marker and an isolated harness home. */
function workspace(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-pms-live-mounts-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const cwd = join(root, 'repo')
  const home = join(root, 'dsh-home')
  mkdirSync(join(cwd, '.git'), { recursive: true })
  mkdirSync(join(cwd, '.dsh'), { recursive: true })
  mkdirSync(home, { recursive: true })
  return { root, cwd, home }
}

/** One MCP-shaped definition. */
function definition(name, description = 'does something') {
  return { name, description, execute: async () => ({ content: [] }) }
}

/** A minimal tool registry with global, scoped and hidden views. */
function createTools(globals = []) {
  const global = new Map(globals.map((entry) => [entry.name, entry]))
  const registered = new Map()
  const hidden = new Map()
  const denyFilters = []
  const listeners = new Set()
  const notify = () => {
    for (const listener of [...listeners]) listener()
  }
  return {
    global,
    registered,
    hidden,
    denyFilters,
    definitions(scopeKey) {
      if (scopeKey !== undefined && hidden.has(scopeKey)) return [...hidden.get(scopeKey).values()]
      return [...global.values()]
    },
    register(entry) {
      if (registered.has(entry.name)) throw new Error(`duplicate ${entry.name}`)
      registered.set(entry.name, entry)
      notify()
      return () => {
        registered.delete(entry.name)
        notify()
      }
    },
    restrict(filter) {
      const set = new Set(filter.deny ?? [])
      denyFilters.push(set)
      notify()
      return () => {
        const index = denyFilters.indexOf(set)
        if (index >= 0) denyFilters.splice(index, 1)
        notify()
      }
    },
    on(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    /** Global names minus every deny, plus this Agent's scoped registrations. */
    visible() {
      const denied = new Set()
      for (const filter of denyFilters) for (const name of filter) denied.add(name)
      const names = [...global.keys()].filter((name) => !denied.has(name))
      for (const name of registered.keys()) if (!names.includes(name)) names.push(name)
      return names.sort()
    }
  }
}

/**
 * An activation harness with a real-enough Buddy context.
 *
 * `agent.ctx` is the same object as the host context, so every plugin the host
 * entry mounts into the Agent can be inspected by `pluginCalls`, and the
 * generated fibers can be disposed individually by tests.
 */
async function activate(t, options = {}) {
  const tree = options.tree ?? workspace(t)
  const previousDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = tree.home
  t.after(() => {
    if (previousDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousDshHome
  })

  const tools = createTools(options.globals ?? [])
  const handlers = new Map()
  const cleanups = []
  const pluginCalls = []
  const fibers = []
  const agents = []
  let panelConfig
  let failMcpMount = false
  let failMcpDispose
  let pauseMcpDispose

  const services = {
    workingDirectory: { get: (session) => session?.header?.cwd },
    tools,
    skills: nextSkillsService(options.skills),
    systemPrompt: { section: () => () => {} },
    agents: { list: () => [...agents] }
  }

  /** Create a child context that owns its own effects. */
  const createChildContext = (parent) => {
    const cleanupsList = []
    const nested = []
    const child = {
      logger: parent.logger,
      loader: parent.loader,
      tools,
      skills: services.skills,
      systemPrompt: services.systemPrompt,
      get(name) {
        return services[name]
      },
      on(event, listener) {
        const off = parent.on(event, listener)
        cleanupsList.push(off)
        return off
      },
      effect(factory) {
        const result = factory()
        const owned = []
        const push = (value) => {
          if (value === undefined || value === null) return
          owned.push(value)
        }
        if (typeof result === 'function') push(result)
        else if (result && typeof result.then === 'function') {
          push(async () => {
            const disposer = await result
            await disposer?.()
          })
        } else if (result && typeof result[Symbol.iterator] === 'function') {
          for (const disposer of result) push(disposer)
        }
        const dispose = async () => {
          while (owned.length > 0) {
            const cleanup = owned.pop()
            try {
              await cleanup()
            } catch {
              /* a throwing cleanup must not stop the remaining ones */
            }
          }
        }
        cleanupsList.push(dispose)
        return dispose
      },
      plugin(plugin, config) {
        const fiber = parent.plugin(plugin, config, child)
        nested.push(fiber)
        return fiber
      }
    }
    child.dispose = async () => {
      while (nested.length > 0) {
        const fiber = nested.pop()
        try {
          await fiber.dispose()
        } catch {
          /* isolated per-child */
        }
      }
      while (cleanupsList.length > 0) {
        const cleanup = cleanupsList.pop()
        try {
          await cleanup()
        } catch {
          /* isolated per-cleanup */
        }
      }
    }
    return child
  }

  const host = {
    logger: { info() {}, warn() {} },
    loader: {
      entries: () => options.profileEntries ?? []
    },
    get(name) {
      return services[name]
    },
    on(event, listener) {
      handlers.set(event, listener)
      return () => handlers.delete(event)
    },
    effect(factory) {
      const result = factory()
      if (typeof result === 'function') cleanups.push(result)
      return result
    },
    plugin(plugin, config, parent = host) {
      if (plugin === PmsPanelGateway) {
        panelConfig = config
        return { dispose: async () => {} }
      }
      const label = plugin?.name ?? plugin?.plugin?.name ?? 'anonymous'
      pluginCalls.push({ name: label })
      if (label === 'mcp-client') {
        const serverName = config?.serverName
        const definitions = options.remote?.[serverName]
          ?? [definition(`mcp__${serverName}__tool`)]
        const registered = definitions.map((entry) => tools.register(entry))
        const fiber = {
          label,
          disposed: 0,
          async dispose() {
            this.disposed += 1
            while (registered.length > 0) registered.pop()()
          }
        }
        fibers.push(fiber)
        if (typeof options.mcpStart === 'function') {
          const outcome = options.mcpStart(serverName, fiber)
          if (outcome !== undefined) return outcome
        }
        return fiber
      }
      if (failMcpMount && label === 'pms/mcp') throw new Error('forced mcp mount failure')
      const child = createChildContext(parent)
      const result = typeof plugin === 'function'
        ? plugin(child, config)
        : typeof plugin?.apply === 'function'
          ? plugin.apply(child, config)
          : undefined
      const fiber = {
        label,
        disposed: 0,
        async dispose() {
          this.disposed += 1
          if (label === 'pms/mcp' && pauseMcpDispose !== undefined) await pauseMcpDispose
          if (label === 'pms/mcp' && failMcpDispose === 'sync') throw new Error('forced sync dispose failure')
          if (label === 'pms/mcp' && failMcpDispose === 'async') throw new Error('forced async dispose failure')
          if (result && typeof result.then === 'function') await result.catch(() => {})
          await child.dispose()
        }
      }
      fibers.push(fiber)
      return fiber
    }
  }
  host.plugin = host.plugin.bind(host)

  await apply(host, {
    watch: false,
    instructions: { enabled: options.instructions === true, maxBytes: 4096 },
    ...options.pluginConfig
  })

  const agent = {
    session: {
      id: options.sessionId ?? 'session-1',
      header: {
        cwd: tree.cwd,
        ...(options.delegationDepth === undefined ? {} : { delegationDepth: options.delegationDepth })
      },
      snapshotEvents: () => []
    },
    ctx: host
  }
  agents.push(agent)
  handlers.get('agent/created')({ agent })

  const panel = () => {
    const gateway = Object.create(PmsPanelGateway.prototype)
    gateway.settings = panelConfig.settings
    gateway.env = process.env
    gateway.dshHome = tree.home
    gateway.ctx = host
    gateway.parseDocument = panelConfig.parseDocument
    gateway.onConfigChanged = panelConfig.onConfigChanged
    gateway.pluginConfig = panelConfig.pluginConfig
    gateway.logger = panelConfig.logger
    gateway.getApplyState = panelConfig.getApplyState
    gateway.getConnectionStatus = panelConfig.getConnectionStatus
    gateway.getMcpDiagnostics = panelConfig.getMcpDiagnostics
    gateway.isShadowed = panelConfig.isShadowed
    return gateway
  }

  return {
    tree,
    host,
    agent,
    tools,
    pluginCalls,
    fibers,
    panel,
    panelConfig: () => panelConfig,
    handlers,
    lifecycle: () => cleanups.at(-1),
    countPlugins: (name) => pluginCalls.filter((call) => call.name === name).length,
    setFailMcpMount(value) {
      failMcpMount = value
    },
    setFailMcpDispose(value) {
      failMcpDispose = value
    },
    setPauseMcpDispose(promise) {
      pauseMcpDispose = promise
    },
    disposeAgent() {
      handlers.get('agent/disposed')({ agent })
    }
  }
}

/** A skills service whose provider registration succeeds without scanning. */
function nextSkillsService() {
  return {
    list: async () => [],
    registerProvider: () => () => {}
  }
}

/** One profile MCP loader entry. */
function exaProfileEntry() {
  return {
    id: 'mcp-exa',
    options: {
      name: '@deepseek-ai/dsh-mcp-client',
      config: { serverName: 'exa' }
    }
  }
}

test('one live Agent switches a profile server lazy ↔ eager without rebuilding other adapters', async (t) => {
  const runtime = await activate(t, {
    globals: [definition('mcp__exa__web_search_exa')],
    profileEntries: [exaProfileEntry()],
    pluginConfig: { mcpLazyLoading: { enabled: true, eagerServers: [] } }
  })
  assert.deepEqual(runtime.tools.visible(), ['mcp_search'])
  const panel = runtime.panel()

  const initial = await panel.statusAt(runtime.tree.cwd)
  const initialRow = initial.mcp.find((row) => row.server === 'exa')
  assert.equal(initialRow.loadingMode, 'lazy')
  assert.equal(initialRow.shadowed, true)
  assert.equal(runtime.countPlugins('pms/mcp'), 1)
  assert.equal(runtime.countPlugins('pms/skills'), 1)

  const eager = await panel.setServerEager('exa', true, runtime.tree.cwd)
  assert.equal(eager.ok, true)
  assert.equal(eager.saved, true)
  assert.equal(eager.apply.state, 'applied')
  assert.deepEqual(eager.apply.kinds, ['mcp'])
  assert.equal(eager.snapshot.ok, true)
  assert.equal(eager.snapshot.mcp.find((row) => row.server === 'exa').loadingMode, 'eager')
  assert.equal(eager.snapshot.mcp.find((row) => row.server === 'exa').shadowed, false)
  assert.deepEqual(runtime.tools.visible(), ['mcp__exa__web_search_exa'])
  assert.equal(runtime.countPlugins('pms/mcp'), 2)
  assert.equal(runtime.countPlugins('pms/skills'), 1, 'skills must not be rebuilt for an MCP mode change')

  const lazy = await panel.setServerEager('exa', false, runtime.tree.cwd)
  assert.equal(lazy.ok, true)
  assert.equal(lazy.apply.state, 'applied')
  assert.deepEqual(runtime.tools.visible(), ['mcp_search'])
  assert.equal(runtime.countPlugins('pms/mcp'), 3)
  assert.equal(runtime.countPlugins('pms/skills'), 1)
})

test('a fixed progressive:false row reports a locked mode and keeps the master switch authoritative', async (t) => {
  const runtime = await activate(t, {
    pluginConfig: { mcpLazyLoading: { enabled: true, eagerServers: [] } }
  })
  writeFileSync(join(runtime.tree.cwd, '.dsh', 'mcp.yml'), JSON.stringify({
    servers: [
      { serverName: 'pinned', transport: 'streamable-http', url: 'https://pinned.example/mcp', progressive: false },
      { serverName: 'normal', transport: 'streamable-http', url: 'https://normal.example/mcp' }
    ]
  }))
  const panel = runtime.panel()
  const snapshot = await panel.statusAt(runtime.tree.cwd)
  const pinned = snapshot.mcp.find((row) => row.server === 'pinned')
  const normal = snapshot.mcp.find((row) => row.server === 'normal')
  assert.equal(pinned.loadingMode, 'eager')
  assert.equal(pinned.canToggleMode, false)
  assert.equal(pinned.modeLocked, true)
  assert.match(pinned.modeReason, /progressive: false/)
  assert.equal(normal.canToggleMode, true)
  assert.equal(normal.modeLocked, false)
  assert.equal(normal.modeReason, null)
})

test('a slow disposal keeps the application in applying state until the new mount is installed', async (t) => {
  const runtime = await activate(t, {
    globals: [definition('mcp__exa__web_search_exa')],
    profileEntries: [exaProfileEntry()],
    pluginConfig: { mcpLazyLoading: { enabled: true, eagerServers: [] } }
  })
  let release
  const paused = new Promise((resolve) => { release = resolve })
  runtime.setPauseMcpDispose(paused)
  const panel = runtime.panel()
  const write = panel.setServerEager('exa', true, runtime.tree.cwd)
  await tick()

  const during = await panel.statusAt(runtime.tree.cwd)
  assert.equal(during.apply.state, 'applying')
  assert.deepEqual(during.apply.kinds, ['mcp'])
  assert.equal(runtime.countPlugins('pms/mcp'), 1, 'the replacement must not be mounted before cleanup finishes')

  release()
  const result = await write
  assert.equal(result.apply.state, 'applied')
  assert.equal(runtime.countPlugins('pms/mcp'), 2)
  runtime.setPauseMcpDispose(undefined)
})

test('a failed remount keeps reloadError and a same-value retry reapplies it', async (t) => {
  const runtime = await activate(t, {
    globals: [definition('mcp__exa__web_search_exa')],
    profileEntries: [exaProfileEntry()],
    pluginConfig: { mcpLazyLoading: { enabled: true, eagerServers: [] } }
  })
  const panel = runtime.panel()
  runtime.setFailMcpMount(true)
  const failed = await panel.setServerEager('exa', true, runtime.tree.cwd)
  assert.equal(failed.ok, true)
  assert.equal(failed.saved, true)
  assert.equal(failed.apply.state, 'failed')
  assert.match(failed.reloadError, /forced mcp mount failure/)
  assert.equal(failed.snapshot.ok, true)

  runtime.setFailMcpMount(false)
  const before = runtime.countPlugins('pms/mcp')
  const retried = await panel.setServerEager('exa', true, runtime.tree.cwd)
  assert.equal(retried.apply.state, 'applied')
  assert.equal(retried.reloadError, undefined)
  assert.equal(runtime.countPlugins('pms/mcp'), before + 1)
  assert.deepEqual(runtime.tools.visible(), ['mcp__exa__web_search_exa'])
})

test('a duplicate reload of an already applied effective version is deduped', async (t) => {
  const runtime = await activate(t, {
    globals: [definition('mcp__exa__web_search_exa')],
    profileEntries: [exaProfileEntry()],
    pluginConfig: { mcpLazyLoading: { enabled: true, eagerServers: [] } }
  })
  const panel = runtime.panel()
  await panel.setServerEager('exa', true, runtime.tree.cwd)
  const afterWrite = runtime.countPlugins('pms/mcp')
  const reload = runtime.panelConfig().onConfigChanged

  await reload()
  await reload()
  assert.equal(runtime.countPlugins('pms/mcp'), afterWrite, 'watcher-equivalent reloads must not remount twice')
  assert.equal(runtime.countPlugins('pms/skills'), 1)
})

test('agent/disposed during a paused disposal cancels the replacement mount', async (t) => {
  const runtime = await activate(t, {
    globals: [definition('mcp__exa__web_search_exa')],
    profileEntries: [exaProfileEntry()],
    pluginConfig: { mcpLazyLoading: { enabled: true, eagerServers: [] } }
  })
  let release
  const paused = new Promise((resolve) => { release = resolve })
  runtime.setPauseMcpDispose(paused)
  const panel = runtime.panel()
  const write = panel.setServerEager('exa', true, runtime.tree.cwd)
  await tick()
  runtime.disposeAgent()
  release()

  const result = await write
  assert.equal(result.saved, true)
  /* A disposal that happens while cleanup is running is a neutral skip, not a
     remount failure: the Agent is gone, so there is nothing left to mount. */
  assert.equal(result.apply.state, 'applied')
  assert.equal(result.reloadError, undefined)
  assert.equal(runtime.countPlugins('pms/mcp'), 1, 'no replacement mount may be created after disposal')
  runtime.setPauseMcpDispose(undefined)
})

test('an MCP mode change leaves instructions and skills mounted', async (t) => {
  const runtime = await activate(t, {
    instructions: true,
    globals: [definition('mcp__exa__web_search_exa')],
    profileEntries: [exaProfileEntry()],
    pluginConfig: { mcpLazyLoading: { enabled: true, eagerServers: [] } }
  })
  assert.deepEqual(
    runtime.fibers.map((fiber) => fiber.label).sort(),
    ['pms/instructions', 'pms/mcp', 'pms/skills']
  )
  const panel = runtime.panel()
  const result = await panel.setLazyLoading(false, runtime.tree.cwd)
  assert.equal(result.apply.state, 'applied')
  assert.deepEqual(result.apply.kinds, ['mcp'])
  assert.equal(runtime.countPlugins('pms/instructions'), 1)
  assert.equal(runtime.countPlugins('pms/skills'), 1)
  assert.equal(runtime.countPlugins('pms/mcp'), 2)
  assert.deepEqual(runtime.tools.visible(), ['mcp__exa__web_search_exa'])
})

test('a watcher recompute reapplies a version whose previous remount failed', async (t) => {
  const runtime = await activate(t, {
    globals: [definition('mcp__exa__web_search_exa')],
    profileEntries: [exaProfileEntry()],
    pluginConfig: { mcpLazyLoading: { enabled: true, eagerServers: [] } }
  })
  const panel = runtime.panel()
  runtime.setFailMcpMount(true)
  const failed = await panel.setServerEager('exa', true, runtime.tree.cwd)
  assert.equal(failed.apply.state, 'failed')

  runtime.setFailMcpMount(false)
  const before = runtime.countPlugins('pms/mcp')
  const apply = await runtime.panelConfig().onConfigChanged()
  assert.equal(apply.state, 'applied')
  assert.deepEqual(apply.kinds, ['mcp'])
  assert.equal(runtime.countPlugins('pms/mcp'), before + 1)
  assert.deepEqual(runtime.tools.visible(), ['mcp__exa__web_search_exa'])
})

test('one adapter throwing during exit cleanup does not block the others', async (t) => {
  const runtime = await activate(t, {
    instructions: true,
    profileEntries: [exaProfileEntry()],
    pluginConfig: { mcpLazyLoading: { enabled: true, eagerServers: [] } }
  })
  assert.deepEqual(
    runtime.fibers.map((fiber) => fiber.label).sort(),
    ['pms/instructions', 'pms/mcp', 'pms/skills']
  )
  runtime.setFailMcpDispose('sync')
  const instructions = runtime.fibers.find((fiber) => fiber.label === 'pms/instructions')
  const skills = runtime.fibers.find((fiber) => fiber.label === 'pms/skills')
  let instructionsDisposed = 0
  let skillsDisposed = 0
  instructions.dispose = async () => { instructionsDisposed += 1 }
  skills.dispose = async () => { skillsDisposed += 1; throw new Error('skills cleanup failed') }

  assert.doesNotThrow(() => runtime.disposeAgent())
  await tick()
  assert.equal(instructionsDisposed, 1)
  assert.equal(skillsDisposed, 1)
  assert.equal(runtime.fibers.find((fiber) => fiber.label === 'pms/mcp').disposed, 1)

  const cleanup = runtime.lifecycle()
  assert.equal(typeof cleanup, 'function')
  await cleanup()
})

test('the host lifecycle cleanup waits for in-flight disposal and isolates failures', async (t) => {
  const runtime = await activate(t, {
    instructions: true,
    profileEntries: [exaProfileEntry()],
    pluginConfig: { mcpLazyLoading: { enabled: true, eagerServers: [] } }
  })
  let release
  const paused = new Promise((resolve) => { release = resolve })
  runtime.setPauseMcpDispose(paused)
  const cleanup = runtime.lifecycle()
  const settling = cleanup()
  await tick()
  release()
  await settling
  assert.equal(runtime.fibers.find((fiber) => fiber.label === 'pms/mcp').disposed, 1)
})

test('a boundary change rebuilds every adapter, not only MCP', async (t) => {
  const runtime = await activate(t, {
    instructions: true,
    globals: [definition('mcp__exa__web_search_exa')],
    profileEntries: [exaProfileEntry()],
    pluginConfig: { mcpLazyLoading: { enabled: true, eagerServers: [] } }
  })
  const panel = runtime.panel()
  const before = {
    instructions: runtime.countPlugins('pms/instructions'),
    skills: runtime.countPlugins('pms/skills'),
    mcp: runtime.countPlugins('pms/mcp')
  }
  const result = await panel.setBoundary(runtime.tree.root, false, runtime.tree.cwd)
  assert.equal(result.apply.state, 'applied')
  assert.deepEqual(result.apply.kinds, ['instructions', 'skills', 'mcp'])
  assert.equal(runtime.countPlugins('pms/instructions'), before.instructions + 1)
  assert.equal(runtime.countPlugins('pms/skills'), before.skills + 1)
  assert.equal(runtime.countPlugins('pms/mcp'), before.mcp + 1)
})

test('a stale working-directory remount is replayed after a newer MCP-only update', async (t) => {
  const runtime = await activate(t, {
    instructions: true,
    globals: [definition('mcp__exa__web_search_exa')],
    profileEntries: [exaProfileEntry()],
    pluginConfig: { mcpLazyLoading: { enabled: true, eagerServers: [] } }
  })
  const subdir = join(runtime.tree.cwd, 'sub')
  mkdirSync(subdir, { recursive: true })
  let release
  const paused = new Promise((resolve) => { release = resolve })
  runtime.setPauseMcpDispose(paused)

  runtime.agent.session.header.cwd = subdir
  runtime.handlers.get('session/event')(runtime.agent.session, { type: 'working-directory/change' })
  await tick()
  const write = runtime.panel().setServerEager('exa', true, subdir)
  await tick()
  release()
  await write
  runtime.setPauseMcpDispose(undefined)
  await tick()
  await tick()

  assert.equal(runtime.countPlugins('pms/instructions'), 2, 'the replayed request rebuilds instructions at the new cwd')
  assert.equal(runtime.countPlugins('pms/skills'), 2)
  assert.equal(runtime.countPlugins('pms/mcp'), 2, 'the superseding full remount also rebuilt MCP')
  assert.deepEqual(runtime.tools.visible(), ['mcp__exa__web_search_exa'])
})

test('a queued stale directory remount is replayed after newer MCP work settles', async (t) => {
  const runtime = await activate(t, {
    instructions: true,
    globals: [definition('mcp__exa__web_search_exa')],
    profileEntries: [exaProfileEntry()],
    pluginConfig: { mcpLazyLoading: { enabled: true, eagerServers: [] } }
  })
  const subdir = join(runtime.tree.cwd, 'sub')
  mkdirSync(subdir, { recursive: true })
  let release
  const paused = new Promise((resolve) => { release = resolve })
  runtime.setPauseMcpDispose(paused)
  const panel = runtime.panel()

  const firstWrite = panel.setServerEager('exa', true, runtime.tree.cwd)
  await tick()
  runtime.agent.session.header.cwd = subdir
  runtime.handlers.get('session/event')(runtime.agent.session, { type: 'working-directory/change' })
  await tick()
  const secondWrite = panel.setServerEager('exa', false, subdir)
  await tick()
  release()
  await firstWrite
  await secondWrite
  runtime.setPauseMcpDispose(undefined)
  await tick()
  await tick()
  await tick()

  assert.equal(runtime.countPlugins('pms/instructions'), 2)
  assert.equal(runtime.countPlugins('pms/skills'), 2)
  assert.equal(runtime.countPlugins('pms/mcp'), 3, 'the newer MCP remount already covers mcp; the replay fills instructions/skills')
  assert.deepEqual(runtime.tools.visible(), ['mcp_search'])
})

test('a same-Agent project server switches lazy ↔ eager with its native tool visible', async (t) => {
  const tree = workspace(t)
  writeFileSync(join(tree.cwd, '.dsh', 'mcp.yml'), JSON.stringify({
    servers: [{ serverName: 'arxiv', transport: 'stdio', command: 'node', args: ['server.js'] }]
  }))
  const runtime = await activate(t, {
    tree,
    pluginConfig: { mcpLazyLoading: { enabled: true, eagerServers: [] } },
    remote: { arxiv: [definition('mcp__arxiv__search', 'Search papers')] }
  })
  assert.ok(runtime.tools.visible().includes('mcp_search'))
  assert.equal(runtime.tools.visible().includes('mcp__arxiv__search'), false)

  const panel = runtime.panel()
  const eager = await panel.setServerEager('arxiv', true, tree.cwd)
  assert.equal(eager.apply.state, 'applied')
  assert.ok(runtime.tools.visible().includes('mcp__arxiv__search'))
  assert.equal(runtime.tools.visible().includes('mcp_search'), false)

  const lazy = await panel.setServerEager('arxiv', false, tree.cwd)
  assert.equal(lazy.apply.state, 'applied')
  assert.ok(runtime.tools.visible().includes('mcp_search'))
  assert.equal(runtime.tools.visible().includes('mcp__arxiv__search'), false)
})


test('agents: root ignores unmounted delegation children during a reload', async (t) => {
  const runtime = await activate(t, {
    delegationDepth: 1,
    pluginConfig: {
      agents: 'root',
      mcpLazyLoading: { enabled: true, eagerServers: [] }
    }
  })
  assert.equal(runtime.fibers.length, 0)
  const result = await runtime.panel().setLazyLoading(false, runtime.tree.cwd)
  assert.equal(result.ok, true)
  assert.equal(result.apply.state, 'applied')
  assert.equal(result.reloadError, undefined)
})

test('a skills success cannot mask an earlier MCP failure or skip a same-value retry', async (t) => {
  const runtime = await activate(t, {
    globals: [definition('mcp__exa__web_search_exa')],
    profileEntries: [exaProfileEntry()],
    pluginConfig: { mcpLazyLoading: { enabled: true, eagerServers: [] } }
  })
  const panel = runtime.panel()
  runtime.setFailMcpMount(true)
  const failedEager = await panel.setServerEager('exa', true, runtime.tree.cwd)
  assert.equal(failedEager.apply.state, 'failed')
  assert.match(failedEager.reloadError, /forced mcp mount failure/)

  const skills = await panel.setDisabled('skills', 'legacy', true, runtime.tree.cwd)
  assert.equal(skills.ok, true)
  assert.equal(skills.apply.state, 'failed', 'skills success must not mask the unresolved mcp failure')
  assert.match(skills.reloadError, /forced mcp mount failure/)
  assert.equal(skills.snapshot.apply.state, 'failed')

  runtime.setFailMcpMount(false)
  const retried = await panel.setServerEager('exa', true, runtime.tree.cwd)
  assert.equal(retried.apply.state, 'applied')
  assert.equal(retried.reloadError, undefined)
  assert.deepEqual(runtime.tools.visible(), ['mcp__exa__web_search_exa'])
})

test('scoped MCP write upgrades to full remount when an external edit changed boundary', async (t) => {
  const runtime = await activate(t, {
    instructions: true,
    globals: [definition('mcp__exa__web_search_exa')],
    profileEntries: [exaProfileEntry()],
    pluginConfig: { watch: false, mcpLazyLoading: { enabled: true, eagerServers: [] } }
  })
  const before = {
    instructions: runtime.countPlugins('pms/instructions'),
    skills: runtime.countPlugins('pms/skills'),
    mcp: runtime.countPlugins('pms/mcp')
  }
  writeFileSync(
    join(runtime.tree.home, 'pms.yml'),
    `boundary: ${JSON.stringify(runtime.tree.root)}\n`,
    'utf8'
  )

  const result = await runtime.panel().setServerEager('exa', true, runtime.tree.cwd)
  assert.equal(result.ok, true)
  assert.equal(result.apply.state, 'applied')
  assert.deepEqual(result.apply.kinds, ['instructions', 'skills', 'mcp'])
  assert.equal(runtime.countPlugins('pms/instructions'), before.instructions + 1)
  assert.equal(runtime.countPlugins('pms/skills'), before.skills + 1)
  assert.equal(runtime.countPlugins('pms/mcp'), before.mcp + 1)
})

test('runtime MCP resolution diagnostics reach the panel snapshot', async (t) => {
  const tree = workspace(t)
  writeFileSync(join(tree.cwd, '.dsh', 'mcp.yml'), JSON.stringify({
    servers: [{ serverName: 'bad name', transport: 'stdio', command: 'node' }]
  }, null, 2))
  const runtime = await activate(t, {
    tree,
    pluginConfig: { mcpLazyLoading: { enabled: true, eagerServers: [] } }
  })
  const snapshot = await runtime.panel().statusAt(tree.cwd)
  assert.equal(snapshot.ok, true)
  assert.ok(snapshot.warnings.some((warning) => /not a valid MCP serverName/.test(warning)))
  assert.equal(snapshot.mcpDiagnostics.some((record) => record.stage === 'resolve'), true)
  const row = snapshot.mcp.find((entry) => entry.server === 'bad name')
  assert.equal(row.canProbe, false)
})

test('a bad eager server is diagnosed and the healthy server still mounts', async (t) => {
  const tree = workspace(t)
  writeFileSync(join(tree.cwd, '.dsh', 'mcp.yml'), JSON.stringify({
    servers: [
      { serverName: 'bad', transport: 'unsupported' },
      { serverName: 'good', transport: 'stdio', command: 'node' }
    ]
  }, null, 2))
  const runtime = await activate(t, {
    tree,
    pluginConfig: { mcpLazyLoading: { enabled: false, eagerServers: [] } }
  })
  assert.equal(runtime.countPlugins('mcp-client'), 1, 'only the healthy server reaches the client')
  const snapshot = await runtime.panel().statusAt(tree.cwd)
  const bad = snapshot.mcp.find((entry) => entry.server === 'bad')
  assert.equal(bad.runtimeStage, 'validate')
  assert.match(bad.runtimeError, /expected/)

  const good = snapshot.mcp.find((entry) => entry.server === 'good')
  assert.equal(good.runtimeError, null)
  assert.ok(snapshot.warnings.some((warning) => /bad: .*\(validate\)/.test(warning)))
})

test('a same-named profile row is not displayed next to the winning project row', async (t) => {
  const tree = workspace(t)
  writeFileSync(join(tree.cwd, '.dsh', 'mcp.yml'), JSON.stringify({
    servers: [{ serverName: 'exa', transport: 'stdio', command: 'node' }]
  }, null, 2))
  const runtime = await activate(t, {
    tree,
    profileEntries: [exaProfileEntry()],
    pluginConfig: { mcpLazyLoading: { enabled: true, eagerServers: [] } }
  })
  const snapshot = await runtime.panel().statusAt(tree.cwd)
  const rows = snapshot.mcp.filter((entry) => entry.server === 'exa')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].kind, 'project')
})

test('agent disposal clears its runtime MCP diagnostics', async (t) => {
  const tree = workspace(t)
  writeFileSync(join(tree.cwd, '.dsh', 'mcp.yml'), JSON.stringify({
    servers: [{ serverName: 'bad name', transport: 'stdio', command: 'node' }]
  }, null, 2))
  const runtime = await activate(t, {
    tree,
    pluginConfig: { mcpLazyLoading: { enabled: true, eagerServers: [] } }
  })
  const before = await runtime.panel().statusAt(tree.cwd)
  assert.ok(before.mcpDiagnostics.length > 0)
  runtime.disposeAgent()
  /* Diagnostics clear only after the mount cleanup settles, so a rejected
     pending connect cannot refill the exited session. */
  await tick()
  await tick()
  const after = await runtime.panel().statusAt(tree.cwd)
  assert.deepEqual(after.mcpDiagnostics, [])
  assert.ok(after.warnings.some((warning) => /not a valid MCP serverName/.test(warning)),
    'the panel still reports its own resolution warning')
})

test('a startup rejection that lands after Agent exit does not refill diagnostics', async (t) => {
  const tree = workspace(t)
  const secret = 'FAKE_LATE_START_SECRET_123'
  writeFileSync(join(tree.cwd, '.dsh', 'mcp.yml'), JSON.stringify({
    servers: [
      { serverName: 'bad', transport: 'stdio', command: 'bad-server', args: ['--api-key', secret] },
      { serverName: 'good', transport: 'stdio', command: 'node' }
    ]
  }, null, 2))
  const runtime = await activate(t, {
    tree,
    pluginConfig: { mcpLazyLoading: { enabled: false, eagerServers: [] } },
    mcpStart(serverName) {
      if (serverName !== 'bad') return undefined
      return new Promise((_resolve, reject) => {
        setTimeout(() => reject(new Error(`late failure --api-key ${secret}`)), 15)
      })
    }
  })
  runtime.disposeAgent()
  await new Promise((resolve) => setTimeout(resolve, 40))
  await tick()
  const after = await runtime.panel().statusAt(tree.cwd)
  assert.deepEqual(after.mcpDiagnostics, [])
  assert.equal(JSON.stringify(after).includes(secret), false)
})
