import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildIndex, matchServers, searchIndex, tokenize } from '../lib/mcp-index.js'
import { executeSearch } from '../lib/mcp-search.js'

/** Mutable index sources with an on-connect tool list and optional failures. */
function harness(sources) {
  const state = {
    sources: sources.map((source) => ({ ...source, tools: [...(source.tools ?? [])] })),
    connects: [],
    granted: [],
    disclosed: [],
    failures: new Set()
  }
  const hooks = {
    getIndex: () => buildIndex(state.sources),
    connect: async (serverName) => {
      state.connects.push(serverName)
      if (state.failures.has(serverName)) throw new Error(`offline: ${serverName}`)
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

/** A multilingual index. */
function multilingualIndex() {
  return buildIndex([
    {
      serverName: 'papers',
      description: '搜索 arXiv 论文，按关键词和分类检索',
      tools: [
        { name: 'search_papers', description: '搜索论文，支持关键词和分类 / search papers by keyword' },
        { name: 'download_paper', description: '下载论文 PDF / download one paper' }
      ]
    },
    {
      serverName: 'files',
      description: '本地文件搜索与读取',
      tools: [
        { name: 'file_search', description: '按文件名搜索本地文件' },
        { name: 'read_file', description: '读取文件内容' }
      ]
    }
  ])
}

test('tokenize keeps English exact tokens and adds CJK characters plus bigrams', () => {
  assert.deepEqual(tokenize('Payment Card review-step!'), ['payment', 'card', 'review', 'step'])
  assert.deepEqual(tokenize('search_papers'), ['search', 'papers'])
  assert.deepEqual(tokenize('gpt搜索论文'), ['gpt', '搜', '索', '论', '文', '搜索', '索论', '论文', '搜索论文'])
  assert.equal(tokenize('搜索论文').includes('搜索'), true)
  assert.equal(tokenize('搜索论文').length > 0, true)
})

test('pure Chinese, English and mixed queries find the expected tools', () => {
  const index = multilingualIndex()
  assert.equal(searchIndex(index, '搜索论文')[0].publicName, 'mcp__papers__search_papers')
  assert.equal(searchIndex(index, '文件检索')[0].publicName, 'mcp__files__file_search')
  assert.deepEqual(searchIndex(index, 'download').map((match) => match.publicName), ['mcp__papers__download_paper'])
  const mixed = searchIndex(index, 'arXiv 论文搜索')
  assert.equal(mixed[0].publicName, 'mcp__papers__search_papers')
  assert.equal(matchServers(index, '本地文件')[0].serverName, 'files')
})

test('a cold server is reached through a pure Chinese description match', async () => {
  const { state, hooks } = harness([
    {
      serverName: 'files',
      description: '本地文件搜索与读取',
      tools: [],
      remoteTools: [{ name: 'file_search', description: '按文件名搜索本地文件' }]
    }
  ])
  const result = await executeSearch({ query: '文件搜索' }, hooks)
  assert.deepEqual(state.connects, ['files'])
  assert.deepEqual(result.granted, ['mcp__files__file_search'])
})

test('a cold full name picks the longest known namespace and verifies the tool', async () => {
  const sources = [
    { serverName: 'foo', tools: [], remoteTools: [{ name: 'alpha', description: 'alpha' }] },
    { serverName: 'foo__bar', tools: [], remoteTools: [{ name: 'beta', description: 'beta' }] }
  ]

  const first = harness(sources)
  const nested = await executeSearch({ query: 'mcp__foo__bar__beta' }, first.hooks)
  assert.equal(nested.mode, 'select')
  assert.deepEqual(first.state.connects, ['foo__bar'])
  assert.deepEqual(nested.granted, ['mcp__foo__bar__beta'])

  const second = harness(sources)
  const short = await executeSearch({ query: 'mcp__foo__alpha' }, second.hooks)
  assert.deepEqual(second.state.connects, ['foo'])
  assert.deepEqual(short.granted, ['mcp__foo__alpha'])
})

test('overlapping namespaces fall back to the shorter owner when the longest does not hold it', async () => {
  const { state, hooks } = harness([
    { serverName: 'foo', tools: [], remoteTools: [{ name: 'bar__beta', description: 'nested raw name' }] },
    { serverName: 'foo__bar', tools: [], remoteTools: [{ name: 'other', description: 'not the requested one' }] }
  ])
  const result = await executeSearch({ query: 'mcp__foo__bar__beta' }, hooks)
  assert.deepEqual(state.connects, ['foo__bar', 'foo'])
  assert.deepEqual(result.granted, ['mcp__foo__bar__beta'])
})

test('a cold select: full name wakes the server before resolving', async () => {
  const { state, hooks } = harness([
    { serverName: 'foo__bar', tools: [], remoteTools: [{ name: 'beta', description: 'beta' }] }
  ])
  const result = await executeSearch({ query: 'select:mcp__foo__bar__beta' }, hooks)
  assert.deepEqual(state.connects, ['foo__bar'])
  assert.deepEqual(result.granted, ['mcp__foo__bar__beta'])
})

test('a cold select: server__tool name wakes the known server too', async () => {
  const { state, hooks } = harness([
    { serverName: 'foo__bar', tools: [], remoteTools: [{ name: 'beta', description: 'beta' }] }
  ])
  const result = await executeSearch({ query: 'select:foo__bar__beta' }, hooks)
  assert.deepEqual(state.connects, ['foo__bar'])
  assert.deepEqual(result.granted, ['mcp__foo__bar__beta'])
})

test('a full name that the refreshed directory does not contain is not granted', async () => {
  const { state, hooks } = harness([
    { serverName: 'foo', tools: [], remoteTools: [{ name: 'alpha' }] },
    { serverName: 'foo__bar', tools: [], remoteTools: [{ name: 'beta' }] }
  ])
  const result = await executeSearch({ query: 'mcp__foo__bar__missing' }, hooks)
  assert.deepEqual(result.granted, [])
  assert.deepEqual(state.granted, [])
  assert.deepEqual(result.unknown, ['mcp__foo__bar__missing'])
  assert.deepEqual(state.connects, ['foo__bar', 'foo'], 'longest namespace first, then the overlapping shorter one')
})

test('a cached exact tool that disappeared after the refresh is reported as unknown', async () => {
  const { state, hooks } = harness([
    {
      serverName: 'arxiv',
      tools: [{ name: 'old_search', description: 'stale exact tool' }],
      remoteTools: [{ name: 'new_search', description: 'renamed tool' }]
    }
  ])
  const result = await executeSearch({ query: 'mcp__arxiv__old_search' }, hooks)
  assert.deepEqual(state.connects, ['arxiv'])
  assert.deepEqual(result.granted, [])
  assert.deepEqual(result.unknown, ['mcp__arxiv__old_search'])
})

test('a successful connection refreshes the index inside the same search', async () => {
  const { state, hooks } = harness([
    {
      serverName: 'papers',
      description: 'Search papers',
      tools: [{ name: 'old_search', description: 'stale cached tool' }],
      remoteTools: [
        { name: 'new_search', description: 'fresh search tool' },
        { name: 'search_papers', description: 'fresh papers tool' }
      ]
    }
  ])
  const result = await executeSearch({ query: 'search' }, hooks)
  assert.deepEqual(state.connects, ['papers'])
  assert.deepEqual(result.granted.sort(), ['mcp__papers__new_search', 'mcp__papers__search_papers'])
  assert.equal(result.granted.includes('mcp__papers__old_search'), false)
  assert.equal(result.tools.some((tool) => tool.tool === 'mcp__papers__old_search'), false)
})

test('a keyword search de-duplicates identical public tool names', async () => {
  const { hooks } = harness([
    { serverName: 'dup', tools: [{ name: 'search_x', description: 'search duplicate' }] },
    { serverName: 'dup', tools: [{ name: 'search_x', description: 'search duplicate' }] }
  ])
  const result = await executeSearch({ query: 'search' }, hooks)
  assert.deepEqual(result.granted, ['mcp__dup__search_x'])
  assert.equal(result.tools.length, 1)
})

test('select mode keeps the requested limit', async () => {
  const { hooks } = harness([
    {
      serverName: 'one',
      tools: [
        { name: 'alpha', description: 'alpha' },
        { name: 'beta', description: 'beta' }
      ]
    }
  ])
  const result = await executeSearch({ query: 'select:mcp__one__alpha,mcp__one__beta', limit: 1 }, hooks)
  assert.equal(result.granted.length, 1)
})

test('limit, dedupe and partial connection failure still return healthy results', async () => {
  const { state, hooks } = harness([
    {
      serverName: 'slow',
      tools: [{ name: 'search_one', description: 'cached search one' }],
      remoteTools: [{ name: 'search_one', description: 'cached search one' }]
    },
    {
      serverName: 'healthy',
      tools: [{ name: 'search_two', description: 'cached search two' }],
      remoteTools: [
        { name: 'search_two', description: 'cached search two' },
        { name: 'search_three', description: 'another search tool' }
      ]
    }
  ])
  state.failures.add('slow')
  const limited = await executeSearch({ query: 'search', limit: 1 }, hooks)
  assert.equal(limited.granted.length, 1)
  assert.equal(new Set(limited.granted).size, limited.granted.length)
  assert.equal(limited.tools.length, 1)

  const all = await executeSearch({ query: 'search' }, hooks)
  assert.deepEqual(all.connectErrors.length, 1)
  assert.match(all.connectErrors[0], /offline: slow/)
  assert.ok(all.granted.includes('mcp__healthy__search_two'))
})
