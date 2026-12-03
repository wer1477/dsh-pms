import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { parse as parseYaml } from 'yaml'
import { readGlobalConfig } from '../lib/global-config.js'
import { PmsPanelGateway } from '../lib/panel.js'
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

/** A JSON document; JSON is valid YAML, so the YAML parsers accept it. */
function documentText(value) {
  return JSON.stringify(value, null, 2)
}

/** Gateway-shaped object: the RPC helpers do not need a live Typert service. */
function gatewayFor({ settings, env, onConfigChanged }) {
  const gateway = Object.create(PmsPanelGateway.prototype)
  gateway.settings = settings
  gateway.env = env
  gateway.dshHome = resolve(env.DSH_HOME)
  gateway.ctx = {
    get: () => undefined,
    loader: { entries: () => [] }
  }
  gateway.parseDocument = (text) => parseYaml(text)
  gateway.onConfigChanged = onConfigChanged
  return gateway
}

/** Resolved settings for a chain rooted at a temporary home. */
function settingsFor({ dshHome, boundary = '$HOME', includeBoundary = false, policyFiles = ['.dsh/pms.yml'] }) {
  return {
    boundary,
    rootMarkers: ['.git'],
    maxDepth: 8,
    includeBoundary,
    policyFiles,
    mcpFiles: ['.dsh/mcp.yml'],
    skillDirs: ['.dsh/skills'],
    mcpLazyLoading: { enabled: true, eagerServers: [] },
    instructions: { enabled: false, maxBytes: 4096 },
    globalConfig: {
      path: join(dshHome, 'pms.yml'),
      boundary,
      includeBoundary,
      sources: { boundary: 'global', includeBoundary: 'global' }
    }
  }
}

/**
 * Build the fixture tree:
 *
 *   home (boundary)
 *     projects
 *       proj
 *         src (cwd, .git marker)
 */
function fixture(t) {
  const root = tempDir(t, 'dsh-pms-inherit-')
  const home = join(root, 'home')
  const projects = join(home, 'projects')
  const proj = join(projects, 'proj')
  const src = join(proj, 'src')
  const dshHome = join(root, 'dsh')
  mkdirSync(projects, { recursive: true })
  mkdirSync(proj, { recursive: true })
  mkdirSync(src, { recursive: true })
  mkdirSync(join(src, '.git'), { recursive: true })
  const env = { HOME: home, DSH_HOME: dshHome }
  writeFile(join(dshHome, 'pms.yml'), documentText({ boundary: '$HOME', includeBoundary: false }))
  return { root, home, projects, proj, src, dshHome, env }
}

test('snapshot reports the boundary and the full chain including cut levels', async (t) => {
  const tree = fixture(t)
  writeFile(join(tree.projects, 'AGENTS.md'), '# far\n')
  writeFile(join(tree.projects, '.dsh', 'mcp.yml'), documentText({
    servers: [{ serverName: 'far', transport: 'streamable-http', url: 'https://far.example/mcp' }]
  }))
  mkdirSync(join(tree.projects, '.dsh', 'skills', 'far'), { recursive: true })
  writeFile(join(tree.projects, '.dsh', 'pms.yml'), documentText({ order: 5 }))
  writeFile(join(tree.proj, '.dsh', 'pms.yml'), documentText({ inherit: false }))
  writeFile(join(tree.src, '.dsh', 'mcp.yml'), documentText({
    servers: [{ serverName: 'near', transport: 'streamable-http', url: 'https://near.example/mcp' }]
  }))
  mkdirSync(join(tree.src, '.dsh', 'skills', 'near'), { recursive: true })

  const settings = settingsFor({ dshHome: tree.dshHome, includeBoundary: true })
  const gateway = gatewayFor({ settings, env: tree.env })
  const snapshot = await gateway.statusAt(tree.src)

  assert.equal(snapshot.ok, true)
  assert.equal(snapshot.boundary.raw, '$HOME')
  assert.equal(snapshot.boundary.path, resolve(tree.home))
  assert.equal(snapshot.boundary.includeBoundary, true)
  assert.equal(snapshot.boundary.mode, 'boundary')
  assert.equal(snapshot.boundary.source, 'global')
  assert.equal(snapshot.boundary.sourcePath, join(tree.dshHome, 'pms.yml'))

  const chain = snapshot.inheritanceChain
  assert.deepEqual(chain.map((layer) => layer.dir), [tree.src, tree.proj, tree.projects, tree.home])
  assert.deepEqual(chain.map((layer) => layer.depth), [0, 1, null, null])
  assert.deepEqual(chain.map((layer) => layer.active), [true, true, false, false])
  assert.deepEqual(chain.map((layer) => layer.cutOff), [false, false, true, true])
  assert.deepEqual(chain.map((layer) => layer.isolated), [false, true, false, false])
  assert.deepEqual(chain.map((layer) => layer.isBoundary), [false, false, false, true])

  const [current, cutoff, far, boundary] = chain
  assert.equal(current.policyPath, null)
  assert.deepEqual(current.config, { instructions: false, mcp: true, skills: true, policy: false })
  assert.equal(cutoff.policyPath, join(tree.proj, '.dsh', 'pms.yml'))
  assert.deepEqual(cutoff.config, { instructions: false, mcp: false, skills: false, policy: true })
  assert.equal(far.policyPath, join(tree.projects, '.dsh', 'pms.yml'))
  assert.deepEqual(far.config, { instructions: true, mcp: true, skills: true, policy: true })
  assert.deepEqual(boundary.config, { instructions: false, mcp: false, skills: false, policy: false })

  /* The kept layers are still the ones the adapters consume. */
  assert.deepEqual(snapshot.layers.map((layer) => layer.id), [tree.proj, tree.src])
  assert.deepEqual(snapshot.mcp.map((row) => row.server), ['near'])
})

test('snapshot reports marker mode when no boundary is configured', async (t) => {
  const tree = fixture(t)
  const settings = settingsFor({ dshHome: tree.dshHome, boundary: '' })
  settings.globalConfig.sources.boundary = 'default'
  const gateway = gatewayFor({ settings, env: tree.env })
  const snapshot = await gateway.statusAt(tree.src)

  assert.equal(snapshot.ok, true)
  assert.equal(snapshot.boundary.raw, '')
  assert.equal(snapshot.boundary.path, null)
  assert.equal(snapshot.boundary.mode, 'marker')
  assert.equal(snapshot.boundary.source, 'default')
  assert.equal(snapshot.boundary.sourcePath, null)
  /* The nearest `.git` is `src` itself, so only the working directory is a level. */
  assert.deepEqual(snapshot.inheritanceChain.map((layer) => layer.dir), [tree.src])
  assert.equal(snapshot.inheritanceChain[0].isBoundary, false)
})

test('setBoundary saves a concrete directory, hot reloads and returns a snapshot', async (t) => {
  const tree = fixture(t)
  writeFile(join(tree.dshHome, 'pms.yml'), documentText({
    boundary: '$HOME',
    includeBoundary: false,
    mcpLazyLoading: { enabled: false, eagerServers: ['exa'] }
  }))
  let reloads = 0
  const settings = settingsFor({ dshHome: tree.dshHome })
  const gateway = gatewayFor({
    settings,
    env: tree.env,
    onConfigChanged: async () => {
      reloads += 1
    }
  })
  const result = await gateway.setBoundary({ boundary: tree.projects, includeBoundary: false }, tree.src)

  assert.equal(result.ok, true)
  assert.equal(result.path, join(tree.dshHome, 'pms.yml'))
  assert.equal(reloads, 1)
  const read = readGlobalConfig(tree.env)
  assert.equal(read.config.boundary, tree.projects)
  assert.equal(read.config.includeBoundary, false)
  /* Unknown-to-the-writer fields survive the panel edit. */
  assert.deepEqual(read.config.mcpLazyLoading, { enabled: false, eagerServers: ['exa'] })
  assert.equal(gateway.settings.boundary, tree.projects)
  assert.equal(gateway.settings.globalConfig.sources.boundary, 'global')
  /* `index.js#reload` compares this pre-write snapshot with the re-read file to
     decide whether live Agents need a remount. If the writer had already copied
     the new value in, the reload would look like a no-op and the new boundary
     would never reach the running sessions. */
  assert.equal(gateway.settings.globalConfig.boundary, '$HOME')

  assert.equal(result.snapshot.ok, true)
  assert.equal(result.snapshot.boundary.raw, tree.projects)
  assert.equal(result.snapshot.boundary.path, resolve(tree.projects))
  assert.equal(result.snapshot.boundary.mode, 'boundary')
  assert.deepEqual(result.snapshot.inheritanceChain.map((layer) => layer.dir), [tree.src, tree.proj])
})

test('setBoundary accepts $HOME and toggles includeBoundary', async (t) => {
  const tree = fixture(t)
  let reloads = 0
  const settings = settingsFor({ dshHome: tree.dshHome })
  const gateway = gatewayFor({
    settings,
    env: tree.env,
    onConfigChanged: async () => {
      reloads += 1
    }
  })

  const excluded = await gateway.setBoundary('$HOME', false, tree.src)
  assert.equal(excluded.ok, true)
  assert.equal(excluded.snapshot.boundary.path, resolve(tree.home))
  assert.equal(excluded.snapshot.boundary.includeBoundary, false)
  assert.ok(!excluded.snapshot.inheritanceChain.some((layer) => layer.isBoundary))

  const included = await gateway.setBoundary({ boundary: '$HOME', includeBoundary: true, cwdChoice: tree.src })
  assert.equal(included.ok, true)
  assert.equal(readGlobalConfig(tree.env).config.boundary, '$HOME')
  assert.equal(readGlobalConfig(tree.env).config.includeBoundary, true)
  assert.equal(included.snapshot.boundary.includeBoundary, true)
  const boundary = included.snapshot.inheritanceChain.find((layer) => layer.isBoundary)
  assert.equal(boundary.dir, resolve(tree.home))
  assert.equal(boundary.depth, 3)
  assert.equal(reloads, 2)
})

test('setBoundary falls back to .git marker mode on an empty string', async (t) => {
  const tree = fixture(t)
  /* Move the marker up one level, so the marker walk from `src` visits
     `proj` too instead of stopping at the working directory itself. */
  rmSync(join(tree.src, '.git'), { recursive: true, force: true })
  mkdirSync(join(tree.projects, '.git'), { recursive: true })
  const gateway = gatewayFor({ settings: settingsFor({ dshHome: tree.dshHome }), env: tree.env })
  const result = await gateway.setBoundary('', false, tree.src)

  assert.equal(result.ok, true)
  assert.equal(readGlobalConfig(tree.env).config.boundary, '')
  assert.equal(result.snapshot.boundary.raw, '')
  assert.equal(result.snapshot.boundary.path, null)
  assert.equal(result.snapshot.boundary.mode, 'marker')
  assert.deepEqual(
    result.snapshot.inheritanceChain.map((layer) => layer.dir),
    [tree.src, tree.proj, tree.projects]
  )
})

test('setBoundary rejects a missing path, a file and invalid arguments before writing', async (t) => {
  const tree = fixture(t)
  const file = join(tree.root, 'not-a-directory.txt')
  writeFile(file, 'x')
  let reloads = 0
  const gateway = gatewayFor({
    settings: settingsFor({ dshHome: tree.dshHome }),
    env: tree.env,
    onConfigChanged: async () => {
      reloads += 1
    }
  })
  const before = readGlobalConfig(tree.env)
  assert.equal(before.config.boundary, '$HOME')

  const missing = await gateway.setBoundary(join(tree.root, 'missing'), false, tree.src)
  assert.equal(missing.ok, false)
  assert.match(missing.error, /does not exist/)

  const notDirectory = await gateway.setBoundary(file, false, tree.src)
  assert.equal(notDirectory.ok, false)
  assert.match(notDirectory.error, /not a directory/)

  const wrongType = await gateway.setBoundary(42, false, tree.src)
  assert.equal(wrongType.ok, false)
  assert.match(wrongType.error, /must be a string/)

  const wrongInclude = await gateway.setBoundary(tree.projects, 'yes', tree.src)
  assert.equal(wrongInclude.ok, false)
  assert.match(wrongInclude.error, /must be a boolean/)

  assert.equal(reloads, 0)
  assert.equal(readGlobalConfig(tree.env).config.boundary, '$HOME')
})

test('setLayerInherit isolates a layer while preserving its other policy fields', async (t) => {
  const tree = fixture(t)
  const policyPath = join(tree.proj, '.dsh', 'pms.yml')
  writeFile(policyPath, `inherit: true
version: 1
order: 42
instructions:
  disable: false
mcp:
  disable:
    - arxiv
    - tavily
  enable:
    - exa
skills:
  disable:
    - legacy
`)
  let reloads = 0
  const reloadCalls = []
  const settings = settingsFor({ dshHome: tree.dshHome })
  const gateway = gatewayFor({
    settings,
    env: tree.env,
    onConfigChanged: async (options) => {
      reloads += 1
      reloadCalls.push(options)
    }
  })

  const isolated = await gateway.setLayerInherit(tree.proj, false, tree.src)
  assert.equal(isolated.ok, true)
  assert.equal(isolated.path, policyPath)
  assert.equal(isolated.inherit, false)
  assert.equal(reloads, 1)
  /* A layer policy write does not touch `$DSH_HOME/pms.yml`, so the host reload
     must be told to remount even though the global comparison would match. */
  assert.equal(reloadCalls[0].force, true)
  assert.deepEqual(reloadCalls[0].kinds, ['all'])
  assert.equal(isolated.snapshot.ok, true)
  assert.deepEqual(isolated.snapshot.layers.map((layer) => layer.id), [tree.proj, tree.src])
  const cutoff = isolated.snapshot.inheritanceChain.find((layer) => layer.dir === tree.proj)
  assert.equal(cutoff.isolated, true)
  assert.equal(cutoff.active, true)
  const above = isolated.snapshot.inheritanceChain.find((layer) => layer.dir === tree.projects)
  assert.equal(above.active, false)
  assert.equal(above.cutOff, true)
  assert.equal(above.depth, null)

  let document = parseYaml(readFileSync(policyPath, 'utf8'))
  assert.equal(document.inherit, false)
  assert.equal(document.version, 1)
  assert.equal(document.order, 42)
  assert.deepEqual(document.instructions, { disable: false })
  assert.deepEqual(document.mcp, { disable: ['arxiv', 'tavily'], enable: ['exa'] })
  assert.deepEqual(document.skills, { disable: ['legacy'] })

  const restored = await gateway.setLayerInherit(tree.proj, true, tree.src)
  assert.equal(restored.ok, true)
  assert.equal(restored.inherit, true)
  assert.equal(reloads, 2)
  assert.deepEqual(restored.snapshot.layers.map((layer) => layer.id), [tree.projects, tree.proj, tree.src])
  assert.equal(restored.snapshot.inheritanceChain.find((layer) => layer.dir === tree.proj).isolated, false)

  document = parseYaml(readFileSync(policyPath, 'utf8'))
  assert.equal(Object.hasOwn(document, 'inherit'), false)
  assert.equal(document.order, 42)
  assert.deepEqual(document.mcp, { disable: ['arxiv', 'tavily'], enable: ['exa'] })
  assert.deepEqual(document.skills, { disable: ['legacy'] })
})

test('isolation truncates MCP, skills and instructions above the declaring layer', async (t) => {
  const tree = fixture(t)
  /* The `.git` marker sits at `src`, so `projects` and `proj` are both
     "above the project root" and therefore visible to the instruction adapter. */
  writeFile(join(tree.projects, 'AGENTS.md'), '# far instructions\n')
  writeFile(join(tree.proj, 'AGENTS.md'), '# near instructions\n')
  writeFile(join(tree.projects, '.dsh', 'mcp.yml'), documentText({
    servers: [{ serverName: 'far', transport: 'streamable-http', url: 'https://far.example/mcp' }]
  }))
  writeFile(join(tree.src, '.dsh', 'mcp.yml'), documentText({
    servers: [{ serverName: 'near', transport: 'streamable-http', url: 'https://near.example/mcp' }]
  }))
  mkdirSync(join(tree.projects, '.dsh', 'skills', 'far'), { recursive: true })
  mkdirSync(join(tree.src, '.dsh', 'skills', 'near'), { recursive: true })

  const settings = settingsFor({ dshHome: tree.dshHome })
  const gateway = gatewayFor({ settings, env: tree.env })
  const before = await gateway.statusAt(tree.src)
  assert.deepEqual(before.mcp.map((row) => row.server), ['far', 'near'])
  assert.deepEqual(
    before.instructions.rows.map((row) => row.path),
    [join(tree.projects, 'AGENTS.md'), join(tree.proj, 'AGENTS.md')]
  )
  const rootsBefore = skillRootsFor(tree.src, {
    boundary: '$HOME',
    policyFiles: settings.policyFiles,
    skillDirs: settings.skillDirs,
    parseDocument: gateway.parseDocument,
    env: tree.env
  })
  assert.ok(rootsBefore.some((root) => root.path === join(tree.projects, '.dsh', 'skills')))

  const isolated = await gateway.setLayerInherit(tree.proj, false, tree.src)
  assert.equal(isolated.ok, true)
  const after = isolated.snapshot

  assert.deepEqual(after.mcp.map((row) => row.server), ['near'])
  assert.deepEqual(after.instructions.rows.map((row) => row.path), [join(tree.proj, 'AGENTS.md')])
  assert.equal(after.instructions.cutoff, tree.proj)
  assert.ok(!after.layers.some((layer) => layer.id === tree.projects))

  const rootsAfter = skillRootsFor(tree.src, {
    boundary: '$HOME',
    policyFiles: settings.policyFiles,
    skillDirs: settings.skillDirs,
    parseDocument: gateway.parseDocument,
    env: tree.env
  })
  assert.ok(!rootsAfter.some((root) => root.path === join(tree.projects, '.dsh', 'skills')))
  assert.ok(rootsAfter.some((root) => root.path === join(tree.src, '.dsh', 'skills')))
})

test('setLayerInherit refuses invalid layers, malformed policies and non-boolean input', async (t) => {
  const tree = fixture(t)
  let reloads = 0
  const gateway = gatewayFor({
    settings: settingsFor({ dshHome: tree.dshHome }),
    env: tree.env,
    onConfigChanged: async () => {
      reloads += 1
    }
  })

  const missing = await gateway.setLayerInherit(join(tree.root, 'missing'), false, tree.src)
  assert.equal(missing.ok, false)
  assert.match(missing.error, /does not exist/)

  const file = join(tree.root, 'file.txt')
  writeFile(file, 'x')
  const notDirectory = await gateway.setLayerInherit(file, false, tree.src)
  assert.equal(notDirectory.ok, false)
  assert.match(notDirectory.error, /not a directory/)

  const emptyDir = await gateway.setLayerInherit('', false, tree.src)
  assert.equal(emptyDir.ok, false)
  assert.match(emptyDir.error, /dir is required/)

  const wrongInherit = await gateway.setLayerInherit(tree.proj, 'yes', tree.src)
  assert.equal(wrongInherit.ok, false)
  assert.match(wrongInherit.error, /must be a boolean/)

  const malformed = join(tree.proj, '.dsh', 'pms.yml')
  writeFile(malformed, 'inherit: [unclosed\n')
  const before = readFileSync(malformed, 'utf8')
  const broken = await gateway.setLayerInherit(tree.proj, false, tree.src)
  assert.equal(broken.ok, false)
  assert.match(broken.error, /cannot be parsed/)
  assert.equal(readFileSync(malformed, 'utf8'), before)
  assert.equal(reloads, 0)
})

test('setLayerInherit keeps JSON policy files valid JSON', async (t) => {
  const tree = fixture(t)
  const policyPath = join(tree.proj, '.dsh', 'pms.json')
  writeFile(policyPath, documentText({ order: 3, mcp: { disable: ['arxiv'] } }))
  const settings = settingsFor({
    dshHome: tree.dshHome,
    policyFiles: ['.dsh/pms.yml', '.dsh/pms.json']
  })
  const gateway = gatewayFor({ settings, env: tree.env })
  const result = await gateway.setLayerInherit(tree.proj, false, tree.src)

  assert.equal(result.ok, true)
  assert.equal(result.path, policyPath)
  const document = JSON.parse(readFileSync(policyPath, 'utf8'))
  assert.equal(document.inherit, false)
  assert.equal(document.order, 3)
  assert.deepEqual(document.mcp, { disable: ['arxiv'] })
})

test('a failed reload is reported but the boundary write stays committed', async (t) => {
  const tree = fixture(t)
  const gateway = gatewayFor({
    settings: settingsFor({ dshHome: tree.dshHome }),
    env: tree.env,
    onConfigChanged: async () => {
      throw new Error('remount failed')
    }
  })
  const result = await gateway.setBoundary(tree.projects, false, tree.src)

  assert.equal(result.ok, true)
  assert.match(result.reloadError, /remount failed/)
  assert.equal(readGlobalConfig(tree.env).config.boundary, tree.projects)
  assert.equal(result.snapshot.ok, true)
})

test('setDisabled forces a remount and preserves the rest of the layer policy', async (t) => {
  const tree = fixture(t)
  const policyPath = join(tree.proj, '.dsh', 'pms.yml')
  writeFile(policyPath, documentText({ order: 4, mcp: { disable: ['keep'] } }))
  let reloadOptions
  const gateway = gatewayFor({
    settings: settingsFor({ dshHome: tree.dshHome }),
    env: tree.env,
    onConfigChanged: async (options) => {
      reloadOptions = options
    }
  })

  const result = await gateway.setDisabled('mcp', 'arxiv', true, tree.src)
  assert.equal(result.ok, true)
  assert.equal(result.path, policyPath)
  /* Without the forced remount the write would not reach the running mounts. */
  assert.equal(reloadOptions.force, true)
  assert.deepEqual(reloadOptions.kinds, ['mcp'])
  const document = parseYaml(readFileSync(policyPath, 'utf8'))
  assert.deepEqual(document.mcp.disable, ['arxiv', 'keep'])
  assert.equal(document.order, 4)
})

test('the panel reports every prompt file as included, truncated or omitted', async (t) => {
  const tree = fixture(t)
  writeFile(join(tree.projects, 'AGENTS.md'), 'A'.repeat(1000))
  writeFile(join(tree.proj, 'AGENTS.md'), 'B'.repeat(1000))
  const settings = settingsFor({ dshHome: tree.dshHome })
  const budget = Math.max(400, 3 * Buffer.byteLength(join(tree.proj, 'AGENTS.md'), 'utf8') + 320)
  settings.instructions = { enabled: true, maxBytes: budget, maxSourceBytes: 1048576, order: 100 }
  const gateway = gatewayFor({ settings, env: tree.env })
  const snapshot = await gateway.statusAt(tree.src)

  assert.equal(snapshot.ok, true)
  const rows = snapshot.instructions.rows
  assert.deepEqual(rows.map((row) => row.path), [
    join(tree.projects, 'AGENTS.md'),
    join(tree.proj, 'AGENTS.md')
  ])
  assert.deepEqual(rows.map((row) => row.status), ['omitted', 'truncated'])
  assert.deepEqual(rows.map((row) => row.reason), ['budget', 'budget'])
  assert.equal(rows[0].includedBytes, 0)
  assert.equal(rows[0].included, false)
  assert.ok(rows[1].includedBytes > 0)
  assert.ok(rows[1].includedBytes < rows[1].bytes)
  assert.equal(rows[1].included, false)
  assert.equal(snapshot.instructions.truncated, true)
  assert.equal(snapshot.instructions.omitted, true)
  assert.deepEqual(snapshot.instructions.counts, { included: 0, truncated: 1, omitted: 1 })
  assert.ok(snapshot.instructions.renderedBytes <= budget)
})

test('the panel keeps a budget-omitted prompt file out of the included state', async (t) => {
  const tree = fixture(t)
  writeFile(join(tree.projects, 'AGENTS.md'), 'A'.repeat(2000))
  writeFile(join(tree.proj, 'AGENTS.md'), 'B'.repeat(2000))
  writeFile(join(tree.src, 'AGENTS.md'), 'SHIPPED')
  const settings = settingsFor({ dshHome: tree.dshHome })
  settings.instructions = { enabled: true, maxBytes: 300, maxSourceBytes: 1048576, order: 100 }
  const gateway = gatewayFor({ settings, env: tree.env })
  const snapshot = await gateway.statusAt(tree.src)
  const rows = snapshot.instructions.rows
  for (const row of rows) {
    assert.notEqual(row.status, 'included')
    assert.equal(row.included, false)
  }
  assert.equal(snapshot.instructions.counts.included, 0)
  assert.ok(snapshot.instructions.counts.omitted >= 1)
})
