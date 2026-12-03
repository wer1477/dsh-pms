import assert from 'node:assert/strict'
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { parse as parseYaml } from 'yaml'
import { nodeProbe } from '../lib/chain.js'
import {
  collectInstructions,
  createInstructionsMount,
  fallbackRenderInstructions
} from '../lib/instructions.js'
import { buildLayers } from '../lib/layers.js'

/** A temporary directory removed after the test. */
function tempDir(t, prefix) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

/** Write one file, creating its parent directory. */
function writeFile(path, text) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text, 'utf8')
}

/** Touch a file so its metadata signature changes even on a coarse clock. */
function touch(path) {
  const stamp = new Date(Date.now() + 5000)
  utimesSync(path, stamp, stamp)
}

/** Resolved settings for a chain rooted at a temporary home. */
function settingsFor({ boundary, includeBoundary = false, maxDepth = 16, instructions = {} }) {
  return {
    boundary,
    rootMarkers: ['.git'],
    maxDepth,
    includeBoundary,
    policyFiles: ['.dsh/pms.yml'],
    mcpFiles: ['.dsh/mcp.yml'],
    skillDirs: ['.dsh/skills'],
    mcpLazyLoading: { enabled: true, eagerServers: [] },
    instructions: {
      enabled: true,
      maxBytes: 32768,
      maxSourceBytes: 1048576,
      order: 100,
      ...instructions
    }
  }
}

/** Build a probe answering from explicit sets and byte sizes. */
function probeFrom({ files = [], dirs = [], text = {} } = {}) {
  const fileSet = new Set(files)
  const dirSet = new Set(dirs)
  const texts = new Map(Object.entries(text))
  return {
    exists: (path) => fileSet.has(path) || dirSet.has(path),
    stat: (path) => {
      if (!fileSet.has(path)) return undefined
      return { size: Buffer.byteLength(texts.get(path) ?? '', 'utf8'), mtimeMs: 0 }
    },
    readText: (path) => {
      if (!texts.has(path)) throw new Error(`missing ${path}`)
      return texts.get(path)
    }
  }
}

/**
 * Fixture tree: home (boundary) → a → b → project (`.git`) → src.
 * @returns Directory records and a node probe.
 */
function fixture(t) {
  const root = tempDir(t, 'dsh-pms-stage3-')
  const home = join(root, 'home')
  const a = join(home, 'a')
  const b = join(a, 'b')
  const project = join(b, 'project')
  const src = join(project, 'src')
  for (const directory of [src, join(project, '.git')]) mkdirSync(directory, { recursive: true })
  const env = { HOME: home, DSH_HOME: join(root, 'dsh') }
  return { root, home, a, b, project, src, env, probe: nodeProbe() }
}

test('the prompt segment is the effective chain slice and honours cutoff and includeBoundary', (t) => {
  const tree = fixture(t)
  writeFile(join(tree.home, 'AGENTS.md'), 'BOUNDARY RULES')
  writeFile(join(tree.a, 'AGENTS.md'), 'LEVEL A')
  writeFile(join(tree.b, 'AGENTS.md'), 'LEVEL B')
  writeFile(join(tree.project, 'AGENTS.md'), 'SHIPPED PROJECT')
  writeFile(join(tree.src, 'AGENTS.md'), 'SHIPPED SRC')

  const env = tree.env
  const included = settingsFor({ boundary: tree.home, includeBoundary: true })
  const includedSnapshot = buildLayers(tree.src, { ...included, probe: tree.probe, parseDocument: parseYaml, env })
  const includedPrompt = collectInstructions(tree.src, included, {
    probe: tree.probe,
    layers: includedSnapshot.layers,
    projectRoot: includedSnapshot.projectRoot,
    env
  })
  assert.deepEqual(includedPrompt.directories, [tree.home, tree.a, tree.b])
  assert.equal(includedPrompt.rendered.text.includes('BOUNDARY RULES'), true)
  assert.equal(includedPrompt.rendered.text.includes('SHIPPED PROJECT'), false)
  assert.equal(includedPrompt.rendered.text.includes('SHIPPED SRC'), false)

  /* An isolation point inside the segment drops every farther level. */
  writeFile(join(tree.b, '.dsh', 'pms.yml'), JSON.stringify({ inherit: false }))
  const isolatedSnapshot = buildLayers(tree.src, { ...included, probe: tree.probe, parseDocument: parseYaml, env })
  assert.deepEqual(isolatedSnapshot.layers.map((layer) => layer.id), [tree.b, tree.project, tree.src])
  const isolatedPrompt = collectInstructions(tree.src, included, {
    probe: tree.probe,
    layers: isolatedSnapshot.layers,
    projectRoot: isolatedSnapshot.projectRoot,
    env
  })
  assert.deepEqual(isolatedPrompt.directories, [tree.b])
  assert.equal(isolatedPrompt.rendered.text.includes('LEVEL A'), false)
  assert.equal(isolatedPrompt.rendered.text.includes('BOUNDARY RULES'), false)
  assert.equal(isolatedPrompt.rendered.text.includes('LEVEL B'), true)
})

test('instructions.disable marks every candidate omitted without rendering text', (t) => {
  const tree = fixture(t)
  writeFile(join(tree.a, 'AGENTS.md'), 'LEVEL A')
  writeFile(join(tree.b, 'AGENTS.md'), 'LEVEL B')
  const settings = settingsFor({ boundary: tree.home, includeBoundary: true })
  writeFile(join(tree.a, '.dsh', 'pms.yml'), JSON.stringify({ instructions: { disable: true } }))
  const disabledSnapshot = buildLayers(tree.src, { ...settings, probe: tree.probe, parseDocument: parseYaml, env: tree.env })
  assert.equal(disabledSnapshot.effective.instructions.disable, true)

  const prompt = collectInstructions(tree.src, settings, {
    probe: tree.probe,
    layers: disabledSnapshot.layers,
    projectRoot: disabledSnapshot.projectRoot,
    env: tree.env
  })
  assert.equal(prompt.rendered.text, '')
  assert.equal(prompt.entries.length, 2)
  for (const entry of prompt.entries) {
    assert.equal(entry.status, 'omitted')
    assert.equal(entry.reason, 'disabled')
    assert.equal(entry.includedBytes, 0)
  }

})

test('per-layer instructions.order sorts the segment and keeps equal weights stable', (t) => {
  const tree = fixture(t)
  writeFile(join(tree.home, 'AGENTS.md'), 'BOUNDARY RULES')
  writeFile(join(tree.a, 'AGENTS.md'), 'LEVEL A')
  writeFile(join(tree.b, 'AGENTS.md'), 'LEVEL B')
  const settings = settingsFor({ boundary: tree.home, includeBoundary: true })

  const defaultSnapshot = buildLayers(tree.src, { ...settings, probe: tree.probe, parseDocument: parseYaml, env: tree.env })
  const defaultPrompt = collectInstructions(tree.src, settings, {
    probe: tree.probe,
    layers: defaultSnapshot.layers,
    projectRoot: defaultSnapshot.projectRoot,
    env: tree.env
  })
  assert.deepEqual(defaultPrompt.directories, [tree.home, tree.a, tree.b])

  writeFile(join(tree.home, '.dsh', 'pms.yml'), JSON.stringify({ instructions: { order: 20 } }))
  writeFile(join(tree.a, '.dsh', 'pms.yml'), JSON.stringify({ instructions: { order: 10 } }))
  writeFile(join(tree.b, '.dsh', 'pms.yml'), JSON.stringify({ instructions: { order: 10 } }))
  const weightedSnapshot = buildLayers(tree.src, { ...settings, probe: tree.probe, parseDocument: parseYaml, env: tree.env })
  const weightedPrompt = collectInstructions(tree.src, settings, {
    probe: tree.probe,
    layers: weightedSnapshot.layers,
    projectRoot: weightedSnapshot.projectRoot,
    env: tree.env
  })
  assert.deepEqual(weightedPrompt.directories, [tree.a, tree.b, tree.home])
  const text = weightedPrompt.rendered.text
  assert.ok(text.indexOf('LEVEL A') < text.indexOf('LEVEL B'))
  assert.ok(text.indexOf('LEVEL B') < text.indexOf('BOUNDARY RULES'))

  /* The legacy top-level alias still reorders the same block. */
  rmSync(join(tree.a, '.dsh', 'pms.yml'))
  rmSync(join(tree.b, '.dsh', 'pms.yml'))
  writeFile(join(tree.home, '.dsh', 'pms.yml'), JSON.stringify({ order: -5 }))
  const aliasSnapshot = buildLayers(tree.src, { ...settings, probe: tree.probe, parseDocument: parseYaml, env: tree.env })
  const aliasPrompt = collectInstructions(tree.src, settings, {
    probe: tree.probe,
    layers: aliasSnapshot.layers,
    projectRoot: aliasSnapshot.projectRoot,
    env: tree.env
  })
  assert.deepEqual(aliasPrompt.directories, [tree.home, tree.a, tree.b])
  assert.ok(aliasPrompt.rendered.text.indexOf('BOUNDARY RULES') < aliasPrompt.rendered.text.indexOf('LEVEL A'))
})

test('a prompt file that links a shipped instruction is deduplicated by canonical identity', async (t) => {
  let shipped
  try {
    shipped = await import('@deepseek-ai/dsh-agent-instructions')
  } catch {
    t.skip('@deepseek-ai/dsh-agent-instructions is not installed')
    return
  }
  if (typeof shipped.discoverBaselineInstructionFiles !== 'function') {
    t.skip('the installed package does not expose discovery')
    return
  }
  const tree = fixture(t)
  writeFile(join(tree.project, 'AGENTS.md'), 'SHIPPED RULE')
  writeFile(join(tree.a, 'CLAUDE.md'), 'UNIQUE ANCESTOR RULE')
  try {
    symlinkSync(join(tree.project, 'AGENTS.md'), join(tree.a, 'AGENTS.md'), 'file')
  } catch {
    t.skip('file symlinks are unavailable on this platform')
    return
  }

  const settings = settingsFor({ boundary: tree.home })
  const snapshot = buildLayers(tree.src, { ...settings, probe: tree.probe, parseDocument: parseYaml, env: tree.env })
  const prompt = collectInstructions(tree.src, settings, {
    probe: tree.probe,
    layers: snapshot.layers,
    projectRoot: snapshot.projectRoot,
    env: tree.env
  })

  const shippedFiles = await shipped.discoverBaselineInstructionFiles({
    cwd: tree.src,
    dshHome: tree.env.DSH_HOME,
    agentsHome: join(tree.root, 'agents'),
    projectRootMarkers: ['.git'],
    instructionFileCandidates: ['AGENTS.md', 'CLAUDE.md'],
    localInstructionFileCandidates: ['AGENTS.local.md', 'CLAUDE.local.md']
  })
  const identity = (path) => tree.probe.realpath(path)
  const shippedIdentities = new Set(shippedFiles.map((file) => identity(file.absolutePath)))
  const injected = prompt.entries.filter((entry) => entry.status !== 'omitted')
  for (const entry of injected) {
    assert.equal(
      shippedIdentities.has(identity(entry.absolutePath)),
      false,
      `${entry.absolutePath} is already injected by the shipped provider`
    )
  }
  const linked = prompt.entries.find((entry) => entry.absolutePath === join(tree.a, 'AGENTS.md'))
  assert.equal(linked.status, 'omitted')
  assert.equal(linked.reason, 'shipped-duplicate')
  const unique = prompt.entries.find((entry) => entry.absolutePath === join(tree.a, 'CLAUDE.md'))
  assert.equal(unique.status, 'included')
  assert.equal(prompt.rendered.text.includes('UNIQUE ANCESTOR RULE'), true)
  assert.equal(prompt.rendered.text.split('SHIPPED RULE').length - 1, 0, 'dsh-pms must not duplicate the shipped file')
})

test('budget statuses are exact for multibyte content and never split a code point', () => {
  const root = resolve(tmpdir(), 'dsh-pms-tests', 'instructions-stage3-budget')
  const home = join(root, 'home')
  const a = join(home, 'a')
  const project = join(a, 'project')
  const src = join(project, 'src')
  const broad = join(home, 'AGENTS.md')
  const specific = join(a, 'AGENTS.md')
  const emoji = '中文🙂'.repeat(400)
  const probe = probeFrom({
    files: [broad, specific],
    dirs: [join(project, '.git')],
    text: { [broad]: 'A'.repeat(1200), [specific]: emoji }
  })
  const settings = settingsFor({ boundary: home, includeBoundary: true, maxDepth: 8, instructions: { maxBytes: 700 } })
  const snapshot = buildLayers(src, { ...settings, probe, parseDocument: JSON.parse, env: { HOME: home } })
  const prompt = collectInstructions(src, settings, {
    probe,
    layers: snapshot.layers,
    projectRoot: snapshot.projectRoot,
    env: { HOME: home }
  })

  assert.ok(Buffer.byteLength(prompt.rendered.text, 'utf8') <= 700)
  assert.equal(prompt.rendered.text.includes('\uFFFD'), false)
  const broadEntry = prompt.entries.find((entry) => entry.absolutePath === broad)
  const specificEntry = prompt.entries.find((entry) => entry.absolutePath === specific)
  assert.equal(broadEntry.status, 'omitted')
  assert.equal(broadEntry.reason, 'budget')
  assert.equal(broadEntry.includedBytes, 0)
  assert.equal(specificEntry.status, 'truncated')
  assert.ok(specificEntry.includedBytes > 0)
  assert.ok(specificEntry.includedBytes < specificEntry.bytes)
  assert.ok(specificEntry.includedCharacters > 0)
  assert.equal(
    Buffer.byteLength(emoji.slice(0, specificEntry.includedCharacters), 'utf8'),
    specificEntry.includedBytes
  )
  assert.equal(prompt.rendered.counts.truncated, 1)
  assert.equal(prompt.rendered.counts.omitted, 1)

  /* A source-limit omission is reported separately from a budget omission. */
  const huge = 'B'.repeat(2000)
  const limitedProbe = probeFrom({
    files: [broad, specific],
    dirs: [join(project, '.git')],
    text: { [broad]: huge, [specific]: 'SMALL' }
  })
  const limitedSettings = settingsFor({ boundary: home, includeBoundary: true, maxDepth: 8, instructions: { maxSourceBytes: 1000 } })
  const limitedSnapshot = buildLayers(src, { ...limitedSettings, probe: limitedProbe, parseDocument: JSON.parse, env: { HOME: home } })
  const limitedPrompt = collectInstructions(src, limitedSettings, {
    probe: limitedProbe,
    layers: limitedSnapshot.layers,
    projectRoot: limitedSnapshot.projectRoot,
    env: { HOME: home }
  })
  const limited = limitedPrompt.entries.find((entry) => entry.absolutePath === broad)
  assert.equal(limited.status, 'omitted')
  assert.equal(limited.reason, 'source-limit')
})

test('the mount checks metadata before reading and recovers from edits, additions and read failures', (t) => {
  const tree = fixture(t)
  const file = join(tree.a, 'AGENTS.md')
  writeFile(file, 'FIRST VERSION')
  const base = nodeProbe()
  let reads = 0
  let failPath
  const probe = {
    ...base,
    readText(path) {
      reads += 1
      if (path === failPath) throw new Error('transient read failure')
      return base.readText(path)
    }
  }
  const settings = settingsFor({ boundary: tree.home, includeBoundary: true })
  const snapshot = buildLayers(tree.src, { ...settings, probe, parseDocument: parseYaml, env: tree.env })
  let renders = 0
  const render = (files, options) => {
    renders += 1
    return fallbackRenderInstructions(files, options.maxBytes)
  }
  let registered
  const mount = createInstructionsMount(settings, {
    probe,
    layers: snapshot.layers,
    projectRoot: snapshot.projectRoot,
    render
  })
  mount.apply({
    get: () => ({ get: () => tree.src }),
    logger: { warn() {} },
    systemPrompt: { section(spec) { registered = spec } }
  })
  const session = { header: { cwd: tree.src } }
  const text = () => registered.text({ agent: { session } })

  assert.match(text(), /FIRST VERSION/)
  assert.equal(reads, 1)
  assert.equal(renders, 1)

  /* A cache hit performs metadata stats only. */
  assert.match(text(), /FIRST VERSION/)
  assert.equal(reads, 1)
  assert.equal(renders, 1)

  /* A content edit invalidates the signature. */
  writeFile(file, 'SECOND VERSION')
  touch(file)
  assert.match(text(), /SECOND VERSION/)
  assert.equal(reads, 2)
  assert.equal(renders, 2)

  /* A new file changes the candidate metadata set. */
  const added = join(tree.b, 'AGENTS.md')
  writeFile(added, 'ADDED VERSION')
  assert.match(text(), /ADDED VERSION/)
  assert.equal(reads, 4)
  assert.equal(renders, 3)

  /* Deleting it invalidates again. */
  rmSync(added)
  assert.doesNotMatch(text(), /ADDED VERSION/)
  assert.equal(reads, 5)
  assert.equal(renders, 4)

  /* A failed read keeps the last good text and leaves the signature unset. */
  writeFile(file, 'THIRD VERSION')
  touch(file)
  failPath = file
  assert.match(text(), /SECOND VERSION/)
  assert.equal(renders, 4)
  assert.equal(reads, 6)

  failPath = undefined
  assert.match(text(), /THIRD VERSION/)
  assert.equal(renders, 5)
  assert.equal(reads, 7)
})

test('the fallback renderer reports exact multibyte budgets without replacement characters', () => {
  const root = resolve(tmpdir(), 'dsh-pms-tests', 'instructions-stage3-fallback')
  const home = join(root, 'home')
  const a = join(home, 'a')
  const project = join(a, 'project')
  const src = join(project, 'src')
  const broad = join(home, 'AGENTS.md')
  const specific = join(a, 'AGENTS.md')
  const emoji = '规则🙂'.repeat(500)
  const probe = probeFrom({
    files: [broad, specific],
    dirs: [join(project, '.git')],
    text: { [broad]: 'A'.repeat(1500), [specific]: emoji }
  })
  const settings = settingsFor({ boundary: home, includeBoundary: true, maxDepth: 8, instructions: { maxBytes: 640 } })
  const snapshot = buildLayers(src, { ...settings, probe, parseDocument: JSON.parse, env: { HOME: home } })
  const prompt = collectInstructions(src, settings, {
    probe,
    layers: snapshot.layers,
    projectRoot: snapshot.projectRoot,
    env: { HOME: home },
    render: fallbackRenderInstructions
  })
  assert.ok(Buffer.byteLength(prompt.rendered.text, 'utf8') <= 640)
  assert.equal(prompt.rendered.text.includes('\uFFFD'), false)
  assert.equal(prompt.rendered.text.includes('\uD83D'), true)
  const broadEntry = prompt.entries.find((entry) => entry.absolutePath === broad)
  const specificEntry = prompt.entries.find((entry) => entry.absolutePath === specific)
  assert.equal(broadEntry.status, 'omitted')
  assert.equal(broadEntry.reason, 'budget')
  assert.equal(specificEntry.status, 'truncated')
  assert.ok(specificEntry.includedBytes > 0)
  assert.equal(
    Buffer.byteLength(emoji.slice(0, specificEntry.includedCharacters), 'utf8'),
    specificEntry.includedBytes
  )
  assert.equal(prompt.rendered.text.includes('\uFFFD'), false)
})

test('a mount without a host snapshot still skips policy and body reads on a cache hit', (t) => {
  const tree = fixture(t)
  writeFile(join(tree.a, 'AGENTS.md'), 'CACHED BODY')
  writeFile(join(tree.a, '.dsh', 'pms.yml'), JSON.stringify({ instructions: { order: 0 } }))
  const base = nodeProbe()
  let reads = 0
  const probe = {
    ...base,
    readText(path) {
      reads += 1
      return base.readText(path)
    }
  }
  const settings = settingsFor({ boundary: tree.home, includeBoundary: true })
  let renders = 0
  const render = (files, options) => {
    renders += 1
    return fallbackRenderInstructions(files, options)
  }
  let registered
  const mount = createInstructionsMount(settings, { probe, render })
  mount.apply({
    get: () => ({ get: () => tree.src }),
    logger: { warn() {} },
    systemPrompt: { section(spec) { registered = spec } }
  })
  const session = { header: { cwd: tree.src } }
  const text = () => registered.text({ agent: { session } })

  assert.match(text(), /CACHED BODY/)
  const firstReads = reads
  assert.equal(renders, 1)
  assert.match(text(), /CACHED BODY/)
  assert.equal(reads, firstReads)
  assert.equal(renders, 1)

  /* A policy edit changes the layer decisions even though the cached snapshot
     was built before the file existed. */
  writeFile(join(tree.b, '.dsh', 'pms.yml'), JSON.stringify({ instructions: { order: -10 } }))
  writeFile(join(tree.b, 'AGENTS.md'), 'B LEVEL BODY')
  const reordered = text()
  assert.match(reordered, /B LEVEL BODY/)
  assert.ok(reordered.indexOf('B LEVEL BODY') < reordered.indexOf('CACHED BODY'))
  assert.equal(renders, 2)
})

test('hardlinked instruction files are deduplicated against shipped and sibling PMS layers by dev:ino', (t) => {
  const tree = fixture(t)
  const shippedFile = join(tree.project, 'AGENTS.md')
  writeFile(shippedFile, 'SHIPPED HARDLINK CONTENT')
  try {
    linkSync(shippedFile, join(tree.a, 'AGENTS.md'))
  } catch (error) {
    t.skip(`hardlinks unavailable: ${error.code ?? error.message}`)
    return
  }

  const pmsFile = join(tree.b, 'AGENTS.md')
  writeFile(pmsFile, 'PMS HARDLINK CONTENT')
  linkSync(pmsFile, join(tree.home, 'AGENTS.md'))

  const settings = settingsFor({ boundary: tree.home, includeBoundary: true })
  const result = collectInstructions(tree.src, settings, { probe: nodeProbe() })
  const byPath = new Map(result.entries.map((entry) => [entry.absolutePath, entry]))

  assert.equal(byPath.get(join(tree.a, 'AGENTS.md'))?.status, 'omitted')
  assert.equal(byPath.get(join(tree.a, 'AGENTS.md'))?.reason, 'shipped-duplicate')
  assert.equal(result.rendered.text.includes('SHIPPED HARDLINK CONTENT'), false)

  assert.equal(byPath.get(join(tree.home, 'AGENTS.md'))?.status, 'included')
  assert.equal(byPath.get(join(tree.b, 'AGENTS.md'))?.status, 'omitted')
  assert.equal(byPath.get(join(tree.b, 'AGENTS.md'))?.reason, 'duplicate')
  assert.equal(result.rendered.text.split('PMS HARDLINK CONTENT').length - 1, 1)
})
