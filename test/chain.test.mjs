import assert from 'node:assert/strict'
import { test } from 'node:test'
import { expandBoundary, isStrictlyInside, projectChain, projectRootOf, uncoveredDirectories } from '../lib/chain.js'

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
  const env = { HOME: '/home/u' }
  assert.equal(expandBoundary('$HOME', env), '/home/u')
  assert.equal(expandBoundary('${HOME}', env), '/home/u')
  assert.equal(expandBoundary('~/AI', env), '/home/u/AI')
  assert.equal(expandBoundary('/srv/root', env), '/srv/root')
  assert.equal(expandBoundary('', env), undefined)
  assert.equal(expandBoundary(undefined, env), undefined)
})

test('isStrictlyInside excludes the boundary itself', () => {
  assert.equal(isStrictlyInside('/home/u/AI', '/home/u'), true)
  assert.equal(isStrictlyInside('/home/u', '/home/u'), false)
  assert.equal(isStrictlyInside('/home/v', '/home/u'), false)
})

test('a boundary chain runs from below the boundary down to cwd', () => {
  const chain = projectChain('/home/u/AI/projects/p', {
    boundary: '$HOME',
    env: { HOME: '/home/u' },
    probe: probeFrom()
  })
  assert.deepEqual(chain, ['/home/u/AI', '/home/u/AI/projects', '/home/u/AI/projects/p'])
})

test('includeBoundary adds the boundary itself', () => {
  const chain = projectChain('/home/u/AI/p', {
    boundary: '$HOME',
    includeBoundary: true,
    env: { HOME: '/home/u' },
    probe: probeFrom()
  })
  assert.deepEqual(chain, ['/home/u', '/home/u/AI', '/home/u/AI/p'])
})

test('maxDepth caps the parent directories above cwd', () => {
  const chain = projectChain('/home/u/AI/projects/p', {
    boundary: '$HOME',
    maxDepth: 1,
    env: { HOME: '/home/u' },
    probe: probeFrom()
  })
  assert.deepEqual(chain, ['/home/u/AI/projects', '/home/u/AI/projects/p'])
})

test('without a boundary the walk stops at the nearest root marker', () => {
  const chain = projectChain('/home/u/AI/projects/p/src', {
    probe: probeFrom({ dirs: ['/home/u/AI/projects/p/.git'] })
  })
  assert.deepEqual(chain, ['/home/u/AI/projects/p', '/home/u/AI/projects/p/src'])
})

test('without a marker the chain degrades to the working directory', () => {
  const chain = projectChain('/home/u/AI/projects/p', { probe: probeFrom() })
  assert.deepEqual(chain, ['/home/u/AI/projects/p'])
})

test('an empty marker list makes the walk depth-bounded only', () => {
  const chain = projectChain('/home/u/AI/p', { rootMarkers: [], maxDepth: 2, probe: probeFrom() })
  assert.deepEqual(chain, ['/home/u', '/home/u/AI', '/home/u/AI/p'])
})

test('a boundary that does not contain cwd never widens discovery', () => {
  const chain = projectChain('/srv/app', {
    boundary: '$HOME',
    env: { HOME: '/home/u' },
    probe: probeFrom({ dirs: ['/srv/app/.git'] })
  })
  assert.deepEqual(chain, ['/srv/app'])
})

test('projectRootOf finds the nearest marker', () => {
  const root = projectRootOf('/home/u/AI/projects/p/src', {
    probe: probeFrom({ dirs: ['/home/u/AI/.git', '/home/u/AI/projects/p/.git'] })
  })
  assert.equal(root, '/home/u/AI/projects/p')
  assert.equal(projectRootOf('/home/u/x', { probe: probeFrom() }), undefined)
})

test('uncoveredDirectories returns the levels above the shipped project root', () => {
  const directories = uncoveredDirectories('/home/u/AI/projects/p/src', {
    boundary: '$HOME',
    env: { HOME: '/home/u' },
    probe: probeFrom({ dirs: ['/home/u/AI/projects/p/.git'] })
  })
  assert.deepEqual(directories, ['/home/u/AI', '/home/u/AI/projects'])
})

test('uncoveredDirectories is empty when the project root sits at the boundary', () => {
  const directories = uncoveredDirectories('/home/u/AI', {
    boundary: '$HOME',
    env: { HOME: '/home/u' },
    probe: probeFrom({ dirs: ['/home/u/AI/.git'] })
  })
  assert.deepEqual(directories, [])
})
