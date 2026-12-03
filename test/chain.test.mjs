import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { expandBoundary, isStrictlyInside, projectChain, projectChainEntries, projectRootOf, uncoveredDirectories } from '../lib/chain.js'

/* Build paths with `join` so the same suite runs on POSIX and Windows. The
   directories do not need to exist: the probe answers explicitly and the path
   helpers fall back to `path.resolve` on ENOENT. */
const ROOT = resolve(tmpdir(), 'dsh-pms-tests', 'chain')
const HOME = join(ROOT, 'home', 'u')
const AI = join(HOME, 'AI')
const PROJECTS = join(AI, 'projects')
const PROJECT = join(PROJECTS, 'p')
const SRC = join(PROJECT, 'src')

/** Build a probe answering from explicit sets. */
function probeFrom({ files = [], dirs = [], text = {} } = {}) {
  const fileSet = new Set(files)
  const dirSet = new Set(dirs)
  return {
    exists: (path) => fileSet.has(path) || dirSet.has(path),
    stat: (path) => (fileSet.has(path) ? { size: text[path]?.length ?? 0, mtimeMs: 0 } : undefined),
    readText: (path) => {
      if (!(path in text)) throw new Error(`missing ${path}`)
      return text[path]
    }
  }
}

test('expandBoundary understands ~, $HOME and absolute paths', () => {
  const env = { HOME }
  assert.equal(expandBoundary('$HOME', env), resolve(HOME))
  assert.equal(expandBoundary('${HOME}', env), resolve(HOME))
  assert.equal(expandBoundary('~/AI', env), resolve(join(HOME, 'AI')))
  assert.equal(expandBoundary(join(ROOT, 'srv', 'root'), env), resolve(join(ROOT, 'srv', 'root')))
  assert.equal(expandBoundary('', env), undefined)
  assert.equal(expandBoundary(undefined, env), undefined)
})

test('expandBoundary falls back to USERPROFILE when HOME is empty', () => {
  assert.equal(expandBoundary('~/AI', { HOME: '', USERPROFILE: HOME }), resolve(join(HOME, 'AI')))
})

test('isStrictlyInside excludes the boundary itself', () => {
  assert.equal(isStrictlyInside(join(HOME, 'AI'), HOME), true)
  assert.equal(isStrictlyInside(HOME, HOME), false)
  assert.equal(isStrictlyInside(join(ROOT, 'home', 'v'), HOME), false)
})

test('a boundary chain runs from below the boundary down to cwd', () => {
  const chain = projectChain(join(HOME, 'AI', 'projects', 'p'), {
    boundary: '$HOME',
    env: { HOME },
    probe: probeFrom()
  })
  assert.deepEqual(chain, [join(HOME, 'AI'), join(HOME, 'AI', 'projects'), join(HOME, 'AI', 'projects', 'p')])
})

test('includeBoundary adds the boundary itself', () => {
  const chain = projectChain(join(HOME, 'AI', 'p'), {
    boundary: '$HOME',
    includeBoundary: true,
    env: { HOME },
    probe: probeFrom()
  })
  assert.deepEqual(chain, [HOME, join(HOME, 'AI'), join(HOME, 'AI', 'p')])
})

test('maxDepth caps the parent directories above cwd', () => {
  const chain = projectChain(join(HOME, 'AI', 'projects', 'p'), {
    boundary: '$HOME',
    maxDepth: 1,
    env: { HOME },
    probe: probeFrom()
  })
  assert.deepEqual(chain, [join(HOME, 'AI', 'projects'), join(HOME, 'AI', 'projects', 'p')])
})

test('without a boundary the walk stops at the nearest root marker', () => {
  const chain = projectChain(SRC, {
    probe: probeFrom({ dirs: [join(PROJECT, '.git')] })
  })
  assert.deepEqual(chain, [PROJECT, SRC])
})

test('without a marker the chain degrades to the working directory', () => {
  const chain = projectChain(PROJECT, { probe: probeFrom() })
  assert.deepEqual(chain, [PROJECT])
})

test('an empty marker list makes the walk depth-bounded only', () => {
  const chain = projectChain(join(HOME, 'AI', 'p'), { rootMarkers: [], maxDepth: 2, probe: probeFrom() })
  assert.deepEqual(chain, [HOME, join(HOME, 'AI'), join(HOME, 'AI', 'p')])
})

test('a boundary that does not contain cwd never widens discovery', () => {
  const app = join(ROOT, 'srv', 'app')
  const chain = projectChain(app, {
    boundary: '$HOME',
    env: { HOME },
    probe: probeFrom({ dirs: [join(app, '.git')] })
  })
  assert.deepEqual(chain, [app])
})

test('projectRootOf finds the nearest marker', () => {
  const root = projectRootOf(SRC, {
    probe: probeFrom({ dirs: [join(AI, '.git'), join(PROJECT, '.git')] })
  })
  assert.equal(root, PROJECT)
  assert.equal(projectRootOf(join(HOME, 'x'), { probe: probeFrom() }), undefined)
})

test('uncoveredDirectories returns the levels above the shipped project root', () => {
  const directories = uncoveredDirectories(SRC, {
    boundary: '$HOME',
    env: { HOME },
    probe: probeFrom({ dirs: [join(PROJECT, '.git')] })
  })
  assert.deepEqual(directories, [AI, PROJECTS])
})

test('uncoveredDirectories is empty when the project root sits at the boundary', () => {
  const directories = uncoveredDirectories(AI, {
    boundary: '$HOME',
    env: { HOME },
    probe: probeFrom({ dirs: [join(AI, '.git')] })
  })
  assert.deepEqual(directories, [])
})

test('uncoveredDirectories without a marker owns the ancestors above cwd', () => {
  const directories = uncoveredDirectories(join(HOME, 'AI', 'p'), {
    boundary: '$HOME',
    env: { HOME },
    probe: probeFrom()
  })
  assert.deepEqual(directories, [join(HOME, 'AI')])
})

test('cwd equal to the boundary keeps a single chain level', () => {
  assert.deepEqual(
    projectChain(HOME, { boundary: '$HOME', env: { HOME }, probe: probeFrom() }),
    [resolve(HOME)]
  )
  assert.deepEqual(
    projectChain(HOME, { boundary: '$HOME', includeBoundary: true, env: { HOME }, probe: probeFrom() }),
    [resolve(HOME)]
  )
})

test('projectChainEntries keeps a display path for a symlinked cwd', () => {
  const outside = join(ROOT, 'outside')
  const link = join(outside, 'link')
  const probe = probeFrom()
  const entries = projectChainEntries(link, {
    boundary: '$HOME',
    env: { HOME },
    probe,
    realpath: (path) => (path === resolve(link) ? resolve(AI) : path)
  })
  assert.deepEqual(entries.map((entry) => entry.id), [resolve(AI)])
  assert.equal(entries.at(-1).displayPath, resolve(link))
})
