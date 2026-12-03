import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { test } from 'node:test'
import { parse as parseYaml } from 'yaml'
import { nodeProbe } from '../lib/chain.js'
import { collectInstructions } from '../lib/instructions.js'
import { buildLayers } from '../lib/layers.js'
import { collectMcpServers } from '../lib/mcp.js'
import { PmsPanelGateway } from '../lib/panel.js'
import { isSameOrChild } from '../lib/platform.js'
import { skillRootsFor } from '../lib/skills.js'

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

/**
 * Create a directory link. Windows needs an explicit junction type for an
 * absolute directory target; POSIX uses a normal directory symlink.
 * @returns True when the link could be created.
 */
function linkDirectory(target, path) {
  try {
    symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir')
    return true
  } catch {
    return false
  }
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

/** Gateway-shaped object: the RPC helpers do not need a live Typert service. */
function gatewayFor({ settings, env }) {
  const gateway = Object.create(PmsPanelGateway.prototype)
  gateway.settings = settings
  gateway.env = env
  gateway.dshHome = resolve(env.DSH_HOME)
  gateway.ctx = {
    get: () => undefined,
    loader: { entries: () => [] }
  }
  gateway.parseDocument = (text) => parseYaml(text)
  return gateway
}

/** Whether a path sits at or below a directory. */
function inside(candidate, directory) {
  return isSameOrChild(candidate, resolve(directory))
}

test('an external symlink into the boundary never inherits the link parents', (t) => {
  const root = tempDir(t, 'dsh-pms-boundary-link-')
  const home = join(root, 'home')
  const ai = join(home, 'AI')
  const project = join(ai, 'project')
  const src = join(project, 'src')
  const outside = join(root, 'outside')
  mkdirSync(src, { recursive: true })
  mkdirSync(join(src, '.git'), { recursive: true })
  mkdirSync(outside, { recursive: true })
  const link = join(outside, 'link')
  if (!linkDirectory(project, link)) {
    t.skip('directory links are unavailable on this platform')
    return
  }

  /* Boundary-external content that must never enter the chain. */
  writeFile(join(outside, 'AGENTS.md'), 'OUTSIDE PROMPT')
  writeFile(join(outside, '.dsh', 'mcp.yml'), JSON.stringify({
    servers: [{ serverName: 'outside', transport: 'streamable-http', url: 'https://outside.example/mcp' }]
  }))
  mkdirSync(join(outside, '.dsh', 'skills', 'outside'), { recursive: true })

  /* Real content reached through the link. */
  writeFile(join(ai, 'AGENTS.md'), 'AI PROMPT')
  writeFile(join(project, 'AGENTS.md'), 'PROJECT PROMPT')
  writeFile(join(src, '.dsh', 'mcp.yml'), JSON.stringify({
    servers: [{ serverName: 'inside', transport: 'streamable-http', url: 'https://inside.example/mcp' }]
  }))
  mkdirSync(join(src, '.dsh', 'skills', 'inside'), { recursive: true })

  const cwd = join(link, 'src')
  const probe = nodeProbe()
  const settings = settingsFor({ boundary: home })
  const snapshot = buildLayers(cwd, {
    ...settings,
    probe,
    parseDocument: parseYaml,
    env: { HOME: home, DSH_HOME: join(root, 'dsh') }
  })

  assert.deepEqual(
    snapshot.layers.map((layer) => layer.id),
    [ai, project, src]
  )
  for (const layer of snapshot.layers) {
    assert.equal(inside(layer.id, home), true, `${layer.id} must stay inside the boundary`)
    assert.equal(layer.id.startsWith(resolve(outside) + sep), false)
  }
  assert.equal(
    snapshot.layers.find((layer) => layer.id === project)?.displayPath,
    join(link),
    'the resolved level keeps the display path the user reached it through'
  )
  assert.equal(
    snapshot.layers.find((layer) => layer.id === src)?.displayPath,
    cwd
  )

  const prompt = collectInstructions(cwd, settings, {
    probe,
    layers: snapshot.layers,
    projectRoot: snapshot.projectRoot,
    env: { HOME: home }
  })
  assert.equal(prompt.rendered.text.includes('OUTSIDE PROMPT'), false)
  assert.equal(prompt.rendered.text.includes('AI PROMPT'), true)
  assert.equal(prompt.rendered.text.includes('PROJECT PROMPT'), true)
  for (const entry of prompt.entries) assert.equal(inside(entry.absolutePath, home), true)

  const mcp = collectMcpServers(snapshot.layers, {
    probe,
    parseYaml,
    env: { HOME: home, DSH_HOME: join(root, 'dsh') }
  })
  assert.deepEqual(mcp.entries.map((entry) => entry.serverName), ['inside'])

  const roots = skillRootsFor(cwd, {
    ...settings,
    probe,
    parseDocument: parseYaml,
    env: { HOME: home, DSH_HOME: join(root, 'dsh') }
  })
  assert.ok(roots.some((skillRoot) => skillRoot.path === join(src, '.dsh', 'skills')))
  for (const skillRoot of roots) {
    assert.equal(skillRoot.path.startsWith(resolve(outside) + sep), false)
    assert.equal(inside(skillRoot.path, home), true)
  }

  const gateway = gatewayFor({
    settings: { ...settings, globalConfig: { path: join(root, 'dsh', 'pms.yml'), boundary: home, includeBoundary: false, sources: {} } },
    env: { HOME: home, DSH_HOME: join(root, 'dsh') }
  })
  return gateway.statusAt(cwd).then((panel) => {
    assert.equal(panel.ok, true)
    for (const layer of panel.inheritanceChain) assert.equal(inside(layer.dir, home), true)
    for (const row of panel.instructions.rows) assert.equal(inside(row.path, home), true)
    assert.deepEqual(panel.mcp.map((row) => row.server), ['inside'])
  })
})

test('an internal symlink that resolves outside is not treated as inside the boundary', (t) => {
  const root = tempDir(t, 'dsh-pms-boundary-outlink-')
  const home = join(root, 'home')
  const project = join(home, 'project')
  const outside = join(root, 'outside')
  const outsideSrc = join(outside, 'src')
  mkdirSync(project, { recursive: true })
  mkdirSync(outsideSrc, { recursive: true })
  mkdirSync(join(outsideSrc, '.git'), { recursive: true })
  const link = join(project, 'link')
  if (!linkDirectory(outside, link)) {
    t.skip('directory links are unavailable on this platform')
    return
  }

  writeFile(join(home, 'AGENTS.md'), 'HOME LEAK')
  writeFile(join(home, '.dsh', 'mcp.yml'), JSON.stringify({
    servers: [{ serverName: 'home', transport: 'streamable-http', url: 'https://home.example/mcp' }]
  }))
  mkdirSync(join(home, '.dsh', 'skills', 'home'), { recursive: true })
  writeFile(join(outside, 'AGENTS.md'), 'OUTSIDE OWN PROMPT')

  const cwd = join(link, 'src')
  const probe = nodeProbe()
  const settings = settingsFor({ boundary: home })
  const env = { HOME: home, DSH_HOME: join(root, 'dsh') }
  const snapshot = buildLayers(cwd, { ...settings, probe, parseDocument: parseYaml, env })

  /* The cwd resolves outside the boundary, so the boundary rule does not apply.
     The marker chain belongs to the real project outside, never to the boundary
     spelling of the path. */
  assert.deepEqual(snapshot.layers.map((layer) => layer.id), [outsideSrc])
  for (const layer of snapshot.layers) assert.equal(inside(layer.id, home), false)
  assert.equal(snapshot.projectRoot, outsideSrc)

  const prompt = collectInstructions(cwd, settings, {
    probe,
    layers: snapshot.layers,
    projectRoot: snapshot.projectRoot,
    env
  })
  assert.equal(prompt.rendered.text.includes('HOME LEAK'), false)
  assert.deepEqual(prompt.directories, [])

  const gateway = gatewayFor({
    settings: { ...settings, globalConfig: { path: join(root, 'dsh', 'pms.yml'), boundary: home, includeBoundary: false, sources: {} } },
    env
  })
  return gateway.statusAt(cwd).then((panel) => {
    assert.equal(panel.ok, true)
    assert.equal(panel.boundary.mode, 'marker')
    for (const layer of panel.inheritanceChain) assert.equal(inside(layer.dir, home), false)
    for (const row of panel.instructions.rows) assert.equal(inside(row.path, home), false)
  })
})

test('cwd equal to the boundary keeps one level and never walks above it', async (t) => {
  const root = tempDir(t, 'dsh-pms-boundary-equal-')
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  /* A marker above the boundary would otherwise let a marker walk escape it. */
  mkdirSync(join(root, '.git'), { recursive: true })
  writeFile(join(home, 'AGENTS.md'), 'HOME RULES')
  writeFile(join(root, 'AGENTS.md'), 'ABOVE BOUNDARY')

  const probe = nodeProbe()
  const env = { HOME: home, DSH_HOME: join(root, 'dsh') }
  for (const includeBoundary of [false, true]) {
    const settings = settingsFor({ boundary: home, includeBoundary })
    const snapshot = buildLayers(home, { ...settings, probe, parseDocument: parseYaml, env })
    assert.deepEqual(snapshot.layers.map((layer) => layer.id), [resolve(home)])
    assert.deepEqual(snapshot.chain.map((layer) => layer.id), [resolve(home)])
    assert.equal(snapshot.projectRoot, resolve(root))
    /* The shipped provider owns root..cwd, so dsh-pms owns no prompt level. */
    const prompt = collectInstructions(home, settings, {
      probe,
      layers: snapshot.layers,
      projectRoot: snapshot.projectRoot,
      env
    })
    assert.deepEqual(prompt.directories, [])
    assert.equal(prompt.rendered.text.includes('ABOVE BOUNDARY'), false)

    const gateway = gatewayFor({
      settings: { ...settings, globalConfig: { path: join(root, 'dsh', 'pms.yml'), boundary: home, includeBoundary, sources: {} } },
      env
    })
    const panel = await gateway.statusAt(home)
    assert.equal(panel.ok, true)
    assert.equal(panel.boundary.mode, 'boundary')
    assert.deepEqual(panel.inheritanceChain.map((layer) => layer.dir), [resolve(home)])
  }
})

test('maxDepth is applied once from cwd and bounds the prompt segment too', (t) => {
  const root = tempDir(t, 'dsh-pms-boundary-depth-')
  const home = join(root, 'home')
  const a = join(home, 'a')
  const b = join(a, 'b')
  const c = join(b, 'c')
  const src = join(c, 'src')
  mkdirSync(src, { recursive: true })
  mkdirSync(join(c, '.git'), { recursive: true })
  writeFile(join(a, 'AGENTS.md'), 'LEVEL A')
  writeFile(join(b, 'AGENTS.md'), 'LEVEL B')
  writeFile(join(c, 'AGENTS.md'), 'SHIPPED C')
  writeFile(join(src, 'AGENTS.md'), 'SHIPPED SRC')

  const probe = nodeProbe()
  const env = { HOME: home, DSH_HOME: join(root, 'dsh') }
  const settings = settingsFor({ boundary: home, maxDepth: 2 })
  const snapshot = buildLayers(src, { ...settings, probe, parseDocument: parseYaml, env })
  assert.deepEqual(snapshot.layers.map((layer) => layer.id), [b, c, src])

  const prompt = collectInstructions(src, settings, {
    probe,
    layers: snapshot.layers,
    projectRoot: snapshot.projectRoot,
    env
  })
  assert.deepEqual(prompt.directories, [b])
  assert.equal(prompt.rendered.text.includes('LEVEL A'), false)
  assert.equal(prompt.rendered.text.includes('LEVEL B'), true)
  assert.equal(prompt.rendered.text.includes('SHIPPED C'), false)
  assert.equal(prompt.rendered.text.includes('SHIPPED SRC'), false)
})

test('without a marker dsh-pms owns the ancestors above cwd and includeBoundary adds the boundary', (t) => {
  const root = tempDir(t, 'dsh-pms-boundary-nomarker-')
  const home = join(root, 'home')
  const a = join(home, 'a')
  const project = join(a, 'project')
  const src = join(project, 'src')
  mkdirSync(src, { recursive: true })
  writeFile(join(home, 'AGENTS.md'), 'BOUNDARY RULES')
  writeFile(join(a, 'AGENTS.md'), 'LEVEL A')
  writeFile(join(project, 'AGENTS.md'), 'LEVEL PROJECT')
  writeFile(join(src, 'AGENTS.md'), 'SHIPPED CWD')

  const probe = nodeProbe()
  const env = { HOME: home, DSH_HOME: join(root, 'dsh') }
  const excluded = settingsFor({ boundary: home, includeBoundary: false })
  const excludedSnapshot = buildLayers(src, { ...excluded, probe, parseDocument: parseYaml, env })
  assert.equal(excludedSnapshot.projectRoot, undefined)
  const excludedPrompt = collectInstructions(src, excluded, {
    probe,
    layers: excludedSnapshot.layers,
    projectRoot: excludedSnapshot.projectRoot,
    env
  })
  assert.deepEqual(excludedPrompt.directories, [a, project])
  assert.equal(excludedPrompt.rendered.text.includes('BOUNDARY RULES'), false)
  assert.equal(excludedPrompt.rendered.text.includes('SHIPPED CWD'), false)

  const included = settingsFor({ boundary: home, includeBoundary: true })
  const includedSnapshot = buildLayers(src, { ...included, probe, parseDocument: parseYaml, env })
  const includedPrompt = collectInstructions(src, included, {
    probe,
    layers: includedSnapshot.layers,
    projectRoot: includedSnapshot.projectRoot,
    env
  })
  assert.deepEqual(includedPrompt.directories, [home, a, project])
  assert.equal(includedPrompt.rendered.text.includes('BOUNDARY RULES'), true)
  assert.equal(includedPrompt.rendered.text.includes('SHIPPED CWD'), false)
})

test('an ancestor marker invisible to the shipped lexical walk is still injected', (t) => {
  const root = tempDir(t, 'dsh-pms-boundary-hidden-root-')
  const home = join(root, 'home')
  const ai = join(home, 'AI')
  const project = join(ai, 'project')
  const src = join(project, 'src')
  const outside = join(root, 'outside')
  mkdirSync(src, { recursive: true })
  /* The marker is on the canonical chain but not on the lexical path the
     shipped provider walks, so the shipped provider treats cwd as its root. */
  mkdirSync(join(ai, '.git'), { recursive: true })
  mkdirSync(outside, { recursive: true })
  const link = join(outside, 'link')
  if (!linkDirectory(project, link)) {
    t.skip('directory links are unavailable on this platform')
    return
  }
  writeFile(join(ai, 'AGENTS.md'), 'AI HIDDEN ROOT RULE')
  writeFile(join(project, 'AGENTS.md'), 'PROJECT RULE')
  writeFile(join(src, 'AGENTS.md'), 'SHIPPED SRC')

  const cwd = join(link, 'src')
  const probe = nodeProbe()
  const settings = settingsFor({ boundary: home })
  const env = { HOME: home, DSH_HOME: join(root, 'dsh') }
  const snapshot = buildLayers(cwd, { ...settings, probe, parseDocument: parseYaml, env })
  assert.equal(snapshot.projectRoot, ai)

  const prompt = collectInstructions(cwd, settings, {
    probe,
    layers: snapshot.layers,
    projectRoot: snapshot.projectRoot,
    env
  })
  /* The shipped lexical walk starts at cwd, so it owns only src. The canonical
     root and project levels must not disappear just because the marker is
     invisible to that walk. */
  assert.deepEqual(prompt.directories, [ai, project])
  assert.equal(prompt.rendered.text.includes('AI HIDDEN ROOT RULE'), true)
  assert.equal(prompt.rendered.text.includes('PROJECT RULE'), true)
  assert.equal(prompt.rendered.text.includes('SHIPPED SRC'), false)
})
