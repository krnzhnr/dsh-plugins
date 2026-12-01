import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { OPENCODE_SESSION_HEADER } from '../lib/constants.js'
import { resolveOptions } from '../lib/options.js'
import { buildRouteConfig } from '../lib/route.js'
import { createSynchronizer, discoverSettingsNamespace, resolveStatusFile, resolveTriggerFile } from '../lib/sync.js'
import { createHeaderHook } from '../index.js'

const GATEWAY_ENTRIES = [
  {
    id: 'cat-model',
    name: 'Catalog Model',
    type: 'chat',
    modalities: { input: ['text'] },
    capabilities: { reasoning: { supported: true, effort: ['low'] } },
    limit: { context: 262_144, output: 131_072 },
  },
  {
    id: 'new-a',
    name: 'New A',
    type: 'chat',
    modalities: { input: ['text', 'image/jpeg'] },
    capabilities: { reasoning: { supported: true, effort: ['none', 'high'] } },
    limit: { context: 1_048_576, output: 65_536 },
  },
  { id: 'new-b', name: 'New B', type: 'chat', limit: { context: 1_000_000, output: 262_144 } },
  { id: 'embed-model', name: 'Embed', type: 'embedding', limit: { context: 8_192, output: 8_192 } },
]

const WAIT = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms))

/** Collect log lines from a fake logger. */
function makeLogger(sink) {
  const record = (level) => (message) => sink.push({ level, message: String(message) })
  return { info: record('info'), warn: record('warn'), debug: record('debug'), error: record('error') }
}

/** Build a fake Cordis context + services for the sync engine. */
function makeHarness(overrides = {}) {
  const home = mkdtempSync(join(tmpdir(), 'opencode-live-models-test-'))
  const logs = []
  const writes = []
  const emitted = []
  const providers = {
    'opencode-go': { apiKeyEnv: 'OPENCODE_GO_API_KEY' },
    ...(overrides.route === undefined ? {} : { 'opencode-go-live': overrides.route }),
  }
  const servedIds = overrides.servedIds ?? ['cat-model']
  const services = {
    profileContext: { home },
    credentials:
      overrides.credentialsError === true
        ? { resolve: async () => undefined }
        : {
            resolve: async (ref) => {
              if (overrides.credentialError === true) throw new Error('credential store exploded')
              return ref === 'OPENCODE_GO_API_KEY' ? { value: overrides.apiKey ?? 'test-key' } : undefined
            },
          },
    llm:
      overrides.llm === 'missing'
        ? undefined
        : {
            listConfigurableProviders: () => overrides.directoryEntries ?? [{ provider: 'opencode-go', settingsNs: 'llm-pi-ai' }],
            listModels: async (provider) => {
              if (overrides.listModelsError === true) throw new Error('provider is not registered yet')
              return servedIds.map((id) => ({ provider, id, name: id }))
            },
          },
    settings: {
      describe: () => {
        if (overrides.describeError === true) throw new Error('describe exploded')
        return [{ ns: overrides.namespace ?? 'llm-pi-ai', value: { providers } }]
      },
      update: async (namespace, patch) => {
        writes.push({ namespace, patch })
        if (overrides.updateError !== undefined) {
          const error = overrides.updateError
          if (error === 'conflict-once' && writes.length === 1) {
            const conflict = new Error('settings namespace "llm-pi-ai" changed since it was read')
            conflict.code = 'SETTINGS_CONFLICT'
            throw conflict
          }
          if (error !== 'conflict-once') throw error instanceof Error ? error : new Error(String(error))
        }
        Object.assign(providers, patch.providers)
      },
    },
  }
  if (overrides.withConfigEditor !== false) {
    services.configEditor = { entries: () => overrides.configEditorEntries ?? [{ options: { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai' } }] }
  }
  const disposers = []
  const ctx = {
    get: (name) => services[name],
    logger: makeLogger(logs),
    effect: (fn) => {
      const disposer = fn()
      disposers.push(disposer)
      return disposer
    },
    emit: (event) => emitted.push(event),
  }
  const options = resolveOptions({
    watchTrigger: false,
    refreshMinutes: 1,
    failureRetryMinutes: 1,
    initialDelayMs: 0,
    retryDelayMs: 0,
    ...overrides.config,
  })
  return { home, logs, writes, emitted, providers, disposers, ctx, options, services }
}

/** Build the sync engine over a harness with a controllable listing fetch. */
function makeSync(harness, overrides = {}) {
  const fetchCalls = []
  const engine = createSynchronizer({
    ctx: harness.ctx,
    options: harness.options,
    fetchListing: async (options, key, deps) => {
      fetchCalls.push({ options, key, deps })
      if (overrides.listingError !== undefined) throw overrides.listingError
      return { entries: overrides.entries ?? GATEWAY_ENTRIES, url: 'https://gateway.test/models', status: 200, fetchedAt: Date.now() }
    },
    sleep: async () => {},
  })
  return { engine, fetchCalls }
}

/** Read the status document the engine published. */
function readStatus(home) {
  return JSON.parse(readFileSync(join(home, 'plugin-data', 'opencode-live-models', 'status.json'), 'utf8'))
}

test('sync: first run writes only the live-only chat models and reports the diff', async () => {
  const harness = makeHarness()
  const { engine, fetchCalls } = makeSync(harness)
  const summary = await engine.runSync('test')

  assert.equal(summary.ok, true)
  assert.equal(summary.changed, true)
  assert.equal(summary.fetched, 3)
  assert.equal(summary.exposed, 2)
  assert.deepEqual(summary.added, ['new-a', 'new-b'])
  assert.deepEqual(summary.removed, [])
  assert.equal(fetchCalls.length, 1)
  assert.equal(fetchCalls[0].key, 'test-key')

  assert.equal(harness.writes.length, 1)
  const write = harness.writes[0]
  assert.equal(write.namespace, 'llm-pi-ai')
  assert.deepEqual(Object.keys(write.patch), ['providers'])
  assert.deepEqual(Object.keys(write.patch.providers), ['opencode-go-live'])
  const route = write.patch.providers['opencode-go-live']
  assert.deepEqual(route.models.map((model) => model.id), ['new-a', 'new-b'])
  assert.equal(route.displayName, 'OpenCode Go (live)')
  assert.equal(route.headers[OPENCODE_SESSION_HEADER], 'ses_dsh_opencode_live')

  // Unrelated providers survive the merge simulation.
  assert.ok(Object.hasOwn(harness.providers, 'opencode-go'))

  const status = readStatus(harness.home)
  assert.equal(status.ok, true)
  assert.equal(status.written, true)
  assert.equal(status.fetched, 3)
  assert.equal(status.exposed, 2)
  assert.deepEqual(status.added, ['new-a', 'new-b'])
  assert.deepEqual(status.removed, [])
  assert.equal(status.error, null)
  assert.match(status.lastSuccessAt, /^\d{4}-\d{2}-\d{2}T/u)
  rmSync(harness.home, { recursive: true, force: true })
})

test('sync: a second identical run is a no-op (idempotent, no patch churn)', async () => {
  const harness = makeHarness()
  const { engine } = makeSync(harness)
  await engine.runSync('first')
  const summary = await engine.runSync('second')
  assert.equal(summary.ok, true)
  assert.equal(summary.changed, false)
  assert.equal(harness.writes.length, 1)
  assert.ok(harness.logs.some((entry) => entry.level === 'info' && entry.message.includes('written=no') && entry.message.includes('route-already-current')))
  rmSync(harness.home, { recursive: true, force: true })
})

test('sync: falls back to exposing every live model when the catalog route cannot be read', async () => {
  const harness = makeHarness({ listModelsError: true })
  const { engine } = makeSync(harness)
  const summary = await engine.runSync('test')
  assert.equal(summary.ok, true)
  assert.equal(summary.exposed, 3)
  assert.deepEqual(summary.added, ['cat-model', 'new-a', 'new-b'])
  assert.ok(harness.logs.some((entry) => entry.level === 'warn' && entry.message.includes('could not read the served models')))
  rmSync(harness.home, { recursive: true, force: true })
})

test('sync: a listing failure writes nothing and publishes an error status', async () => {
  const harness = makeHarness({ route: buildRouteConfig(makeHarness().options, []) })
  const { engine } = makeSync(harness, { listingError: new Error('socket hang up') })
  const summary = await engine.runSync('test')
  assert.equal(summary.ok, false)
  assert.equal(summary.reason, 'listing-failed')
  assert.equal(harness.writes.length, 0)
  const status = readStatus(harness.home)
  assert.equal(status.ok, false)
  assert.equal(status.written, false)
  assert.match(status.error, /could not read the live gateway model list/u)
  rmSync(harness.home, { recursive: true, force: true })
})

test('sync: refuses an empty listing', async () => {
  const harness = makeHarness()
  const { engine } = makeSync(harness, { entries: [{ id: 'embed', type: 'embedding' }] })
  const summary = await engine.runSync('test')
  assert.equal(summary.ok, false)
  assert.equal(summary.reason, 'empty-listing')
  assert.equal(harness.writes.length, 0)
  assert.match(readStatus(harness.home).error, /returned no usable models/u)
  rmSync(harness.home, { recursive: true, force: true })
})

test('sync: a missing credential is a warning, not a write', async () => {
  const harness = makeHarness({ apiKey: '' })
  const { engine, fetchCalls } = makeSync(harness)
  const summary = await engine.runSync('test')
  assert.equal(summary.ok, false)
  assert.equal(summary.reason, 'missing-key')
  assert.equal(fetchCalls.length, 0)
  assert.equal(harness.writes.length, 0)
  const status = readStatus(harness.home)
  assert.equal(status.ok, false)
  assert.match(status.error, /credential OPENCODE_GO_API_KEY is not set/u)
  rmSync(harness.home, { recursive: true, force: true })
})

test('sync: no credentials service / no ml service degrade without throwing', async () => {
  const harness = makeHarness()
  harness.services.credentials = undefined
  const { engine } = makeSync(harness)
  const summary = await engine.runSync('test')
  assert.equal(summary.reason, 'no-credentials')
  assert.equal(harness.writes.length, 0)
  rmSync(harness.home, { recursive: true, force: true })
})

test('sync: dryRun computes but never writes', async () => {
  const harness = makeHarness({ config: { dryRun: true } })
  const { engine } = makeSync(harness)
  const summary = await engine.runSync('test')
  assert.equal(summary.ok, true)
  assert.equal(summary.reason, 'dry-run')
  assert.equal(harness.writes.length, 0)
  assert.equal(readStatus(harness.home).written, false)
  rmSync(harness.home, { recursive: true, force: true })
})

test('sync: nothing to do when every live model is already in the catalog route', async () => {
  const harness = makeHarness({ servedIds: ['cat-model', 'new-a', 'new-b'] })
  const { engine } = makeSync(harness)
  const summary = await engine.runSync('test')
  assert.equal(summary.ok, true)
  assert.equal(summary.reason, 'empty-diff')
  assert.equal(summary.exposed, 0)
  assert.equal(harness.writes.length, 0)
  rmSync(harness.home, { recursive: true, force: true })
})

test('sync: an invalid generated route (bad routeCompat key) is refused', async () => {
  const harness = makeHarness({ config: { routeCompat: { bogusSwitch: true } } })
  const { engine } = makeSync(harness)
  const summary = await engine.runSync('test')
  assert.equal(summary.ok, false)
  assert.equal(summary.reason, 'invalid-route')
  assert.equal(harness.writes.length, 0)
  assert.match(readStatus(harness.home).error, /local validation/u)
  rmSync(harness.home, { recursive: true, force: true })
})

test('sync: retries once on a settings conflict', async () => {
  const harness = makeHarness({ updateError: 'conflict-once' })
  const { engine } = makeSync(harness)
  const summary = await engine.runSync('test')
  assert.equal(summary.ok, true)
  assert.equal(summary.changed, true)
  assert.equal(harness.writes.length, 2)
  assert.ok(harness.logs.some((entry) => entry.level === 'warn' && entry.message.includes('retrying the write once')))
  rmSync(harness.home, { recursive: true, force: true })
})

test('sync: a failed write is contained and reported', async () => {
  const harness = makeHarness({ updateError: new Error('No configurable plugin entry "llm-pi-ai"') })
  const { engine } = makeSync(harness)
  const summary = await engine.runSync('test')
  assert.equal(summary.ok, false)
  assert.equal(summary.reason, 'write-failed')
  assert.equal(readStatus(harness.home).ok, false)
  rmSync(harness.home, { recursive: true, force: true })
})

test('sync: reports added and removed ids relative to the stored route', async () => {
  const previousRoute = {
    displayName: 'OpenCode Go (live)',
    apiKeyEnv: 'OPENCODE_GO_API_KEY',
    api: 'openai-completions',
    baseURL: 'https://opencode.ai/inference/go/openai/v1',
    headers: { [OPENCODE_SESSION_HEADER]: 'ses_dsh_opencode_live' },
    models: [{ id: 'old-model', name: 'Old', contextWindow: 1_000, maxTokens: 1_000, input: ['text'] }],
  }
  const harness = makeHarness({ route: previousRoute })
  const { engine } = makeSync(harness)
  const summary = await engine.runSync('test')
  assert.deepEqual(summary.added, ['new-a', 'new-b'])
  assert.deepEqual(summary.removed, ['old-model'])
  const status = readStatus(harness.home)
  assert.deepEqual(status.removed, ['old-model'])
  rmSync(harness.home, { recursive: true, force: true })
})

test('sync: overlapping runs are serialized', async () => {
  const harness = makeHarness()
  let release
  const gate = new Promise((resolveGate) => {
    release = resolveGate
  })
  const engine = createSynchronizer({
    ctx: harness.ctx,
    options: harness.options,
    sleep: async () => {},
    fetchListing: async () => {
      await gate
      return { entries: GATEWAY_ENTRIES, url: 'x', status: 200, fetchedAt: Date.now() }
    },
  })
  const first = engine.runSync('first')
  await WAIT(5)
  const second = await engine.runSync('second')
  assert.equal(second.reason, 'busy')
  release()
  assert.equal((await first).ok, true)
  assert.equal(harness.writes.length, 1)
  rmSync(harness.home, { recursive: true, force: true })
})

test('sync: dispose clears the startup timer (no leak across plugin reload)', async () => {
  const harness = makeHarness({ config: { initialDelayMs: 30 } })
  const { engine } = makeSync(harness)
  engine.start()
  engine.dispose()
  await WAIT(80)
  assert.equal(harness.writes.length, 0)
  assert.equal(engine.status().disposed, true)
  assert.equal(harness.disposers.length, 1)
  assert.doesNotThrow(() => harness.disposers[0]())
  rmSync(harness.home, { recursive: true, force: true })
})

test('sync: start runs the first sync from a timer, then schedules the interval', async () => {
  const harness = makeHarness({ config: { initialDelayMs: 5 } })
  const { engine } = makeSync(harness)
  engine.start()
  assert.ok(harness.logs.some((entry) => entry.level === 'info' && entry.message.includes('ready (refresh every 1 min')))
  await WAIT(60)
  assert.equal(harness.writes.length, 1)
  engine.dispose()
  rmSync(harness.home, { recursive: true, force: true })
})

test('sync: disabled config schedules nothing and reports it', async () => {
  const harness = makeHarness({ config: { enabled: false } })
  const { engine } = makeSync(harness)
  engine.start()
  const summary = await engine.runSync('manual')
  assert.equal(summary.reason, 'disabled')
  await WAIT(30)
  assert.equal(harness.writes.length, 0)
  const status = readStatus(harness.home)
  assert.equal(status.ok, false)
  assert.match(status.error, /disabled by config/u)
  engine.dispose()
  rmSync(harness.home, { recursive: true, force: true })
})

test('sync: lastSuccessAt survives a later failure', async () => {
  const harness = makeHarness()
  const { engine } = makeSync(harness)
  await engine.runSync('ok')
  const firstSuccess = readStatus(harness.home).lastSuccessAt
  assert.ok(firstSuccess)
  const degraded = createSynchronizer({
    ctx: harness.ctx,
    options: harness.options,
    sleep: async () => {},
    fetchListing: async () => {
      throw new Error('gateway down')
    },
  })
  await degraded.runSync('fail')
  const status = readStatus(harness.home)
  assert.equal(status.ok, false)
  assert.equal(status.lastSuccessAt, firstSuccess)
  rmSync(harness.home, { recursive: true, force: true })
})

test('sync: a touched trigger file forces a sync outside the periodic timer', async () => {
  const harness = makeHarness({ config: { watchTrigger: true, triggerDebounceMs: 0, initialDelayMs: 60_000 } })
  const { engine } = makeSync(harness)
  engine.start()
  const triggerFile = resolveTriggerFile(harness.ctx, harness.options)
  assert.equal(triggerFile, join(harness.home, 'plugin-data', 'opencode-live-models', 'refresh.request'))
  writeFileSync(triggerFile, 'refresh\n', 'utf8')
  for (let attempt = 0; attempt < 40 && harness.writes.length === 0; attempt++) await WAIT(25)
  assert.equal(harness.writes.length, 1, 'the trigger file should have forced exactly one sync')
  engine.dispose()
  rmSync(harness.home, { recursive: true, force: true })
})

test('discoverSettingsNamespace: configEditor row name wins, then directory, then document', () => {
  const editor = makeHarness()
  assert.equal(discoverSettingsNamespace(editor.ctx, editor.options), 'llm-pi-ai')

  const directoryOnly = makeHarness({ withConfigEditor: false })
  directoryOnly.services.llm = { listConfigurableProviders: () => [{ provider: 'opencode-go-live', settingsNs: 'custom-ns' }], listModels: async () => [] }
  directoryOnly.services.settings.describe = () => [{ ns: 'llm-pi-ai', value: { providers: {} } }]
  assert.equal(discoverSettingsNamespace(directoryOnly.ctx, directoryOnly.options), 'custom-ns')

  const documentOnly = makeHarness({ withConfigEditor: false })
  documentOnly.services.llm = undefined
  documentOnly.services.settings.describe = () => [{ ns: 'doc-ns', value: { providers: { 'opencode-go': {} } } }]
  assert.equal(discoverSettingsNamespace(documentOnly.ctx, documentOnly.options), 'doc-ns')

  const renamedRow = makeHarness({ configEditorEntries: [{ options: { id: 'renamed-llm', name: '@deepseek-ai/dsh-llm-pi-ai' } }] })
  assert.equal(discoverSettingsNamespace(renamedRow.ctx, renamedRow.options), 'renamed-llm')

  const nothing = makeHarness({ withConfigEditor: false })
  nothing.services.llm = undefined
  nothing.services.settings.describe = () => []
  assert.equal(discoverSettingsNamespace(nothing.ctx, nothing.options), undefined)

  const explicit = makeHarness({ config: { settingsNamespace: 'explicit-ns' } })
  assert.equal(discoverSettingsNamespace(explicit.ctx, explicit.options), 'explicit-ns')
})

test('resolveStatusFile/resolveTriggerFile: derive from the DSH home', () => {
  const harness = makeHarness()
  assert.equal(resolveStatusFile(harness.ctx), join(harness.home, 'plugin-data', 'opencode-live-models', 'status.json'))
  assert.equal(resolveTriggerFile(harness.ctx, { ...harness.options, watchTrigger: true }), join(harness.home, 'plugin-data', 'opencode-live-models', 'refresh.request'))
  const relative = resolveTriggerFile(harness.ctx, { ...harness.options, watchTrigger: true, triggerFile: 'custom/refresh.request' })
  assert.equal(relative, join(harness.home, 'custom', 'refresh.request'))
  const disabled = resolveTriggerFile(harness.ctx, { ...harness.options, watchTrigger: false })
  assert.equal(disabled, '')
})

test('header hook: supports the documented (request, headers, next) shape', () => {
  const hook = createHeaderHook(resolveOptions({}))
  const headers = new Headers()
  const request = Object.freeze({ provider: 'opencode-go-live', model: 'm', baseURL: 'https://x', sessionId: 'ses_live_123' })
  const next = () => headers
  const returned = hook.call(undefined, request, headers, next)
  assert.equal(returned, headers)
  assert.equal(headers.get(OPENCODE_SESSION_HEADER), 'ses_live_123')
})

test('header hook: supports the dispatcher shape with the request as `this`', () => {
  const hook = createHeaderHook(resolveOptions({}))
  const headers = new Headers()
  const request = Object.freeze({ provider: 'opencode-go-live', sessionId: 'ses_bound' })
  const returned = hook.call(request, headers, () => headers)
  assert.equal(returned, headers)
  assert.equal(headers.get(OPENCODE_SESSION_HEADER), 'ses_bound')
})

test('header hook: leaves other routes alone and never breaks on bad input', () => {
  const hook = createHeaderHook(resolveOptions({}))
  const headers = new Headers()
  const request = Object.freeze({ provider: 'deepseek', sessionId: 'ses_other' })
  assert.equal(hook.call(undefined, request, headers, () => headers), headers)
  assert.equal(headers.get(OPENCODE_SESSION_HEADER), null)

  const noNext = new Headers()
  assert.equal(hook.call(undefined, noNext), noNext)
  assert.doesNotThrow(() => hook.call(undefined, 'garbage'))
})
