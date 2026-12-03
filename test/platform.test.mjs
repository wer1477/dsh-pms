import assert from 'node:assert/strict'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import {
  isSameOrChild,
  isSamePath,
  isStrictlyInside,
  resolveDshHome,
  resolveHomeDir,
  sanitizeCacheName
} from '../lib/platform.js'

const ROOT = resolve(tmpdir(), 'dsh-pms-tests', 'platform')
const HOME = join(ROOT, 'home', 'u')
const PROFILE = join(ROOT, 'profile', 'u')
const WIN = { path: path.win32, platform: 'win32', realpath: false }
const POSIX = { path: path.posix, platform: 'linux', realpath: false }

test('resolveHomeDir prefers HOME, then USERPROFILE, then os.homedir', () => {
  assert.equal(resolveHomeDir({ HOME, USERPROFILE: PROFILE }), resolve(HOME))
  assert.equal(resolveHomeDir({ HOME: '', USERPROFILE: PROFILE }), resolve(PROFILE))
  assert.equal(resolveHomeDir({ HOME: '   ', USERPROFILE: PROFILE }), resolve(PROFILE))
  assert.equal(resolveHomeDir({}), path.resolve(homedir()))
})

test('resolveDshHome uses DSH_HOME, falls back to <home>/.dsh and never returns a relative path', () => {
  const configured = join(ROOT, 'custom-home')
  assert.equal(resolveDshHome({ DSH_HOME: configured, HOME }), resolve(configured))
  assert.equal(resolveDshHome({ DSH_HOME: '  ', HOME }), resolve(join(HOME, '.dsh')))
  assert.equal(resolveDshHome({ HOME: '' }), resolve(join(homedir(), '.dsh')))
  const relative = resolveDshHome({ DSH_HOME: 'relative-dsh' })
  assert.equal(path.isAbsolute(relative), true)
  assert.equal(relative, resolve('relative-dsh'))
  assert.notEqual(resolveDshHome({ HOME: '' }), '.dsh')
})

test('win32 comparisons are case-insensitive and separator-aware', () => {
  assert.equal(isSamePath('C:\\Users\\Foo', 'c:\\users\\foo', WIN), true)
  assert.equal(isSamePath('C:\\Users\\Foo\\', 'c:/users/foo', WIN), true)
  assert.equal(isStrictlyInside('C:\\Users\\Foo\\project', 'c:\\users\\foo', WIN), true)
  assert.equal(isStrictlyInside('C:\\Users\\Foofoo', 'c:\\users\\foo', WIN), false)
  assert.equal(isStrictlyInside('c:\\users\\foo', 'C:\\Users\\Foo', WIN), false)
  assert.equal(isSameOrChild('C:\\Users\\Foo', 'c:\\users\\foo', WIN), true)
  assert.equal(isSameOrChild('D:\\Users\\Foo', 'C:\\Users\\Foo', WIN), false)
  assert.equal(isStrictlyInside('C:\\Users\\Foo\\a\\b', 'C:\\Users\\Foo\\A', WIN), true)
})

test('drive-letter paths use win32 semantics even on a POSIX host', () => {
  assert.equal(isSamePath('C:\\Users\\Foo', 'c:\\users\\foo'), true)
  assert.equal(isStrictlyInside('C:\\Users\\Foo\\project', 'c:\\users\\foo'), true)
  assert.equal(isSameOrChild('c:/users/foo', 'C:\\Users\\Foo'), true)
})

test('posix comparisons stay case-sensitive', () => {
  assert.equal(isSamePath('/Users/A', '/users/a', POSIX), false)
  assert.equal(isStrictlyInside('/Users/A/project', '/Users/A', POSIX), true)
  assert.equal(isStrictlyInside('/Users/AB', '/Users/A', POSIX), false)
})

test('realpath canonicalizes symlinks and /tmp aliases', () => {
  const realpath = (value) => {
    if (value === '/tmp' || value.startsWith('/tmp/')) return `/private/tmp${value.slice(4)}`
    if (value === '/link/project' || value.startsWith('/link/project/')) {
      return `/real/project${value.slice('/link/project'.length)}`
    }
    return value
  }
  const options = { path: path.posix, platform: 'linux', realpath }
  assert.equal(isStrictlyInside('/tmp/project', '/tmp', options), true)
  assert.equal(isSamePath('/tmp/project', '/private/tmp/project', options), true)
  assert.equal(isStrictlyInside('/link/project/src', '/real', options), true)
})

test('a realpath failure (ENOENT) falls back to a lexical comparison', () => {
  const realpath = () => {
    const error = new Error('missing')
    error.code = 'ENOENT'
    throw error
  }
  const options = { path: path.posix, platform: 'linux', realpath }
  assert.equal(isSamePath('/a/b', '/a/b', options), true)
  assert.equal(isStrictlyInside('/a/b/c', '/a/b', options), true)
  assert.equal(isStrictlyInside('/a/bc', '/a/b', options), false)
})

test('invalid inputs compare false instead of throwing', () => {
  assert.equal(isSamePath(undefined, '/a'), false)
  assert.equal(isSamePath('/a', ''), false)
  assert.equal(isStrictlyInside(null, '/a'), false)
  assert.equal(isSameOrChild('/a/b', ''), false)
})

test('sanitizeCacheName removes illegal characters and protects Windows device names', () => {
  assert.equal(sanitizeCacheName('arxiv'), 'arxiv')
  assert.equal(sanitizeCacheName('a/b\\c:d*e?f"g<h>i|j'), 'a_b_c_d_e_f_g_h_i_j')
  for (const reserved of ['CON', 'con', 'PRN', 'AUX', 'NUL', 'COM1', 'com9', 'LPT1', 'lpt9']) {
    assert.equal(sanitizeCacheName(reserved), `_${reserved}`, reserved)
  }
  assert.equal(sanitizeCacheName('CON.json'), '_CON.json')
  assert.equal(sanitizeCacheName('COM10'), 'COM10')
  assert.equal(sanitizeCacheName('LPT0'), 'LPT0')
  assert.equal(sanitizeCacheName('name.'), 'name')
  assert.equal(sanitizeCacheName('name   '), 'name')
  assert.equal(sanitizeCacheName('..'), '_')
  assert.equal(sanitizeCacheName(''), '_')
  assert.equal(sanitizeCacheName(undefined), '_')
  const long = sanitizeCacheName('x'.repeat(500))
  assert.equal(long.length <= 120, true)
  assert.equal(long.length > 0, true)
})
