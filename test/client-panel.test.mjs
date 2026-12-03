import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

/** Microtask + immediate flush. */
const tick = () => new Promise((resolve) => setImmediate(resolve))

/**
 * A tiny React-compatible renderer sufficient for the hand-written panel.
 *
 * It implements the four hooks the bundle uses and keeps one hook list per
 * function-component position, so state updates and effects behave like a
 * mounted React tree without pulling the real renderer into the test process.
 */
function createReactRenderer() {
  const React = {
    createElement(type, props, ...children) {
      const flat = []
      const push = (child) => {
        if (Array.isArray(child)) {
          for (const entry of child) push(entry)
          return
        }
        if (child === null || child === undefined || child === false) return
        flat.push(child)
      }
      for (const child of children) push(child)
      const normalized = { ...(props || {}) }
      if (flat.length === 1) normalized.children = flat[0]
      else if (flat.length > 1) normalized.children = flat
      return { type, props: normalized, children: flat }
    },
    useState(initial) {
      const renderer = currentlyRendering
      const instance = renderer.instance
      const index = instance.index++
      const slot = instance.hooks[index] ?? (instance.hooks[index] = { value: initial })
      const setState = (next) => {
        slot.value = typeof next === 'function' ? next(slot.value) : next
        renderer.schedule()
      }
      return [slot.value, setState]
    },
    useRef(initial) {
      const renderer = currentlyRendering
      const instance = renderer.instance
      const index = instance.index++
      const slot = instance.hooks[index] ?? (instance.hooks[index] = { ref: { current: initial } })
      return slot.ref
    },
    useCallback(fn, deps) {
      const renderer = currentlyRendering
      const instance = renderer.instance
      const index = instance.index++
      const slot = instance.hooks[index] ?? (instance.hooks[index] = {})
      if (slot.fn === undefined || !sameDeps(slot.deps, deps)) {
        slot.fn = fn
        slot.deps = deps
      }
      return slot.fn
    },
    useEffect(fn, deps) {
      const renderer = currentlyRendering
      const instance = renderer.instance
      const index = instance.index++
      const slot = instance.hooks[index] ?? (instance.hooks[index] = {})
      if (slot.fn === undefined || !sameDeps(slot.deps, deps)) {
        slot.fn = fn
        slot.deps = deps
        slot.pending = true
        renderer.pendingEffects.push(slot)
      }
    },
  }

  let currentlyRendering

  function sameDeps(left, right) {
    if (left === undefined || right === undefined) return false
    if (left.length !== right.length) return false
    return left.every((value, index) => Object.is(value, right[index]))
  }

  class Renderer {
    constructor(component, props) {
      this.component = component
      this.props = props
      this.instances = new Map()
      this.root = null
      this.pendingEffects = []
      this.dirty = false
      this.scheduled = false
      this.instance = null
    }

    async mount() {
      this.render()
      await this.flush()
    }

    schedule() {
      this.dirty = true
      if (this.scheduled) return
      this.scheduled = true
      queueMicrotask(() => {
        this.scheduled = false
        void this.flush()
      })
    }

    render() {
      this.dirty = false
      this.pendingEffects = []
      this.root = this.renderNode({ type: this.component, props: this.props, children: [] }, 'root')
      const pending = this.pendingEffects
      this.pendingEffects = []
      for (const slot of pending) {
        try {
          if (typeof slot.cleanup === 'function') slot.cleanup()
          slot.cleanup = slot.fn()
        } catch {
          /* the panel's own effects do not throw; keep the harness rendering */
        }
      }
    }

    async flush() {
      let guard = 0
      while ((this.dirty || this.pendingEffects.length > 0) && guard < 20) {
        guard += 1
        this.render()
        await Promise.resolve()
      }
    }

    renderNode(node, key) {
      if (node === null || node === undefined || node === false) return null
      if (typeof node === 'string' || typeof node === 'number') return String(node)
      if (Array.isArray(node)) {
        return node.map((child, index) => this.renderNode(child, `${key}[${index}]`)).filter((child) => child !== null)
      }
      if (typeof node.type === 'function') return this.renderFunction(node, key)
      const children = node.children
        .map((child, index) => this.renderNode(child, `${key}.${index}`))
        .filter((child) => child !== null)
      return { type: node.type, props: node.props, children }
    }

    renderFunction(node, key) {
      const instance = this.instances.get(key) ?? { hooks: [], index: 0 }
      this.instances.set(key, instance)
      const previous = this.instance
      const previousRendering = currentlyRendering
      instance.index = 0
      this.instance = instance
      currentlyRendering = this
      let output
      try {
        output = node.type(node.props)
      } finally {
        this.instance = previous
        currentlyRendering = previousRendering
      }
      return this.renderNode(output, `${key}/out`)
    }
  }

  return { React, Renderer }
}

/** Find every host node matching one predicate. */
function findAll(node, predicate, out = []) {
  if (node === null || node === undefined) return out
  if (typeof node === 'string') return out
  if (predicate(node)) out.push(node)
  for (const child of node.children) findAll(child, predicate, out)
  return out
}

/** The first host node matching one predicate. */
function find(node, predicate) {
  return findAll(node, predicate)[0]
}

/** Concatenate the text content of one host subtree. */
function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string') return node
  return node.children.map(textOf).join('')
}

/** One panel row with the defaults the client expects. */
function row(overrides = {}) {
  return {
    server: 'exa',
    kind: 'global',
    layer: null,
    layerDepth: null,
    sourcePath: 'profile:mcp-exa',
    transport: 'streamable-http',
    endpoint: 'https://exa.example/mcp',
    description: null,
    disabled: false,
    loadingMode: 'lazy',
    canToggleMode: true,
    modeLocked: false,
    modeReason: null,
    connection: null,
    shadowed: true,
    toolCount: 1,
    cachedToolCount: null,
    liveToolCount: 1,
    catalogSource: 'live',
    catalogOk: true,
    catalogAt: null,
    catalogStage: null,
    canProbe: false,
    ...overrides,
  }
}

/** One complete panel snapshot. */
function snapshot(overrides = {}) {
  return {
    ok: true,
    scope: { cwd: '/repo', boundary: null, requested: 'session' },
    boundary: {
      raw: '',
      path: null,
      includeBoundary: false,
      mode: 'marker',
      source: 'default',
      sourcePath: null,
      configPath: '/home/pms.yml',
    },
    inheritanceChain: [],
    mcpLazyLoading: { enabled: true, eagerServers: [] },
    apply: { state: 'applied', kinds: [] },
    layers: [],
    effective: { instructions: { disable: false }, mcp: { disable: [] }, skills: { disable: [] } },
    mcp: [row()],
    skills: [],
    instructions: { rows: [], renderedBytes: 0, levels: [] },
    warnings: [],
    ...overrides,
  }
}

/** A fetch seam that keeps every RPC pending until a test answers it. */
function createTransport() {
  const calls = []
  const fetch = async (url, options) => {
    const body = JSON.parse(options.body)
    const method = String(url).slice(String(url).lastIndexOf('/') + 1)
    const call = { method, args: body.payload.args, rpcId: body.rpcId, resolve: null }
    calls.push(call)
    return new Promise((resolve) => {
      call.resolve = (value) => resolve({
        ok: true,
        json: async () => ({ rpcId: body.rpcId, result: { ok: true, value } }),
      })
    })
  }
  return {
    calls,
    fetch,
    respond(call, value) {
      assert.equal(typeof call?.resolve, 'function', 'the call must still be pending')
      call.resolve(value)
    },
  }
}

/**
 * Load the real browser bundle into a fake module loader and mount PmsPanel.
 * @param t - test context for global cleanup.
 * @returns `{ renderer, transport, panel }`.
 */
async function mountPanel(t) {
  const transport = createTransport()
  let factory
  const window = { __ModuleLoader__: { load(spec) { factory = spec.factory } } }
  const previousWindow = globalThis.window
  const previousFetch = globalThis.fetch
  globalThis.window = window
  globalThis.fetch = transport.fetch
  t.after(() => {
    globalThis.window = previousWindow
    globalThis.fetch = previousFetch
  })

  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  new Function('window', 'fetch', source)(window, transport.fetch)
  assert.equal(typeof factory, 'function')

  const { React, Renderer } = createReactRenderer()
  const module = factory((name) => {
    if (name === 'react') return React
    throw new Error(`unexpected module ${name}`)
  })
  let Panel
  module.apply({
    slots: {
      inject(_name, callback) {
        callback()
      },
      register(_spec, component) {
        Panel = component
        return () => {}
      },
    },
  })
  assert.equal(typeof Panel, 'function')
  const renderer = new Renderer(Panel, {})
  await renderer.mount()
  await tick()
  await renderer.flush()
  return { renderer, transport, panel: Panel }
}

/** Resolve pending microtasks and render state changes. */
async function settle(renderer) {
  for (let index = 0; index < 4; index += 1) {
    await tick()
    await renderer.flush()
  }
}

const modeButton = (root, server) => find(root, (node) => node.props?.['data-action'] === 'mode' && node.props?.['data-server'] === server)
const buttonByText = (root, text) => find(root, (node) => node.type === 'button' && textOf(node) === text)

test('the mode button sends the target eager value and adopts the write snapshot', async (t) => {
  const { renderer, transport } = await mountPanel(t)
  const initial = snapshot()
  assert.equal(transport.calls.length, 1)
  assert.equal(transport.calls[0].method, 'status')
  transport.respond(transport.calls[0], initial)
  await settle(renderer)

  let button = modeButton(renderer.root, 'exa')
  assert.equal(textOf(button), '延迟')
  assert.equal(button.props.title, '点击设为常驻')
  button.props.onClick()
  await settle(renderer)
  const eagerCall = transport.calls.at(-1)
  assert.equal(eagerCall.method, 'setServerEager')
  assert.deepEqual(eagerCall.args, { serverName: 'exa', eager: true })
  assert.equal(transport.calls.length, 2, 'a pending write must not issue a status request')

  transport.respond(eagerCall, {
    ok: true,
    saved: true,
    apply: { state: 'applied', kinds: ['mcp'] },
    snapshot: snapshot({ mcp: [row({ loadingMode: 'eager', shadowed: false })] }),
  })
  await settle(renderer)
  button = modeButton(renderer.root, 'exa')
  assert.equal(textOf(button), '常驻')
  assert.equal(transport.calls.length, 2, 'the write snapshot is adopted without a second status call')

  button.props.onClick()
  await settle(renderer)
  const lazyCall = transport.calls.at(-1)
  assert.equal(lazyCall.method, 'setServerEager')
  assert.deepEqual(lazyCall.args, { serverName: 'exa', eager: false })
  transport.respond(lazyCall, {
    ok: true,
    saved: true,
    apply: { state: 'applied', kinds: ['mcp'] },
    snapshot: snapshot({ mcp: [row({ loadingMode: 'lazy' })] }),
  })
  await settle(renderer)
  assert.equal(textOf(modeButton(renderer.root, 'exa')), '延迟')
})

test('a fixed eager row disables the mode button and offers no invalid operation', async (t) => {
  const { renderer, transport } = await mountPanel(t)
  transport.respond(transport.calls[0], snapshot({
    mcp: [row({
      server: 'pinned',
      loadingMode: 'eager',
      canToggleMode: false,
      modeLocked: true,
      modeReason: '服务器配置固定为常驻（progressive: false）',
    })],
  }))
  await settle(renderer)
  const button = modeButton(renderer.root, 'pinned')
  assert.equal(textOf(button), '固定常驻')
  assert.equal(button.props.disabled, true)
  assert.equal(button.props.title, '服务器配置固定为常驻（progressive: false）')
  button.props.onClick()
  await settle(renderer)
  assert.equal(transport.calls.length, 1, 'a locked row must not send a write')
})

test('busy state is tracked per server and a double click sends one request', async (t) => {
  const { renderer, transport } = await mountPanel(t)
  transport.respond(transport.calls[0], snapshot({
    mcp: [
      row({ server: 'exa', loadingMode: 'lazy' }),
      row({ server: 'tavily', loadingMode: 'lazy' }),
    ],
  }))
  await settle(renderer)

  const exa = modeButton(renderer.root, 'exa')
  const tavily = modeButton(renderer.root, 'tavily')
  exa.props.onClick()
  exa.props.onClick()
  tavily.props.onClick()
  await settle(renderer)

  assert.equal(transport.calls.filter((call) => call.method === 'setServerEager').length, 2)
  assert.equal(modeButton(renderer.root, 'exa').props.disabled, true)
  assert.equal(modeButton(renderer.root, 'tavily').props.disabled, true)

  const exaCall = transport.calls.find((call) => call.method === 'setServerEager' && call.args.serverName === 'exa')
  const tavilyCall = transport.calls.find((call) => call.method === 'setServerEager' && call.args.serverName === 'tavily')
  transport.respond(exaCall, {
    ok: true,
    saved: true,
    apply: { state: 'applied', kinds: ['mcp'] },
    snapshot: snapshot({
      mcp: [row({ server: 'exa', loadingMode: 'eager' }), row({ server: 'tavily', loadingMode: 'lazy' })],
    }),
  })
  await settle(renderer)
  assert.equal(modeButton(renderer.root, 'exa').props.disabled, false)
  assert.equal(textOf(modeButton(renderer.root, 'exa')), '常驻')
  assert.equal(modeButton(renderer.root, 'tavily').props.disabled, true, 'the other server is still in flight')

  transport.respond(tavilyCall, {
    ok: true,
    saved: true,
    apply: { state: 'applied', kinds: ['mcp'] },
    snapshot: snapshot({
      mcp: [row({ server: 'exa', loadingMode: 'eager' }), row({ server: 'tavily', loadingMode: 'eager' })],
    }),
  })
  await settle(renderer)
  assert.equal(modeButton(renderer.root, 'tavily').props.disabled, false)
})

test('a late status response cannot overwrite a newer manual directory', async (t) => {
  const { renderer, transport } = await mountPanel(t)
  const input = find(renderer.root, (node) => node.type === 'input' && node.props.placeholder?.startsWith('可选：输入一个目录'))
  assert.ok(input)
  input.props.onChange({ target: { value: '/other' } })
  await settle(renderer)
  buttonByText(renderer.root, '刷新').props.onClick()
  await settle(renderer)

  assert.deepEqual(transport.calls.map((call) => call.method), ['status', 'statusAt'])
  assert.equal(transport.calls[1].args.cwd, '/other')
  transport.respond(transport.calls[1], snapshot({
    scope: { cwd: '/other', boundary: null, requested: 'manual' },
  }))
  await settle(renderer)
  assert.match(textOf(renderer.root), /当前视图：\/other/)

  transport.respond(transport.calls[0], snapshot({
    scope: { cwd: '/stale', boundary: null, requested: 'session' },
  }))
  await settle(renderer)
  assert.match(textOf(renderer.root), /当前视图：\/other/)
  assert.doesNotMatch(textOf(renderer.root), /当前视图：\/stale/)
})

test('a write reloadError is shown and the retry sends the same value again', async (t) => {
  const { renderer, transport } = await mountPanel(t)
  transport.respond(transport.calls[0], snapshot())
  await settle(renderer)
  modeButton(renderer.root, 'exa').props.onClick()
  await settle(renderer)
  const first = transport.calls.at(-1)
  assert.equal(first.method, 'setServerEager')
  transport.respond(first, {
    ok: true,
    saved: true,
    apply: { state: 'failed', kinds: ['mcp'], error: 'remount failed' },
    reloadError: 'remount failed',
    snapshot: snapshot({ mcp: [row({ loadingMode: 'eager' })] }),
  })
  await settle(renderer)
  assert.match(textOf(renderer.root), /已保存，但热重载失败：remount failed/)
  assert.equal(textOf(modeButton(renderer.root, 'exa')), '常驻', 'the saved mode remains visible while the retry is pending')
  const retry = buttonByText(renderer.root, '重试')
  assert.ok(retry)
  retry.props.onClick()
  await settle(renderer)
  const second = transport.calls.at(-1)
  assert.equal(second.method, 'setServerEager')
  assert.deepEqual(second.args, first.args)
  transport.respond(second, {
    ok: true,
    saved: true,
    apply: { state: 'applied', kinds: ['mcp'] },
    snapshot: snapshot({ mcp: [row({ loadingMode: 'eager' })] }),
  })
  await settle(renderer)
  assert.doesNotMatch(textOf(renderer.root), /热重载失败/)
  assert.equal(textOf(modeButton(renderer.root, 'exa')), '常驻')
})

test('a write response from an older directory cannot replace the current view', async (t) => {
  const { renderer, transport } = await mountPanel(t)
  transport.respond(transport.calls[0], snapshot({
    scope: { cwd: '/repo', boundary: null, requested: 'manual' },
  }))
  await settle(renderer)
  modeButton(renderer.root, 'exa').props.onClick()
  await settle(renderer)
  const writeCall = transport.calls.find((call) => call.method === 'setServerEager')
  assert.ok(writeCall)

  const input = find(renderer.root, (node) => node.type === 'input' && node.props.placeholder?.startsWith('可选：输入一个目录'))
  input.props.onChange({ target: { value: '/new' } })
  await settle(renderer)
  buttonByText(renderer.root, '刷新').props.onClick()
  await settle(renderer)
  const viewCall = transport.calls.at(-1)
  assert.equal(viewCall.method, 'statusAt')
  transport.respond(viewCall, snapshot({
    scope: { cwd: '/new', boundary: null, requested: 'manual' },
    mcp: [row({ loadingMode: 'lazy' })],
  }))
  await settle(renderer)
  assert.match(textOf(renderer.root), /当前视图：\/new/)

  transport.respond(writeCall, {
    ok: true,
    saved: true,
    apply: { state: 'applied', kinds: ['mcp'] },
    snapshot: snapshot({
      scope: { cwd: '/repo', boundary: null, requested: 'manual' },
      mcp: [row({ loadingMode: 'eager' })],
    }),
  })
  await settle(renderer)
  assert.match(textOf(renderer.root), /当前视图：\/new/)
  assert.doesNotMatch(textOf(renderer.root), /当前视图：\/repo/)
})

test('a late failure from an older request cannot clear newer feedback', async (t) => {
  const { renderer, transport } = await mountPanel(t)
  transport.respond(transport.calls[0], snapshot({
    mcp: [
      row({ server: 'exa', loadingMode: 'lazy' }),
      row({ server: 'tavily', loadingMode: 'lazy' }),
    ],
  }))
  await settle(renderer)
  modeButton(renderer.root, 'exa').props.onClick()
  modeButton(renderer.root, 'tavily').props.onClick()
  await settle(renderer)

  const exaCall = transport.calls.find((call) => call.method === 'setServerEager' && call.args.serverName === 'exa')
  const tavilyCall = transport.calls.find((call) => call.method === 'setServerEager' && call.args.serverName === 'tavily')
  transport.respond(tavilyCall, {
    ok: true,
    saved: true,
    apply: { state: 'applied', kinds: ['mcp'] },
    snapshot: snapshot({
      mcp: [row({ server: 'exa', loadingMode: 'lazy' }), row({ server: 'tavily', loadingMode: 'eager' })],
    }),
  })
  await settle(renderer)
  assert.match(textOf(renderer.root), /已切换为常驻并应用/)

  transport.respond(exaCall, {
    ok: false,
    error: 'older write failed',
  })
  await settle(renderer)
  assert.doesNotMatch(textOf(renderer.root), /操作失败：older write failed/)
  assert.match(textOf(renderer.root), /已切换为常驻并应用/)
})

test('connection state is visible while a project server is still connecting or has failed', async (t) => {
  const { renderer, transport } = await mountPanel(t)
  transport.respond(transport.calls[0], snapshot({
    mcp: [
      row({ server: 'remote', loadingMode: 'eager', connection: { state: 'connecting', attempt: 0 } }),
      row({ server: 'broken', loadingMode: 'eager', connection: { state: 'failed', lastError: 'connect timed out' } }),
    ],
  }))
  await settle(renderer)
  assert.match(textOf(renderer.root), /连接中…/)
  assert.match(textOf(renderer.root), /连接失败/)
  assert.ok(find(renderer.root, (node) => node.props?.title === 'connect timed out'))
})

test('a late refresh response cannot overwrite a newer write snapshot', async (t) => {
  const { renderer, transport } = await mountPanel(t)
  transport.respond(transport.calls[0], snapshot())
  await settle(renderer)

  buttonByText(renderer.root, '刷新').props.onClick()
  await settle(renderer)
  const refreshCall = transport.calls.at(-1)
  assert.equal(refreshCall.method, 'status')

  modeButton(renderer.root, 'exa').props.onClick()
  await settle(renderer)
  const writeCall = transport.calls.at(-1)
  assert.equal(writeCall.method, 'setServerEager')
  transport.respond(writeCall, {
    ok: true,
    saved: true,
    apply: { state: 'applied', kinds: ['mcp'] },
    snapshot: snapshot({ mcp: [row({ loadingMode: 'eager' })] }),
  })
  await settle(renderer)
  assert.equal(textOf(modeButton(renderer.root, 'exa')), '常驻')

  /* The refresh was issued before the write; its old snapshot must lose. */
  transport.respond(refreshCall, snapshot({ mcp: [row({ loadingMode: 'lazy' })] }))
  await settle(renderer)
  assert.equal(textOf(modeButton(renderer.root, 'exa')), '常驻')
})

test('a late probe from an older directory does not pull the view back', async (t) => {
  const { renderer, transport } = await mountPanel(t)
  transport.respond(transport.calls[0], snapshot({
    mcp: [row({ server: 'remote', toolCount: null, catalogOk: false, canProbe: true })],
  }))
  await settle(renderer)

  const probe = find(renderer.root, (node) => node.props?.['data-action'] === 'probe')
  assert.ok(probe)
  probe.props.onClick()
  await settle(renderer)
  const probeCall = transport.calls.at(-1)
  assert.equal(probeCall.method, 'probe')

  const input = find(renderer.root, (node) => node.type === 'input' && node.props.placeholder?.startsWith('可选：输入一个目录'))
  input.props.onChange({ target: { value: '/new' } })
  await settle(renderer)
  buttonByText(renderer.root, '刷新').props.onClick()
  await settle(renderer)
  const viewCall = transport.calls.at(-1)
  assert.equal(viewCall.method, 'statusAt')
  transport.respond(viewCall, snapshot({
    scope: { cwd: '/new', boundary: null, requested: 'manual' },
    mcp: [row({ server: 'remote', toolCount: null, catalogOk: false, canProbe: true })],
  }))
  await settle(renderer)
  assert.match(textOf(renderer.root), /当前视图：\/new/)
  const beforeProbe = transport.calls.length

  transport.respond(probeCall, { ok: true, record: { ok: true, toolNames: ['one'] } })
  await settle(renderer)
  assert.equal(transport.calls.length, beforeProbe, 'the stale probe must not trigger a fallback status call')
  assert.match(textOf(renderer.root), /当前视图：\/new/)
})

test('the persistent failed-apply banner retries the saved version', async (t) => {
  const { renderer, transport } = await mountPanel(t)
  transport.respond(transport.calls[0], snapshot({
    apply: { state: 'failed', kinds: ['mcp'], error: 'remount failed' },
  }))
  await settle(renderer)
  assert.match(textOf(renderer.root), /上次应用失败：remount failed/)
  const retry = buttonByText(renderer.root, '重试应用')
  assert.ok(retry)
  retry.props.onClick()
  await settle(renderer)
  const retryCall = transport.calls.at(-1)
  assert.equal(retryCall.method, 'retryApply')
  assert.deepEqual(retryCall.args, {})
  transport.respond(retryCall, {
    ok: true,
    apply: { state: 'applied', kinds: ['mcp'] },
    snapshot: snapshot({ apply: { state: 'applied', kinds: ['mcp'] } }),
  })
  await settle(renderer)
  assert.doesNotMatch(textOf(renderer.root), /上次应用失败/)
  assert.match(textOf(renderer.root), /已重新应用配置/)
})

test('a disabled row shows 已禁用 instead of connection or lazy-shadow text', async (t) => {
  const { renderer, transport } = await mountPanel(t)
  transport.respond(transport.calls[0], snapshot({
    mcp: [row({
      server: 'exa',
      disabled: true,
      shadowed: true,
      connection: { state: 'closed' },
      loadingMode: 'eager',
    })],
  }))
  await settle(renderer)
  const text = textOf(renderer.root)
  assert.match(text, /已禁用/)
  assert.doesNotMatch(text, /未连接/)
  assert.doesNotMatch(text, /按需：工具由 mcp_search 解锁/)
})

test('the prompt table shows included, truncated and budget-omitted status per file', async (t) => {
  const { renderer, transport } = await mountPanel(t)
  transport.respond(transport.calls[0], snapshot({
    instructions: {
      rows: [
        {
          path: '/repo/broad/AGENTS.md',
          displayPath: '/link/broad/AGENTS.md',
          layer: '/repo/broad',
          layerDepth: 2,
          bytes: 400,
          includedBytes: 0,
          status: 'omitted',
          reason: 'budget',
          included: false,
        },
        {
          path: '/repo/near/AGENTS.md',
          displayPath: '/repo/near/AGENTS.md',
          layer: '/repo/near',
          layerDepth: 1,
          bytes: 400,
          includedBytes: 120,
          status: 'truncated',
          reason: 'budget',
          included: false,
        },
        {
          path: '/repo/whole/AGENTS.md',
          displayPath: '/repo/whole/AGENTS.md',
          layer: '/repo/whole',
          layerDepth: 0,
          bytes: 32,
          includedBytes: 32,
          status: 'included',
          reason: null,
          included: true,
        },
      ],
      levels: ['/repo/broad', '/repo/near', '/repo/whole'],
      renderedBytes: 600,
      truncated: true,
      omitted: true,
      counts: { included: 1, truncated: 1, omitted: 1 },
    },
  }))
  await settle(renderer)
  const tab = buttonByText(renderer.root, '提示词')
  assert.ok(tab, 'the prompt tab must exist')
  tab.props.onClick()
  await settle(renderer)

  const text = textOf(renderer.root)
  assert.match(text, /本次渲染 600 字节/)
  assert.match(text, /纳入 1/)
  assert.match(text, /截断 1/)
  assert.match(text, /省略 1/)
  assert.match(text, /120 \/ 400/)
  assert.match(text, /预算省略/)
  assert.match(text, /截断/)
  assert.match(text, /\/link\/broad\/AGENTS\.md/)
  assert.doesNotMatch(text, /\/repo\/broad\/AGENTS\.md/)
})

test('a probe failure shows its reason and adopts the returned snapshot', async (t) => {
  const { renderer, transport } = await mountPanel(t)
  transport.respond(transport.calls[0], snapshot({
    mcp: [row({ server: 'remote', kind: 'project', toolCount: null, catalogOk: null, canProbe: true })],
  }))
  await settle(renderer)
  const probe = find(renderer.root, (node) => node.props?.['data-action'] === 'probe')
  assert.ok(probe)
  probe.props.onClick()
  await settle(renderer)
  const probeCall = transport.calls.at(-1)
  assert.equal(probeCall.method, 'probe')
  const before = transport.calls.length

  transport.respond(probeCall, {
    ok: false,
    connected: false,
    catalogWritten: true,
    serverName: 'remote',
    stage: 'connect',
    error: 'connection refused',
    snapshot: snapshot({
      mcp: [row({
        server: 'remote',
        kind: 'project',
        toolCount: null,
        catalogOk: false,
        catalogStage: 'connect',
        catalogMessage: 'connection refused',
        canProbe: true,
      })],
    }),
  })
  await settle(renderer)
  assert.equal(transport.calls.length, before, 'the probe snapshot must be adopted without a second status call')
  const text = textOf(renderer.root)
  assert.match(text, /探测失败（connect）：connection refused/)
  assert.match(text, /探测失败（connect）/)
})

test('a runtime startup failure is visible on the row and keeps the probe entry', async (t) => {
  const { renderer, transport } = await mountPanel(t)
  transport.respond(transport.calls[0], snapshot({
    mcp: [row({
      server: 'remote',
      kind: 'project',
      toolCount: null,
      catalogOk: null,
      canProbe: true,
      runtimeError: 'spawn ENOENT',
      runtimeStage: 'start',
    })],
  }))
  await settle(renderer)
  const text = textOf(renderer.root)
  assert.match(text, /启动失败/)
  const status = find(renderer.root, (node) => node.props?.title === 'spawn ENOENT')
  assert.ok(status, 'the failure reason must be available as a tooltip')
  const probe = find(renderer.root, (node) => node.props?.['data-action'] === 'probe')
  assert.ok(probe, 'a failed startup must still offer a retry probe')
})

test('a connect-stage runtime failure is labelled as a connection failure', async (t) => {
  const { renderer, transport } = await mountPanel(t)
  transport.respond(transport.calls[0], snapshot({
    mcp: [row({
      server: 'remote',
      kind: 'project',
      toolCount: null,
      catalogOk: null,
      canProbe: true,
      runtimeError: 'startup timed out after 1000ms',
      runtimeStage: 'connect',
    })],
  }))
  await settle(renderer)
  assert.match(textOf(renderer.root), /连接失败/)
  assert.doesNotMatch(textOf(renderer.root), /启动失败/)
})

test('a failed probe keeps the cached count but still shows the failure state', async (t) => {
  const { renderer, transport } = await mountPanel(t)
  transport.respond(transport.calls[0], snapshot({
    mcp: [row({
      server: 'remote',
      kind: 'project',
      toolCount: 2,
      cachedToolCount: 2,
      catalogSource: 'cache',
      catalogOk: true,
      catalogProbeStatus: 'failed',
      catalogStage: 'connect',
      catalogMessage: 'temporary outage',
      canProbe: true,
    })],
  }))
  await settle(renderer)
  const text = textOf(renderer.root)
  assert.match(text, /探测失败（connect）/)
  const probe = find(renderer.root, (node) => node.props?.['data-action'] === 'probe')
  assert.ok(probe, 'a preserved failure can be retried')
})

test('the skills tab labels live registry results and the session scope', async (t) => {
  const { renderer, transport } = await mountPanel(t)
  const liveSkill = {
    name: 'alpha',
    description: 'live skill',
    source: 'project-dsh',
    provider: 'filesystem-pms',
    path: '/repo/.dsh/skills/alpha/SKILL.md',
    layer: '/repo',
    layerDepth: 0,
    modelInvocable: true,
    userInvocable: true,
    disabled: false,
    discovery: 'live',
  }
  transport.respond(transport.calls[0], snapshot({
    skills: [liveSkill],
    skillDiscovery: {
      mode: 'live',
      source: 'agent-registry',
      live: true,
      cwd: '/repo',
      scope: 'agent',
      sessionId: 'session-1',
      complete: true,
      error: null,
    },
  }))
  await settle(renderer)

  const tab = buttonByText(renderer.root, '技能 (1)')
  assert.ok(tab, 'the skills tab shows the live row count')
  tab.props.onClick()
  await settle(renderer)

  const note = find(renderer.root, (node) => node.props?.['data-skill-discovery'] === 'live')
  assert.ok(note)
  assert.match(textOf(note), /活跃 Agent 注册表/)
  assert.match(textOf(note), /session-1/)
  assert.match(textOf(note), /\/repo/)
  const row = find(renderer.root, (node) => node.type === 'tr' && textOf(node).includes('alpha'))
  assert.ok(row)
  assert.match(textOf(row), /filesystem-pms/)
})

test('the skills tab clearly marks a manual directory preview', async (t) => {
  const { renderer, transport } = await mountPanel(t)
  transport.respond(transport.calls[0], snapshot({
    scope: { cwd: '/manual', boundary: null, requested: 'manual' },
    skills: [],
    skillDiscovery: {
      mode: 'preview',
      source: 'directory-scan',
      live: false,
      cwd: '/manual',
      scope: null,
      sessionId: null,
      complete: true,
      error: null,
    },
  }))
  await settle(renderer)

  const tab = buttonByText(renderer.root, '技能 (0) · 预览')
  assert.ok(tab, 'the tab must label a preview')
  tab.props.onClick()
  await settle(renderer)

  const note = find(renderer.root, (node) => node.props?.['data-skill-discovery'] === 'preview')
  assert.ok(note)
  assert.match(textOf(note), /手动目录扫描预览/)
  assert.match(textOf(note), /不代表当前会话实际可调用技能/)
  assert.match(textOf(renderer.root), /dsh-pms 层链没有可用的技能/)
})
