import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { collectInstructions, fallbackRenderInstructions } from '../lib/instructions.js'
import { buildLayers } from '../lib/layers.js'

/* Root every path in the platform temp directory so the suite is identical on
   POSIX and Windows. The fake probe means no directory has to exist. */
const ROOT = resolve(tmpdir(), 'dsh-pms-tests', 'instructions')
const HOME = join(ROOT, 'home', 'u')
const AI = join(HOME, 'AI')
const PROJECTS = join(AI, 'projects')
const PROJECT = join(PROJECTS, 'p')
const SRC = join(PROJECT, 'src')

/** Build a probe answering from explicit sets. */
function probeFrom({ files = [], dirs = [], text = {} } = {}) {
  const fileSet = new Set(files)
  const dirSet = new Set(dirs)
  const texts = new Map(Object.entries(text))
  return {
    exists: (path) => fileSet.has(path) || dirSet.has(path),
    stat: (path) => (fileSet.has(path) ? { size: texts.get(path)?.length ?? 0, mtimeMs: 0 } : undefined),
    readText: (path) => {
      if (!texts.has(path)) throw new Error(`missing ${path}`)
      return texts.get(path)
    }
  }
}

/**
 * Settings shaped like index.js produces.
 * @param overrides - optional nested instruction overrides.
 * @returns Resolved settings.
 */
function settingsFor(overrides = {}) {
  return {
    boundary: '$HOME',
    rootMarkers: ['.git'],
    maxDepth: 16,
    includeBoundary: false,
    policyFiles: ['.dsh/pms.yml'],
    env: { HOME },
    instructions: {
      enabled: true,
      maxBytes: 32768,
      maxSourceBytes: 1048576,
      order: 100,
      ...overrides
    }
  }
}

test('files above the project root are rendered broadest first', () => {
  const aiFile = join(AI, 'AGENTS.md')
  const projectsFile = join(PROJECTS, 'AGENTS.md')
  const probe = probeFrom({
    files: [aiFile, projectsFile],
    dirs: [join(PROJECT, '.git')],
    text: { [aiFile]: 'AI RULES', [projectsFile]: 'PROJECTS RULES' }
  })
  const collected = collectInstructions(SRC, settingsFor(), { probe, parseDocument: JSON.parse })
  assert.deepEqual(collected.directories, [AI, PROJECTS])
  assert.deepEqual(collected.files.map((file) => file.absolutePath), [aiFile, projectsFile])
  assert.match(collected.rendered.text, /AI RULES/)
  assert.match(collected.rendered.text, /PROJECTS RULES/)
  assert.equal(collected.cutoff, undefined)
  assert.equal(collected.rendered.truncated, false)
})

test('inherit: false at the project root drops every ancestor instruction', () => {
  const aiFile = join(AI, 'AGENTS.md')
  const projectsFile = join(PROJECTS, 'AGENTS.md')
  const policyPath = join(PROJECT, '.dsh', 'pms.yml')
  const probe = probeFrom({
    files: [aiFile, projectsFile, policyPath],
    dirs: [join(PROJECT, '.git')],
    text: {
      [aiFile]: 'AI RULES',
      [projectsFile]: 'PROJECTS RULES',
      [policyPath]: '{"inherit": false}'
    }
  })
  const collected = collectInstructions(SRC, settingsFor(), { probe, parseDocument: JSON.parse })
  assert.equal(collected.cutoff, PROJECT)
  assert.deepEqual(collected.directories, [])
  assert.deepEqual(collected.files, [])
  assert.equal(collected.rendered.text, '')
})

test('inherit: false above the project root keeps the declaring level only', () => {
  const aiFile = join(AI, 'AGENTS.md')
  const projectsFile = join(PROJECTS, 'AGENTS.md')
  const policyPath = join(PROJECTS, '.dsh', 'pms.yml')
  const probe = probeFrom({
    files: [aiFile, projectsFile, policyPath],
    dirs: [join(PROJECT, '.git')],
    text: {
      [aiFile]: 'AI RULES',
      [projectsFile]: 'PROJECTS RULES',
      [policyPath]: '{"inherit": false}'
    }
  })
  const collected = collectInstructions(SRC, settingsFor(), { probe, parseDocument: JSON.parse })
  assert.equal(collected.cutoff, PROJECTS)
  assert.deepEqual(collected.directories, [PROJECTS])
  assert.deepEqual(collected.files.map((file) => file.absolutePath), [projectsFile])
  assert.doesNotMatch(collected.rendered.text, /AI RULES/)
  assert.match(collected.rendered.text, /PROJECTS RULES/)
})

test('prebuilt layers produce the same cutoff as a fresh policy read', () => {
  const aiFile = join(AI, 'AGENTS.md')
  const projectsFile = join(PROJECTS, 'AGENTS.md')
  const policyPath = join(PROJECTS, '.dsh', 'pms.yml')
  const probe = probeFrom({
    files: [aiFile, projectsFile, policyPath],
    dirs: [join(PROJECT, '.git')],
    text: { [aiFile]: 'AI', [projectsFile]: 'PROJECTS', [policyPath]: '{"inherit": false}' }
  })
  const settings = settingsFor()
  const snapshot = buildLayers(SRC, { ...settings, probe, parseDocument: JSON.parse })
  const fromLayers = collectInstructions(SRC, settings, { probe, layers: snapshot.layers })
  const fromPolicies = collectInstructions(SRC, settings, { probe, parseDocument: JSON.parse })
  assert.deepEqual(fromLayers.directories, [PROJECTS])
  assert.deepEqual(fromLayers.files.map((file) => file.absolutePath), [projectsFile])
  assert.equal(fromLayers.cutoff, fromPolicies.cutoff)
  assert.equal(fromLayers.signature, fromPolicies.signature)
})

test('instructions.disable blanks the runtime text but keeps the panel rows', () => {
  const aiFile = join(AI, 'AGENTS.md')
  const probe = probeFrom({ files: [aiFile], dirs: [join(PROJECT, '.git')], text: { [aiFile]: 'AI' } })
  const collected = collectInstructions(SRC, settingsFor(), {
    probe,
    parseDocument: JSON.parse,
    disabled: true
  })
  assert.equal(collected.rendered.text, '')
  assert.equal(collected.files.length, 1)
  assert.match(collected.signature, /^pms-instructions-v2\n1\n/)
})

test('a policy-level instructions.disable is honoured without an explicit option', () => {
  const projectsFile = join(PROJECTS, 'AGENTS.md')
  const policyPath = join(PROJECTS, '.dsh', 'pms.yml')
  const probe = probeFrom({
    files: [projectsFile, policyPath],
    dirs: [join(PROJECT, '.git')],
    text: { [projectsFile]: 'PROJECTS RULES', [policyPath]: '{"instructions": {"disable": true}}' }
  })
  const collected = collectInstructions(SRC, settingsFor(), { probe, parseDocument: JSON.parse })
  assert.equal(collected.files.length, 1)
  assert.equal(collected.rendered.text, '')
  assert.match(collected.signature, /^pms-instructions-v2\n1\n/)

  const snapshot = buildLayers(SRC, { ...settingsFor(), probe, parseDocument: JSON.parse })
  const fromLayers = collectInstructions(SRC, settingsFor(), { probe, layers: snapshot.layers })
  assert.equal(fromLayers.rendered.text, '')
})

test('the 32768-byte budget is enforced', () => {
  const broad = join(AI, 'AGENTS.md')
  const specific = join(PROJECTS, 'AGENTS.md')
  const probe = probeFrom({
    files: [broad, specific],
    dirs: [join(PROJECT, '.git')],
    text: { [broad]: 'A'.repeat(2000), [specific]: 'B'.repeat(2000) }
  })
  const collected = collectInstructions(SRC, settingsFor({ maxBytes: 700 }), { probe, parseDocument: JSON.parse })
  assert.equal(Buffer.byteLength(collected.rendered.text, 'utf8') <= 700, true)
  assert.equal(collected.rendered.truncated, true)
  assert.equal(collected.rendered.omitted, true)
  assert.match(collected.rendered.text, /Workspace instruction budget 700 bytes/)
})

test('the signature changes when a policy starts cutting inheritance', () => {
  const aiFile = join(AI, 'AGENTS.md')
  const policyPath = join(PROJECT, '.dsh', 'pms.yml')
  const first = collectInstructions(SRC, settingsFor(), {
    probe: probeFrom({ files: [aiFile], dirs: [join(PROJECT, '.git')], text: { [aiFile]: 'AI' } }),
    parseDocument: JSON.parse
  })
  const second = collectInstructions(SRC, settingsFor(), {
    probe: probeFrom({
      files: [aiFile, policyPath],
      dirs: [join(PROJECT, '.git')],
      text: { [aiFile]: 'AI', [policyPath]: '{"inherit": false}' }
    }),
    parseDocument: JSON.parse
  })
  assert.notEqual(first.signature, second.signature)
  assert.deepEqual(second.directories, [])
})

test('fallbackRenderInstructions returns empty text for an empty chain and fits multibyte content', () => {
  assert.equal(fallbackRenderInstructions([], 100).text, '')
  const files = [{ displayPath: '/project/AGENTS.md', content: '中文规则'.repeat(1000) }]
  const rendered = fallbackRenderInstructions(files, 512)
  assert.equal(Buffer.byteLength(rendered.text, 'utf8') <= 512, true)
  assert.equal(rendered.truncated.length, 1)
  assert.equal(rendered.text.includes('\uFFFD'), false)
})
