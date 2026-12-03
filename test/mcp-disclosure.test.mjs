import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DISCLOSURE_RECORD,
  DISCLOSURE_VERSION,
  createDisclosureStore,
  disclosurePayload,
  readDisclosedNames,
  readDisclosureRecords
} from '../lib/mcp-disclosure.js'

/** A valid identity-shaped digest. */
function digest(character = 'a') {
  return character.repeat(64)
}

/** One v2 disclosure entry. */
function entry(toolName, serverName = 'exa', serverIdentity = digest()) {
  return { toolName, serverName, serverIdentity }
}

/** One v2 session event. */
function event(tools, extra = {}) {
  return { type: DISCLOSURE_RECORD, ignorable: true, data: { version: DISCLOSURE_VERSION, tools, ...extra } }
}

test('a session starts with nothing disclosed', () => {
  const store = createDisclosureStore()
  assert.deepEqual(store.list('s1'), [])
  assert.equal(store.size('s1'), 0)
  assert.deepEqual(store.entries('s1'), [])
})

test('add reports only names that were new or re-bound', () => {
  const store = createDisclosureStore()
  const a = entry('a')
  const b = entry('b')
  assert.deepEqual(store.add('s1', [a, b]), ['a', 'b'])
  assert.deepEqual(store.add('s1', [b]), [])
  assert.deepEqual(store.add('s1', [{ ...b, serverIdentity: digest('b') }]), ['b'])
  assert.deepEqual(store.list('s1'), ['a', 'b'])
  assert.equal(store.identityOf('s1', 'b'), digest('b'))
  assert.deepEqual(store.entryOf('s1', 'b'), entry('b', 'exa', digest('b')))
})

test('sessions are isolated', () => {
  const store = createDisclosureStore()
  store.add('s1', [entry('a')])
  assert.deepEqual(store.list('s2'), [])
  assert.equal(store.identityOf('s2', 'a'), undefined)
})

test('the name set stays live for the predicate that reads it', () => {
  const store = createDisclosureStore()
  const set = store.of('s1')
  store.add('s1', [entry('a')])
  assert.equal(set.has('a'), true)
  store.forgetTool('s1', 'a')
  assert.equal(set.has('a'), false)
})

test('persist receives only complete identity entries once', () => {
  const calls = []
  const store = createDisclosureStore({ persist: (sessionId, added) => calls.push({ sessionId, added }) })
  store.add('s1', [entry('a'), entry('b')])
  store.add('s1', [entry('b'), entry('c')])
  store.add('s1', [])
  assert.deepEqual(calls, [
    {
      sessionId: 's1',
      added: [entry('a'), entry('b')]
    },
    {
      sessionId: 's1',
      added: [entry('c')]
    }
  ])
})

test('persist never copies extra configuration or credential fields', () => {
  const calls = []
  const store = createDisclosureStore({ persist: (_sessionId, added) => calls.push(added) })
  const secret = 'FAKE_DISCLOSURE_SECRET_123'
  store.add('s1', [{
    toolName: 'mcp__remote__search',
    serverName: 'remote',
    serverIdentity: digest('c'),
    config: { url: `https://host.example/?key=${secret}` },
    headers: { Authorization: secret }
  }])
  assert.deepEqual(calls, [[entry('mcp__remote__search', 'remote', digest('c'))]])
  assert.equal(JSON.stringify(calls).includes(secret), false)
})

test('a bare legacy name is held in memory but never persisted', () => {
  const calls = []
  const store = createDisclosureStore({ persist: (...args) => calls.push(args) })
  assert.deepEqual(store.add('s1', ['mcp__exa__x']), ['mcp__exa__x'])
  assert.equal(store.of('s1').has('mcp__exa__x'), true)
  assert.equal(store.identityOf('s1', 'mcp__exa__x'), undefined)
  assert.deepEqual(calls, [])
})

test('hydrate unions v2 records without writing a new record', () => {
  const calls = []
  const store = createDisclosureStore({ persist: (...args) => calls.push(args) })
  assert.deepEqual(store.hydrate('s1', [entry('a'), entry('b')]), ['a', 'b'])
  assert.deepEqual(store.hydrate('s1', [entry('b'), entry('c')]), ['c'])
  assert.deepEqual(store.hydrate('s1', ['legacy']), [])
  assert.deepEqual(store.list('s1'), ['a', 'b', 'c'])
  assert.deepEqual(calls, [])
})

test('replace and forget reset one session without leaking the name set', () => {
  const store = createDisclosureStore()
  store.add('s1', [entry('a'), entry('b')])
  store.replace('s1', [entry('c')])
  assert.deepEqual(store.list('s1'), ['c'])
  assert.equal(store.of('s1').has('a'), false)
  assert.equal(store.of('s1').has('c'), true)
  store.forget('s1')
  assert.deepEqual(store.list('s1'), [])
})

test('junk entries are ignored', () => {
  const store = createDisclosureStore()
  assert.deepEqual(store.add('s1', ['', null, undefined, 'ok', { toolName: '' }, { name: 'named', serverName: 'x' }]), ['ok', 'named'])
  assert.deepEqual(store.list('s1'), ['named', 'ok'])
  assert.equal(store.identityOf('s1', 'named'), undefined)
})

test('a persist failure is reported but does not lose the in-memory grant', () => {
  const errors = []
  const store = createDisclosureStore({
    persist: () => {
      throw new Error('read-only session')
    },
    onError: (error) => errors.push(error.message)
  })
  assert.deepEqual(store.add('s1', [entry('a')]), ['a'])
  assert.equal(store.of('s1').has('a'), true)
  assert.deepEqual(errors, ['read-only session'])
})

test('v2 records are read back as a sorted, last-write-wins list', () => {
  const events = [
    event([entry('mcp__exa__b', 'exa', digest('a'))]),
    event([entry('mcp__exa__a', 'exa', digest('b')), entry('mcp__exa__b', 'exa', digest('c'))])
  ]
  assert.deepEqual(readDisclosureRecords(events).tools, [
    entry('mcp__exa__a', 'exa', digest('b')),
    entry('mcp__exa__b', 'exa', digest('c'))
  ])
})

test('v1 names remain readable but are separated from restorable v2 records', () => {
  const events = [
    { type: DISCLOSURE_RECORD, ignorable: true, data: { version: 1, tools: ['mcp__exa__old'] } },
    event([entry('mcp__exa__new')])
  ]
  const parsed = readDisclosureRecords(events)
  assert.deepEqual(parsed.tools, [entry('mcp__exa__new')])
  assert.deepEqual(parsed.legacyNames, ['mcp__exa__old'])
  assert.deepEqual(readDisclosedNames(events), ['mcp__exa__new', 'mcp__exa__old'])
})

test('unknown, required, malformed or foreign records are ignored', () => {
  const events = [
    { type: DISCLOSURE_RECORD, ignorable: true, data: { version: 9, tools: [entry('future')] } },
    { type: DISCLOSURE_RECORD, ignorable: false, data: { version: 2, tools: [entry('required')] } },
    event([{ toolName: 'missing-server', serverIdentity: digest() }]),
    event([{ toolName: 'bad-digest', serverName: 'x', serverIdentity: 'not-a-digest' }]),
    event([]),
    { type: 'plugin:other/tool', ignorable: true, data: { version: 2, tools: [entry('foreign')] } },
    event([entry('ok')], { extra: 'ignored' })
  ]
  const parsed = readDisclosureRecords(events)
  assert.deepEqual(parsed.tools, [entry('ok')])
  assert.deepEqual(parsed.legacyNames, [])
  assert.ok(parsed.invalid > 0)
})

test('the payload carries only source-bound tool records', () => {
  const payload = disclosurePayload([
    entry('b', 'exa', digest('b')),
    entry('a', 'arxiv', digest('a')),
    'legacy-name',
    { toolName: 'no-source' }
  ])
  assert.deepEqual(payload, {
    version: DISCLOSURE_VERSION,
    tools: [
      entry('a', 'arxiv', digest('a')),
      entry('b', 'exa', digest('b'))
    ]
  })
  const text = JSON.stringify(payload)
  assert.equal(text.includes('command'), false)
  assert.equal(text.includes('url'), false)
  assert.equal(text.includes('headers'), false)
  assert.equal(text.includes('env'), false)
  assert.deepEqual(disclosurePayload(['a', '', 3, 'b']), { version: 1, tools: ['a', 'b'] })
})
