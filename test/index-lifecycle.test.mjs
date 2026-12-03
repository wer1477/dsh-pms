import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../index.js'

/** A temporary workspace with a Git marker and an isolated harness home. */
function workspace(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-pms-lifecycle-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const cwd = join(root, 'repo')
  const home = join(root, 'dsh-home')
  mkdirSync(join(cwd, '.git'), { recursive: true })
  mkdirSync(home, { recursive: true })
  return { cwd, home }
}

/**
 * A host context good enough for activation.
 * @returns The context plus its captured event handlers and effect cleanups.
 */
function hostContext() {
  const handlers = new Map()
  const cleanups = []
  return {
    handlers,
    cleanups,
    logger: { info() {}, warn() {} },
    get() {
      return undefined
    },
    on(event, listener) {
      handlers.set(event, listener)
      return () => handlers.delete(event)
    },
    plugin() {
      return { dispose() {} }
    },
    effect(factory) {
      const cleanup = factory()
      cleanups.push(cleanup)
      return cleanup
    },
    loader: { entries: () => [] }
  }
}

/**
 * An Agent context whose plugin calls become disposable fibers.
 * @param fibers - sink receiving every mounted fiber.
 * @returns The Agent context.
 */
function agentContext(fibers) {
  return {
    plugin(plugin) {
      const fiber = {
        plugin,
        disposed: 0,
        dispose() {
          this.disposed += 1
        }
      }
      fibers.push(fiber)
      return fiber
    },
    get() {
      return undefined
    }
  }
}

/**
 * Activate the plugin and mount one Agent.
 * @param t - test context for environment cleanup.
 * @returns The host, its cleanup and the Agent's fibers.
 */
async function activate(t) {
  const { cwd, home } = workspace(t)
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  })
  const host = hostContext()
  await apply(host, { watch: false })
  const fibers = []
  const agent = { session: { id: 'session-1', header: { cwd } }, ctx: agentContext(fibers) }
  host.handlers.get('agent/created')({ agent })
  return { host, fibers, cleanup: host.cleanups.at(-1) }
}

test('unloading the plugin disposes every mounted fiber before clearing the map', async (t) => {
  const { host, fibers, cleanup } = await activate(t)
  assert.equal(fibers.length, 3, 'instructions, skills and MCP mounts are expected')
  assert.deepEqual(fibers.map((fiber) => fiber.disposed), [0, 0, 0])

  cleanup()
  assert.deepEqual(fibers.map((fiber) => fiber.disposed), [1, 1, 1])

  /* The map is cleared after disposal, so a second cleanup cannot double-dispose. */
  cleanup()
  assert.deepEqual(fibers.map((fiber) => fiber.disposed), [1, 1, 1])
  assert.equal(host.handlers.has('agent/created'), true)
})

test('a throwing fiber does not keep the remaining mounts alive', async (t) => {
  const { fibers, cleanup } = await activate(t)
  fibers[1].dispose = () => {
    throw new Error('dispose failed')
  }

  assert.doesNotThrow(() => cleanup())
  assert.equal(fibers[0].disposed, 1)
  assert.equal(fibers[2].disposed, 1)
})
