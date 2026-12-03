import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createMcpDiagnostics, DIAGNOSTIC_STAGES } from '../lib/mcp-diagnostics.js'

test('records are grouped by session and listed for the current directory', () => {
  const diagnostics = createMcpDiagnostics({ now: () => '2026-12-04T00:00:00.000Z' })
  diagnostics.begin('session-1', '/repo')
  assert.equal(diagnostics.report({
    sessionId: 'session-1',
    cwd: '/repo',
    serverName: 'remote',
    stage: 'start',
    level: 'error',
    message: 'spawn failed'
  }), true)
  assert.equal(diagnostics.report({
    sessionId: 'session-2',
    cwd: '/other',
    stage: 'resolve',
    message: 'invalid config'
  }), true)
  const records = diagnostics.listAt('/repo')
  assert.equal(records.length, 1)
  assert.equal(records[0].serverName, 'remote')
  assert.equal(records[0].stage, 'start')
  assert.equal(records[0].level, 'error')
  assert.equal(records[0].at, '2026-12-04T00:00:00.000Z')
  assert.deepEqual(diagnostics.listAt('/nothing'), [])
})

test('the same session/server/stage replaces its record instead of accumulating', () => {
  const diagnostics = createMcpDiagnostics()
  diagnostics.begin('session-1', '/repo')
  diagnostics.report({ sessionId: 'session-1', cwd: '/repo', serverName: 'remote', stage: 'start', message: 'first' })
  diagnostics.report({ sessionId: 'session-1', cwd: '/repo', serverName: 'remote', stage: 'start', message: 'second' })
  const records = diagnostics.listForSession('session-1')
  assert.equal(records.length, 1)
  assert.equal(records[0].message, 'second')
})

test('a successful startup clears one server and a session clear removes the rest', () => {
  const diagnostics = createMcpDiagnostics()
  diagnostics.begin('session-1', '/repo')
  diagnostics.report({ sessionId: 'session-1', cwd: '/repo', serverName: 'remote', stage: 'start', message: 'boom' })
  diagnostics.report({ sessionId: 'session-1', cwd: '/repo', stage: 'resolve', message: 'unset variable' })
  diagnostics.clearServer('session-1', 'remote')
  assert.deepEqual(diagnostics.listForSession('session-1').map((record) => record.stage), ['resolve'])
  diagnostics.clear('session-1')
  assert.deepEqual(diagnostics.listForSession('session-1'), [])
})

test('unknown stages fall back to resolve, messages are bounded, and invalid input is ignored', () => {
  const diagnostics = createMcpDiagnostics()
  diagnostics.begin('session-1', '/repo')
  assert.equal(diagnostics.report({ sessionId: 'session-1', message: 'x', stage: 'not-a-stage' }), true)
  assert.equal(diagnostics.listForSession('session-1')[0].stage, 'resolve')
  diagnostics.report({ sessionId: 'session-1', serverName: 's', stage: 'start', message: 'y'.repeat(2000) })
  assert.ok(diagnostics.listForSession('session-1').every((record) => record.message.length <= 600))
  assert.equal(diagnostics.report({ sessionId: '', message: 'x' }), false)
  assert.equal(diagnostics.report({ sessionId: 'session-1', message: '   ' }), false)
  assert.deepEqual(DIAGNOSTIC_STAGES, ['resolve', 'validate', 'mount', 'start', 'connect', 'probe'])
})

test('multiple serverless resolution warnings are all kept', () => {
  const diagnostics = createMcpDiagnostics()
  diagnostics.begin('session-1', '/repo')
  diagnostics.report({ sessionId: 'session-1', stage: 'resolve', message: 'first warning' })
  diagnostics.report({ sessionId: 'session-1', stage: 'resolve', message: 'second warning' })
  diagnostics.report({ sessionId: 'session-1', stage: 'resolve', message: 'first warning' })
  assert.deepEqual(
    diagnostics.listForSession('session-1').map((record) => record.message).sort(),
    ['first warning', 'second warning']
  )
})

test('the per-session record cap drops the oldest record', () => {
  const diagnostics = createMcpDiagnostics()
  diagnostics.begin('session-1', '/repo')
  for (let index = 0; index < 70; index += 1) {
    diagnostics.report({
      sessionId: 'session-1',
      serverName: `server-${index}`,
      stage: 'start',
      message: `failure ${index}`
    })
  }
  const records = diagnostics.listForSession('session-1')
  assert.equal(records.length, 64)
  assert.equal(records.some((record) => record.message === 'failure 0'), false)
  assert.equal(records.some((record) => record.message === 'failure 69'), true)
})

test('a stale generation cannot report, clear, or resurrect a session', () => {
  const diagnostics = createMcpDiagnostics()
  const first = diagnostics.begin('session-1', '/repo')
  assert.equal(typeof first, 'number')
  assert.equal(diagnostics.generationOf('session-1'), first)

  /* A late report may not move the session to another directory. */
  diagnostics.report({
    sessionId: 'session-1',
    cwd: '/elsewhere',
    generation: first,
    serverName: 'remote',
    stage: 'start',
    message: 'boom'
  })
  assert.equal(diagnostics.listForSession('session-1')[0].cwd, '/repo')

  const second = diagnostics.begin('session-1', '/repo-2')
  assert.notEqual(second, first)
  assert.equal(diagnostics.report({
    sessionId: 'session-1',
    generation: first,
    stage: 'resolve',
    message: 'late failure'
  }), false)
  assert.deepEqual(diagnostics.listForSession('session-1'), [])

  diagnostics.report({
    sessionId: 'session-1',
    generation: second,
    serverName: 'remote',
    stage: 'start',
    message: 'current failure'
  })
  assert.equal(diagnostics.listForSession('session-1').length, 1)

  /* A stale disposal must not clear the newer generation. */
  diagnostics.clear('session-1', first)
  assert.equal(diagnostics.listForSession('session-1').length, 1)
  diagnostics.clear('session-1', second)
  assert.deepEqual(diagnostics.listForSession('session-1'), [])

  /* The cleared generation cannot be recreated by a late rejection. */
  assert.equal(diagnostics.report({
    sessionId: 'session-1',
    generation: second,
    stage: 'connect',
    message: 'very late'
  }), false)
  assert.deepEqual(diagnostics.listForSession('session-1'), [])
})

test('a stale generation cannot clear a newer server diagnostic', () => {
  const diagnostics = createMcpDiagnostics()
  const oldGeneration = diagnostics.begin('session-1', '/repo')
  diagnostics.begin('session-1', '/repo')
  diagnostics.report({ sessionId: 'session-1', serverName: 'remote', stage: 'start', message: 'failure' })
  diagnostics.clearServer('session-1', 'remote', oldGeneration)
  assert.equal(diagnostics.listForSession('session-1').length, 1)
  diagnostics.clearServer('session-1', 'remote', diagnostics.generationOf('session-1'))
  assert.deepEqual(diagnostics.listForSession('session-1'), [])
})
