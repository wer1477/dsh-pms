import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { buildLayers, cutoffOfLayers, inheritanceCutoff } from '../lib/layers.js'

/* Paths are built with `join` and rooted in the platform temp directory, so the
   same expectations hold on POSIX and Windows. */
const ROOT = resolve(tmpdir(), 'dsh-pms-tests', 'layers')
const HOME = join(ROOT, 'home', 'u')
const AI = join(HOME, 'AI')
const PROJECTS = join(AI, 'projects')
const PROJECT = join(PROJECTS, 'p')
const SRC = join(PROJECT, 'src')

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
const ENV = { HOME }
const CWD = SRC

test('every level reports its depth and the files it contributes', () => {
  const probe = probeFrom({
    files: [
      join(AI, 'AGENTS.md'),
      join(AI, '.dsh', 'mcp.yml'),
      join(PROJECTS, 'AGENTS.md'),
      join(SRC, 'CLAUDE.md')
    ],
    dirs: [join(PROJECTS, '.dsh', 'skills'), join(SRC, '.agents', 'skills')]
  })
  const snapshot = buildLayers(CWD, { boundary: '$HOME', env: ENV, probe, parseDocument })
  assert.equal(snapshot.boundary, resolve(HOME))
  assert.deepEqual(
    snapshot.layers.map((layer) => [layer.id, layer.depth]),
    [
      [AI, 3],
      [PROJECTS, 2],
      [PROJECT, 1],
      [SRC, 0]
    ]
  )
  assert.deepEqual(snapshot.layers[0].contributions.instructions.map((entry) => entry.path), [join(AI, 'AGENTS.md')])
  assert.deepEqual(snapshot.layers[0].contributions.mcp, [{ path: join(AI, '.dsh', 'mcp.yml'), size: 0, mtimeMs: 0 }])
  assert.deepEqual(snapshot.layers[1].contributions.skills, [join(PROJECTS, '.dsh', 'skills')])
  assert.deepEqual(snapshot.layers[3].contributions.instructionsLocal, [])
})

test('inherit: false drops every farther level, keeping the declaring one', () => {
  const policyPath = join(PROJECT, '.dsh', 'pms.yml')
  const probe = probeFrom({
    files: [join(AI, 'AGENTS.md'), policyPath, join(PROJECT, 'AGENTS.md')],
    text: { [policyPath]: '{"inherit": false, "order": 9}' }
  })
  const snapshot = buildLayers(CWD, { boundary: '$HOME', env: ENV, probe, parseDocument })
  assert.deepEqual(snapshot.layers.map((layer) => layer.id), [PROJECT, SRC])
  assert.equal(snapshot.layers[0].policy.inherit, false)
  assert.equal(snapshot.effective.order, 9)
})

test('inheritanceCutoff reports the nearest cutoff above the working directory', () => {
  const policyPath = join(PROJECT, '.dsh', 'pms.yml')
  const probe = probeFrom({
    files: [policyPath],
    text: { [policyPath]: '{"inherit": false}' }
  })
  const cutoff = inheritanceCutoff(CWD, { boundary: '$HOME', env: ENV, probe, parseDocument })
  assert.equal(cutoff.directory, PROJECT)
  assert.equal(cutoff.policyPath, policyPath)
  assert.deepEqual(cutoff.warnings, [])
})

test('cutoffOfLayers recognizes the declaring level after a build', () => {
  const policyPath = join(PROJECT, '.dsh', 'pms.yml')
  const probe = probeFrom({ files: [policyPath], text: { [policyPath]: '{"inherit": false}' } })
  const snapshot = buildLayers(CWD, { boundary: '$HOME', env: ENV, probe, parseDocument })
  assert.deepEqual(cutoffOfLayers(snapshot.layers), { directory: PROJECT, policyPath })
  assert.equal(cutoffOfLayers([]), undefined)
})

test('policies merge nearest-first with accumulating disables', () => {
  const farPolicy = join(PROJECTS, '.dsh', 'pms.yml')
  const nearPolicy = join(SRC, '.dsh', 'pms.yml')
  const probe = probeFrom({
    files: [farPolicy, nearPolicy],
    text: {
      [farPolicy]: '{"mcp": {"disable": ["arxiv"]}, "skills": {"disable": ["x"]}}',
      [nearPolicy]: '{"mcp": {"enable": ["arxiv"], "disable": ["tavily"]}}'
    }
  })
  const snapshot = buildLayers(CWD, { boundary: '$HOME', env: ENV, probe, parseDocument })
  assert.deepEqual(snapshot.effective.mcp.disable, ['tavily'])
  assert.deepEqual(snapshot.effective.skills.disable, ['x'])
})

test('an unreadable or malformed policy warns and contributes nothing', () => {
  const policyPath = join(AI, '.dsh', 'pms.yml')
  const probe = probeFrom({ files: [policyPath] })
  const snapshot = buildLayers(CWD, { boundary: '$HOME', env: ENV, probe, parseDocument })
  assert.equal(snapshot.layers[0].policyPath, policyPath)
  assert.equal(snapshot.layers[0].policy.inherit, undefined)
  assert.equal(snapshot.warnings.length, 1)
  assert.match(snapshot.warnings[0], /cannot be read/)
})

test('a JSON policy file is accepted by the injected parser', () => {
  const policyPath = join(AI, '.dsh', 'pms.json')
  const text = '{"mcp": {"disable": ["arxiv"]}}'
  const probe = probeFrom({ files: [policyPath], text: { [policyPath]: text } })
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
  const probe = probeFrom({ dirs: [join(PROJECT, '.git')] })
  const snapshot = buildLayers(CWD, { boundary: '', probe, parseDocument })
  assert.deepEqual(snapshot.layers.map((layer) => layer.id), [PROJECT, SRC])
  assert.equal(snapshot.boundary, undefined)
})
