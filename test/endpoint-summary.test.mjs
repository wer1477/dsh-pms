import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  collectSensitiveValues,
  HIDDEN_ENDPOINT,
  redactSensitive,
  summarizeRemote,
  summarizeStdio
} from '../lib/endpoint-summary.js'

/** A realistic JWT-shaped path token (header starts with `eyJ`). */
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmYWtlLXVzZXIiLCJpYXQiOjE3MDAwMDAwMDB9.FAKE_SIGNATURE_abc123'

test('a JWT path segment is cut from the displayed remote endpoint', () => {
  const summary = summarizeRemote(`https://mcp.example.com/mcp/${JWT}`)
  assert.equal(summary, 'https://mcp.example.com/mcp/…')
  assert.equal(summary.includes(JWT), false)
})

test('a JWT path segment is collected and redacted from a relative error path', () => {
  const secrets = collectSensitiveValues({ url: `https://mcp.example.com/mcp/${JWT}` }, {})
  assert.ok(secrets.includes(JWT), 'the JWT segment itself must be a known secret')
  const redacted = redactSensitive(`GET /mcp/${JWT} failed`, secrets)
  assert.equal(redacted.includes(JWT), false)
  assert.match(redacted, /\[已隐藏\]/)
})

test('a JWT-shaped relative path is redacted even without a known-secret list', () => {
  const redacted = redactSensitive(`GET /mcp/${JWT} failed`, [])
  assert.equal(redacted.includes(JWT), false)
  assert.equal(redacted, 'GET /mcp/[已隐藏] failed')
  const nonStandard = 'aaaaaaaa.bbbbbbbb.cccccccc'
  assert.equal(redactSensitive(`GET /mcp/${nonStandard} failed`, []).includes(nonStandard), false)
})

test('high-entropy path segments are cut from the remote endpoint', () => {
  for (const segment of ['abc.def+ghi==', 'A'.repeat(20), 'a1b2c3d4e5f6']) {
    const summary = summarizeRemote(`https://host.example/mcp/${segment}`)
    assert.equal(summary.includes(segment), false, segment)
    assert.match(summary, /…$/)
  }
})

test('summarizeStdio hides URL, userinfo and quoted/space-bearing commands', () => {
  assert.equal(summarizeStdio({ command: '/opt/bin/node' }), 'node')
  assert.equal(summarizeStdio({ command: 'node --token SECRET' }), 'node')
  assert.equal(summarizeStdio({ command: 'https://user:pass@host/mcp' }), HIDDEN_ENDPOINT)
  assert.equal(summarizeStdio({ command: 'user@host' }), HIDDEN_ENDPOINT)
  assert.equal(summarizeStdio({ command: '"C:\\Program Files\\node.exe"' }), HIDDEN_ENDPOINT)
  assert.equal(summarizeStdio({ command: '"/opt/my tools/server"' }), HIDDEN_ENDPOINT)
})

test('collectSensitiveValues scans a command field for URLs and embedded credentials', () => {
  const argsSecret = 'FAKE_COMMAND_ARGS_SECRET_1'
  const headerSecret = 'FAKE_COMMAND_HEADER_SECRET_2'
  const config = {
    command: `node --api-key ${argsSecret} -H "Authorization: Bearer ${headerSecret}"`
  }
  const secrets = collectSensitiveValues(config, {})
  assert.ok(secrets.includes(argsSecret))
  assert.ok(secrets.includes(headerSecret))
  const redacted = redactSensitive(`spawn failed: ${config.command}`, secrets)
  assert.equal(redacted.includes(argsSecret), false)
  assert.equal(redacted.includes(headerSecret), false)
})

test('collectSensitiveValues finds a JWT embedded in a command URL', () => {
  const secrets = collectSensitiveValues({ command: `node https://user:pass@host/mcp/${JWT}` }, {})
  assert.ok(secrets.includes(JWT))
  const redacted = redactSensitive(`connect failed at /mcp/${JWT}`, secrets)
  assert.equal(redacted.includes(JWT), false)
})

test('redactSensitive leaves a normal local path intact', () => {
  const path = '/tmp/pms-leak-abc123/.dsh/mcp.yml'
  assert.equal(redactSensitive(path, []), path)
  assert.equal(redactSensitive(`${path} was unreadable`, []), `${path} was unreadable`)
  assert.equal(
    redactSensitive('/tmp/my.very.long.directory.name/.dsh/mcp.yml', []),
    '/tmp/my.very.long.directory.name/.dsh/mcp.yml'
  )
})
