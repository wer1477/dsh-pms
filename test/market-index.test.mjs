import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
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
  const current = plugin.versions.filter((entry) => entry.version === manifest.version)
  assert.equal(current.length, 1, 'the current package version must be listed exactly once')
  assert.equal(current[0].engines.dsh, manifest.engines.dsh)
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
    'docs',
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
