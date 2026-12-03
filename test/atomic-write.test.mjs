import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { atomicWrite } from '../lib/atomic-write.js'

/**
 * A temporary directory removed after the test.
 * @param t - node:test context.
 * @returns The directory path.
 */
function tempDir(t) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-pms-atomic-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

/**
 * One retryable rename failure.
 * @param code - platform error code.
 * @returns An Error carrying that code.
 */
function renameError(code) {
  return Object.assign(new Error(`rename failed with ${code}`), { code })
}

test('a successful write replaces the file and leaves no temporary file', (t) => {
  const directory = tempDir(t)
  const path = join(directory, 'pms.yml')
  writeFileSync(path, 'old\n')
  atomicWrite(path, 'new\n')
  assert.equal(readFileSync(path, 'utf8'), 'new\n')
  assert.deepEqual(readdirSync(directory), ['pms.yml'])
})

test('a transient Windows-style rename lock is retried until it succeeds', (t) => {
  for (const code of ['EPERM', 'EBUSY', 'EACCES', 'EEXIST']) {
    const directory = tempDir(t)
    const path = join(directory, 'pms.yml')
    writeFileSync(path, 'old\n')
    let attempts = 0
    atomicWrite(path, `${code}\n`, {
      retries: 3,
      retryDelayMs: 0,
      sleep() {},
      rename(from, to) {
        attempts += 1
        if (attempts < 3) throw renameError(code)
        renameSync(from, to)
      }
    })
    assert.equal(attempts, 3, `${code} should be retried`)
    assert.equal(readFileSync(path, 'utf8'), `${code}\n`)
    assert.deepEqual(readdirSync(directory), ['pms.yml'])
  }
})

test('an exhausted retry budget removes the temporary file and preserves the original', (t) => {
  const directory = tempDir(t)
  const path = join(directory, 'pms.yml')
  const original = 'boundary: "$HOME"\nincludeBoundary: false\n'
  writeFileSync(path, original)
  let attempts = 0
  assert.throws(
    () => atomicWrite(path, 'replacement: true\n', {
      retries: 2,
      retryDelayMs: 0,
      sleep() {},
      rename() {
        attempts += 1
        throw renameError('EPERM')
      }
    }),
    /rename failed with EPERM/
  )
  assert.equal(attempts, 3, 'the first attempt plus two retries')
  assert.equal(readFileSync(path, 'utf8'), original)
  assert.deepEqual(readdirSync(directory), ['pms.yml'])
})

test('a non-retryable rename failure is reported once and leaves the original intact', (t) => {
  const directory = tempDir(t)
  const path = join(directory, 'pms.yml')
  writeFileSync(path, 'old: value\n')
  let attempts = 0
  assert.throws(
    () => atomicWrite(path, 'new: value\n', {
      retries: 5,
      retryDelayMs: 0,
      sleep() {},
      rename() {
        attempts += 1
        throw renameError('EXDEV')
      }
    }),
    /rename failed with EXDEV/
  )
  assert.equal(attempts, 1, 'EXDEV is not a transient lock')
  assert.equal(readFileSync(path, 'utf8'), 'old: value\n')
  assert.deepEqual(readdirSync(directory), ['pms.yml'])
})

test('a write failure cleans up the temporary file and rethrows', (t) => {
  const directory = tempDir(t)
  const path = join(directory, 'pms.yml')
  writeFileSync(path, 'old\n')
  assert.throws(
    () => atomicWrite(path, 'new\n', {
      writeText() {
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
      }
    }),
    /disk full/
  )
  assert.equal(readFileSync(path, 'utf8'), 'old\n')
  assert.deepEqual(readdirSync(directory), ['pms.yml'])
})
