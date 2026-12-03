import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createScope, scopeOf } from '@deepseek-ai/dsh-scope'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolsService } from '@deepseek-ai/dsh-tools'
import { readCatalog } from '../lib/mcp-catalog.js'
import { serverIdentityOf } from '../lib/mcp-identity.js'
import { createProgressiveMount } from '../lib/mcp-progressive.js'

/** One valid tool definition the real registry accepts. */
function definition(name, description = '') {
  return {
    name,
    description,
    parameters: { type: 'object', properties: {} },
    output: {
      schema: { type: 'object' },
      render: () => []
    },
    execute: async () => ({})
  }
}

/** A fake MCP client plugin that registers its tools in the mounting scope. */
function projectClient(names) {
  return {
    name: 'fake-project-mcp',
    inject: ['tools'],
    apply(ctx) {
      for (const name of names) ctx.effect(() => ctx.tools.register(definition(name)))
    }
  }
}

/** A temporary harness home. */
function tempHome(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-pms-real-tools-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return home
}

test('a lazy project only catalogs, indexes and grants tools registered in its hidden scope', async (t) => {
  const home = tempHome(t)
  const root = new Context()
  await root.plugin(SystemPrompt, {}).await()
  await root.plugin(ToolsService).await()

  /* Profile rows register globally before the Agent mount, exactly as a loaded
     profile does. The names overlap the project (`foo`) and use a nested legal
     namespace (`foo__bar`). */
  for (const name of [
    'mcp__foo__alpha',
    'mcp__foo__profile_only',
    'mcp__foo__bar__nested'
  ]) {
    root.tools.register(definition(name, `profile ${name}`))
  }

  const agentKey = {}
  const agentScope = createScope(root, agentKey)
  t.after(async () => {
    await agentScope.dispose()
  })
  const agentTools = agentScope.ctx.get('tools')

  const projectServer = {
    serverName: 'foo',
    sourcePath: '/repo/.dsh/mcp.yml',
    config: { serverName: 'foo', description: 'project foo', transport: 'stdio', command: 'fake-project' }
  }
  const plugin = createProgressiveMount({
    settings: {
      mcpLazyLoading: {
        enabled: true,
        /* Keep the nested profile namespace eager: it is then NOT denied and
           the hidden project view inherits it, so prefix-only enumeration would
           attribute its tool to the project. */
        eagerServers: ['foo__bar']
      }
    },
    agent: {
      session: {
        id: 'session-real-tools',
        header: { cwd: '/repo' },
        snapshotEvents: () => []
      }
    },
    servers: [projectServer],
    globals: [
      { serverName: 'foo', sourcePath: 'profile:foo' },
      { serverName: 'foo__bar', sourcePath: 'profile:foo__bar' }
    ],
    disabled: [],
    dshHome: home,
    trace: () => {},
    connectPlugin: (scopeCtx) => scopeCtx.plugin(projectClient(['mcp__foo__alpha', 'mcp__foo__beta']))
  })
  await agentScope.ctx.plugin(plugin).await()

  const visibleNames = () => agentTools.definitions(agentKey).map((entry) => entry.name).sort()
  assert.deepEqual(
    visibleNames(),
    ['mcp__foo__bar__nested', 'mcp_search'],
    'the eager nested profile tool is visible; the same-named lazy profile row is denied'
  )

  const search = agentTools.get('mcp_search', agentKey)
  assert.equal(typeof search, 'object')
  const result = await search.execute({ server: 'foo' }, { signal: undefined })
  assert.deepEqual(result.granted, ['mcp__foo__alpha', 'mcp__foo__beta'])
  assert.deepEqual(result.unavailable, [])
  assert.deepEqual(
    visibleNames().filter((name) => name.startsWith('mcp__foo__') && !name.startsWith('mcp__foo__bar__')),
    ['mcp__foo__alpha', 'mcp__foo__beta'],
    'a group load registers every granted project tool, not only the last one'
  )
  assert.equal(result.tools.some((tool) => tool.tool === 'mcp__foo__profile_only'), false)
  assert.equal(result.tools.some((tool) => tool.tool === 'mcp__foo__bar__nested'), false)

  assert.deepEqual(
    visibleNames(),
    ['mcp__foo__alpha', 'mcp__foo__bar__nested', 'mcp__foo__beta', 'mcp_search'],
    'the project tools are added without disturbing the eager nested profile tool'
  )
  assert.equal(visibleNames().includes('mcp__foo__profile_only'), false)

  /* The catalog is written from the hidden scope's own definitions, so the
     same-named profile-only and nested tools must not become project tools. */
  const catalog = readCatalog(home, serverIdentityOf(projectServer, 'project'))
  assert.deepEqual(
    catalog.toolNames,
    ['alpha', 'beta'],
    'the eager nested profile tool and the same-named profile-only tool are not project tools'
  )
  assert.equal(catalog.tools.some((tool) => tool.name === 'profile_only'), false)
  assert.equal(catalog.tools.some((tool) => tool.name === 'bar__nested'), false)

  /* A full public name that only the profile row provides cannot be resolved
     through the project index. */
  const select = await search.execute({ query: 'select:mcp__foo__profile_only' }, { signal: undefined })
  assert.deepEqual(select.granted, [])
  assert.ok(select.unknown.includes('mcp__foo__profile_only'))
})

test('the hidden scope inherits the Agent restriction through its parent link', async (t) => {
  const root = new Context()
  await root.plugin(SystemPrompt, {}).await()
  await root.plugin(ToolsService).await()
  root.tools.register(definition('global_only'))
  const agentKey = {}
  const agentScope = createScope(root, agentKey)
  agentScope.ctx.get('tools').restrict({ deny: ['global_only'] })

  const childKey = {}
  const child = createScope(agentScope.ctx, childKey, { parent: scopeOf(agentScope.ctx) })
  t.after(async () => {
    await child.dispose()
    await agentScope.dispose()
  })
  assert.deepEqual(child.ctx.get('tools').definitions(scopeOf(child.ctx)), [])

  const rootChild = createScope(agentScope.ctx, {})
  t.after(async () => {
    await rootChild.dispose()
  })
  assert.deepEqual(
    rootChild.ctx.get('tools').definitions(scopeOf(rootChild.ctx)).map((entry) => entry.name),
    ['global_only'],
    'an unparented hidden scope is exactly the leak this link prevents'
  )
})
