import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import {
  readSettingsFile,
  settingsLockKey,
  updateSettingsFile,
  withSettingsLock
} from '../lib/settings-file.js'

/** A temporary directory removed after the test. */
function tempDir(t) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-pms-settings-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

/** Write one file, creating its parent directory. */
function writeFile(path, text) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text, 'utf8')
}

/** A JSON codec for tests that do not need YAML syntax. */
const JSON_CODEC = {
  parse: (text) => JSON.parse(text),
  serialize: (document) => `${JSON.stringify(document, null, 2)}\n`
}

const delay = (milliseconds) => new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds))

test('a missing file is the only case treated as a fresh document', (t) => {
  const directory = tempDir(t)
  const missing = readSettingsFile(join(directory, 'missing.yml'), JSON_CODEC.parse)
  assert.deepEqual(missing, { path: join(directory, 'missing.yml'), exists: false, text: '', document: {} })

  const malformed = join(directory, 'bad.yml')
  writeFile(malformed, 'mcp: [unclosed\n')
  assert.throws(
    () => readSettingsFile(malformed, JSON_CODEC.parse),
    /cannot be parsed[\s\S]*refusing to overwrite/
  )

  const array = join(directory, 'array.yml')
  writeFile(array, '[1, 2]\n')
  assert.throws(
    () => readSettingsFile(array, JSON_CODEC.parse),
    /expected a mapping at the top level; refusing to overwrite/
  )

  const classInstance = join(directory, 'map.yml')
  writeFile(classInstance, '{}\n')
  assert.throws(
    () => readSettingsFile(classInstance, () => new Map()),
    /expected a mapping at the top level; refusing to overwrite/
  )

  const explicitNull = join(directory, 'null.yml')
  writeFile(explicitNull, 'null\n')
  assert.throws(
    () => readSettingsFile(explicitNull, () => null),
    /expected a mapping at the top level; refusing to overwrite/
  )

  const commentOnly = join(directory, 'comments.yml')
  writeFile(commentOnly, '# only a comment\n---\n')
  assert.deepEqual(readSettingsFile(commentOnly, () => null).document, {})

  /* A directory produces a read error, not ENOENT, so it must never be treated
     as a new file and replaced. */
  const directoryPath = join(directory, 'not-a-file')
  mkdirSync(directoryPath)
  assert.throws(
    () => readSettingsFile(directoryPath, JSON_CODEC.parse),
    /cannot be read[\s\S]*refusing to overwrite/
  )
})

test('updateSettingsFile preserves unknown fields and the JSON format', async (t) => {
  const directory = tempDir(t)
  const path = join(directory, 'pms.json')
  writeFile(path, JSON.stringify({ order: 1, future: { keep: true }, mcp: { disable: ['a'], extra: 'x' } }))
  const result = await updateSettingsFile(path, {
    parse: JSON_CODEC.parse,
    serialize: JSON_CODEC.serialize,
    mutate: (read) => ({
      ...read.document,
      mcp: { ...read.document.mcp, disable: [...read.document.mcp.disable, 'b'] }
    })
  })
  assert.equal(result.path, path)
  assert.equal(result.exists, true)
  const text = readFileSync(path, 'utf8')
  assert.doesNotThrow(() => JSON.parse(text))
  const document = JSON.parse(text)
  assert.equal(document.order, 1)
  assert.deepEqual(document.future, { keep: true })
  assert.deepEqual(document.mcp, { disable: ['a', 'b'], extra: 'x' })
  assert.deepEqual(readdirSync(directory), ['pms.json'])
})

test('updates for the same file run one after another and keep both edits', async (t) => {
  const directory = tempDir(t)
  const path = join(directory, 'pms.json')
  writeFile(path, JSON.stringify({ base: true }))
  const order = []
  const first = updateSettingsFile(path, {
    parse: JSON_CODEC.parse,
    serialize: JSON_CODEC.serialize,
    mutate: async (read) => {
      order.push('first-start')
      await delay(30)
      order.push('first-end')
      return { ...read.document, first: true }
    }
  })
  const second = updateSettingsFile(path, {
    parse: JSON_CODEC.parse,
    serialize: JSON_CODEC.serialize,
    mutate: (read) => {
      order.push('second')
      return { ...read.document, second: true }
    }
  })
  await Promise.all([first, second])
  assert.deepEqual(order, ['first-start', 'first-end', 'second'])
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { base: true, first: true, second: true })
})

test('withSettingsLock keeps ordering and does not let a failure block the queue', async (t) => {
  const directory = tempDir(t)
  const path = join(directory, 'pms.json')
  const order = []
  const failed = withSettingsLock(path, async () => {
    order.push('failed')
    throw new Error('boom')
  })
  await assert.rejects(failed, /boom/)
  await withSettingsLock(path, async () => {
    order.push('next')
  })
  assert.deepEqual(order, ['failed', 'next'])
})

test('an external edit during serialization is detected and the mutation is recomputed', async (t) => {
  const directory = tempDir(t)
  const path = join(directory, 'pms.json')
  writeFile(path, JSON.stringify({ base: true }))
  let serialized = 0
  const result = await updateSettingsFile(path, {
    parse: JSON_CODEC.parse,
    serialize: (document) => {
      serialized += 1
      if (serialized === 1) {
        /* Simulate an editor saving between the read and the rename. */
        writeFileSync(path, JSON.stringify({ external: true }), 'utf8')
      }
      return JSON_CODEC.serialize(document)
    },
    mutate: (read) => ({ ...read.document, panel: true })
  })
  assert.equal(serialized, 2)
  assert.deepEqual(result.document, { external: true, panel: true })
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { external: true, panel: true })
})

test('a persistent external edit is reported as a conflict instead of overwriting', async (t) => {
  const directory = tempDir(t)
  const path = join(directory, 'pms.json')
  writeFile(path, JSON.stringify({ base: true }))
  let serialized = 0
  await assert.rejects(
    updateSettingsFile(path, {
      conflictRetries: 1,
      parse: JSON_CODEC.parse,
      serialize: (document) => {
        serialized += 1
        writeFileSync(path, JSON.stringify({ external: serialized }), 'utf8')
        return JSON_CODEC.serialize(document)
      },
      mutate: (read) => ({ ...read.document, panel: true })
    }),
    /changed on disk while writing; refusing to overwrite/
  )
  assert.equal(serialized, 2)
  const document = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(Object.hasOwn(document, 'panel'), false)
})

test('the queue key is normalized for lexical path aliases', () => {
  const base = resolve(tmpdir(), 'dsh-pms-lock-key')
  assert.equal(settingsLockKey(join(base, 'a', '..', 'pms.yml')), settingsLockKey(join(base, 'pms.yml')))
})

test('a mutation that returns a non-mapping is rejected', async (t) => {
  const directory = tempDir(t)
  const path = join(directory, 'pms.json')
  writeFile(path, JSON.stringify({ keep: true }))
  await assert.rejects(
    updateSettingsFile(path, {
      parse: JSON_CODEC.parse,
      serialize: JSON_CODEC.serialize,
      mutate: () => []
    }),
    /writer produced a non-mapping document/
  )
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { keep: true })
})
