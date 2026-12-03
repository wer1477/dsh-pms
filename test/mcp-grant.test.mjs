import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createGrantLayer } from '../lib/mcp-grant.js'

/** A registry that behaves like `ctx.tools.register(definition, { when })`. */
function fakeTools() {
  const registrations = new Map()
  return {
    registrations,
    register(definition, options = {}) {
      if (registrations.has(definition.name)) throw new Error(`duplicate ${definition.name}`)
      registrations.set(definition.name, { definition, when: options.when })
      return () => registrations.delete(definition.name)
    }
  }
}

/** One MCP-shaped definition. */
function definition(name) {
  return {
    name,
    description: 'does something',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'object' }, render: () => [] },
    execute: async () => ({})
  }
}

test('a grant is a conditional registration, not a definition field', () => {
  const tools = fakeTools()
  const disclosed = new Set()
  const grants = createGrantLayer({ tools, isDisclosed: (name) => disclosed.has(name) })
  assert.equal(grants.grant('mcp__exa__x', definition('mcp__exa__x')), true)
  const registered = tools.registrations.get('mcp__exa__x')
  assert.equal(typeof registered.when, 'function')
  assert.equal(Object.hasOwn(registered.definition, 'when'), false)
})

test('the condition reads the live disclosure set', () => {
  const tools = fakeTools()
  const disclosed = new Set()
  const grants = createGrantLayer({ tools, isDisclosed: (name) => disclosed.has(name) })
  grants.grant('mcp__exa__x', definition('mcp__exa__x'))
  const { when } = tools.registrations.get('mcp__exa__x')
  assert.equal(when(), false)
  disclosed.add('mcp__exa__x')
  assert.equal(when(), true)
})

test('an unavailable definition grants nothing', () => {
  const tools = fakeTools()
  const grants = createGrantLayer({ tools, isDisclosed: () => true })
  assert.equal(grants.grant('mcp__exa__x', undefined), false)
  assert.equal(grants.has('mcp__exa__x'), false)
})

test('granting twice keeps one registration', () => {
  const tools = fakeTools()
  const grants = createGrantLayer({ tools, isDisclosed: () => true })
  grants.grant('mcp__exa__x', definition('mcp__exa__x'))
  grants.grant('mcp__exa__x', definition('mcp__exa__x'))
  assert.equal(tools.registrations.size, 1)
})

test('a registration conflict is reported, not thrown', () => {
  const tools = fakeTools()
  tools.registrations.set('mcp__exa__x', { definition: definition('mcp__exa__x'), when: undefined })
  const grants = createGrantLayer({ tools, isDisclosed: () => true })
  assert.equal(grants.grant('mcp__exa__x', definition('mcp__exa__x')), false)
  assert.equal(grants.has('mcp__exa__x'), false)
})

test('revoke and dispose lift the registrations', () => {
  const tools = fakeTools()
  const grants = createGrantLayer({ tools, isDisclosed: () => true })
  grants.grant('a', definition('a'))
  grants.grant('b', definition('b'))
  assert.equal(grants.revoke('a'), true)
  assert.equal(grants.revoke('a'), false)
  assert.deepEqual([...tools.registrations.keys()], ['b'])
  grants.dispose()
  assert.equal(tools.registrations.size, 0)
  assert.deepEqual(grants.names(), [])
})

test('a grant remembers the definition it was cloned from', () => {
  const tools = fakeTools()
  const grants = createGrantLayer({ tools, isDisclosed: () => true })
  const source = definition('mcp__exa__x')
  grants.grant('mcp__exa__x', source)
  assert.equal(grants.source('mcp__exa__x'), source)
  assert.notEqual(tools.registrations.get('mcp__exa__x').definition, source)
})
