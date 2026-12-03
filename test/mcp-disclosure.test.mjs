import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DISCLOSURE_RECORD,
  createDisclosureStore,
  disclosurePayload,
  readDisclosedNames
} from '../lib/mcp-disclosure.js'

test('a session starts with nothing disclosed', () => {
  const store = createDisclosureStore()
  assert.deepEqual(store.list('s1'), [])
  assert.equal(store.size('s1'), 0)
})

test('add reports only the names that were new', () => {
  const store = createDisclosureStore()
  assert.deepEqual(store.add('s1', ['a', 'b']), ['a', 'b'])
  assert.deepEqual(store.add('s1', ['b', 'c']), ['c'])
  assert.deepEqual(store.list('s1'), ['a', 'b', 'c'])
})

test('sessions are isolated', () => {
  const store = createDisclosureStore()
  store.add('s1', ['a'])
  assert.deepEqual(store.list('s2'), [])
})

test('the set is live for the predicate that reads it', () => {
  const store = createDisclosureStore()
  const set = store.of('s1')
  store.add('s1', ['a'])
  assert.equal(set.has('a'), true)
})

test('persist receives the newly added names once', () => {
  const calls = []
  const store = createDisclosureStore({ persist: (sessionId, added) => calls.push({ sessionId, added }) })
  store.add('s1', ['a', 'b'])
  store.add('s1', ['b', 'c'])
  store.add('s1', [])
  assert.deepEqual(calls, [
    { sessionId: 's1', added: ['a', 'b'] },
    { sessionId: 's1', added: ['c'] }
  ])
})

test('hydrate unions restored names without writing a new record', () => {
  const calls = []
  const store = createDisclosureStore({ persist: (...args) => calls.push(args) })
  assert.deepEqual(store.hydrate('s1', ['a', 'b']), ['a', 'b'])
  assert.deepEqual(store.hydrate('s1', ['b', 'c']), ['c'])
  assert.deepEqual(store.list('s1'), ['a', 'b', 'c'])
  assert.deepEqual(calls, [])
})

test('replace and forget reset one session', () => {
  const store = createDisclosureStore()
  store.add('s1', ['a', 'b'])
  store.replace('s1', ['c'])
  assert.deepEqual(store.list('s1'), ['c'])
  store.forget('s1')
  assert.deepEqual(store.list('s1'), [])
})

test('junk names are ignored', () => {
  const store = createDisclosureStore()
  assert.deepEqual(store.add('s1', ['', null, undefined, 'ok']), ['ok'])
})

test('a persist failure is reported but does not lose the in-memory grant', () => {
  const errors = []
  const store = createDisclosureStore({
    persist: () => {
      throw new Error('read-only session')
    },
    onError: (error) => errors.push(error.message)
  })
  assert.deepEqual(store.add('s1', ['a']), ['a'])
  assert.equal(store.of('s1').has('a'), true)
  assert.deepEqual(errors, ['read-only session'])
})

test('session records are read back as a sorted union', () => {
  const events = [
    {
      type: DISCLOSURE_RECORD,
      seq: 1,
      time: 1,
      ignorable: true,
      data: { version: 1, tools: ['mcp__exa__b', 'mcp__exa__a'] }
    },
    {
      type: DISCLOSURE_RECORD,
      seq: 2,
      time: 2,
      ignorable: true,
      data: { version: 1, tools: ['mcp__arxiv__x', 'mcp__exa__a'] }
    }
  ]
  assert.deepEqual(readDisclosedNames(events), ['mcp__arxiv__x', 'mcp__exa__a', 'mcp__exa__b'])
})

test('an unknown, required, malformed or foreign record is ignored', () => {
  const events = [
    { type: DISCLOSURE_RECORD, ignorable: true, data: { version: 9, tools: ['future'] } },
    { type: DISCLOSURE_RECORD, ignorable: false, data: { version: 1, tools: ['required'] } },
    { type: DISCLOSURE_RECORD, ignorable: true, data: { version: 1, tools: 'nope' } },
    { type: 'plugin:other/tool', ignorable: true, data: { version: 1, tools: ['foreign'] } },
    { type: DISCLOSURE_RECORD, ignorable: true, data: { version: 1, tools: ['', 4, 'ok'] } }
  ]
  assert.deepEqual(readDisclosedNames(events), ['ok'])
})

test('the payload carries only valid names', () => {
  assert.deepEqual(disclosurePayload(['a', '', 3, 'b']), { version: 1, tools: ['a', 'b'] })
})
