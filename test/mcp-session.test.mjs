import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Session, appendPluginRecord } from '@deepseek-ai/dsh-session'
import { DISCLOSURE_RECORD, disclosurePayload, readDisclosedNames } from '../lib/mcp-disclosure.js'

/** A valid identity-shaped digest. */
function digest(character) {
  return character.repeat(64)
}

/** One v2 disclosure record. */
function disclosed(toolName, serverName) {
  return { toolName, serverName, serverIdentity: digest(serverName === 'exa' ? 'a' : 'b') }
}

/** Build a throwaway independent session. */
function session(id) {
  return Session.create(id)
}

test('a disclosure plugin record survives a session seed restore', () => {
  const original = session('disclosure-origin')
  appendPluginRecord(original, DISCLOSURE_RECORD, disclosurePayload([disclosed('mcp__exa__web_search_exa', 'exa')]))
  appendPluginRecord(original, DISCLOSURE_RECORD, disclosurePayload([disclosed('mcp__arxiv__search_papers', 'arxiv')]))

  const restored = Session.create('disclosure-restored', original.snapshotEvents(), {
    ...original.header,
    id: 'disclosure-restored'
  })
  assert.deepEqual(readDisclosedNames(restored.snapshotEvents()), [
    'mcp__arxiv__search_papers',
    'mcp__exa__web_search_exa'
  ])
})

test('a plugin record stays outside the model-visible surface', () => {
  const original = session('disclosure-surface')
  appendPluginRecord(original, DISCLOSURE_RECORD, disclosurePayload([disclosed('mcp__exa__x', 'exa')]))
  const record = original.snapshotEvents().find((event) => event.type === DISCLOSURE_RECORD)
  assert.equal(record.ignorable, true)
  assert.equal(record.surfaceOp, undefined)
  assert.deepEqual(original.deriveMessages(), [])
})
