import test from 'node:test'
import assert from 'node:assert/strict'

import {
  isExposedModel,
  mapGatewayModels,
  mapInputModalities,
  mapReasoningEfforts,
  toModelProfile,
} from '../lib/models.js'

const CHAT_ENTRY = {
  id: 'hy4-flash-free',
  name: 'Hy4 flash Free',
  type: 'chat',
  modalities: { input: ['text', 'image/jpeg', 'image/png', 'image/webp', 'image/gif'] },
  capabilities: { reasoning: { supported: true, effort: ['none', 'high'] } },
  limit: { context: 1_048_576, output: 65_536 },
}

test('mapInputModalities: text-only, image, and missing declarations', () => {
  assert.deepEqual(mapInputModalities({ modalities: { input: ['text'] } }), ['text'])
  assert.deepEqual(mapInputModalities({ modalities: { input: ['text', 'image/jpeg'] } }), ['text', 'image'])
  assert.deepEqual(mapInputModalities({ modalities: { input: ['image'] } }), ['text', 'image'])
  assert.deepEqual(mapInputModalities({ modalities: { input: ['text', 'video/mp4', 'application/pdf'] } }), ['text'])
  assert.deepEqual(mapInputModalities({}), ['text'])
  assert.deepEqual(mapInputModalities({ modalities: { input: 'text' } }), ['text'])
  assert.deepEqual(mapInputModalities(null), ['text'])
})

test('mapReasoningEfforts: maps known spellings, skips unknown ones', () => {
  assert.deepEqual(mapReasoningEfforts(CHAT_ENTRY), { off: null, high: 'high' })
  assert.deepEqual(mapReasoningEfforts({ capabilities: { reasoning: { supported: true, effort: ['low', 'medium', 'high', 'xhigh', 'max'] } } }), {
    low: 'low',
    medium: 'medium',
    high: 'high',
    xhigh: 'xhigh',
    max: 'max',
  })
  assert.deepEqual(mapReasoningEfforts({ capabilities: { reasoning: { supported: true, effort: ['minimal', 'LOW', 'bogus'] } } }), {
    minimal: 'minimal',
    low: 'low',
  })
})

test('mapReasoningEfforts: omits unofferable capabilities', () => {
  assert.equal(mapReasoningEfforts({}), undefined)
  assert.equal(mapReasoningEfforts({ capabilities: { reasoning: { supported: false, effort: ['low'] } } }), undefined)
  assert.equal(mapReasoningEfforts({ capabilities: { reasoning: { supported: true } } }), undefined)
  assert.equal(mapReasoningEfforts({ capabilities: { reasoning: { supported: true, effort: [] } } }), undefined)
  assert.equal(mapReasoningEfforts({ capabilities: { reasoning: { supported: true, effort: ['none'] } } }), undefined)
  assert.equal(mapReasoningEfforts({ capabilities: { reasoning: { supported: true, effort: ['nope'] } } }), undefined)
  assert.equal(mapReasoningEfforts({ capabilities: { reasoning: { supported: true, effort: 'low' } } }), undefined)
})

test('toModelProfile: maps the live gateway entry shape', () => {
  assert.deepEqual(toModelProfile(CHAT_ENTRY), {
    id: 'hy4-flash-free',
    name: 'Hy4 flash Free',
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    input: ['text', 'image'],
    reasoningEfforts: { off: null, high: 'high' },
  })
})

test('toModelProfile: applies documented fallbacks and clamps capacities', () => {
  const profile = toModelProfile({ id: 'm1' })
  assert.equal(profile.name, 'm1')
  assert.equal(profile.contextWindow, 1_000_000)
  assert.equal(profile.maxTokens, 128_000)

  for (const badOutput of [0, -1, 1.5, Number.NaN, '65536', null]) {
    assert.equal(toModelProfile({ id: 'm1', limit: { output: badOutput } }).maxTokens, 128_000)
  }
  for (const badContext of [0, -3, 2.25, Number.POSITIVE_INFINITY, '1000']) {
    assert.equal(toModelProfile({ id: 'm1', limit: { context: badContext } }).contextWindow, 1_000_000)
  }
  const clamped = toModelProfile({ id: 'm1', name: '   ', limit: { context: 1000, output: 2000 } })
  assert.equal(clamped.name, 'm1')
  assert.equal(clamped.contextWindow, 1000)
  assert.equal(clamped.maxTokens, 2000)
})

test('isExposedModel: chat only by default, unknown type treated as chat', () => {
  assert.equal(isExposedModel({ id: 'a', type: 'chat' }, ['chat']), true)
  assert.equal(isExposedModel({ id: 'a' }, ['chat']), true)
  assert.equal(isExposedModel({ id: 'a', type: '' }, ['chat']), true)
  assert.equal(isExposedModel({ id: 'a', type: 'embedding' }, ['chat']), false)
  assert.equal(isExposedModel({ id: 'a', type: 'embedding' }, []), true)
  assert.equal(isExposedModel({ id: '' }, ['chat']), false)
  assert.equal(isExposedModel(null, ['chat']), false)
})

test('mapGatewayModels: filters, dedupes, sorts and counts', () => {
  const { models, stats } = mapGatewayModels(
    [
      { id: 'z', type: 'chat' },
      { id: 'a', type: 'chat', name: 'A' },
      { id: 'a', type: 'chat', name: 'A duplicate' },
      { id: 'embed', type: 'embedding' },
      { type: 'chat' },
      null,
      'nope',
      { id: 'm', type: 'image' },
    ],
    ['chat'],
  )
  assert.deepEqual(models.map((model) => model.id), ['a', 'z'])
  assert.deepEqual(stats, { received: 8, nonChat: 2, invalid: 3, duplicates: 1 })
})

test('mapGatewayModels: empty types means everything', () => {
  const { models } = mapGatewayModels([{ id: 'x', type: 'embedding' }, { id: 'y', type: 'chat' }], [])
  assert.deepEqual(models.map((model) => model.id), ['x', 'y'])
})

test('mapGatewayModels: tolerates a non-array listing', () => {
  assert.deepEqual(mapGatewayModels(undefined).models, [])
  assert.deepEqual(mapGatewayModels({ data: [] }).stats, { received: 0, nonChat: 0, invalid: 0, duplicates: 0 })
})
