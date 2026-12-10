import assert from 'node:assert/strict'
import test from 'node:test'

import { isChatEntry, isFreeEntry, readListingEntries, reasoningEffortsOf, selectModels, toModelProfile } from '../lib/listing.js'
import { buildRouteConfig, diffModelIds, routeNeedsWrite, validateRouteConfig } from '../lib/route.js'
import { resolveOptions } from '../lib/options.js'

/** A free chat entry shaped like OpenRouter's reply. */
function freeChat(overrides = {}) {
  return {
    id: 'meta/muse-ember-1.1:free',
    name: 'Meta: Muse Ember 1.1 (free)',
    context_length: 1048576,
    architecture: { input_modalities: ['text', 'image', 'video'], output_modalities: ['text'] },
    top_provider: { max_completion_tokens: 524288 },
    pricing: { prompt: '0', completion: '0', request: '0' },
    ...overrides,
  }
}

test('a zero-priced chat entry is free and selected', () => {
  assert.equal(isFreeEntry(freeChat()), true)
  assert.equal(isChatEntry(freeChat()), true)
  const { models, stats } = selectModels([freeChat()])
  assert.equal(models.length, 1)
  assert.equal(stats.free, 1)
  assert.equal(models[0].id, 'meta/muse-ember-1.1:free')
  assert.deepEqual(models[0].input, ['text', 'image'])
  assert.equal(models[0].contextWindow, 1048576)
  assert.equal(models[0].maxTokens, 524288)
})

test('a paid entry is hidden', () => {
  const paid = freeChat({ id: 'meta/muse-ember', pricing: { prompt: '0.0000001', completion: '0.0000005' } })
  assert.equal(isFreeEntry(paid), false)
  const { models, stats } = selectModels([paid])
  assert.equal(models.length, 0)
  assert.equal(stats.paid, 1)
})

test('an entry with no price block is not assumed free', () => {
  assert.equal(isFreeEntry({ id: 'x/y', pricing: undefined }), false)
  assert.equal(isFreeEntry({ id: 'x/y', pricing: { prompt: null, completion: '0' } }), false)
})

test('a per-request surcharge disqualifies an otherwise zero-token entry', () => {
  assert.equal(isFreeEntry(freeChat({ pricing: { prompt: '0', completion: '0', request: '0.001' } })), false)
})

test('a free music model is not offered to the chat picker', () => {
  const lyria = freeChat({
    id: 'google/lyria-3-pro-preview',
    architecture: { input_modalities: ['text'], output_modalities: ['text', 'audio'] },
  })
  assert.equal(isFreeEntry(lyria), true)
  assert.equal(isChatEntry(lyria), false)
  const { models, stats } = selectModels([lyria])
  assert.equal(models.length, 0)
  assert.equal(stats.nonChat, 1)
})

test('an entry without output modalities is kept', () => {
  const entry = freeChat({ architecture: { input_modalities: ['text'] } })
  assert.equal(isChatEntry(entry), true)
  assert.deepEqual(toModelProfile(entry).input, ['text'])
})

test('capacities are omitted when the catalogue does not report them', () => {
  const profile = toModelProfile({
    id: 'openrouter/free',
    name: 'Free Models Router',
    architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
    pricing: { prompt: '0', completion: '0' },
  })
  assert.equal(profile.contextWindow, undefined)
  assert.equal(profile.maxTokens, undefined)
})

test('maxTokensCap clamps the reported capability', () => {
  const profile = toModelProfile(freeChat(), { maxTokensCap: 65536 })
  assert.equal(profile.maxTokens, 65536)
})

test('a mandatory-reasoning model offers its efforts but no off', () => {
  const entry = freeChat({
    reasoning: { supported_efforts: ['max', 'xhigh', 'high', 'medium', 'low', 'minimal'], mandatory: true, default_effort: 'max' },
  })
  assert.deepEqual(reasoningEffortsOf(entry), {
    minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max',
  })
})

test('a model that accepts none also offers off', () => {
  const entry = freeChat({ reasoning: { supported_efforts: ['high', 'medium', 'none'], mandatory: false } })
  assert.deepEqual(reasoningEffortsOf(entry), { off: 'none', medium: 'medium', high: 'high' })
})

test('a model with no adjustable efforts declares none', () => {
  assert.equal(reasoningEffortsOf(freeChat({ reasoning: { supported_efforts: [], mandatory: true } })), undefined)
  assert.equal(reasoningEffortsOf(freeChat({ reasoning: undefined })), undefined)
  assert.equal(reasoningEffortsOf(freeChat({ reasoning: { supported_efforts: ['none'] } })), undefined)
})

test('declareReasoning: false suppresses every level', () => {
  const entry = freeChat({ reasoning: { supported_efforts: ['high', 'low'], mandatory: false } })
  assert.deepEqual(selectModels([entry], { declareReasoning: false }).models[0].reasoningEfforts, undefined)
  assert.deepEqual(selectModels([entry]).models[0].reasoningEfforts, { low: 'low', high: 'high' })
})

test('maxModels truncates the selection', () => {
  const entries = [
    freeChat({ id: 'a/one:free' }),
    freeChat({ id: 'b/two:free' }),
    freeChat({ id: 'c/three:free' }),
  ]
  const { models, stats } = selectModels(entries, { maxModels: 2 })
  assert.equal(models.length, 2)
  assert.equal(stats.capped, true)
})

test('selection is sorted by id so an unchanged catalogue is stable', () => {
  const entries = [freeChat({ id: 'z/last:free' }), freeChat({ id: 'a/first:free' })]
  const { models } = selectModels(entries)
  assert.deepEqual(models.map((model) => model.id), ['a/first:free', 'z/last:free'])
})

test('readListingEntries accepts data, models arrays, and models maps', () => {
  assert.equal(readListingEntries({ data: [{ id: 'a' }] }).length, 1)
  assert.equal(readListingEntries({ models: [{ id: 'a' }] }).length, 1)
  const mapped = readListingEntries({ models: { 'a/b': { name: 'A B' } } })
  assert.deepEqual(mapped, [{ id: 'a/b', name: 'A B' }])
  assert.throws(() => readListingEntries({ error: 'nope' }))
})

test('route config preserves the fields the plugin does not own', () => {
  const options = resolveOptions({})
  const config = buildRouteConfig(options, [{ id: 'a/b:free', name: 'A', input: ['text'] }], {
    apiKeyEnv: 'OPENROUTER_API_KEY',
    headers: { 'x-test': '1' },
    retryPolicy: { maxRetries: 2 },
    models: [{ id: 'stale' }],
    modelOverrides: { stale: { name: 'x' } },
  })
  assert.equal(config.apiKeyEnv, 'OPENROUTER_API_KEY')
  assert.equal(config.api, 'openai-completions')
  assert.equal(config.baseURL, 'https://openrouter.ai/api/v1')
  assert.deepEqual(config.headers, { 'x-test': '1' })
  assert.deepEqual(config.retryPolicy, { maxRetries: 2 })
  assert.equal(config.modelOverrides, undefined)
  assert.deepEqual(config.models.map((model) => model.id), ['a/b:free'])
  assert.equal(config.displayName, 'OpenRouter (free)')
})

test('an empty displayName keeps whatever the route already had', () => {
  const options = resolveOptions({ displayName: '' })
  const config = buildRouteConfig(options, [{ id: 'a/b:free', input: ['text'] }], {
    displayName: 'Legacy name',
    apiKeyEnv: 'OPENROUTER_API_KEY',
  })
  assert.equal(config.displayName, 'Legacy name')
})

test('routeNeedsWrite ignores key order and detects a real change', () => {
  const left = { api: 'x', models: [{ id: 'a', name: 'A' }] }
  const right = { models: [{ name: 'A', id: 'a' }], api: 'x' }
  assert.equal(routeNeedsWrite(left, right), false)
  assert.equal(routeNeedsWrite(left, { ...right, api: 'y' }), true)
  assert.equal(routeNeedsWrite(undefined, right), true)
})

test('routeNeedsWrite ignores defaults the settings layer materialized', () => {
  const options = resolveOptions({})
  const models = [{ id: 'a/b:free', name: 'A', input: ['text'] }]
  const generated = buildRouteConfig(options, models, { apiKeyEnv: 'OPENROUTER_API_KEY' })
  // What the settings service stores back: the same owned values plus schema defaults.
  const stored = {
    ...generated,
    compat: { chatTemplateKwargs: {}, chatTemplateArgs: {} },
    headers: {},
    thinkingBudgets: {},
    streamIdleTimeoutMs: 300000,
    maxRequestImages: 50,
    defaultInput: ['text'],
  }
  assert.equal(routeNeedsWrite(stored, generated), false)
  assert.equal(routeNeedsWrite({ ...stored, displayName: 'Other' }, generated), true)
  assert.equal(routeNeedsWrite({ ...stored, models: [] }, generated), true)
})

test('routeNeedsWrite ignores per-model defaults the settings layer materialized', () => {
  const options = resolveOptions({})
  const models = [{ id: 'a/b:free', name: 'A', input: ['text'], contextWindow: 1000, maxTokens: 100 }]
  const generated = buildRouteConfig(options, models, { apiKeyEnv: 'OPENROUTER_API_KEY' })
  const stored = { ...generated, models: models.map((model) => ({ ...model, compat: { chatTemplateKwargs: {} } })) }
  assert.equal(routeNeedsWrite(stored, generated), false)
  assert.equal(routeNeedsWrite({ ...stored, models: [{ ...stored.models[0], name: 'B' }] }, generated), true)
  assert.equal(routeNeedsWrite({ ...stored, models: [{ ...stored.models[0], maxTokens: 1 }] }, generated), true)
  assert.equal(routeNeedsWrite({ ...stored, models: [{ ...stored.models[0], id: 'x/y:free' }] }, generated), true)
})

test('routeNeedsWrite still rewrites a route carrying modelOverrides', () => {
  const options = resolveOptions({})
  const models = [{ id: 'a/b:free', name: 'A', input: ['text'] }]
  const generated = buildRouteConfig(options, models, { apiKeyEnv: 'OPENROUTER_API_KEY' })
  assert.equal(routeNeedsWrite({ ...generated, modelOverrides: { stale: { name: 'x' } } }, generated), true)
  assert.equal(routeNeedsWrite({ ...generated, modelOverrides: {} }, generated), false)
})

test('validateRouteConfig refuses the shapes the adapter rejects', () => {
  const options = resolveOptions({})
  const good = buildRouteConfig(options, [{ id: 'a/b:free', name: 'A', input: ['text'] }], undefined)
  assert.equal(validateRouteConfig(good).ok, true)

  assert.equal(validateRouteConfig({ ...good, models: [] }).ok, false)
  assert.equal(validateRouteConfig({ ...good, api: '' }).ok, false)
  assert.equal(validateRouteConfig({ ...good, models: [{ name: 'no id' }] }).ok, false)
  assert.equal(validateRouteConfig({ ...good, models: [{ id: 'a' }, { id: 'a' }] }).ok, false)
  assert.equal(validateRouteConfig({ ...good, models: [{ id: 'a', maxTokens: 0 }] }).ok, false)
})

test('diffModelIds reports both directions', () => {
  const diff = diffModelIds(['old', 'keep'], [{ id: 'keep' }, { id: 'new' }])
  assert.deepEqual(diff.added, ['new'])
  assert.deepEqual(diff.removed, ['old'])
  assert.deepEqual(diffModelIds(undefined, [{ id: 'a' }]), { added: ['a'], removed: [] })
})

test('options fall back instead of throwing', () => {
  assert.equal(resolveOptions(undefined).providerRoute, 'openrouter')
  assert.equal(resolveOptions({ providerRoute: 'bad/route' }).providerRoute, 'openrouter')
  assert.equal(resolveOptions({ apiKeyEnv: '1NOPE' }).apiKeyEnv, 'OPENROUTER_API_KEY')
  assert.equal(resolveOptions({ refreshMinutes: 0 }).refreshMinutes, 1)
  assert.equal(resolveOptions({ freeOnly: 'yes' }).freeOnly, true)
  assert.equal(resolveOptions({ freeOnly: false }).freeOnly, false)
  assert.equal(resolveOptions({ baseURL: 'https://example.test/v1/' }).baseURL, 'https://example.test/v1')
})
