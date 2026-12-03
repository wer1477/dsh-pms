#!/usr/bin/env node
/**
 * Isolated DSH Web end-to-end verification.
 *
 * The script creates a throwaway DSH home, a throwaway profile and a throwaway
 * workspace, installs the packed tarball plus a fake project MCP server, a fake
 * profile MCP server, a timeout server and a small probe plugin, then drives the
 * real HTTP/Typert gateway:
 *
 * - `pmsPanel/status` sees project and profile rows;
 * - `setServerEager` switches both origins lazy → eager → lazy and the Agent's
 *   actual tool schemas follow;
 * - `mcp_search` unlocks one tool and the disclosure is restored after a host
 *   restart and Session resume;
 * - a profile server whose startup times out never registers tools;
 * - SIGTERM disposes the Agent and every fake MCP child.
 *
 * Requires a global `dsh` and network access for the profile install.
 * @module dsh-pms/scripts/verify-dsh-web
 */
import { execFileSync, spawn } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const TAR = process.platform === 'win32' ? 'tar.exe' : 'tar'
const DSH = process.platform === 'win32' ? 'dsh.cmd' : 'dsh'
const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms))

/**
 * Run a command synchronously, handling a Windows `.cmd` shim.
 * @param command - executable.
 * @param args - arguments.
 * @param options - child_process options.
 * @returns Trimmed stdout.
 */
function run(command, args, options = {}) {
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/iu.test(command)) {
    const line = [command, ...args].map((part) => `"${String(part).replaceAll('"', '""')}"`).join(' ')
    return execFileSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], {
      encoding: 'utf8',
      windowsVerbatimArguments: true,
      ...options
    }).trim()
  }
  return execFileSync(command, args, { encoding: 'utf8', ...options }).trim()
}

/**
 * Parse CLI flags.
 * @param argv - `process.argv.slice(2)`.
 * @returns `{ tarball, keep, profile }`.
 */
function parseArgs(argv) {
  const options = { tarball: undefined, keep: false, profile: 'pms-e2e' }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    const value = argv[index + 1]
    if (flag === '--tarball') {
      if (value === undefined) throw new Error('--tarball requires a path')
      options.tarball = resolve(value)
      index += 1
    } else if (flag === '--profile') {
      if (value === undefined) throw new Error('--profile requires a name')
      options.profile = value
      index += 1
    } else if (flag === '--keep') {
      options.keep = true
    } else if (flag === '--help' || flag === '-h') {
      process.stdout.write('usage: node scripts/verify-dsh-web.mjs [--tarball <file>] [--profile <name>] [--keep]\n')
      process.exit(0)
    } else {
      throw new Error(`unknown argument ${JSON.stringify(flag)}`)
    }
  }
  return options
}

/**
 * A recording fake MCP stdio server.
 * @param logPath - file that receives one line per protocol step.
 * @param tools - tool names.
 * @param mode - `normal` or `timeout`.
 * @returns Module source.
 */
function fakeServerSource(logPath, tools, mode) {
  return `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const logPath = ${JSON.stringify(logPath)}
const toolNames = ${JSON.stringify(tools)}
const mode = ${JSON.stringify(mode)}
const log = (line) => appendFileSync(logPath, new Date().toISOString() + ' ' + line + '\\n')
log('start pid=' + process.pid + ' tools=' + toolNames.join(',') + ' mode=' + mode)
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
const reply = (id, result) => send({ jsonrpc: '2.0', id, result })
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } })

const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
input.on('line', (line) => {
  if (line.trim() === '') return
  let message
  try { message = JSON.parse(line) } catch { log('bad json'); return }
  log('recv ' + (message.method ?? 'response') + ' id=' + (message.id ?? '-'))
  if (message.method === 'initialize') {
    reply(message.id, {
      protocolVersion: message.params && message.params.protocolVersion ? message.params.protocolVersion : '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'fake-mcp', version: '1.0.0' }
    })
    return
  }
  if (message.method === 'tools/list') {
    if (mode === 'timeout') return
    reply(message.id, {
      tools: toolNames.map((name) => ({
        name,
        description: 'Fake ' + name + ' tool',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } } }
      }))
    })
    return
  }
  if (message.method === 'tools/call') {
    reply(message.id, { content: [{ type: 'text', text: 'fake:' + (message.params ? message.params.name : '') }] })
    return
  }
  if (message.method === 'ping') { reply(message.id, {}); return }
  if (message.id !== undefined) fail(message.id, -32601, 'method not found: ' + message.method)
})
input.on('close', () => { log('stdin closed'); process.exit(0) })
process.on('SIGTERM', () => { log('sigterm'); process.exit(0) })
`
}

/**
 * A probe plugin exposing the Agent's scoped tool schemas and one tool call over
 * the real Typert gateway.
 * @returns Module source.
 */
const PROBE_SOURCE = `import { TypertRemoteService, Remote } from '@deepseek-ai/dsh-typert-protocol'
import { scopeOf } from '@deepseek-ai/dsh-scope'

class E2eProbe extends TypertRemoteService {
  static inject = ['agents', 'tools']
  constructor(ctx) { super(ctx, 'e2eProbe') }
  async listTools(sessionId) {
    const agents = this.ctx.get('agents')
    const tools = this.ctx.get('tools')
    const agent = agents.get(sessionId)
    if (agent === undefined) return { ok: false, error: 'agent not live', ids: agents.list().map((a) => a.id) }
    const scope = scopeOf(agent.ctx)
    return { ok: true, status: agent.status, scope: scope !== undefined, tools: tools.schemas(scope).map((tool) => tool.name) }
  }
  async callTool(sessionId, name, args) {
    const agent = this.ctx.get('agents').get(sessionId)
    if (agent === undefined) return { ok: false, error: 'agent not live' }
    const tools = this.ctx.get('tools')
    try {
      const batch = await tools.execute({
        calls: [{ type: 'tool-call', id: 'call-e2e-' + Date.now(), name, arguments: JSON.stringify(args || {}) }],
        signal: new AbortController().signal,
        agent
      })
      return { ok: true, results: batch.results.map((item) => ({ callId: item.callId, result: item.result })) }
    } catch (error) {
      return { ok: false, error: String(error) }
    }
  }
  async agentCount() {
    const agents = this.ctx.get('agents')
    return { ok: true, count: agents.list().length, ids: agents.list().map((a) => a.id) }
  }
}
const initializers = []
for (const name of ['listTools', 'callTool', 'agentCount']) {
  Remote(name)(null, {
    kind: 'method', name, static: false, private: false,
    addInitializer(fn) { initializers.push(fn) }
  })
}
const holder = Object.create(E2eProbe.prototype)
for (const fn of initializers) fn.call(holder)
export const name = 'e2e-probe'
export const inject = []
export function apply(ctx) { ctx.plugin(E2eProbe) }
`

/**
 * Pack the checkout.
 * @param scratch - directory for the tarball and npm cache.
 * @returns Tarball path.
 */
function pack(scratch) {
  const output = run(NPM, ['pack', '--json', '--pack-destination', scratch, '--cache', join(scratch, 'npm-cache')], {
    cwd: ROOT
  })
  const parsed = JSON.parse(output)
  const filename = parsed[0]?.filename
  if (typeof filename !== 'string') throw new Error(`npm pack did not report a tarball: ${output}`)
  return join(scratch, filename)
}

/**
 * Read a package manifest from a tarball.
 * @param tarball - archive path.
 * @returns Parsed manifest.
 */
function tarballManifest(tarball) {
  return JSON.parse(run(TAR, ['-xOf', tarball, 'package/package.json']))
}

/**
 * Initialize a profile from the shipped web template and install the tarball.
 * @param options - script options.
 * @param paths - `{ home, dshHome, fake, logs }`.
 * @param tarball - packed archive.
 * @returns Profile directory.
 */
function initializeProfile(options, paths, tarball, globalModules) {
  const env = { ...process.env, HOME: paths.home, DSH_HOME: paths.dshHome }
  run(DSH, ['--profile', options.profile, '--from-default-profile', 'web', '--dump-config'], {
    cwd: paths.root,
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  const profileDir = join(paths.dshHome, 'profiles', options.profile)
  const profilePackage = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
  copyFileSync(tarball, join(profileDir, 'dsh-pms.tgz'))
  profilePackage.dependencies = {
    ...profilePackage.dependencies,
    'dsh-pms': 'file:dsh-pms.tgz'
  }
  profilePackage.dsh.profile.bundles.push('dsh-pms')
  writeFileSync(join(profileDir, 'package.json'), `${JSON.stringify(profilePackage, null, 2)}\n`)

  const manifest = tarballManifest(tarball)
  /* The tarball is installed as the profile's only package. Peer packages are
     provided by the global DSH host with symlinks instead of a second copy:
     loading a second `dsh-persona`/`dsh-agent-instructions` instance into the
     same host would register deployment prompt sections twice. */
  run(NPM, [
    'install',
    '--no-audit',
    '--no-fund',
    '--ignore-scripts',
    '--legacy-peer-deps',
    '--cache',
    join(profileDir, 'npm-cache'),
    'dsh-pms.tgz'
  ], { cwd: profileDir, stdio: ['ignore', 'pipe', 'pipe'] })
  /* Keep the peer links inside the installed package instead of the profile's
     top-level node_modules: the loader would otherwise resolve the host's
     bundle patch names (`@deepseek-ai/dsh-tools`, ...) to these copies and a
     second Cordis tree would never provide the host services. */
  const peerRoot = join(profileDir, 'node_modules', 'dsh-pms', 'node_modules')
  mkdirSync(join(peerRoot, '@deepseek-ai'), { recursive: true })
  for (const name of Object.keys(manifest.peerDependencies ?? {})) {
    const source = join(globalModules, ...name.split('/'))
    if (!existsSync(source)) throw new Error(`the host does not resolve peer ${name}`)
    symlinkSync(source, join(peerRoot, ...name.split('/')), 'junction')
  }

  /* The probe imports the Typert/Scope packages from the global DSH install,
     not from this checkout: these services compare scope keys by object
     identity, so the probe must use the same module instances as the host. */
  mkdirSync(join(paths.root, 'probe'), { recursive: true })
  writeFileSync(join(paths.root, 'probe', 'package.json'), `${JSON.stringify({
    name: 'e2e-probe',
    version: '0.0.0',
    type: 'module',
    main: 'index.js'
  }, null, 2)}\n`)
  writeFileSync(join(paths.root, 'probe', 'index.js'), PROBE_SOURCE)
  symlinkSync(globalModules, join(paths.root, 'probe', 'node_modules'), 'junction')
  symlinkSync(join(paths.root, 'probe'), join(profileDir, 'node_modules', 'e2e-probe'), 'junction')

  const quote = (value) => JSON.stringify(String(value))
  const patch = `- insert:
    - id: e2e-profile-mcp
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        transport: stdio
        serverName: proffake2
        command: ${quote(process.execPath)}
        args: [${quote(paths.profileFake)}]
        env:
          FAKE_TOOLS: ${quote('echo,profile-tool')}
          FAKE_LOG: ${quote(paths.profileLog)}
    - id: e2e-slow-mcp
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        transport: stdio
        serverName: slowfake
        command: ${quote(process.execPath)}
        args: [${quote(paths.slowFake)}]
        env:
          FAKE_TOOLS: ${quote('slow')}
          FAKE_MODE: ${quote('timeout')}
          FAKE_LOG: ${quote(paths.slowLog)}
        startupTimeoutMs: 500
    - id: e2e-probe
      name: e2e-probe
`
  writeFileSync(join(profileDir, 'cordis.patch.yml'), patch)
  return profileDir
}

/**
 * Spawn the DSH Web host, including the Windows command shim.
 * @param args - CLI arguments.
 * @param options - spawn options.
 * @returns Child process.
 */
function spawnDsh(args, options) {
  if (process.platform === 'win32') {
    const line = [DSH, ...args].map((part) => `"${String(part).replaceAll('"', '""')}"`).join(' ')
    return spawn(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], {
      ...options,
      windowsVerbatimArguments: true
    })
  }
  return spawn(DSH, args, options)
}

/**
 * Start one host and wait for its token URL.
 * @param options - script options.
 * @param paths - fixture paths.
 * @returns `{ child, base, logs }`.
 */
async function startHost(options, paths) {
  const child = spawnDsh(['--profile', options.profile, '--port', '0', '--no-open'], {
    cwd: paths.work,
    env: { ...process.env, HOME: paths.home, DSH_HOME: paths.dshHome },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let logs = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk) => { logs += chunk })
  child.stderr.on('data', (chunk) => { logs += chunk })
  const deadline = Date.now() + 60000
  while (Date.now() < deadline) {
    const match = logs.match(/dsh web: (http:\/\/\S+)/u)
    if (match !== null) {
      const tokenUrl = match[1]
      const base = tokenUrl.replace(/\/\?.*$/u, '')
      return { child, base, tokenUrl, logs: () => logs }
    }
    if (child.exitCode !== null) throw new Error(`dsh exited before serving:\n${logs}`)
    await sleep(200)
  }
  child.kill('SIGTERM')
  throw new Error(`dsh did not print a Web URL within 60s:\n${logs}`)
}

/**
 * Authenticate with the one-time token and return a cookie.
 * @param tokenUrl - printed URL with token.
 * @returns Cookie header value.
 */
async function authenticate(tokenUrl) {
  const response = await fetch(tokenUrl, { redirect: 'manual' })
  const cookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie')].filter(Boolean)
  if (response.status !== 303 && response.status !== 200) {
    throw new Error(`token endpoint returned HTTP ${response.status}`)
  }
  if (cookies.length === 0) throw new Error('token endpoint did not set an auth cookie')
  return cookies[0].split(';')[0]
}

/**
 * Call one gateway endpoint.
 * @param session - `{ base, cookie }`.
 * @param method - `namespace/method`.
 * @param args - plain argument object.
 * @returns The application value.
 */
async function rpc(session, method, args) {
  const rpcId = `e2e-${Date.now()}-${Math.random().toString(36).slice(2)}`
  const response = await fetch(`${session.base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: session.cookie },
    body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args } })
  })
  if (!response.ok) throw new Error(`${method}: HTTP ${response.status}`)
  const full = await response.json()
  if (full?.rpcId !== rpcId) throw new Error(`${method}: rpcId mismatch`)
  const result = full.result
  if (result?.ok === false) {
    throw new Error(`${method}: ${result.error?.code ?? 'error'}: ${result.error?.message ?? JSON.stringify(result.error)}`)
  }
  if (result?.ok === true && Object.hasOwn(result, 'value')) return result.value
  return result
}

/**
 * Poll an async predicate.
 * @param label - diagnostic label.
 * @param predicate - async function returning a value or `undefined`.
 * @param timeoutMs - maximum wait.
 * @returns The first truthy value.
 */
async function until(label, predicate, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    last = await predicate()
    if (last !== undefined) return last
    await sleep(200)
  }
  throw new Error(`timed out waiting for ${label}; last value: ${JSON.stringify(last)}`)
}

/**
 * List the Agent's model-visible MCP tool names.
 * @param session - gateway session.
 * @param sessionId - Agent/Session id.
 * @returns Tool names starting with `mcp__`.
 */
async function mcpTools(session, sessionId) {
  const value = await rpc(session, 'e2eProbe/listTools', { sessionId })
  if (value?.ok !== true) throw new Error(`probe failed: ${JSON.stringify(value)}`)
  return value.tools.filter((name) => name.startsWith('mcp__'))
}

/**
 * Wait until an MCP tool name appears.
 * @param session - gateway session.
 * @param sessionId - Agent id.
 * @param name - public tool name.
 * @returns Tool list at the match.
 */
function waitForTool(session, sessionId, name) {
  return until(name, async () => {
    const tools = await mcpTools(session, sessionId)
    return tools.includes(name) ? tools : undefined
  })
}

/**
 * Wait until no tool with a prefix is visible.
 * @param session - gateway session.
 * @param sessionId - Agent id.
 * @param prefix - namespace prefix.
 * @returns Empty tool list at the match.
 */
function waitForNoTools(session, sessionId, prefix) {
  return until(`no ${prefix} tools`, async () => {
    const tools = await mcpTools(session, sessionId)
    return tools.some((name) => name.startsWith(prefix)) ? undefined : tools
  })
}

/**
 * Wait until a file contains text.
 * @param path - file path.
 * @param text - substring.
 * @param timeoutMs - maximum wait.
 */
async function untilFile(path, text, timeoutMs = 10000) {
  await until(`${path} to contain ${text}`, async () => {
    if (!existsSync(path)) return undefined
    return readFileSync(path, 'utf8').includes(text) ? true : undefined
  }, timeoutMs)
}

/**
 * Stop one host and wait for its process tree to settle.
 * @param child - child process.
 */
async function stopHost(child) {
  if (child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') {
    try {
      run('taskkill.exe', ['/pid', String(child.pid), '/T', '/F'])
    } catch {
      child.kill()
    }
  } else {
    child.kill('SIGTERM')
  }
  await Promise.race([
    new Promise((resolvePromise) => child.once('exit', resolvePromise)),
    sleep(15000)
  ])
}

/**
 * Whether a PID is still alive.
 * @param pid - process id.
 * @returns True when `kill(pid, 0)` succeeds.
 */
function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Parse recorded fake-server PIDs.
 * @param logs - log paths.
 * @returns PIDs.
 */
function fakePids(logs) {
  const pids = new Set()
  for (const path of logs) {
    if (!existsSync(path)) continue
    for (const match of readFileSync(path, 'utf8').matchAll(/start pid=(\d+)/gu)) pids.add(Number(match[1]))
  }
  return [...pids]
}

/**
 * Run the whole verification.
 * @param options - script options.
 * @returns Evidence object.
 */
async function verify(options) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-pms-web-e2e-'))
  const paths = {
    root,
    home: join(root, 'home'),
    dshHome: join(root, 'dsh'),
    work: join(root, 'work'),
    fake: join(root, 'fake-mcp.mjs'),
    projLog: join(root, 'project.log'),
    profileLog: join(root, 'profile.log'),
    slowLog: join(root, 'slow.log')
  }
  for (const directory of [paths.home, paths.dshHome, join(paths.work, '.git'), join(paths.work, '.dsh')]) {
    mkdirSync(directory, { recursive: true })
  }
  writeFileSync(join(paths.work, 'AGENTS.md'), '# E2E instructions\n\nHot reload works.\n')
  writeFileSync(join(paths.work, '.dsh', 'pms.yml'), 'version: 1\ninstructions:\n  order: 7\n')
  writeFileSync(join(paths.work, '.dsh', 'mcp.yml'), `servers:
  - serverName: projfake
    description: Project fake server
    transport: stdio
    command: ${JSON.stringify(process.execPath)}
    args: [${JSON.stringify(paths.fake)}]
    env:
      FAKE_TOOLS: ${JSON.stringify('echo,papers')}
      FAKE_LOG: ${JSON.stringify(paths.projLog)}
`)
  /* Each fake server bakes its own log file into the generated module, so one
     process's protocol trace cannot be confused with another's. */
  writeFileSync(paths.fake, fakeServerSource(paths.projLog, ['echo', 'papers'], 'normal'))
  paths.profileFake = join(root, 'fake-profile.mjs')
  paths.slowFake = join(root, 'fake-slow.mjs')
  writeFileSync(paths.profileFake, fakeServerSource(paths.profileLog, ['echo', 'profile-tool'], 'normal'))
  writeFileSync(paths.slowFake, fakeServerSource(paths.slowLog, ['slow'], 'timeout'))

  let scratch
  let host
  try {
  scratch = mkdtempSync(join(tmpdir(), 'dsh-pms-web-pack-'))
  const tarball = options.tarball ?? pack(scratch)
  const hostVersion = run(DSH, ['--version'])
  const globalModules = join(run(NPM, ['root', '-g']), '@deepseek-ai', 'dsh', 'node_modules')
  if (!existsSync(globalModules)) throw new Error(`cannot locate the global DSH modules at ${globalModules}`)
  initializeProfile(options, paths, tarball, globalModules)

  const evidence = {
    hostVersion,
    packageVersion: tarballManifest(tarball).version,
    steps: [],
    rows: [],
    tools: {},
    pids: []
  }
  const step = (name, value) => {
    evidence.steps.push({ name, at: new Date().toISOString(), ...value })
  }

  host = await startHost(options, paths)
  const session = { base: host.base, cookie: await authenticate(host.tokenUrl) }
  const sessionId = await rpc(session, 'session/create', { request: { cwd: paths.work } })
    .then((value) => value.sessionId)
  if (typeof sessionId !== 'string') throw new Error('session/create returned no sessionId')
  session.sessionId = sessionId
  step('host started and session created', { base: host.base, sessionId })

  const initial = await rpc(session, 'e2eProbe/agentCount', {})
  if (initial.ok !== true || initial.count < 1) throw new Error(`no live Agent: ${JSON.stringify(initial)}`)
  step('live agent registered', { agents: initial })

  const status = await rpc(session, 'pmsPanel/status', {})
  if (status.ok !== true) throw new Error(`pmsPanel/status failed: ${JSON.stringify(status)}`)
  evidence.rows = status.mcp.map((row) => ({
    server: row.server,
    kind: row.kind,
    mode: row.loadingMode,
    tools: row.toolCount,
    shadowed: row.shadowed
  }))
  const projectRow = status.mcp.find((row) => row.server === 'projfake')
  const profileRow = status.mcp.find((row) => row.server === 'proffake2')
  const slowRow = status.mcp.find((row) => row.server === 'slowfake')
  if (projectRow?.loadingMode !== 'lazy') throw new Error('the project server did not start lazy')
  if (profileRow?.loadingMode !== 'lazy' || profileRow.shadowed !== true) {
    throw new Error('the profile server did not start lazy and shadowed')
  }
  if (slowRow === undefined) throw new Error('the timeout profile server is missing from the panel')
  step('panel status saw both origins', { rows: evidence.rows })

  const lazyTools = await mcpTools(session, sessionId)
  if (lazyTools.length !== 0) throw new Error(`lazy start exposed MCP tools: ${JSON.stringify(lazyTools)}`)
  evidence.tools.lazyStart = lazyTools
  step('lazy start exposes no native MCP tools', { tools: lazyTools })

  const switchEager = async (serverName, eager) => {
    const written = await rpc(session, 'pmsPanel/setServerEager', { serverName, eager })
    if (written.ok !== true) throw new Error(`setServerEager(${serverName}, ${eager}) failed: ${JSON.stringify(written)}`)
    if (written.apply?.state !== 'applied') {
      throw new Error(`setServerEager(${serverName}, ${eager}) did not apply: ${JSON.stringify(written.apply)}`)
    }
    return written
  }

  await switchEager('projfake', true)
  const projectEager = await waitForTool(session, sessionId, 'mcp__projfake__echo')
  evidence.tools.projectEager = projectEager
  step('project server lazy → eager exposed its tools', { tools: projectEager })

  await switchEager('projfake', false)
  const projectLazy = await waitForNoTools(session, sessionId, 'mcp__projfake__')
  evidence.tools.projectLazy = projectLazy
  step('project server eager → lazy hid its tools', { tools: projectLazy })

  await switchEager('proffake2', true)
  const profileEager = await waitForTool(session, sessionId, 'mcp__proffake2__profile-tool')
  evidence.tools.profileEager = profileEager
  step('profile server lazy → eager exposed its tools', { tools: profileEager })

  await switchEager('proffake2', false)
  const profileLazy = await waitForNoTools(session, sessionId, 'mcp__proffake2__')
  evidence.tools.profileLazy = profileLazy
  step('profile server eager → lazy hid its tools', { tools: profileLazy })

  const searched = await rpc(session, 'e2eProbe/callTool', {
    sessionId,
    name: 'mcp_search',
    args: { query: 'select:mcp__projfake__echo' }
  })
  if (searched.ok !== true) throw new Error(`mcp_search failed: ${JSON.stringify(searched)}`)
  const searchValue = searched.results?.[0]?.result?.value
  if (searchValue?.ok !== true || !searchValue.granted.includes('mcp__projfake__echo')) {
    throw new Error(`mcp_search did not grant the selected tool: ${JSON.stringify(searchValue)}`)
  }
  const granted = await waitForTool(session, sessionId, 'mcp__projfake__echo')
  evidence.tools.granted = granted
  step('mcp_search unlocked a tool through the real gateway', { granted: searchValue.granted, tools: granted })

  await untilFile(paths.slowLog, 'notifications/cancelled')
  const timeoutTools = await mcpTools(session, sessionId)
  if (timeoutTools.some((name) => name.startsWith('mcp__slowfake__'))) {
    throw new Error('the timed-out profile server registered tools')
  }
  evidence.tools.afterTimeout = timeoutTools
  step('profile startup timeout cancelled the connection without tools', { tools: timeoutTools })

  evidence.pids = fakePids([paths.projLog, paths.profileLog, paths.slowLog])
  if (evidence.pids.length === 0) throw new Error('no fake MCP server started')
  step('fake MCP children observed', { pids: evidence.pids })

  await stopHost(host.child)
  await until('fake MCP children to exit', async () => {
    const lingering = evidence.pids.filter(alive)
    return lingering.length === 0 ? true : undefined
  }, 15000)
  step('SIGTERM disposed the Agent and every fake MCP child', { pids: evidence.pids })

  host = await startHost(options, paths)
  session.base = host.base
  session.cookie = await authenticate(host.tokenUrl)
  const resumed = await rpc(session, 'session/create', { request: { sessionId, cwd: paths.work } })
  if (resumed.sessionId !== sessionId) throw new Error(`resume returned ${resumed.sessionId}`)
  step('host restarted and Session resumed', { sessionId })

  const resumedCount = await rpc(session, 'e2eProbe/agentCount', {})
  if (resumedCount.count !== 1) throw new Error(`resume produced ${resumedCount.count} agents`)
  const restored = await waitForTool(session, sessionId, 'mcp__projfake__echo')
  evidence.tools.resumed = restored
  step('v2 disclosure restored the unlocked tool after resume', { tools: restored })

  const resumedStatus = await rpc(session, 'pmsPanel/status', {})
  evidence.tools.resumedRows = resumedStatus.mcp.map((row) => ({
    server: row.server,
    kind: row.kind,
    mode: row.loadingMode,
    shadowed: row.shadowed
  }))
  if (resumedStatus.skillDiscovery?.mode !== 'live' || resumedStatus.skillDiscovery.sessionId !== sessionId) {
    throw new Error(`resumed panel did not report the live Agent: ${JSON.stringify(resumedStatus.skillDiscovery)}`)
  }
  step('resumed panel reports the live Agent', { skillDiscovery: resumedStatus.skillDiscovery })

  await stopHost(host.child)
  host = undefined
  evidence.pids = [...new Set([...evidence.pids, ...fakePids([paths.projLog, paths.profileLog, paths.slowLog])])]
  await until('fake MCP children to exit after the final stop', async () => {
    const lingering = evidence.pids.filter(alive)
    return lingering.length === 0 ? true : undefined
  }, 15000)
  evidence.platform = process.platform
  evidence.windowsPathSemantics = process.platform === 'win32'
    ? 'workspace and DSH home are native Windows paths'
    : 'covered by the Windows CI matrix and platform unit tests'
  return evidence
  } finally {
    if (host?.child !== undefined && host.child.exitCode === null && host.child.signalCode === null) {
      await stopHost(host.child)
    }
    if (options.keep) {
      process.stderr.write(`kept ${root}\n`)
    } else {
      rmSync(root, { recursive: true, force: true })
      if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true })
    }
  }
}

try {
  const options = parseArgs(process.argv.slice(2))
  const evidence = await verify(options)
  process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`)
} catch (error) {
  process.stderr.write(`verify-dsh-web: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
  process.exitCode = 1
}
