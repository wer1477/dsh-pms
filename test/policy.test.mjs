import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { mergePolicies, parsePolicy } from '../lib/policy.js'

const ROOT = resolve(tmpdir(), 'dsh-pms-tests', 'policy')
const FAR = join(ROOT, 'pms.yml')
const NEAR = join(ROOT, 'b', 'pms.yml')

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
      mcp: { disable: ['arxiv'], enable: ['exa'] },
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
  const far = { path: FAR, policy: parsePolicy({ mcp: { disable: ['arxiv', 'exa'] } }).policy }
  const near = {
    path: NEAR,
    policy: parsePolicy({ mcp: { disable: ['tavily'], enable: ['exa'] }, order: 2 }).policy
  }
  const { effective, warnings } = mergePolicies([far, near])
  assert.deepEqual(warnings, [])
  assert.deepEqual(effective.mcp.disable, ['arxiv', 'tavily'])
  assert.equal(effective.order, 2)
  assert.equal(effective.inherit, true)
})

test('a nearer level overrides scalar knobs only when it declares them', () => {
  const far = { path: FAR, policy: parsePolicy({ order: 3, instructions: { disable: true } }).policy }
  const near = { path: NEAR, policy: parsePolicy({ order: 7 }).policy }
  const { effective } = mergePolicies([far, near])
  assert.equal(effective.instructions.disable, true)
  assert.equal(effective.order, 7)
})

test('a nearer enable cannot resurrect a farther list entry it never mentions', () => {
  const far = { path: FAR, policy: parsePolicy({ skills: { disable: ['x', 'y'] } }).policy }
  const near = { path: NEAR, policy: parsePolicy({ skills: { enable: ['x'] } }).policy }
  const { effective } = mergePolicies([far, near])
  assert.deepEqual(effective.skills.disable, ['y'])
})

test('instructions.order is scoped and top-level order remains a legacy alias', () => {
  const scoped = parsePolicy({ instructions: { order: 10 } }, { filePath: 'x.yml' })
  assert.equal(scoped.policy.instructions.order, 10)
  assert.equal(scoped.policy.order, undefined)

  const legacy = parsePolicy({ order: 4 }, { filePath: 'x.yml' })
  assert.equal(legacy.policy.order, 4)
  assert.equal(legacy.policy.instructions.order, 4)

  const both = parsePolicy({ order: 4, instructions: { order: 10 } }, { filePath: 'x.yml' })
  assert.equal(both.policy.instructions.order, 10)
  assert.equal(both.warnings.length, 1)
  assert.match(both.warnings[0], /legacy alias/)
})

test('a nearer instructions.order overrides a farther one for the panel view', () => {
  const far = { path: FAR, policy: parsePolicy({ instructions: { order: 3 } }).policy }
  const near = { path: NEAR, policy: parsePolicy({ instructions: { order: 7, disable: true } }).policy }
  const { effective } = mergePolicies([far, near])
  assert.equal(effective.order, 7)
  assert.equal(effective.instructions.order, 7)
  assert.equal(effective.instructions.disable, true)
})

test('a malformed instructions.order warns and keeps the knob unset', () => {
  const { policy, warnings } = parsePolicy({ instructions: { order: 'high' } }, { filePath: 'x.yml' })
  assert.equal(policy.instructions.order, undefined)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /instructions\.order/)
})
