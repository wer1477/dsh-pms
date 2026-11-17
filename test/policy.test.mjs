import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mergePolicies, parsePolicy } from '../lib/policy.js'

test('an empty document yields every knob unset', () => {
  const { policy, warnings } = parsePolicy(undefined, { filePath: 'x.yml' })
  assert.deepEqual(warnings, [])
  assert.equal(policy.inherit, undefined)
  assert.deepEqual(policy.mcp.disable, [])
})

test('a full document is parsed', () => {
  const { policy, warnings } = parsePolicy(
    {
      version: 1,
      inherit: false,
      order: 5,
      instructions: { disable: true },
      mcp: { disable: ['arxiv'], enable: ['exa'], progressive: false },
      skills: { disable: ['peer-review'] }
    },
    { filePath: 'x.yml' }
  )
  assert.deepEqual(warnings, [])
  assert.equal(policy.inherit, false)
  assert.equal(policy.order, 5)
  assert.equal(policy.instructions.disable, true)
  assert.deepEqual(policy.mcp.disable, ['arxiv'])
  assert.deepEqual(policy.mcp.enable, ['exa'])
  assert.equal(policy.mcp.progressive, false)
  assert.deepEqual(policy.skills.disable, ['peer-review'])
})

test('malformed values warn instead of throwing', () => {
  const { policy, warnings } = parsePolicy(
    { inherit: 'yes', order: 'high', mcp: { disable: 'arxiv' }, nope: 1 },
    { filePath: 'x.yml' }
  )
  assert.equal(policy.inherit, undefined)
  assert.equal(policy.order, undefined)
  assert.deepEqual(policy.mcp.disable, [])
  assert.equal(warnings.length, 4)
  assert.ok(warnings.every((line) => line.startsWith('x.yml: ')))
})

test('a non-mapping document is ignored with one warning', () => {
  const { warnings } = parsePolicy([1, 2], { filePath: 'x.yml' })
  assert.equal(warnings.length, 1)
})

test('a nearer disable adds to a farther one and enable cancels it', () => {
  const far = { path: '/a/pms.yml', policy: parsePolicy({ mcp: { disable: ['arxiv', 'exa'] } }).policy }
  const near = {
    path: '/a/b/pms.yml',
    policy: parsePolicy({ mcp: { disable: ['tavily'], enable: ['exa'] }, order: 2 }).policy
  }
  const { effective, warnings } = mergePolicies([far, near])
  assert.deepEqual(warnings, [])
  assert.deepEqual(effective.mcp.disable, ['arxiv', 'tavily'])
  assert.equal(effective.order, 2)
  assert.equal(effective.inherit, true)
  assert.equal(effective.mcp.progressive, true)
})

test('a nearer level overrides scalar knobs only when it declares them', () => {
  const far = { path: '/a/pms.yml', policy: parsePolicy({ mcp: { progressive: false }, instructions: { disable: true } }).policy }
  const near = { path: '/a/b/pms.yml', policy: parsePolicy({ order: 7 }).policy }
  const { effective } = mergePolicies([far, near])
  assert.equal(effective.mcp.progressive, false)
  assert.equal(effective.instructions.disable, true)
  assert.equal(effective.order, 7)
})

test('a nearer enable cannot resurrect a farther list entry it never mentions', () => {
  const far = { path: '/a/pms.yml', policy: parsePolicy({ skills: { disable: ['x', 'y'] } }).policy }
  const near = { path: '/a/b/pms.yml', policy: parsePolicy({ skills: { enable: ['x'] } }).policy }
  const { effective } = mergePolicies([far, near])
  assert.deepEqual(effective.skills.disable, ['y'])
})
