import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { parse as parseYaml } from 'yaml'
import { PmsPanelGateway } from '../lib/panel.js'

/** A temporary directory removed after the test. */
function tempDir(t, prefix) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

/** Write one file, creating its parent directory. */
function writeFile(path, text) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text, 'utf8')
}

/** A JSON document; JSON is valid YAML, so the YAML parser accepts it. */
function documentText(value) {
  return JSON.stringify(value, null, 2)
}

/** Resolved settings for a chain rooted at a temporary home. */
function settingsFor({ dshHome, boundary = '', policyFiles = ['.dsh/pms.yml'] }) {
  return {
    boundary,
    rootMarkers: ['.git'],
    maxDepth: 8,
    includeBoundary: false,
    policyFiles,
    mcpFiles: ['.dsh/mcp.yml'],
    skillDirs: ['.dsh/skills'],
    mcpLazyLoading: { enabled: true, eagerServers: [] },
    instructions: { enabled: false, maxBytes: 4096 },
    globalConfig: {
      path: join(dshHome, 'pms.yml'),
      boundary,
      includeBoundary: false,
      sources: { boundary: 'global', includeBoundary: 'global' }
    }
  }
}

/**
 * A gateway-shaped object: the RPC helpers do not need a live Typert service.
 * @param options - settings, env, context, injected probe/logger/plugin config.
 * @returns A panel gateway.
 */
function gatewayFor(options) {
  const gateway = Object.create(PmsPanelGateway.prototype)
  gateway.settings = options.settings
  gateway.env = options.env
  gateway.dshHome = resolve(options.env.DSH_HOME)
  gateway.ctx = options.ctx ?? {
    get: () => undefined,
    loader: { entries: () => [] }
  }
  gateway.parseDocument = (text, path) => (/\.json$/i.test(path) ? JSON.parse(text) : parseYaml(text))
  gateway.onConfigChanged = options.onConfigChanged
  gateway.pluginConfig = options.pluginConfig
  gateway.probeServer = options.probeServer
  gateway.logger = options.logger
  return gateway
}

/**
 * Build the fixture tree:
 *
 *   root/home (HOME)
 *   root/dsh  (DSH_HOME)
 *   root/proj (cwd, .git marker)
 */
function fixture(t) {
  const root = tempDir(t, 'dsh-pms-config-safety-')
  const home = join(root, 'home')
  const cwd = join(root, 'proj')
  const dshHome = join(root, 'dsh')
  mkdirSync(home, { recursive: true })
  mkdirSync(dshHome, { recursive: true })
  mkdirSync(join(cwd, '.git'), { recursive: true })
  mkdirSync(join(cwd, '.dsh'), { recursive: true })
  return { root, home, cwd, dshHome, env: { HOME: home, DSH_HOME: dshHome } }
}

test('malformed or unsupported policy files are never overwritten', async (t) => {
  const tree = fixture(t)
  const policy = join(tree.cwd, '.dsh', 'pms.yml')
  let reloads = 0
  const gateway = gatewayFor({
    settings: settingsFor({ dshHome: tree.dshHome }),
    env: tree.env,
    onConfigChanged: async () => {
      reloads += 1
    }
  })

  const cases = [
    {
      name: 'bad YAML',
      text: 'mcp: [unclosed\n',
      call: () => gateway.setDisabled('mcp', 'exa', true, tree.cwd),
      pattern: /cannot be parsed[\s\S]*refusing to overwrite/
    },
    {
      name: 'top-level array',
      text: '- one\n- two\n',
      call: () => gateway.setDisabled('mcp', 'exa', true, tree.cwd),
      pattern: /expected a mapping at the top level; refusing to overwrite/
    },
    {
      name: 'mcp is not a mapping',
      text: 'mcp: nope\n',
      call: () => gateway.setDisabled('mcp', 'exa', true, tree.cwd),
      pattern: /"mcp" must be a mapping; refusing to overwrite/
    },
    {
      name: 'disable is not a list',
      text: 'mcp:\n  disable: exa\n',
      call: () => gateway.setDisabled('mcp', 'exa', true, tree.cwd),
      pattern: /"mcp.disable" must be a list of strings; refusing to overwrite/
    },
    {
      name: 'inherit is not a boolean',
      text: 'inherit: "false"\n',
      call: () => gateway.setLayerInherit(tree.cwd, false, tree.cwd),
      pattern: /"inherit" must be a boolean; refusing to overwrite/
    }
  ]

  for (const item of cases) {
    writeFile(policy, item.text)
    const before = readFileSync(policy, 'utf8')
    const result = await item.call()
    assert.equal(result.ok, false, item.name)
    assert.match(result.error, item.pattern, item.name)
    assert.equal(readFileSync(policy, 'utf8'), before, `${item.name}: bytes must be unchanged`)
  }

  const jsonGateway = gatewayFor({
    settings: settingsFor({ dshHome: tree.dshHome, policyFiles: ['.dsh/pms.json'] }),
    env: tree.env,
    onConfigChanged: async () => {
      reloads += 1
    }
  })
  const jsonPolicy = join(tree.cwd, '.dsh', 'pms.json')
  writeFile(jsonPolicy, '{ "mcp": ')
  const beforeJsonDisabled = readFileSync(jsonPolicy, 'utf8')
  const brokenJsonDisabled = await jsonGateway.setDisabled('mcp', 'exa', true, tree.cwd)
  assert.equal(brokenJsonDisabled.ok, false)
  assert.match(brokenJsonDisabled.error, /cannot be parsed[\s\S]*refusing to overwrite/)
  assert.equal(readFileSync(jsonPolicy, 'utf8'), beforeJsonDisabled)

  writeFile(jsonPolicy, '{ "inherit": ')
  const beforeJson = readFileSync(jsonPolicy, 'utf8')
  const brokenJson = await jsonGateway.setLayerInherit(tree.cwd, false, tree.cwd)
  assert.equal(brokenJson.ok, false)
  assert.match(brokenJson.error, /cannot be parsed[\s\S]*refusing to overwrite/)
  assert.equal(readFileSync(jsonPolicy, 'utf8'), beforeJson)

  assert.equal(reloads, 0, 'a refused write must not trigger a host reload')
})

test('malformed or unsupported global settings are never overwritten', async (t) => {
  const tree = fixture(t)
  const path = join(tree.dshHome, 'pms.yml')
  let reloads = 0
  const gateway = gatewayFor({
    settings: settingsFor({ dshHome: tree.dshHome }),
    env: tree.env,
    onConfigChanged: async () => {
      reloads += 1
    }
  })
  const cases = [
    {
      name: 'bad YAML mode switch',
      text: 'mcpLazyLoading: [unclosed\n',
      call: () => gateway.setLazyLoading(false),
      pattern: /cannot be parsed[\s\S]*refusing to overwrite/
    },
    {
      name: 'top-level array',
      text: '- one\n',
      call: () => gateway.setLazyLoading(false),
      pattern: /expected a mapping at the top level; refusing to overwrite/
    },
    {
      name: 'mcpLazyLoading is not a mapping',
      text: 'mcpLazyLoading: nope\n',
      call: () => gateway.setServerEager('exa', true),
      pattern: /"mcpLazyLoading" must be a mapping; refusing to overwrite/
    },
    {
      name: 'eagerServers is not a list',
      text: 'mcpLazyLoading:\n  eagerServers: exa\n',
      call: () => gateway.setServerEager('exa', true),
      pattern: /"mcpLazyLoading.eagerServers" must be a list of strings; refusing to overwrite/
    },
    {
      name: 'enabled has the wrong type on an eager-list write',
      text: 'mcpLazyLoading:\n  enabled: "yes"\n  eagerServers: []\n',
      call: () => gateway.setServerEager('exa', true),
      pattern: /"mcpLazyLoading.enabled" must be a boolean; refusing to overwrite/
    },
    {
      name: 'eagerServers has the wrong type on a mode write',
      text: 'mcpLazyLoading:\n  enabled: true\n  eagerServers: exa\n',
      call: () => gateway.setLazyLoading(false),
      pattern: /"mcpLazyLoading.eagerServers" must be a list of strings; refusing to overwrite/
    },
    {
      name: 'boundary is not a string',
      text: 'boundary: 5\n',
      call: () => gateway.setBoundary('$HOME', false, tree.cwd),
      pattern: /"boundary" must be a string; refusing to overwrite/
    },
    {
      name: 'includeBoundary is not a boolean',
      text: 'includeBoundary: "yes"\n',
      call: () => gateway.setBoundary('$HOME', false, tree.cwd),
      pattern: /"includeBoundary" must be a boolean; refusing to overwrite/
    }
  ]
  for (const item of cases) {
    writeFile(path, item.text)
    const before = readFileSync(path, 'utf8')
    const result = await item.call()
    assert.equal(result.ok, false, item.name)
    assert.match(result.error, item.pattern, item.name)
    assert.equal(readFileSync(path, 'utf8'), before, `${item.name}: bytes must be unchanged`)
  }
  assert.equal(reloads, 0, 'a refused write must not trigger a host reload')
})

test('a new policy file follows the configured first policy name and format', async (t) => {
  const tree = fixture(t)
  const gateway = gatewayFor({
    settings: settingsFor({ dshHome: tree.dshHome, policyFiles: ['.dsh/pms.json'] }),
    env: tree.env,
    onConfigChanged: async () => {}
  })
  const result = await gateway.setDisabled('mcp', 'exa', true, tree.cwd)
  assert.equal(result.ok, true)
  assert.equal(result.path, join(tree.cwd, '.dsh', 'pms.json'))
  const document = JSON.parse(readFileSync(result.path, 'utf8'))
  assert.deepEqual(document.mcp, { disable: ['exa'], enable: [] })
})

test('setDisabled writes the trimmed server name on both add and remove', async (t) => {
  const tree = fixture(t)
  const policy = join(tree.cwd, '.dsh', 'pms.yml')
  const gateway = gatewayFor({
    settings: settingsFor({ dshHome: tree.dshHome }),
    env: tree.env,
    onConfigChanged: async () => {}
  })
  const disabled = await gateway.setDisabled('mcp', '  exa  ', true, tree.cwd)
  assert.equal(disabled.ok, true)
  let document = parseYaml(readFileSync(policy, 'utf8'))
  assert.deepEqual(document.mcp.disable, ['exa'])
  assert.equal(JSON.stringify(document).includes('  exa  '), false)

  const enabled = await gateway.setDisabled('mcp', ' exa ', false, tree.cwd)
  assert.equal(enabled.ok, true)
  document = parseYaml(readFileSync(policy, 'utf8'))
  assert.deepEqual(document.mcp.disable, [])
  assert.deepEqual(document.mcp.enable, ['exa'])
})

test('concurrent MCP, skills and isolation writes keep every edit', async (t) => {
  const tree = fixture(t)
  const policy = join(tree.cwd, '.dsh', 'pms.yml')
  writeFile(policy, 'order: 7\nmcp:\n  disable:\n    - keep\n')
  const gateway = gatewayFor({
    settings: settingsFor({ dshHome: tree.dshHome }),
    env: tree.env,
    onConfigChanged: async () => {}
  })

  const results = await Promise.all([
    gateway.setDisabled('mcp', 'exa', true, tree.cwd),
    gateway.setDisabled('skills', 'legacy', true, tree.cwd),
    gateway.setDisabled('mcp', 'keep', false, tree.cwd),
    gateway.setLayerInherit(tree.cwd, false, tree.cwd)
  ])
  for (const [index, result] of results.entries()) assert.equal(result.ok, true, `operation ${index}`)

  let document = parseYaml(readFileSync(policy, 'utf8'))
  assert.equal(document.order, 7)
  assert.equal(document.inherit, false)
  assert.deepEqual(document.mcp.disable, ['exa'])
  assert.deepEqual(document.mcp.enable, ['keep'])
  assert.deepEqual(document.skills.disable, ['legacy'])

  /* A burst of same-field writes must also serialize instead of losing names. */
  const names = Array.from({ length: 8 }, (_unused, index) => `burst-${index}`)
  const burst = await Promise.all(names.map((name) => gateway.setDisabled('mcp', name, true, tree.cwd)))
  for (const result of burst) assert.equal(result.ok, true)
  document = parseYaml(readFileSync(policy, 'utf8'))
  assert.deepEqual(document.mcp.disable, ['burst-0', 'burst-1', 'burst-2', 'burst-3', 'burst-4', 'burst-5', 'burst-6', 'burst-7', 'exa'])
})

test('setServerEager reads the latest file and keeps external edits', async (t) => {
  const tree = fixture(t)
  const path = join(tree.dshHome, 'pms.yml')
  writeFile(path, documentText({
    boundary: '$HOME',
    mcpLazyLoading: {
      enabled: true,
      eagerServers: ['manual'],
      futureLazy: 'keep'
    },
    futureTop: { keep: true }
  }))
  const settings = settingsFor({ dshHome: tree.dshHome })
  /* Deliberately stale: the panel was rendered before the manual edit. */
  settings.mcpLazyLoading = { enabled: true, eagerServers: ['stale'] }
  const gateway = gatewayFor({
    settings,
    env: tree.env,
    pluginConfig: { mcpLazyLoading: { enabled: true, eagerServers: ['plugin-default'] } },
    onConfigChanged: async () => {}
  })

  const added = await gateway.setServerEager('added', true)
  assert.equal(added.ok, true)
  assert.deepEqual(added.eagerServers, ['added', 'manual'])
  let document = parseYaml(readFileSync(path, 'utf8'))
  assert.deepEqual(document.mcpLazyLoading, {
    enabled: true,
    eagerServers: ['added', 'manual'],
    futureLazy: 'keep'
  })
  assert.deepEqual(document.futureTop, { keep: true })
  assert.deepEqual(document.boundary, '$HOME')

  /* A later external hand edit must be the baseline of the next operation. */
  writeFile(path, documentText({
    mcpLazyLoading: { enabled: true, eagerServers: ['manual', 'external'] }
  }))
  const removed = await gateway.setServerEager('manual', false)
  assert.equal(removed.ok, true)
  assert.deepEqual(removed.eagerServers, ['external'])
  document = parseYaml(readFileSync(path, 'utf8'))
  assert.deepEqual(document.mcpLazyLoading.eagerServers, ['external'])

  /* Removing the field hands the baseline back to the plugin default. */
  writeFile(path, documentText({ mcpLazyLoading: { enabled: false }, future: true }))
  const fromPlugin = await gateway.setServerEager('from-plugin', true)
  assert.equal(fromPlugin.ok, true)
  assert.deepEqual(fromPlugin.eagerServers, ['from-plugin', 'plugin-default'])
  document = parseYaml(readFileSync(path, 'utf8'))
  assert.equal(document.mcpLazyLoading.enabled, false)
  assert.deepEqual(document.mcpLazyLoading.eagerServers, ['from-plugin', 'plugin-default'])
  assert.equal(document.future, true)

  /* Two concurrent eager edits see each other, not the same stale list. */
  writeFile(path, documentText({ mcpLazyLoading: { enabled: true, eagerServers: ['base'] } }))
  const concurrent = await Promise.all([
    gateway.setServerEager('a', true),
    gateway.setServerEager('b', true)
  ])
  for (const result of concurrent) assert.equal(result.ok, true)
  document = parseYaml(readFileSync(path, 'utf8'))
  assert.deepEqual(document.mcpLazyLoading.eagerServers, ['a', 'b', 'base'])
})

test('concurrent global writes preserve boundary, lazy switch and eager list', async (t) => {
  const tree = fixture(t)
  const path = join(tree.dshHome, 'pms.yml')
  writeFile(path, documentText({
    boundary: '$HOME',
    includeBoundary: false,
    mcpLazyLoading: { enabled: true, eagerServers: ['a'] },
    future: { keep: true }
  }))
  const gateway = gatewayFor({
    settings: settingsFor({ dshHome: tree.dshHome, boundary: '$HOME' }),
    env: tree.env,
    onConfigChanged: async () => {}
  })
  const results = await Promise.all([
    gateway.setLazyLoading(false),
    gateway.setServerEager('b', true),
    gateway.setBoundary('$HOME', false, tree.cwd)
  ])
  for (const result of results) assert.equal(result.ok, true)
  const document = parseYaml(readFileSync(path, 'utf8'))
  assert.equal(document.boundary, '$HOME')
  assert.equal(document.includeBoundary, false)
  assert.equal(document.mcpLazyLoading.enabled, false)
  assert.deepEqual(document.mcpLazyLoading.eagerServers, ['a', 'b'])
  assert.deepEqual(document.future, { keep: true })
})

test('status responses expose only sanitized endpoints and never expanded credentials', async (t) => {
  const tree = fixture(t)
  const fake = {
    args: 'FAKE_ARGS_SECRET_123456',
    env: 'FAKE_ENV_SECRET_123456',
    password: 'FAKE_PASSWORD_123456',
    query: 'FAKE_QUERY_SECRET_123456',
    path: 'FAKE_PATH_SECRET_123456',
    header: 'FAKE_HEADER_SECRET_123456',
    profilePassword: 'FAKE_PROFILE_PASSWORD_123456',
    profilePath: 'FAKE_PROFILE_PATH_123456',
    profileQuery: 'FAKE_PROFILE_QUERY_123456',
    profileHeader: 'FAKE_PROFILE_HEADER_123456'
  }
  writeFile(join(tree.cwd, '.dsh', 'mcp.yml'), `servers:
  - serverName: local
    transport: stdio
    command: /opt/fake/bin/mcp-secret-server
    args:
      - --api-key
      - \${FAKE_ARGS_TOKEN}
    env:
      FAKE_ENV_TOKEN: \${FAKE_ENV_TOKEN}
    description: local \${FAKE_ENV_TOKEN}
  - serverName: remote
    transport: streamable-http
    url: "https://fake-user:\${FAKE_HTTP_PASSWORD}@mcp.example.com:8443/v1/token/\${FAKE_HTTP_PATH_TOKEN}?access_token=\${FAKE_HTTP_QUERY_TOKEN}#frag"
    headers:
      Authorization: "Bearer \${FAKE_HEADER_TOKEN}"
      X-Api-Key: \${FAKE_HEADER_TOKEN}
`)
  const env = {
    ...tree.env,
    FAKE_ARGS_TOKEN: fake.args,
    FAKE_ENV_TOKEN: fake.env,
    FAKE_HTTP_PASSWORD: fake.password,
    FAKE_HTTP_QUERY_TOKEN: fake.query,
    FAKE_HTTP_PATH_TOKEN: fake.path,
    FAKE_HEADER_TOKEN: fake.header
  }
  const profileConfig = {
    serverName: 'profile-remote',
    transport: 'streamable-http',
    url: `https://profile-user:${fake.profilePassword}@profile.example/mcp/token/${fake.profilePath}?token=${fake.profileQuery}`,
    headers: { Authorization: `Bearer ${fake.profileHeader}` }
  }
  const gateway = gatewayFor({
    settings: settingsFor({ dshHome: tree.dshHome }),
    env,
    ctx: {
      get(name) {
        if (name === 'agents') return { list: () => [{ session: { id: 'session-1', header: { cwd: tree.cwd } } }] }
        if (name === 'tools') return { definitions: () => [] }
        return undefined
      },
      loader: {
        entries: () => [{
          id: 'mcp-profile-remote',
          options: { name: '@deepseek-ai/dsh-mcp-client', config: profileConfig }
        }]
      }
    },
    onConfigChanged: async () => {}
  })

  const snapshot = await gateway.statusAt(tree.cwd)
  const sessionSnapshot = await gateway.status()
  assert.equal(snapshot.ok, true)
  assert.equal(sessionSnapshot.ok, true)

  for (const response of [snapshot, sessionSnapshot]) {
    const serialized = JSON.stringify(response)
    for (const [kind, value] of Object.entries(fake)) {
      assert.equal(serialized.includes(value), false, `${kind} must not appear in the panel response`)
    }
    assert.equal(serialized.includes('fake-user'), false)
    assert.equal(serialized.includes('access_token='), false)
    assert.equal(serialized.includes('#frag'), false)
    assert.equal(serialized.includes('--api-key'), false)
    for (const row of response.mcp) {
      assert.equal(Object.hasOwn(row, 'args'), false)
      assert.equal(Object.hasOwn(row, 'env'), false)
      assert.equal(Object.hasOwn(row, 'headers'), false)
    }
  }

  const local = snapshot.mcp.find((row) => row.server === 'local')
  const remote = snapshot.mcp.find((row) => row.server === 'remote')
  const profile = snapshot.mcp.find((row) => row.server === 'profile-remote')
  assert.equal(local.endpoint, 'mcp-secret-server')
  assert.equal(local.description, 'local [已隐藏]')
  assert.equal(remote.endpoint, 'https://mcp.example.com:8443/v1/…')
  assert.equal(profile.endpoint, 'https://profile.example/mcp/…')
  assert.equal(profile.kind, 'global')
  assert.equal(profile.canProbe, false)
})

test('a JWT in a remote URL path never reaches status or probe errors', async (t) => {
  const tree = fixture(t)
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmYWtlLXVzZXIiLCJpYXQiOjE3MDAwMDAwMDB9.FAKE_SIGNATURE_abc123'
  writeFile(join(tree.cwd, '.dsh', 'mcp.yml'), `servers:
  - serverName: remote
    transport: streamable-http
    url: "https://mcp.example.com/mcp/${jwt}"
`)
  const gateway = gatewayFor({
    settings: settingsFor({ dshHome: tree.dshHome }),
    env: tree.env,
    onConfigChanged: async () => {}
  })
  gateway.probeServer = async () => {
    throw new Error(`GET /mcp/${jwt} failed`)
  }
  const snapshot = await gateway.statusAt(tree.cwd)
  const remote = snapshot.mcp.find((row) => row.server === 'remote')
  assert.equal(remote.endpoint, 'https://mcp.example.com/mcp/…')
  assert.equal(JSON.stringify(snapshot).includes(jwt), false)

  const failed = await gateway.probe(tree.cwd, 'remote')
  assert.equal(failed.ok, false)
  assert.equal(failed.error.includes(jwt), false)
  assert.match(failed.error, /\[已隐藏\]/)
})

test('warnings from malformed files never include parser source lines', async (t) => {
  const tree = fixture(t)
  const yamlSecret = 'FAKE_YAML_SECRET_1'
  const headerSecret = 'FAKE_HDR_SECRET_2'
  const policySecret = 'FAKE_POLICY_SECRET_3'
  writeFile(join(tree.cwd, '.dsh', 'mcp.yml'), `servers:
  - serverName: broken
    args: ["--api-key", "${yamlSecret}"
    headers:
      X-Custom-Key: "${headerSecret}"
`)
  writeFile(join(tree.cwd, '.dsh', 'pms.yml'), `mcp: { disable: ["${policySecret}"\n`)
  const gateway = gatewayFor({
    settings: settingsFor({ dshHome: tree.dshHome }),
    env: tree.env,
    onConfigChanged: async () => {}
  })
  const snapshot = await gateway.statusAt(tree.cwd)
  assert.equal(snapshot.ok, true)
  assert.ok(snapshot.warnings.length > 0)
  const warnings = JSON.stringify(snapshot.warnings)
  for (const secret of [yamlSecret, headerSecret, policySecret]) {
    assert.equal(warnings.includes(secret), false)
  }
  assert.equal(warnings.includes('args:'), false)
  assert.equal(warnings.includes('X-Custom-Key'), false)
  assert.equal(warnings.includes('disable:'), false)

  const refused = await gateway.setDisabled('mcp', 'exa', true, tree.cwd)
  assert.equal(refused.ok, false)
  assert.match(refused.error, /cannot be parsed[\s\S]*refusing to overwrite/)
  assert.equal(refused.error.includes(policySecret), false)
  assert.equal(refused.error.includes('disable:'), false)
})

test('warnings from a malformed MCP file are redacted', async (t) => {
  const tree = fixture(t)
  const secret = 'FAKE_WARNING_SECRET_123456'
  writeFile(join(tree.cwd, '.dsh', 'mcp.yml'), `servers:
  - serverName: broken
    url: "https://user:${secret}@host.example/api/${secret}?key=${secret}" [oops
`)
  const gateway = gatewayFor({
    settings: settingsFor({ dshHome: tree.dshHome }),
    env: tree.env,
    onConfigChanged: async () => {}
  })
  const snapshot = await gateway.statusAt(tree.cwd)
  assert.equal(snapshot.ok, true)
  assert.ok(snapshot.warnings.length > 0)
  const warnings = JSON.stringify(snapshot.warnings)
  assert.equal(warnings.includes(secret), false)
  assert.equal(warnings.includes('user:'), false)
  assert.equal(warnings.includes('key=' + secret), false)
})

test('probe errors, records, cache files and logs never contain expanded credentials', async (t) => {
  const tree = fixture(t)
  const secret = 'FAKE_PROBE_SECRET_987654'
  const argsSecret = 'FAKE_PROBE_ARGS_SECRET_987654'
  const envSecret = 'FAKE_PROBE_ENV_SECRET_987654'
  const literalEnvSecret = 'FAKE_LITERAL_ENV_SECRET_987654'
  writeFile(join(tree.cwd, '.dsh', 'mcp.yml'), `servers:
  - serverName: remote
    transport: streamable-http
    url: "https://user:${secret}@mcp.example.com/token/${secret}?key=${secret}#frag"
    headers:
      Authorization: "Bearer ${secret}"
      X-Api-Key: ${secret}
  - serverName: local
    transport: stdio
    command: /opt/fake/bin/local-server
    args:
      - --api-key
      - ${argsSecret}
    env:
      LOCAL_TOKEN: ${envSecret}
      HARMLESS_NAME: ${literalEnvSecret}
`)
  const logs = []
  const gateway = gatewayFor({
    settings: settingsFor({ dshHome: tree.dshHome }),
    env: tree.env,
    logger: { warn: (message) => logs.push(message) },
    onConfigChanged: async () => {}
  })
  gateway.probeServer = async () => {
    throw new Error(`connect failed https://user:${secret}@mcp.example.com/token/${secret}?key=${secret} Authorization: Bearer ${secret}`)
  }
  const failed = await gateway.probe(tree.cwd, 'remote')
  assert.equal(failed.ok, false)
  const failedText = JSON.stringify(failed)
  assert.equal(failedText.includes(secret), false)
  assert.equal(failedText.includes('user:'), false)
  assert.equal(failedText.includes('?key='), false)
  assert.equal(failedText.includes('headers'), false)
  assert.equal(logs.join('\n').includes(secret), false)
  assert.equal(logs.join('\n').includes('user:'), false)
  assert.ok(logs.length > 0)

  gateway.probeServer = async () => {
    throw new Error(`spawn failed --api-key ${argsSecret} LOCAL_TOKEN=${envSecret} HARMLESS_NAME=${literalEnvSecret}`)
  }
  const localFailed = await gateway.probe(tree.cwd, 'local')
  assert.equal(localFailed.ok, false)
  assert.equal(JSON.stringify(localFailed).includes(argsSecret), false)
  assert.equal(JSON.stringify(localFailed).includes(envSecret), false)
  assert.equal(JSON.stringify(localFailed).includes(literalEnvSecret), false)
  assert.equal(logs.join('\n').includes(argsSecret), false)
  assert.equal(logs.join('\n').includes(envSecret), false)
  assert.equal(logs.join('\n').includes(literalEnvSecret), false)

  gateway.probeServer = async () => ({
    ok: false,
    stage: 'connect',
    message: `bad https://user:${secret}@mcp.example.com/token/${secret}?key=${secret} Authorization: Bearer ${secret}`
  })
  const outcome = await gateway.probe(tree.cwd, 'remote')
  /* The inner failure must not be hidden behind an outer `ok: true`. */
  assert.equal(outcome.ok, false)
  assert.equal(outcome.connected, false)
  assert.equal(outcome.catalogWritten, true)
  assert.equal(outcome.record.ok, false)
  assert.equal(typeof outcome.error, 'string')
  assert.equal(JSON.stringify(outcome).includes(secret), false)
  const cacheDirectory = join(tree.dshHome, 'cache', 'dsh-pms', 'catalog')
  const readCaches = () => readdirSync(cacheDirectory)
    .map((name) => readFileSync(join(cacheDirectory, name), 'utf8'))
    .join('\n')
  const cache = readCaches()
  assert.equal(cache.includes(secret), false)
  assert.equal(cache.includes('user:'), false)

  gateway.probeServer = async () => ({
    ok: true,
    toolNames: ['safe_tool'],
    serverInfo: { name: `server-${secret}`, version: secret }
  })
  const success = await gateway.probe(tree.cwd, 'remote')
  assert.equal(success.ok, true)
  assert.equal(JSON.stringify(success).includes(secret), false)
  assert.equal(readCaches().includes(secret), false)
})
