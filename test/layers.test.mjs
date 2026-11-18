import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildLayers } from '../lib/layers.js'

/** Build a probe answering from explicit sets. */
function probeFrom({ files = [], dirs = [], text = {} } = {}) {
  const fileSet = new Set(files)
  const dirSet = new Set(dirs)
  return {
    exists: (path) => fileSet.has(path) || dirSet.has(path),
    stat: (path) => (fileSet.has(path) ? { size: text[path]?.length ?? 0, mtimeMs: 0 } : undefined),
    readText: (path) => {
      if (!(path in text)) throw new Error(`missing ${path}`)
      return text[path]
    }
  }
}

const parseDocument = (text) => JSON.parse(text)
const ENV = { HOME: '/home/u' }
const CWD = '/home/u/AI/projects/p/src'

test('every level reports its depth and the files it contributes', () => {
  const probe = probeFrom({
    files: [
      '/home/u/AI/AGENTS.md',
      '/home/u/AI/.dsh/mcp.yml',
      '/home/u/AI/projects/AGENTS.md',
      '/home/u/AI/projects/p/src/CLAUDE.md'
    ],
    dirs: ['/home/u/AI/projects/.dsh/skills', '/home/u/AI/projects/p/src/.agents/skills']
  })
  const snapshot = buildLayers(CWD, { boundary: '$HOME', env: ENV, probe, parseDocument })
  assert.equal(snapshot.boundary, '/home/u')
  assert.deepEqual(
    snapshot.layers.map((layer) => [layer.id, layer.depth]),
    [
      ['/home/u/AI', 3],
      ['/home/u/AI/projects', 2],
      ['/home/u/AI/projects/p', 1],
      ['/home/u/AI/projects/p/src', 0]
    ]
  )
  assert.deepEqual(snapshot.layers[0].contributions.instructions.map((entry) => entry.path), ['/home/u/AI/AGENTS.md'])
  assert.deepEqual(snapshot.layers[0].contributions.mcp, [{ path: '/home/u/AI/.dsh/mcp.yml', size: 0, mtimeMs: 0 }])
  assert.deepEqual(snapshot.layers[1].contributions.skills, ['/home/u/AI/projects/.dsh/skills'])
  assert.deepEqual(snapshot.layers[3].contributions.instructionsLocal, [])
})

test('inherit: false drops every farther level, keeping the declaring one', () => {
  const probe = probeFrom({
    files: [
      '/home/u/AI/AGENTS.md',
      '/home/u/AI/projects/p/.dsh/pms.yml',
      '/home/u/AI/projects/p/AGENTS.md'
    ],
    text: { '/home/u/AI/projects/p/.dsh/pms.yml': '{"inherit": false, "order": 9}' }
  })
  const snapshot = buildLayers(CWD, { boundary: '$HOME', env: ENV, probe, parseDocument })
  assert.deepEqual(snapshot.layers.map((layer) => layer.id), ['/home/u/AI/projects/p', '/home/u/AI/projects/p/src'])
  assert.equal(snapshot.layers[0].policy.inherit, false)
  assert.equal(snapshot.effective.order, 9)
})

test('policies merge nearest-first with accumulating disables', () => {
  const probe = probeFrom({
    files: ['/home/u/AI/projects/.dsh/pms.yml', '/home/u/AI/projects/p/src/.dsh/pms.yml'],
    text: {
      '/home/u/AI/projects/.dsh/pms.yml': '{"mcp": {"disable": ["arxiv"]}, "skills": {"disable": ["x"]}}',
      '/home/u/AI/projects/p/src/.dsh/pms.yml': '{"mcp": {"enable": ["arxiv"], "disable": ["tavily"]}}'
    }
  })
  const snapshot = buildLayers(CWD, { boundary: '$HOME', env: ENV, probe, parseDocument })
  assert.deepEqual(snapshot.effective.mcp.disable, ['tavily'])
  assert.deepEqual(snapshot.effective.skills.disable, ['x'])
})

test('an unreadable or malformed policy warns and contributes nothing', () => {
  const probe = probeFrom({ files: ['/home/u/AI/.dsh/pms.yml'] })
  const snapshot = buildLayers(CWD, { boundary: '$HOME', env: ENV, probe, parseDocument })
  assert.equal(snapshot.layers[0].policyPath, '/home/u/AI/.dsh/pms.yml')
  assert.equal(snapshot.layers[0].policy.inherit, undefined)
  assert.equal(snapshot.warnings.length, 1)
  assert.match(snapshot.warnings[0], /cannot be read/)
})

test('a JSON policy file is accepted by the injected parser', () => {
  const text = '{"mcp": {"disable": ["arxiv"]}}'
  const probe = probeFrom({ files: ['/home/u/AI/.dsh/pms.json'], text: { '/home/u/AI/.dsh/pms.json': text } })
  const snapshot = buildLayers(CWD, {
    boundary: '$HOME',
    env: ENV,
    probe,
    parseDocument: (source) => JSON.parse(source),
    policyFiles: ['.dsh/pms.json']
  })
  assert.deepEqual(snapshot.effective.mcp.disable, ['arxiv'])
})

test('without a boundary the snapshot degrades to the marker chain', () => {
  const probe = probeFrom({ dirs: ['/home/u/AI/projects/p/.git'] })
  const snapshot = buildLayers(CWD, { boundary: '', probe, parseDocument })
  assert.deepEqual(snapshot.layers.map((layer) => layer.id), ['/home/u/AI/projects/p', '/home/u/AI/projects/p/src'])
  assert.equal(snapshot.boundary, undefined)
})
