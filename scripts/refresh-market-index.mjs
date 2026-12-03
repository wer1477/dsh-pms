#!/usr/bin/env node
/**
 * Refresh the marketplace pin before publishing a release.
 *
 * `market/index.json` points at an exact Git commit, so the index cannot contain
 * the SHA of the commit that adds it. Run this after the release commit exists:
 * it writes the current version's commit, timestamp, and DSH range from the
 * target commit's `package.json` and the Git revision.
 *
 * A version that is already listed is **immutable**:
 *
 * - the same commit is a no-op (the file keeps its bytes, timestamp and SHA);
 * - a different commit is refused — a released version cannot be moved, so a
 *   fix must publish a new version (for example `0.2.1`).
 *
 * The target revision must resolve to a commit whose `package.json` carries the
 * same package name, version, DSH engine range and DSH peer ranges that are
 * about to be written to the index.
 *
 * @module dsh-pms/scripts/refresh-market-index
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u
const DSH_PEER_PREFIX = '@deepseek-ai/dsh-'

/**
 * Run one Git command in the repository.
 * @param root - repository root.
 * @param args - Git arguments.
 * @returns Trimmed stdout.
 */
function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
}

/**
 * Read one CLI option value.
 * @param argv - remaining arguments.
 * @param index - index of the flag.
 * @param flag - flag name, for the error message.
 * @returns The next argument.
 */
function optionValue(argv, index, flag) {
  const value = argv[index + 1]
  if (typeof value !== 'string' || value.length === 0 || value.startsWith('--')) {
    throw new Error(`${flag} requires a value`)
  }
  return value
}

/**
 * Parse the small launcher surface. `--root` and `--commit` exist for release
 * tooling and the regression suite; `--now` makes a new pin reproducible.
 * @param argv - `process.argv.slice(2)`.
 * @returns `{ root, commit, now }`.
 */
function parseArgs(argv) {
  const options = { root: SCRIPT_ROOT, commit: 'HEAD', now: undefined }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    if (flag === '--root') {
      options.root = resolve(optionValue(argv, index, flag))
      index += 1
    } else if (flag === '--commit') {
      options.commit = optionValue(argv, index, flag)
      index += 1
    } else if (flag === '--now') {
      const value = optionValue(argv, index, flag)
      if (!/^\d+$/u.test(value) || !Number.isSafeInteger(Number(value))) {
        throw new Error('--now must be a non-negative integer number of seconds')
      }
      options.now = Number(value)
      index += 1
    } else if (flag === '--help' || flag === '-h') {
      process.stdout.write(
        'usage: node scripts/refresh-market-index.mjs [--root <dir>] [--commit <rev>] [--now <unix-seconds>]\n'
      )
      process.exit(0)
    } else {
      throw new Error(`unknown argument ${JSON.stringify(flag)}`)
    }
  }
  return options
}

/**
 * DSH peer dependency ranges declared by one manifest, sorted by package name.
 * @param manifest - parsed `package.json`.
 * @returns `{ packageName: range }`.
 */
function dshPeerRanges(manifest) {
  const peers = manifest?.peerDependencies
  if (peers === undefined) return {}
  if (peers === null || typeof peers !== 'object' || Array.isArray(peers)) {
    throw new Error('package.json peerDependencies must be a mapping')
  }
  const result = {}
  for (const name of Object.keys(peers).filter((key) => key.startsWith(DSH_PEER_PREFIX)).sort()) {
    const range = peers[name]
    if (typeof range !== 'string' || range.trim() === '') {
      throw new Error(`peerDependencies[${JSON.stringify(name)}] must be a non-empty version range`)
    }
    result[name] = range
  }
  return result
}

/**
 * Compare the metadata that the index will carry with the target commit.
 * @param target - parsed `package.json` at the target revision.
 * @param source - parsed `package.json` in the working tree.
 * @param enginesDsh - DSH engine range written to the index.
 * @param commit - resolved target commit.
 */
function assertTargetManifest(target, source, enginesDsh, commit) {
  if (target === null || typeof target !== 'object' || Array.isArray(target)) {
    throw new Error(`package.json at ${commit} must contain a JSON object`)
  }
  if (target.name !== source.name) {
    throw new Error(
      `package.json at ${commit} names ${JSON.stringify(target.name)}, but the indexing manifest names ${JSON.stringify(source.name)}`
    )
  }
  if (target.version !== source.version) {
    throw new Error(
      `package.json at ${commit} is version ${JSON.stringify(target.version)}, but the indexing manifest is ${JSON.stringify(source.version)}`
    )
  }
  if (target.private === true) {
    throw new Error(`package.json at ${commit} is private and cannot be published to the market`)
  }
  if (target.engines?.dsh !== enginesDsh) {
    throw new Error(
      `package.json at ${commit} declares engines.dsh ${JSON.stringify(target.engines?.dsh)}, but the index would carry ${JSON.stringify(enginesDsh)}`
    )
  }
  const targetPeers = dshPeerRanges(target)
  const sourcePeers = dshPeerRanges(source)
  for (const [name, range] of Object.entries(sourcePeers)) {
    if (range !== enginesDsh) {
      throw new Error(
        `package.json declares ${name} ${JSON.stringify(range)}, but engines.dsh is ${JSON.stringify(enginesDsh)}; publish one consistent DSH range`
      )
    }
  }
  const names = new Set([...Object.keys(targetPeers), ...Object.keys(sourcePeers)])
  for (const name of [...names].sort()) {
    if (targetPeers[name] !== sourcePeers[name]) {
      throw new Error(
        `package.json at ${commit} declares ${name} ${JSON.stringify(targetPeers[name])}, but the release manifest declares ${JSON.stringify(sourcePeers[name])}`
      )
    }
  }
}

/**
 * Refresh the current version's pin, or report the immutable existing pin.
 */
function main() {
  const options = parseArgs(process.argv.slice(2))
  const root = options.root
  const packagePath = resolve(root, 'package.json')
  const indexPath = resolve(root, 'market/index.json')
  const source = JSON.parse(readFileSync(packagePath, 'utf8'))
  if (source === null || typeof source !== 'object' || Array.isArray(source)) {
    throw new Error('package.json must contain a JSON object')
  }
  if (typeof source.name !== 'string' || source.name.trim() === '') {
    throw new Error('package.json must declare a package name')
  }
  if (typeof source.version !== 'string' || !SEMVER.test(source.version)) {
    throw new Error(`package.json version is not a semantic version: ${JSON.stringify(source.version)}`)
  }
  if (source.private === true) {
    throw new Error('package.json is private and cannot be published to the market')
  }
  const enginesDsh = source.engines?.dsh
  if (typeof enginesDsh !== 'string' || enginesDsh.trim() === '') {
    throw new Error('package.json must declare engines.dsh before refreshing the market index')
  }
  const repositoryUrl = source.repository?.url
  if (typeof repositoryUrl !== 'string') {
    throw new Error('package.json must declare repository.url')
  }
  const repository = repositoryUrl.replace(/^git\+/u, '')
  let parsedRepository
  try {
    parsedRepository = new URL(repository)
  } catch {
    throw new Error(`package.json repository.url is not a URL: ${JSON.stringify(repositoryUrl)}`)
  }
  if (parsedRepository.protocol !== 'https:' || parsedRepository.username !== '' || parsedRepository.password !== '') {
    throw new Error('package.json repository.url must be a credential-free HTTPS clone URL')
  }
  if (!repository.endsWith('.git')) {
    throw new Error('package.json repository.url must end in .git for the market index')
  }

  /* Resolve and validate the target commit before touching the index. */
  let commit
  try {
    commit = git(root, ['rev-parse', '--verify', `${options.commit}^{commit}`])
  } catch {
    throw new Error(`git cannot resolve ${JSON.stringify(options.commit)} to a commit`)
  }
  if (!/^[0-9a-f]{40}$/u.test(commit)) {
    throw new Error(`git resolved ${JSON.stringify(options.commit)} to an unexpected value: ${JSON.stringify(commit)}`)
  }
  if (git(root, ['cat-file', '-t', commit]) !== 'commit') {
    throw new Error(`${commit} is not a Git commit object`)
  }
  try {
    git(root, ['merge-base', '--is-ancestor', commit, 'HEAD'])
  } catch {
    throw new Error(`${commit} is not reachable from HEAD; merge or publish it before pinning`)
  }
  let targetPackage
  try {
    targetPackage = JSON.parse(git(root, ['show', `${commit}:package.json`]))
  } catch {
    throw new Error(`cannot read package.json at ${commit}`)
  }
  assertTargetManifest(targetPackage, source, enginesDsh, commit)

  const rawIndex = readFileSync(indexPath, 'utf8')
  const index = JSON.parse(rawIndex)
  const plugin = index.plugins?.find((entry) => entry.name === source.name)
  if (plugin === undefined) {
    throw new Error(`market/index.json does not list ${JSON.stringify(source.name)}`)
  }
  if (!Array.isArray(plugin.versions) || plugin.versions.length === 0) {
    throw new Error('market/index.json must list at least one version')
  }
  const matches = plugin.versions.filter((entry) => entry.version === source.version)
  if (matches.length > 1) {
    throw new Error(`market/index.json lists ${source.version} more than once; repair the index before refreshing`)
  }
  const existing = matches[0]
  if (existing !== undefined) {
    const pinned = existing.source?.commit
    if (pinned !== commit) {
      throw new Error(
        `market/index.json already pins ${source.name}@${source.version} to ${String(pinned)}; a published version cannot move to ${commit}. Bump package.json to a new version (for example 0.2.1) and publish that release instead.`
      )
    }
    /* The exact same pin must stay byte-for-byte idempotent: no timestamp
       rewrite, no reordered source object, no file write at all. */
    if (!Number.isInteger(existing.publishTimestamp) || existing.publishTimestamp < 0) {
      throw new Error(
        `market/index.json pin for ${source.name}@${source.version} has no valid publishTimestamp; repair the index by hand`
      )
    }
    if (existing.source?.type !== 'git' || existing.source?.url !== repository) {
      throw new Error(
        `market/index.json pin for ${source.name}@${source.version} does not use the canonical Git source; repair the index by hand`
      )
    }
    if (existing.engines?.dsh !== enginesDsh) {
      throw new Error(
        `market/index.json pin for ${source.name}@${source.version} declares engines.dsh ${JSON.stringify(existing.engines?.dsh)}, but package.json declares ${JSON.stringify(enginesDsh)}`
      )
    }
    process.stdout.write(
      `${relative(root, indexPath)} unchanged: ${source.name}@${source.version} already pins ${commit} (published ${String(existing.publishTimestamp)})\n`
    )
    return
  }

  const now = options.now ?? Math.floor(Date.now() / 1000)
  const version = {
    version: source.version,
    publishTimestamp: now,
    source: { type: 'git', url: repository, commit },
    engines: { dsh: enginesDsh }
  }
  plugin.versions.unshift(version)
  writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`)
  process.stdout.write(
    `${relative(root, indexPath)} → ${source.name}@${source.version} @ ${commit} (${String(now)})\n`
  )
}

try {
  main()
} catch (error) {
  process.stderr.write(`refresh-market-index: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
}
