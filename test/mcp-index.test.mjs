import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildIndex,
  clampLimit,
  matchServers,
  MAX_SEARCH_LIMIT,
  parseQuery,
  resolveToolName,
  searchIndex,
  tokenize,
  truncateText
} from '../lib/mcp-index.js'

/** A two-server index. */
function sampleIndex() {
  return buildIndex([
    {
      serverName: 'arxiv',
      kind: 'project',
      sourcePath: '/repo/.dsh/mcp.yml',
      description: 'Search and download arXiv papers',
      tools: [
        { name: 'search_papers', description: 'Search arXiv papers by keyword and category', paramKeys: ['query'] },
        { name: 'download_paper', description: 'Download the PDF for one arXiv id' }
      ]
    },
    {
      serverName: 'exa',
      kind: 'global',
      description: 'Web search and code context',
      tools: [
        { name: 'web_search_exa', description: 'Search the web for pages and highlights' },
        { name: 'get_code_context_exa', description: 'Find code context for a library' }
      ]
    }
  ])
}

test('the index carries public names, servers and descriptions', () => {
  const index = buildIndex([
    {
      serverName: 'arxiv',
      kind: 'project',
      sourcePath: '/repo/.dsh/mcp.yml',
      serverIdentity: 'a'.repeat(64),
      stale: true,
      probeStatus: 'failed',
      description: 'Search and download arXiv papers',
      tools: [{ name: 'search_papers', description: 'Search papers' }]
    }
  ])
  assert.equal(index.servers[0].serverIdentity, 'a'.repeat(64))
  assert.equal(index.servers[0].stale, true)
  assert.equal(index.servers[0].probeStatus, 'failed')
  assert.equal(index.tools[0].serverIdentity, 'a'.repeat(64))
  const sample = sampleIndex()
  assert.equal(sample.servers.length, 2)
  assert.equal(sample.tools.length, 4)
  const search = sample.tools.find((tool) => tool.rawName === 'search_papers')
  assert.equal(search.publicName, 'mcp__arxiv__search_papers')
  assert.equal(search.serverName, 'arxiv')
  assert.deepEqual(search.paramKeys, ['query'])
  assert.equal(sample.servers[0].toolCount, 2)
  assert.deepEqual(sample.servers[0].toolNames, ['search_papers', 'download_paper'])
})

test('query parsing covers the documented forms', () => {
  assert.deepEqual(parseQuery('*'), { all: true, select: [], tokens: [], server: undefined })
  assert.deepEqual(parseQuery('server:arxiv').server, 'arxiv')
  assert.deepEqual(parseQuery('select:mcp__exa__web_search_exa, mcp__arxiv__search_papers').select,
    ['mcp__exa__web_search_exa', 'mcp__arxiv__search_papers'])
  assert.deepEqual(parseQuery('Search arXiv papers').tokens, ['search', 'arxiv', 'papers'])
  assert.deepEqual(parseQuery('select:arxiv').select, ['arxiv'])
})

test('tokenize ignores punctuation and case', () => {
  assert.deepEqual(tokenize('Payment  卡 review-step!' && 'Payment Card review-step!'), ['payment', 'card', 'review', 'step'])
})

test('tokenize splits camelCase while keeping the whole lowercased run', () => {
  assert.deepEqual(tokenize('webSearch'), ['websearch', 'web', 'search'])
  assert.deepEqual(tokenize('getCodeContext'), ['getcodecontext', 'get', 'code', 'context'])
  assert.deepEqual(tokenize('arXiv'), ['arxiv'])
  assert.deepEqual(tokenize('URLParser'), ['urlparser', 'url', 'parser'])
})

test('a camelCase query finds the same tool as the underscored name', () => {
  const index = buildIndex([{
    serverName: 'web',
    tools: [{ name: 'web_search', description: 'Search the web' }]
  }])
  const camel = searchIndex(index, 'webSearch')
  assert.deepEqual(camel.map((match) => match.publicName), ['mcp__web__web_search'])
})

test('free text ranks a name hit above a description hit', () => {
  const matches = searchIndex(sampleIndex(), 'download')
  assert.equal(matches[0].publicName, 'mcp__arxiv__download_paper')
})

test('free text finds description-only hits', () => {
  const matches = searchIndex(sampleIndex(), 'library')
  assert.deepEqual(matches.map((match) => match.publicName), ['mcp__exa__get_code_context_exa'])
})

test('select resolves full names, server-qualified names and unique bare names', () => {
  const index = sampleIndex()
  assert.deepEqual(searchIndex(index, 'select:mcp__exa__web_search_exa').map((m) => m.publicName),
    ['mcp__exa__web_search_exa'])
  assert.deepEqual(searchIndex(index, 'select:arxiv__search_papers').map((m) => m.publicName),
    ['mcp__arxiv__search_papers'])
  assert.deepEqual(searchIndex(index, 'select:web_search_exa').map((m) => m.publicName),
    ['mcp__exa__web_search_exa'])
  assert.equal(resolveToolName(index, 'web_search_exa').publicName, 'mcp__exa__web_search_exa')
  assert.equal(resolveToolName(index, 'nope'), undefined)
})

test('select drops an unknown name instead of guessing', () => {
  assert.deepEqual(searchIndex(sampleIndex(), 'select:mcp__nope__x').map((m) => m.publicName), [])
})

test('server: lists one server only', () => {
  const matches = searchIndex(sampleIndex(), 'server:arxiv')
  assert.deepEqual(matches.map((match) => match.serverName), ['arxiv', 'arxiv'])
})

test('a search can be narrowed to named servers', () => {
  const matches = searchIndex(sampleIndex(), 'search', { servers: ['exa'] })
  assert.deepEqual(matches.map((match) => match.publicName), ['mcp__exa__web_search_exa'])
})

test('matchServers uses names, descriptions and tool names', () => {
  const index = sampleIndex()
  assert.deepEqual(matchServers(index, 'arxiv').map((server) => server.serverName), ['arxiv'])
  assert.deepEqual(matchServers(index, 'code context').map((server) => server.serverName), ['exa'])
  assert.deepEqual(matchServers(index, 'download').map((server) => server.serverName), ['arxiv'])
  assert.deepEqual(matchServers(index, 'quantumchromodynamics'), [])
})

test('the limit is clamped and applied', () => {
  const matches = searchIndex(sampleIndex(), '*', { limit: 1 })
  assert.equal(matches.length, 1)
  assert.equal(clampLimit(0), 1)
  assert.equal(clampLimit(999), MAX_SEARCH_LIMIT)
  assert.equal(clampLimit(undefined), 5)
  assert.equal(clampLimit('x'), 5)
})

test('an unmatched query returns nothing rather than everything', () => {
  assert.deepEqual(searchIndex(sampleIndex(), 'quantumchromodynamics'), [])
})

test('a description is bounded and collapsed', () => {
  assert.equal(truncateText(' a\n b   c ', 10), 'a b c')
  assert.equal(truncateText('x'.repeat(20), 5).length, 5)
})
