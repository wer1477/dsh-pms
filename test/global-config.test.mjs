import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import {
  globalConfigPath,
  readGlobalConfig,
  resolveEffectiveConfig,
  watchGlobalConfig,
  writeGlobalConfig
} from '../lib/global-config.js'

/** JSON is valid YAML; inject it so tests do not depend on the optional `yaml` package. */
const JSON_CODEC = {
  parse: (text) => JSON.parse(text),
  stringify: (value) => JSON.stringify(value, null, 2)
}

/**
 * Create an isolated `$DSH_HOME`.
 * @param t - node:test context.
 * @returns `{ dir, env }`.
 */
function homeFor(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pms-global-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return { dir, env: { DSH_HOME: dir } }
}

test('a missing file reports defaults without warnings', async (t) => {
  const { dir, env } = homeFor(t)
  const read = await readGlobalConfig(env, { yaml: JSON_CODEC })
  assert.equal(read.path, join(dir, 'pms.yml'))
  assert.equal(read.exists, false)
  assert.equal(read.config.boundary, undefined)
  assert.equal(read.config.includeBoundary, undefined)
  assert.deepEqual(read.config.mcpLazyLoading, { enabled: true, eagerServers: [] })
  assert.deepEqual(read.explicit, {
    boundary: false,
    includeBoundary: false,
    mcpLazyLoading: { enabled: false, eagerServers: false }
  })
  assert.deepEqual(read.warnings, [])
})

test('write then read round-trips every field and leaves no temporary file', async (t) => {
  const { dir, env } = homeFor(t)
  const written = await writeGlobalConfig(
    {
      boundary: '$HOME',
      includeBoundary: true,
      mcpLazyLoading: { enabled: false, eagerServers: ['exa', ' exa ', 'tavily'] }
    },
    env,
    { yaml: JSON_CODEC }
  )
  assert.equal(written.path, join(dir, 'pms.yml'))
  assert.equal(written.exists, true)
  assert.equal(written.config.boundary, '$HOME')
  assert.equal(written.config.includeBoundary, true)
  assert.deepEqual(written.config.mcpLazyLoading, { enabled: false, eagerServers: ['exa', 'tavily'] })
  const read = await readGlobalConfig(env, { yaml: JSON_CODEC })
  assert.equal(read.exists, true)
  assert.deepEqual(read.config, { boundary: '$HOME', includeBoundary: true, mcpLazyLoading: { enabled: false, eagerServers: ['exa', 'tavily'] } })
  assert.deepEqual(read.explicit, {
    boundary: true,
    includeBoundary: true,
    mcpLazyLoading: { enabled: true, eagerServers: true }
  })
  assert.deepEqual(readdirSync(dir), ['pms.yml'])
  assert.match(readFileSync(join(dir, 'pms.yml'), 'utf8'), /\n$/)
})

test('writes preserve unknown fields and replace arrays whole', async (t) => {
  const { dir, env } = homeFor(t)
  const path = join(dir, 'pms.yml')
  writeFileSync(
    path,
    JSON.stringify({ custom: { keep: true, nested: [1, 2] }, boundary: '/old', mcpLazyLoading: { enabled: true, eagerServers: ['a', 'b'] } })
  )
  await writeGlobalConfig({ boundary: '/new', mcpLazyLoading: { eagerServers: ['c'] } }, env, { yaml: JSON_CODEC })
  const read = await readGlobalConfig(env, { yaml: JSON_CODEC })
  assert.deepEqual(read.document.custom, { keep: true, nested: [1, 2] })
  assert.equal(read.document.boundary, '/new')
  assert.deepEqual(read.document.mcpLazyLoading, { enabled: true, eagerServers: ['c'] })
  assert.equal(read.config.boundary, '/new')
  assert.equal(read.config.mcpLazyLoading.enabled, true)
})

test('an explicit empty boundary disables boundary mode instead of falling back to the plugin', async (t) => {
  const { env } = homeFor(t)
  await writeGlobalConfig({ boundary: '' }, env, { yaml: JSON_CODEC })
  const effective = await resolveEffectiveConfig(
    { boundary: '$HOME', includeBoundary: true },
    env,
    { yaml: JSON_CODEC }
  )
  assert.equal(effective.boundary, '')
  assert.equal(effective.includeBoundary, true)
  assert.equal(effective.sources.boundary, 'global')
  assert.equal(effective.sources.includeBoundary, 'plugin')
})

test('global fields override plugin config and missing fields fall back', async (t) => {
  const { env } = homeFor(t)
  await writeGlobalConfig({ includeBoundary: false }, env, { yaml: JSON_CODEC })
  const effective = await resolveEffectiveConfig(
    {
      boundary: '/plugin',
      includeBoundary: true,
      mcpLazyLoading: { enabled: true, eagerServers: ['plugin-server'] }
    },
    env,
    { yaml: JSON_CODEC }
  )
  assert.equal(effective.boundary, '/plugin')
  assert.equal(effective.includeBoundary, false)
  assert.deepEqual(effective.mcpLazyLoading, { enabled: true, eagerServers: ['plugin-server'] })
  assert.deepEqual(effective.sources, {
    boundary: 'plugin',
    includeBoundary: 'global',
    mcpLazyLoading: { enabled: 'plugin', eagerServers: 'plugin' }
  })
})

test('global mcpLazyLoading overrides the plugin field by field', async (t) => {
  const { env } = homeFor(t)
  await writeGlobalConfig(
    { mcpLazyLoading: { enabled: false, eagerServers: ['global-server'] } },
    env,
    { yaml: JSON_CODEC }
  )
  const effective = await resolveEffectiveConfig(
    { mcpLazyLoading: { enabled: true, eagerServers: ['plugin-server'] } },
    env,
    { yaml: JSON_CODEC }
  )
  assert.deepEqual(effective.mcpLazyLoading, { enabled: false, eagerServers: ['global-server'] })
  assert.deepEqual(effective.sources.mcpLazyLoading, { enabled: 'global', eagerServers: 'global' })
})

test('without a file every value falls back to plugin config or defaults', async (t) => {
  const { env } = homeFor(t)
  const effective = await resolveEffectiveConfig(
    { boundary: '/plugin', mcpLazyLoading: { enabled: false } },
    env,
    { yaml: JSON_CODEC }
  )
  assert.equal(effective.boundary, '/plugin')
  assert.equal(effective.includeBoundary, false)
  assert.deepEqual(effective.mcpLazyLoading, { enabled: false, eagerServers: [] })
  assert.deepEqual(effective.sources, {
    boundary: 'plugin',
    includeBoundary: 'default',
    mcpLazyLoading: { enabled: 'plugin', eagerServers: 'default' }
  })
  const defaults = await resolveEffectiveConfig({}, env, { yaml: JSON_CODEC })
  assert.equal(defaults.boundary, '')
  assert.equal(defaults.includeBoundary, false)
  assert.deepEqual(defaults.mcpLazyLoading, { enabled: true, eagerServers: [] })
})

test('malformed known fields warn and are ignored', async (t) => {
  const { dir, env } = homeFor(t)
  writeFileSync(
    join(dir, 'pms.yml'),
    JSON.stringify({
      boundary: 5,
      includeBoundary: 'yes',
      mcpLazyLoading: { enabled: 'no', eagerServers: 'x' },
      futurePhrase: { keep: true }
    })
  )
  const read = await readGlobalConfig(env, { yaml: JSON_CODEC })
  assert.equal(read.config.boundary, undefined)
  assert.equal(read.config.includeBoundary, undefined)
  assert.deepEqual(read.config.mcpLazyLoading, { enabled: true, eagerServers: [] })
  assert.equal(read.warnings.length, 4)
  assert.equal(read.document.futurePhrase.keep, true)
})

test('a malformed file is never overwritten', async (t) => {
  const { dir, env } = homeFor(t)
  const path = join(dir, 'pms.yml')
  writeFileSync(path, 'not: [valid')
  assert.throws(
    () => writeGlobalConfig({ boundary: '/x' }, env, { yaml: JSON_CODEC }),
    /refusing to overwrite/
  )
  assert.equal(readFileSync(path, 'utf8'), 'not: [valid')
})

test('globalConfigPath lives under DSH_HOME', () => {
  const configured = resolve(tmpdir(), 'dsh-pms-tests', 'global-path')
  assert.equal(globalConfigPath({ DSH_HOME: configured }), join(configured, 'pms.yml'))
})

test('the watcher notices a created or replaced pms.yml and ignores other files', async (t) => {
  const { dir, env } = homeFor(t)
  const events = []
  const watcher = watchGlobalConfig(env, (event) => events.push(event), { debounceMs: 5 })
  t.after(() => watcher.close())
  writeFileSync(join(dir, 'unrelated.txt'), 'ignored')
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.deepEqual(events, [])
  writeFileSync(join(dir, 'pms.yml'), '{}')
  const started = Date.now()
  while (events.length === 0) {
    if (Date.now() - started > 3000) throw new Error('watcher did not report pms.yml')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(events[0].path, join(dir, 'pms.yml'))
})
