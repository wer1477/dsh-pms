import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assertSupportedJsonSchema } from '@deepseek-ai/dsh-tools'
import { buildIndex } from '../lib/mcp-index.js'
import { buildSearchDescription, createSearchTool, executeSearch, SEARCH_TOOL_NAME } from '../lib/mcp-search.js'

/** Mutable index sources with an on-connect tool list. */
function harness(sources) {
  const state = {
    sources: sources.map((source) => ({ ...source, tools: [...(source.tools ?? [])] })),
    connects: [],
    granted: [],
    disclosed: []
  }
  const hooks = {
    getIndex: () => buildIndex(state.sources),
    connect: async (serverName) => {
      state.connects.push(serverName)
      const source = state.sources.find((entry) => entry.serverName === serverName)
      if (source?.remoteTools !== undefined) {
        source.tools = [...source.remoteTools]
        source.connected = true
      }
    },
    grant: (name) => {
      state.granted.push(name)
      return true
    },
    disclose: (names) => state.disclosed.push(...names),
    limit: 5
  }
  return { state, hooks }
}

/** Two cached lazy servers. */
function sampleSources() {
  return [
    {
      serverName: 'arxiv',
      kind: 'project',
      description: 'Search arXiv papers',
      tools: [
        { name: 'search_papers', description: 'Search papers by keyword' },
        { name: 'download_paper', description: 'Download a PDF' }
      ]
    },
    {
      serverName: 'exa',
      kind: 'global',
      tools: [
        { name: 'web_search_exa', description: 'Search the web' },
        { name: 'get_code_context_exa', description: 'Find code context' }
      ]
    }
  ]
}

test('the description lists servers and tools but never parameter schemas', () => {
  const { hooks } = harness(sampleSources())
  const description = buildSearchDescription(hooks.getIndex())
  assert.match(description, /arxiv/)
  assert.match(description, /search_papers/)
  assert.match(description, /call this tool first/)
  assert.doesNotMatch(description, /"properties"/)
  assert.doesNotMatch(description, /download a pdf/i)
})

test('the tool definition is a normal constant tool', () => {
  const { hooks } = harness(sampleSources())
  const definition = createSearchTool({ description: 'x', hooks })
  assert.equal(definition.name, SEARCH_TOOL_NAME)
  assert.equal(typeof definition.execute, 'function')
  assert.equal(typeof definition.output.render, 'function')
  /* The DSH schema subset rejects minimum/maximum and similar keywords; this
     assertion catches a tool definition the registry would refuse at runtime. */
  assertSupportedJsonSchema(definition.parameters)
  assertSupportedJsonSchema(definition.output.schema)
})

test('server: loads every tool of one server and connects it first', async () => {
  const { state, hooks } = harness(sampleSources())
  const result = await executeSearch({ query: 'server:arxiv' }, hooks)
  assert.equal(result.mode, 'server')
  assert.deepEqual(state.connects, ['arxiv'])
  assert.deepEqual(result.granted, ['mcp__arxiv__search_papers', 'mcp__arxiv__download_paper'])
  assert.deepEqual(state.disclosed, result.granted)
  assert.match(result.note, /next step/)
})

test('the server argument loads a whole server (Skill-like)', async () => {
  const { state, hooks } = harness(sampleSources())
  const result = await executeSearch({ server: 'exa' }, hooks)
  assert.equal(result.mode, 'server')
  assert.deepEqual(result.granted, ['mcp__exa__web_search_exa', 'mcp__exa__get_code_context_exa'])
  assert.deepEqual(state.connects, ['exa'])
})

test('select:<server> is the same group load', async () => {
  const { hooks } = harness(sampleSources())
  const result = await executeSearch({ query: 'select:exa' }, hooks)
  assert.equal(result.mode, 'server')
  assert.deepEqual(result.granted, ['mcp__exa__web_search_exa', 'mcp__exa__get_code_context_exa'])
})

test('keyword search grants only the matching tools', async () => {
  const { hooks } = harness(sampleSources())
  const result = await executeSearch({ query: 'download' }, hooks)
  assert.equal(result.mode, 'search')
  assert.deepEqual(result.granted, ['mcp__arxiv__download_paper'])
})

test('server plus keyword narrows the search to that server', async () => {
  const { hooks } = harness(sampleSources())
  const result = await executeSearch({ query: 'search', server: 'arxiv' }, hooks)
  assert.equal(result.mode, 'search')
  assert.deepEqual(result.granted, ['mcp__arxiv__search_papers'])
})

test('a cache-less server is reached through its name or description, then searched', async () => {
  const { state, hooks } = harness([
    {
      serverName: 'arxiv',
      kind: 'project',
      description: 'Search arXiv papers',
      tools: [],
      remoteTools: [
        { name: 'search_papers', description: 'Search papers by keyword' },
        { name: 'download_paper', description: 'Download a PDF' }
      ]
    }
  ])
  const result = await executeSearch({ query: 'papers' }, hooks)
  assert.deepEqual(state.connects, ['arxiv'])
  assert.deepEqual(result.granted, ['mcp__arxiv__search_papers'])
})

test('select with exact tool names grants just those', async () => {
  const { hooks } = harness(sampleSources())
  const result = await executeSearch({ query: 'select:mcp__exa__web_search_exa' }, hooks)
  assert.equal(result.mode, 'select')
  assert.deepEqual(result.granted, ['mcp__exa__web_search_exa'])
})

test('* only reports the inventory and loads nothing', async () => {
  const { state, hooks } = harness(sampleSources())
  const result = await executeSearch({ query: '*' }, hooks)
  assert.equal(result.mode, 'inventory')
  assert.deepEqual(result.granted, [])
  assert.deepEqual(state.connects, [])
  assert.deepEqual(result.servers.map((server) => server.server), ['arxiv', 'exa'])
})

test('limit bounds a keyword search', async () => {
  const { hooks } = harness(sampleSources())
  const result = await executeSearch({ query: 'search', limit: 1 }, hooks)
  assert.equal(result.granted.length, 1)
})

test('an unknown server and a failed grant are reported, not guessed', async () => {
  const { hooks } = harness(sampleSources())
  hooks.grant = () => false
  const result = await executeSearch({ server: 'missing' }, hooks)
  assert.deepEqual(result.unknown, ['missing'])
  assert.deepEqual(result.unavailable, [])
  assert.equal(result.granted.length, 0)
})

test('a connect failure is returned rather than thrown', async () => {
  const { hooks } = harness(sampleSources())
  hooks.connect = async () => {
    throw new Error('offline')
  }
  const result = await executeSearch({ server: 'arxiv' }, hooks)
  assert.equal(result.ok, true)
  assert.equal(result.connectErrors.length, 1)
  assert.match(result.connectErrors[0], /offline/)
})

test('an empty request is rejected instead of dumping everything', async () => {
  const { hooks } = harness(sampleSources())
  const result = await executeSearch({}, hooks)
  assert.equal(result.ok, false)
})
