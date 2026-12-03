#!/usr/bin/env node
/**
 * Verify the published tarball in an isolated project.
 *
 * The script runs `npm pack`, inspects the archive, then installs the tarball
 * together with two DSH peer sets:
 *
 * - `minimum`: the lowest DSH version declared by `engines.dsh`;
 * - `current`: the exact versions resolved in this checkout's `node_modules`.
 *
 * Each install imports the plugin and its layer engine from the installed
 * package, builds a real layered workspace and reports the result as JSON.
 *
 * @module dsh-pms/scripts/verify-package-install
 */
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const TAR = process.platform === 'win32' ? 'tar.exe' : 'tar'

/**
 * Run one command and return stdout.
 * @param command - executable.
 * @param args - arguments.
 * @param options - `child_process` options.
 * @returns Trimmed stdout.
 */
function run(command, args, options = {}) {
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/iu.test(command)) {
    /* Node cannot exec a .cmd shim directly on Windows; cmd.exe needs the
       complete quoted command line. */
    const line = [command, ...args].map((part) => `"${String(part).replaceAll('"', '""')}"`).join(' ')
    return execFileSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], {
      encoding: 'utf8',
      windowsVerbatimArguments: true,
      ...options
    }).trim()
  }
  return execFileSync(command, args, { encoding: 'utf8', ...options }).trim()
}

/**
 * Read a JSON file.
 * @param path - absolute path.
 * @returns Parsed value.
 */
function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

/**
 * Parse CLI flags.
 * @param argv - `process.argv.slice(2)`.
 * @returns `{ tarball, modes, keep }`.
 */
function parseArgs(argv) {
  const options = { tarball: undefined, modes: [], keep: false }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    const value = argv[index + 1]
    if (flag === '--tarball') {
      if (value === undefined) throw new Error('--tarball requires a path')
      options.tarball = resolve(value)
      index += 1
    } else if (flag === '--mode') {
      if (value !== 'minimum' && value !== 'current') throw new Error('--mode must be minimum or current')
      options.modes.push(value)
      index += 1
    } else if (flag === '--keep') {
      options.keep = true
    } else if (flag === '--help' || flag === '-h') {
      process.stdout.write('usage: node scripts/verify-package-install.mjs [--tarball <file>] [--mode minimum|current] [--keep]\n')
      process.exit(0)
    } else {
      throw new Error(`unknown argument ${JSON.stringify(flag)}`)
    }
  }
  if (options.modes.length === 0) options.modes = ['minimum', 'current']
  return options
}

/**
 * Minimum DSH version from the package's engine range.
 * @param manifest - parsed `package.json`.
 * @returns The lowest version in the range.
 */
function minimumDshVersion(manifest) {
  const range = manifest.engines?.dsh
  if (typeof range !== 'string') throw new Error('package.json must declare engines.dsh')
  const match = range.match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/u)
  if (match === null) throw new Error(`cannot derive a minimum DSH version from ${JSON.stringify(range)}`)
  return match[0]
}

/**
 * Build the peer dependency set for one mode.
 * @param manifest - package manifest.
 * @param mode - `minimum` or `current`.
 * @returns `{ dshVersion, versions }`.
 */
function peerVersions(manifest, mode) {
  const minimum = minimumDshVersion(manifest)
  const versions = {}
  for (const name of Object.keys(manifest.peerDependencies ?? {}).sort()) {
    if (name.startsWith('@deepseek-ai/dsh-')) {
      versions[name] = mode === 'minimum' ? minimum : installedVersion(name)
    } else if (mode === 'current') {
      versions[name] = installedVersion(name)
    }
  }
  return { dshVersion: mode === 'minimum' ? minimum : installedVersion('@deepseek-ai/dsh-skill'), versions }
}

/**
 * Read the version installed in the checkout.
 * @param name - package name.
 * @returns Exact version.
 */
function installedVersion(name) {
  const path = join(ROOT, 'node_modules', ...name.split('/'), 'package.json')
  if (!existsSync(path)) throw new Error(`the checkout does not resolve ${name}; run npm install first`)
  return readJson(path).version
}

/**
 * Inspect the tarball's file list.
 * @param tarball - absolute tarball path.
 * @returns `{ entries, forbidden, missing }`.
 */
function inspectTarball(tarball) {
  const entries = run(TAR, ['-tzf', tarball]).split(/\r?\n/u).filter(Boolean)
  const forbidden = entries.filter((entry) =>
    entry === 'package/docs/REPAIR-PLAN.md'
    || entry.startsWith('package/test/')
    || entry.startsWith('package/DevLog/')
    || entry.startsWith('package/market/')
    || entry.startsWith('package/scripts/')
    || entry.startsWith('package/.github/'))
  const required = [
    'package/package.json',
    'package/index.js',
    'package/client.js',
    'package/cordis.patch.yml',
    'package/lib/layers.js',
    'package/docs/DETAIL.md',
    'package/README.md',
    'package/LICENSE'
  ]
  const missing = required.filter((entry) => !entries.includes(entry))
  if (forbidden.length > 0) {
    throw new Error(`the tarball contains unpublished files:\n${forbidden.join('\n')}`)
  }
  if (missing.length > 0) {
    throw new Error(`the tarball is missing runtime files:\n${missing.join('\n')}`)
  }
  if (entries.includes('package/docs/REPAIR-PLAN.md')) {
    throw new Error('the internal repair plan must not be published')
  }
  const packed = readJson(join(ROOT, 'package.json'))
  if (packed.files.includes('docs')) throw new Error('package.json must not publish the whole docs directory')
  return { entries: entries.length, forbidden, missing }
}

/**
 * The verification module executed inside an installed project.
 * It is written as source so Node resolves `dsh-pms` from that project.
 */
const VERIFIER = String.raw`
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const packagePath = require.resolve('dsh-pms/package.json')
const packageRoot = dirname(packagePath)
const manifest = JSON.parse(readFileSync(packagePath, 'utf8'))
const plugin = await import('dsh-pms')
const { buildLayers } = await import(pathToFileURL(join(packageRoot, 'lib/layers.js')).href)
const { collectMcpServers } = await import(pathToFileURL(join(packageRoot, 'lib/mcp.js')).href)
const { nodeProbe } = await import(pathToFileURL(join(packageRoot, 'lib/chain.js')).href)
const { parse: parseYaml } = await import('yaml')

assert.equal(plugin.name, 'pms')
assert.equal(typeof plugin.Config, 'function')
assert.equal(typeof plugin.apply, 'function')
const settings = plugin.resolveSettings({ boundary: '$HOME', mcpLazyLoading: { enabled: false } })
assert.equal(settings.boundary, '$HOME')
assert.equal(settings.mcpLazyLoading.enabled, false)

const root = join(process.cwd(), 'workspace')
const home = join(root, 'home')
const cwd = join(root, 'repo')
mkdirSync(join(cwd, '.git'), { recursive: true })
mkdirSync(join(cwd, '.dsh', 'skills', 'smoke'), { recursive: true })
mkdirSync(join(root, 'dsh'), { recursive: true })
writeFileSync(join(cwd, 'AGENTS.md'), '# smoke project\n\nInstalled package works.\n')
writeFileSync(join(cwd, '.dsh', 'skills', 'smoke', 'SKILL.md'), '---\nname: smoke\ndescription: smoke skill\n---\n\nbody\n')
writeFileSync(join(cwd, '.dsh', 'pms.yml'), 'version: 1\ninstructions:\n  order: 7\nmcp:\n  disable:\n    - disabled\n')
writeFileSync(join(cwd, '.dsh', 'mcp.yml'), 'servers:\n  - serverName: smoke\n    description: smoke server\n    transport: stdio\n    command: node\n    args: ["-e", ""]\n  - serverName: disabled\n    transport: stdio\n    command: node\n    args: ["-e", ""]\n')

const env = { HOME: home, DSH_HOME: join(root, 'dsh') }
const snapshot = buildLayers(cwd, {
  boundary: '',
  rootMarkers: ['.git'],
  maxDepth: 8,
  includeBoundary: false,
  policyFiles: ['.dsh/pms.yml'],
  mcpFiles: ['.dsh/mcp.yml'],
  skillDirs: ['.dsh/skills', '.agents/skills'],
  probe: nodeProbe(),
  parseDocument: (text) => parseYaml(text),
  env
})
assert.equal(snapshot.layers.length, 1)
assert.equal(snapshot.effective.order, 7)
assert.deepEqual(snapshot.effective.mcp.disable, ['disabled'])
const contributions = snapshot.layers[0].contributions
assert.equal(contributions.instructions.length, 1)
assert.equal(contributions.skills.length, 1)
assert.equal(contributions.skills[0], join(cwd, '.dsh', 'skills'))
const collected = collectMcpServers(snapshot.layers, {
  probe: nodeProbe(),
  parseYaml: (text) => parseYaml(text),
  env
})
const serverNames = collected.entries.map((entry) => entry.serverName).sort()
assert.deepEqual(serverNames, ['disabled', 'smoke'])

for (const forbidden of ['docs/REPAIR-PLAN.md', 'test', 'DevLog', 'market', 'scripts']) {
  assert.equal(
    await import('node:fs').then(({ existsSync }) => existsSync(join(packageRoot, forbidden))),
    false,
    forbidden + ' must not be installed from the tarball'
  )
}
for (const required of ['docs/DETAIL.md', 'README.md', 'LICENSE', 'client.js', 'cordis.patch.yml']) {
  assert.equal(
    await import('node:fs').then(({ existsSync }) => existsSync(join(packageRoot, required))),
    true,
    required + ' must be installed from the tarball'
  )
}

process.stdout.write(JSON.stringify({
  packageVersion: manifest.version,
  enginesDsh: manifest.engines.dsh,
  layerCount: snapshot.layers.length,
  instructionOrder: snapshot.effective.order,
  mcpServers: serverNames,
  skillRoots: contributions.skills.map((path) => path.startsWith(cwd) ? path.slice(cwd.length + 1) : path)
}))
`

/**
 * Install and verify one peer set.
 * @param options - command options.
 * @param manifest - package manifest.
 * @param tarball - tarball path.
 * @param mode - peer mode.
 * @returns Evidence object.
 */
function verifyMode(options, manifest, tarball, mode) {
  const directory = mkdtempSync(join(tmpdir(), `dsh-pms-install-${mode}-`))
  try {
    const cache = join(directory, 'npm-cache')
    const { dshVersion, versions } = peerVersions(manifest, mode)
    cpSync(tarball, join(directory, 'dsh-pms.tgz'))
    writeFileSync(join(directory, 'package.json'), `${JSON.stringify({
      name: `dsh-pms-install-${mode}`,
      private: true,
      type: 'module',
      dependencies: { 'dsh-pms': 'file:dsh-pms.tgz', ...versions }
    }, null, 2)}\n`)
    writeFileSync(join(directory, 'verify.mjs'), VERIFIER)
    run(NPM, ['install', '--no-audit', '--no-fund', '--ignore-scripts', '--cache', cache], {
      cwd: directory,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    const installed = installedVersionIn(directory, 'dsh-pms')
    if (installed !== manifest.version) {
      throw new Error(`installed dsh-pms ${installed}, expected ${manifest.version}`)
    }
    for (const [name, expected] of Object.entries(versions)) {
      const actual = installedVersionIn(directory, name)
      if (actual !== expected) throw new Error(`installed ${name} ${actual}, expected ${expected}`)
    }
    const output = run(process.execPath, ['verify.mjs'], { cwd: directory })
    const evidence = JSON.parse(output)
    return { mode, dshVersion, versions, ...evidence }
  } finally {
    if (options.keep) process.stderr.write(`kept ${directory}\n`)
    else rmSync(directory, { recursive: true, force: true })
  }
}

/**
 * Read one installed package version.
 * @param directory - project directory.
 * @param name - package name.
 * @returns Version.
 */
function installedVersionIn(directory, name) {
  return readJson(join(directory, 'node_modules', ...name.split('/'), 'package.json')).version
}

/**
 * Pack the repository once.
 * @param destination - directory for the archive.
 * @returns Tarball path.
 */
function pack(destination) {
  mkdirSync(destination, { recursive: true })
  const cache = join(destination, 'npm-cache')
  const output = run(NPM, ['pack', '--json', '--pack-destination', destination, '--cache', cache], { cwd: ROOT })
  const parsed = JSON.parse(output)
  const filename = parsed[0]?.filename
  if (typeof filename !== 'string') throw new Error(`npm pack did not report a tarball: ${output}`)
  return join(destination, filename)
}

let scratch
let keepScratch = false
try {
  const options = parseArgs(process.argv.slice(2))
  keepScratch = options.keep === true
  const manifest = readJson(join(ROOT, 'package.json'))
  scratch = mkdtempSync(join(tmpdir(), 'dsh-pms-pack-'))
  const tarball = options.tarball ?? pack(scratch)
  if (!existsSync(tarball)) throw new Error(`tarball does not exist: ${tarball}`)
  const archive = inspectTarball(tarball)
  const results = options.modes.map((mode) => verifyMode(options, manifest, tarball, mode))
  process.stdout.write(`${JSON.stringify({
    tarball,
    packageVersion: manifest.version,
    entries: archive.entries,
    modes: results
  }, null, 2)}\n`)
} catch (error) {
  process.stderr.write(`verify-package-install: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
  process.exitCode = 1
} finally {
  if (scratch !== undefined) {
    if (keepScratch) process.stderr.write(`kept ${scratch}\n`)
    else rmSync(scratch, { recursive: true, force: true })
  }
}
