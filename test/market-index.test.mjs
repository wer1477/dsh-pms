import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REFRESH_SCRIPT = resolve(ROOT, 'scripts/refresh-market-index.mjs')
const readJson = (path) => JSON.parse(readFileSync(resolve(ROOT, path), 'utf8'))
const readText = (path) => readFileSync(resolve(ROOT, path), 'utf8')

const manifest = readJson('package.json')
const index = readJson('market/index.json')
const plugin = index.plugins.find((entry) => entry.name === manifest.name)

/** The author string the package and the market index must agree on. */
const AUTHOR = typeof manifest.author === 'string' ? manifest.author : manifest.author?.name
/** Canonical Git clone URL derived from package.json, without the `git+` prefix. */
const REPOSITORY = canonicalRepositoryUrl(manifest)
/** Browser-facing repository URL derived from the same source. */
const REPOSITORY_BASE = REPOSITORY.replace(/\.git$/u, '')
/** `owner/repo` path derived from the repository URL. */
const REPOSITORY_PATH = new URL(REPOSITORY_BASE).pathname.replace(/^\/+|\/+$/gu, '')
/** Raw-content base for the repository's default branch. */
const RAW_BASE = `https://raw.githubusercontent.com/${REPOSITORY_PATH}`

const NUMERIC = '(?:0|[1-9]\\d*)'
const PRERELEASE_PART = `(?:${NUMERIC}|\\d*[a-zA-Z-][0-9a-zA-Z-]*)`
const SEMVER = new RegExp(
  `^${NUMERIC}\\.${NUMERIC}\\.${NUMERIC}(?:-${PRERELEASE_PART}(?:\\.${PRERELEASE_PART})*)?(?:\\+[0-9a-zA-Z-]+(?:\\.[0-9a-zA-Z-]+)*)?$`,
  'u'
)
const COMMIT = /^[0-9a-f]{40}$/u
const LANGUAGE = /^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$/u

/**
 * Read the canonical HTTPS clone URL a package manifest declares.
 * @param source - parsed `package.json`.
 * @returns The URL without the `git+` prefix.
 */
function canonicalRepositoryUrl(source) {
  const raw = source?.repository?.url
  assert.equal(typeof raw, 'string', 'package.json must declare repository.url')
  const url = new URL(raw.replace(/^git\+/u, ''))
  assert.equal(url.protocol, 'https:')
  assert.equal(url.username, '')
  assert.equal(url.password, '')
  return url.href
}

/**
 * Escape text for use inside a regular expression.
 * @param text - literal text.
 * @returns The escaped pattern.
 */
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/** Assert a LocalizedText value: a non-empty string or a language map with `en`. */
function assertLocalizedText(value) {
  if (typeof value === 'string') {
    assert.ok(value.trim().length > 0)
    return
  }
  assert.equal(typeof value, 'object')
  assert.notEqual(value, null)
  assert.ok(Object.hasOwn(value, 'en'), 'LocalizedText must contain en')
  for (const [language, text] of Object.entries(value)) {
    assert.match(language, LANGUAGE)
    assert.equal(typeof text, 'string')
    assert.ok(text.trim().length > 0)
  }
}

/** Assert an absolute https URL without credentials. */
function assertHttpsUrl(value) {
  assert.equal(typeof value, 'string')
  const url = new URL(value)
  assert.equal(url.protocol, 'https:')
  assert.equal(url.username, '')
  assert.equal(url.password, '')
}

test('market/index.json is a format 1 document with unique plugins', () => {
  assert.equal(index.format, 1)
  assertLocalizedText(index.title)
  if (index.description !== undefined) assertLocalizedText(index.description)
  assert.ok(Array.isArray(index.plugins))
  assert.ok(index.plugins.length > 0)
  assert.equal(new Set(index.plugins.map((entry) => entry.name)).size, index.plugins.length)
})

test('the listed plugin matches package.json and links to the public repository', () => {
  assert.ok(plugin, `market/index.json must list ${manifest.name}`)
  assert.equal(plugin.name, manifest.name)
  if (plugin.title !== undefined) assertLocalizedText(plugin.title)
  if (plugin.description !== undefined) assertLocalizedText(plugin.description)
  assert.equal(plugin.author, AUTHOR)
  assertHttpsUrl(plugin.icon)
  assertHttpsUrl(plugin.homepage)
  assertHttpsUrl(plugin.repository.url)
  assert.equal(plugin.repository.url, REPOSITORY_BASE)
  assert.equal(plugin.homepage, manifest.homepage)
  assert.ok(plugin.icon.startsWith(`${RAW_BASE}/`), 'the icon must live in the package repository')
})

test('every version is a pinned, timestamped Git release', () => {
  assert.ok(Array.isArray(plugin.versions))
  assert.ok(plugin.versions.length > 0)
  assert.equal(new Set(plugin.versions.map((entry) => entry.version)).size, plugin.versions.length)
  for (const version of plugin.versions) {
    assert.match(version.version, SEMVER)
    assert.equal(Number.isInteger(version.publishTimestamp), true)
    assert.ok(version.publishTimestamp >= 0 && version.publishTimestamp < 1e11)
    assert.equal(version.source.type, 'git')
    assert.equal(version.source.url, REPOSITORY)
    assert.equal(new URL(version.source.url).href, version.source.url, 'Git URL must be canonical')
    assert.match(version.source.commit, COMMIT)
    if (version.source.path !== undefined) {
      assert.match(version.source.path, /^[A-Za-z0-9._@+-]+(?:\/[A-Za-z0-9._@+-]+)*$/u)
    }
    if (version.engines !== undefined) assert.equal(typeof version.engines.dsh, 'string')
  }
  /* The source version may be one release ahead of the index: the index
     update is a separate commit after the release commit. When the version is
     already published, its metadata must still match package.json. */
  const current = plugin.versions.filter((entry) => entry.version === manifest.version)
  assert.ok(current.length <= 1, 'the current package version may be listed at most once')
  for (const version of current) assert.equal(version.engines.dsh, manifest.engines.dsh)
})

test('every published pin resolves to a commit whose package manifest matches the index', () => {
  const git = (args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim()
  for (const version of plugin.versions) {
    const commit = git(['rev-parse', '--verify', `${version.source.commit}^{commit}`])
    assert.equal(commit, version.source.commit, `${version.version} must pin an exact commit`)
    assert.equal(git(['cat-file', '-t', commit]), 'commit')
    assert.equal(
      git(['merge-base', '--is-ancestor', commit, 'HEAD']).length,
      0,
      `${version.version} must pin a commit reachable from HEAD`
    )
    const target = JSON.parse(git(['show', `${commit}:package.json`]))
    assert.equal(target.name, plugin.name, `${version.version} pins a different package name`)
    assert.equal(target.version, version.version, `${version.version} pins a different package version`)
    if (version.engines?.dsh !== undefined) {
      assert.equal(target.engines?.dsh, version.engines.dsh, `${version.version} pins a different engines.dsh`)
    }
    for (const [name, range] of Object.entries(target.peerDependencies ?? {})) {
      if (!name.startsWith('@deepseek-ai/dsh-')) continue
      assert.equal(typeof range, 'string')
      assert.ok(range.trim().length > 0, `${version.version} pins an empty ${name} peer range`)
      if (version.engines?.dsh !== undefined) {
        assert.equal(range, version.engines.dsh, `${version.version} pins ${name} outside the indexed DSH range`)
      }
    }
  }
})

test('the refresh script refuses to move a release and keeps the same pin idempotent', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-pms-market-refresh-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'market'), { recursive: true })
  const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  const writeManifest = (version) => {
    writeFileSync(join(root, 'package.json'), `${JSON.stringify({
      name: 'dsh-pms',
      version,
      private: false,
      repository: { type: 'git', url: 'git+https://github.com/wer1477/dsh-pms.git' },
      engines: { dsh: '^0.2.2-rc.3' },
      peerDependencies: {
        '@deepseek-ai/dsh-scope': '^0.2.2-rc.3',
        '@deepseek-ai/dsh-tools': '^0.2.2-rc.3'
      }
    }, null, 2)}\n`)
  }
  const writeIndex = (versions) => {
    writeFileSync(join(root, 'market/index.json'), `${JSON.stringify({
      format: 1,
      title: { en: 'dsh-pms' },
      plugins: [{ name: 'dsh-pms', versions }]
    }, null, 2)}\n`)
  }
  const commit = (message) => {
    git(['add', '-A'])
    git(['commit', '-m', message, '--no-gpg-sign'])
    return git(['rev-parse', 'HEAD'])
  }
  const run = (args) => spawnSync(process.execPath, [REFRESH_SCRIPT, '--root', root, ...args], {
    cwd: root,
    encoding: 'utf8'
  })
  const readIndex = () => JSON.parse(readFileSync(join(root, 'market/index.json'), 'utf8'))
  const indexText = () => readFileSync(join(root, 'market/index.json'), 'utf8')
  const versions = () => readIndex().plugins[0].versions

  git(['init', '-b', 'main'])
  git(['config', 'user.name', 'dsh-pms tests'])
  git(['config', 'user.email', 'tests@example.invalid'])
  git(['config', 'commit.gpgsign', 'false'])

  writeManifest('0.2.0')
  writeIndex([])
  const release = commit('release 0.2.0')
  const pinned = {
    version: '0.2.0',
    publishTimestamp: 1000,
    source: { type: 'git', url: 'https://github.com/wer1477/dsh-pms.git', commit: release },
    engines: { dsh: '^0.2.2-rc.3' }
  }
  writeIndex([pinned])
  const indexCommit = commit('pin 0.2.0 in the market index')
  assert.notEqual(indexCommit, release)
  const before = indexText()

  /* The same commit stays completely idempotent: no timestamp rewrite and no
     byte change, even with a different --now. */
  const unchanged = run(['--commit', release, '--now', '2000'])
  assert.equal(unchanged.status, 0, unchanged.stderr)
  assert.match(unchanged.stdout, /unchanged/u)
  assert.equal(indexText(), before)
  assert.deepEqual(versions()[0], pinned)

  /* Another commit cannot take over a published version. */
  writeFileSync(join(root, 'CHANGELOG.md'), 'unreleased work\n')
  const moving = commit('unreleased work')
  const refused = run(['--commit', moving, '--now', '2000'])
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /cannot move/u)
  assert.match(refused.stderr, /0\.2\.1/u)
  assert.equal(indexText(), before)

  /* A missing or non-commit revision is rejected before any write. */
  const invalid = run(['--commit', 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'])
  assert.equal(invalid.status, 1)
  assert.match(invalid.stderr, /cannot resolve/u)
  assert.equal(indexText(), before)

  /* Publishing a new version adds one pin and leaves the old one untouched. */
  writeManifest('0.2.1')
  const newer = commit('release 0.2.1')
  const targetMismatch = run(['--commit', moving])
  assert.equal(targetMismatch.status, 1)
  assert.match(targetMismatch.stderr, /is version/u)
  assert.equal(indexText(), before)
  const added = run(['--commit', newer, '--now', '3000'])
  assert.equal(added.status, 0, added.stderr)
  const updated = versions()
  assert.deepEqual(updated[0], {
    version: '0.2.1',
    publishTimestamp: 3000,
    source: { type: 'git', url: 'https://github.com/wer1477/dsh-pms.git', commit: newer },
    engines: { dsh: '^0.2.2-rc.3' }
  })
  assert.deepEqual(updated[1], pinned)
  const afterAdd = indexText()
  const again = run(['--commit', newer, '--now', '4000'])
  assert.equal(again.status, 0, again.stderr)
  assert.match(again.stdout, /unchanged/u)
  assert.equal(indexText(), afterAdd)

  /* A target commit whose DSH peer ranges disagree with the release manifest is
     not publishable, even when its name/version/engines agree. */
  writeFileSync(join(root, 'README.md'), 'later work\n')
  commit('later work')
  const published = readFileSync(join(root, 'package.json'), 'utf8')
  const drifted = JSON.parse(published)
  drifted.peerDependencies['@deepseek-ai/dsh-tools'] = '^0.2.2-rc.4'
  writeFileSync(join(root, 'package.json'), `${JSON.stringify(drifted, null, 2)}\n`)
  const driftedCommit = commit('drift a peer range')
  /* The working-tree manifest returns to the release metadata, so only the
     target commit's peer range disagrees. */
  writeFileSync(join(root, 'package.json'), published)
  const peerMismatch = run(['--commit', driftedCommit])
  assert.equal(peerMismatch.status, 1)
  assert.match(peerMismatch.stderr, /peerDependencies|declares @deepseek-ai\/dsh-tools/u)
  assert.equal(indexText(), afterAdd)
})

test('category, labels, and keywords are declared and well formed', () => {
  const categories = index.metadata?.categories ?? {}
  const labels = index.metadata?.labels ?? {}
  assert.ok(Array.isArray(plugin.metadata?.labels))
  if (plugin.metadata?.category !== undefined) {
    assert.ok(Object.hasOwn(categories, plugin.metadata.category))
    assertLocalizedText(categories[plugin.metadata.category].title)
  }
  for (const label of plugin.metadata?.labels ?? []) {
    assert.ok(Object.hasOwn(labels, label))
    assertLocalizedText(labels[label].title)
  }
  assert.equal(new Set(plugin.metadata?.labels ?? []).size, (plugin.metadata?.labels ?? []).length)
  assert.ok(Array.isArray(plugin.metadata?.keywords))
  assert.ok(plugin.metadata.keywords.length > 0)
  for (const keyword of plugin.metadata.keywords) {
    assert.equal(typeof keyword, 'string')
    assert.ok(keyword.trim().length > 0)
  }
})

test('package.json carries public distribution metadata and a safe files whitelist', () => {
  assert.match(manifest.version, SEMVER)
  assert.equal(manifest.license, 'MIT')
  assert.equal(typeof AUTHOR, 'string')
  assert.ok(AUTHOR.length > 0)
  assert.equal(Object.hasOwn(manifest, 'private'), false)
  assert.equal(manifest.homepage, `${REPOSITORY_BASE}#readme`)
  assert.equal(manifest.bugs.url, `${REPOSITORY_BASE}/issues`)
  assert.equal(manifest.repository.type, 'git')
  assert.equal(manifest.repository.url, `git+${REPOSITORY}`)
  assert.ok(Array.isArray(manifest.keywords) && manifest.keywords.length > 0)
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  assert.ok(existsSync(resolve(ROOT, manifest.dsh.bundle.patch)))

  for (const required of [
    'index.js',
    'client.js',
    'cordis.patch.yml',
    'lib',
    'locale/*.json',
    'docs/DETAIL.md',
    'icon.svg',
    'README.md',
    'LICENSE'
  ]) {
    assert.ok(manifest.files.includes(required), `files must include ${required}`)
  }
  for (const excluded of ['test', 'DevLog', 'market', '.github', 'scripts']) {
    assert.equal(
      manifest.files.some((entry) => entry === excluded || entry.startsWith(`${excluded}/`)),
      false,
      `files must exclude ${excluded}`
    )
  }
  /* The internal review plan must never ship. Listing `docs` would include it,
     so the whitelist must name the detail document instead. */
  assert.equal(manifest.files.includes('docs'), false, 'files must not include the whole docs directory')
  assert.equal(manifest.files.includes('docs/REPAIR-PLAN.md'), false, 'files must exclude the internal repair plan')

  const locale = readJson('locale/en.json')
  assert.ok(existsSync(resolve(ROOT, locale.meta.detail)))
  assert.ok(
    manifest.files.some((entry) => locale.meta.detail === entry || locale.meta.detail.startsWith(`${entry}/`)),
    'the detail document must be inside the published files'
  )
})

test('README, LICENSE, and the icon referenced by the index exist', () => {
  for (const file of ['README.md', 'LICENSE', 'icon.svg', 'docs/DETAIL.md', 'market/index.json']) {
    assert.ok(existsSync(resolve(ROOT, file)), `${file} must exist`)
  }
  const license = readText('LICENSE')
  assert.match(license, /^MIT License/u)
  assert.match(license, new RegExp(`Copyright \\(c\\) 2026 ${escapeRegExp(AUTHOR)}`, 'u'))

  const readme = readText('README.md')
  assert.match(
    readme,
    new RegExp(`raw\\.githubusercontent\\.com/${escapeRegExp(REPOSITORY_PATH)}/master/market/index\\.json`, 'u')
  )
  assert.match(
    readme,
    new RegExp(`dsh plugin --profile web add github:${escapeRegExp(REPOSITORY_PATH)}`, 'u')
  )
  assert.match(readme, /\$DSH_HOME\/pms\.yml/u)
  assert.match(readme, /\.dsh\/mcp\.yml/u)
})
