#!/usr/bin/env node
/**
 * Refresh the marketplace pin before publishing a release.
 *
 * `market/index.json` points at an exact Git commit, so the index cannot contain
 * the SHA of the commit that adds it. Run this after the release commit exists:
 * it rewrites the current version's commit, timestamp, and DSH range from
 * `package.json` and `git rev-parse HEAD`. A version that is not listed yet is
 * added instead of overwriting an older release, whose commit must stay pinned.
 *
 * @module dsh-pms/scripts/refresh-market-index
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Canonical repository URL named by the market index. */
const REPOSITORY = 'https://github.com/wer1477/dsh-pms.git'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const packagePath = resolve(root, 'package.json')
const indexPath = resolve(root, 'market/index.json')
const manifest = JSON.parse(readFileSync(packagePath, 'utf8'))
const enginesDsh = manifest.engines?.dsh
if (typeof enginesDsh !== 'string' || enginesDsh.trim() === '') {
  throw new Error('package.json must declare engines.dsh before refreshing the market index')
}
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
if (!/^[0-9a-f]{40}$/u.test(commit)) {
  throw new Error(`git rev-parse HEAD returned an unexpected value: ${JSON.stringify(commit)}`)
}

const index = JSON.parse(readFileSync(indexPath, 'utf8'))
const plugin = index.plugins?.find((entry) => entry.name === manifest.name)
if (plugin === undefined) {
  throw new Error(`market/index.json does not list ${JSON.stringify(manifest.name)}`)
}
if (!Array.isArray(plugin.versions) || plugin.versions.length === 0) {
  throw new Error('market/index.json must list at least one version')
}

const now = Math.floor(Date.now() / 1000)
let version = plugin.versions.find((entry) => entry.version === manifest.version)
if (version === undefined) {
  version = { version: manifest.version }
  plugin.versions.unshift(version)
}
version.version = manifest.version
version.publishTimestamp = now
version.source = { ...version.source, type: 'git', url: REPOSITORY, commit }
version.engines = { ...version.engines, dsh: enginesDsh }

writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`)
process.stdout.write(
  `${relative(root, indexPath)} → ${manifest.name}@${manifest.version} @ ${commit} (${String(now)})\n`,
)
