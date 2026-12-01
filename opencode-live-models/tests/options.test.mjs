import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_OPTIONS,
  listingURL,
  resolveOptions,
} from '../lib/options.js'

test('resolveOptions: empty config yields documented defaults', () => {
  const options = resolveOptions(undefined)
  assert.equal(options.enabled, true)
  assert.equal(options.providerRoute, 'opencode-go-live')
  assert.equal(options.displayName, 'OpenCode Go (live)')
  assert.equal(options.baseURL, 'https://opencode.ai/inference/go/openai/v1')
  assert.equal(options.api, 'openai-completions')
  assert.equal(options.apiKeyEnv, 'OPENCODE_GO_API_KEY')
  assert.equal(options.sourceRoute, 'opencode-go')
  assert.equal(options.refreshMinutes, 360)
  assert.equal(options.initialDelayMs, 5_000)
  assert.equal(options.failureRetryMinutes, 15)
  assert.equal(options.requestTimeoutMs, 15_000)
  assert.equal(options.retryDelayMs, 800)
  assert.equal(options.sessionId, 'ses_dsh_opencode_live')
  assert.deepEqual(options.modelTypes, ['chat'])
  assert.deepEqual(options.extraHeaders, {})
  assert.deepEqual(options.routeCompat, {})
  assert.equal(options.dryRun, false)
  assert.equal(options.watchTrigger, true)
  assert.equal(options.triggerFile, '')
  assert.equal(options.triggerDebounceMs, 500)
  assert.deepEqual(DEFAULT_OPTIONS.modelTypes, ['chat'])
})

test('resolveOptions: invalid values fall back instead of throwing', () => {
  const options = resolveOptions('not-an-object')
  assert.equal(options.providerRoute, 'opencode-go-live')
  const weird = resolveOptions({
    providerRoute: 'bad key with spaces!',
    apiKeyEnv: 'not a ref',
    api: 'carrier-pigeon',
    baseURL: 42,
    refreshMinutes: 'soon',
  })
  assert.equal(weird.providerRoute, 'opencode-go-live')
  assert.equal(weird.apiKeyEnv, 'OPENCODE_GO_API_KEY')
  assert.equal(weird.api, 'openai-completions')
  assert.equal(weird.baseURL, 'https://opencode.ai/inference/go/openai/v1')
  assert.equal(weird.refreshMinutes, 360)
})

test('resolveOptions: clamps numeric knobs', () => {
  assert.equal(resolveOptions({ refreshMinutes: 0 }).refreshMinutes, 1)
  assert.equal(resolveOptions({ refreshMinutes: -5 }).refreshMinutes, 1)
  assert.equal(resolveOptions({ refreshMinutes: 99_999 }).refreshMinutes, 10_080)
  assert.equal(resolveOptions({ requestTimeoutMs: 10 }).requestTimeoutMs, 1_000)
  assert.equal(resolveOptions({ requestTimeoutMs: 10_000_000 }).requestTimeoutMs, 120_000)
  assert.equal(resolveOptions({ initialDelayMs: -1 }).initialDelayMs, 0)
  assert.equal(resolveOptions({ initialDelayMs: 9_000_000 }).initialDelayMs, 300_000)
  assert.equal(resolveOptions({ triggerDebounceMs: -1 }).triggerDebounceMs, 0)
  // failure retry never outlives the refresh interval
  assert.equal(resolveOptions({ refreshMinutes: 5, failureRetryMinutes: 60 }).failureRetryMinutes, 5)
})

test('resolveOptions: normalizes lists and dicts', () => {
  const options = resolveOptions({
    modelTypes: ['CHAT', 'chat', ' embedding ', 7, ''],
    extraHeaders: { 'x-a': '1', 'x-b': 2, ' ': 'x' },
    routeCompat: { supportsStore: false, maxTokensField: 'max_tokens', ignore: { nested: true } },
    sessionId: '  ses_test  ',
    baseURL: 'https://example.test/v1/',
    modelsURL: 'https://example.test/v1/models/',
    sourceRoute: '  ',
    displayName: '  Live  ',
    dryRun: true,
    enabled: false,
    watchTrigger: false,
    settingsNamespace: '  custom-ns  ',
    triggerFile: '  plugin-data/x.request  ',
  })
  assert.deepEqual(options.modelTypes, ['chat', 'embedding'])
  assert.deepEqual(options.extraHeaders, { 'x-a': '1' })
  assert.deepEqual(options.routeCompat, { supportsStore: false, maxTokensField: 'max_tokens' })
  assert.equal(options.sessionId, 'ses_test')
  assert.equal(options.baseURL, 'https://example.test/v1')
  assert.equal(options.modelsURL, 'https://example.test/v1/models')
  assert.equal(options.sourceRoute, '')
  assert.equal(options.displayName, 'Live')
  assert.equal(options.dryRun, true)
  assert.equal(options.enabled, false)
  assert.equal(options.watchTrigger, false)
  assert.equal(options.settingsNamespace, 'custom-ns')
  assert.equal(options.triggerFile, 'plugin-data/x.request')
})

test('listingURL: derives from baseURL or honors the override', () => {
  const options = resolveOptions({})
  assert.equal(listingURL(options), 'https://opencode.ai/inference/go/openai/v1/models')
  assert.equal(
    listingURL(resolveOptions({ baseURL: 'https://example.test/gw/', modelsURL: 'https://example.test/list' })),
    'https://example.test/list',
  )
})
