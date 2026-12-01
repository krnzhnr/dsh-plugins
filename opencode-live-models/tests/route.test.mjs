import test from 'node:test'
import assert from 'node:assert/strict'

import { resolveOptions } from '../lib/options.js'
import {
  MODEL_ENTRY_FIELDS,
  buildRouteConfig,
  buildStaticHeaders,
  diffModelIds,
  expectedManagedRoute,
  managedRouteView,
  mergeRouteLayers,
  routeNeedsWrite,
  stableStringify,
  validateModelProfile,
  validateReasoningEfforts,
  validateRouteConfig,
} from '../lib/route.js'

const MODELS = [
  {
    id: 'hy4-flash-free',
    name: 'Hy4 flash Free',
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    input: ['text', 'image'],
    reasoningEfforts: { off: null, high: 'high' },
  },
  { id: 'beam-free', name: 'Beam Free', contextWindow: 1_048_576, maxTokens: 131_072, input: ['text'], reasoningEfforts: { low: 'low', max: 'max' } },
]

const OPTIONS = resolveOptions({})

test('stableStringify: key order does not matter', () => {
  assert.equal(stableStringify({ b: 1, a: [{ d: 2, c: 3 }] }), stableStringify({ a: [{ c: 3, d: 2 }], b: 1 }))
  assert.notEqual(stableStringify({ a: 1 }), stableStringify({ a: 2 }))
})

test('buildStaticHeaders: session header, extras, and disable switch', () => {
  assert.deepEqual(buildStaticHeaders(OPTIONS), { 'x-opencode-session': 'ses_dsh_opencode_live' })
  const withExtras = resolveOptions({ sessionId: '', extraHeaders: { 'x-extra': '1' } })
  assert.deepEqual(buildStaticHeaders(withExtras), { 'x-extra': '1' })
  const both = resolveOptions({ sessionId: 'ses_override', extraHeaders: { 'x-opencode-session': 'stale', 'x-extra': '1' } })
  assert.deepEqual(buildStaticHeaders(both), { 'x-opencode-session': 'ses_override', 'x-extra': '1' })
})

test('buildRouteConfig: complete stable field set', () => {
  const route = buildRouteConfig(OPTIONS, MODELS)
  assert.deepEqual(Object.keys(route), ['displayName', 'apiKeyEnv', 'api', 'baseURL', 'headers', 'models'])
  assert.equal(route.displayName, 'OpenCode Go (live)')
  assert.equal(route.api, 'openai-completions')
  assert.equal(route.baseURL, 'https://opencode.ai/inference/go/openai/v1')
  assert.equal(route.apiKeyEnv, 'OPENCODE_GO_API_KEY')
  assert.equal(route.models.length, 2)
  assert.deepEqual(Object.keys(route.models[0]), ['id', 'name', 'contextWindow', 'maxTokens', 'input', 'reasoningEfforts'])
  assert.deepEqual(route.models[1], {
    id: 'beam-free',
    name: 'Beam Free',
    contextWindow: 1_048_576,
    maxTokens: 131_072,
    input: ['text'],
    reasoningEfforts: { low: 'low', max: 'max' },
  })
})

test('buildRouteConfig: omits empty headers and empty compat, keeps non-empty compat', () => {
  const noHeaders = buildRouteConfig(resolveOptions({ sessionId: '', watchTrigger: false }), MODELS)
  assert.equal('headers' in noHeaders, false)
  assert.equal('compat' in noHeaders, false)
  const withCompat = buildRouteConfig(resolveOptions({ routeCompat: { maxTokensField: 'max_tokens' } }), MODELS)
  assert.deepEqual(withCompat.compat, { maxTokensField: 'max_tokens' })
})

test('mergeRouteLayers: objects merge, arrays replace', () => {
  const merged = mergeRouteLayers(
    { providers: { a: { models: [1, 2], headers: { x: '1', y: '2' } } }, other: true },
    { providers: { a: { models: [3], headers: { y: '9' } } } },
  )
  assert.deepEqual(merged.providers.a.models, [3])
  assert.deepEqual(merged.providers.a.headers, { x: '1', y: '9' })
  assert.equal(merged.other, true)
})

test('managedRouteView/expectedManagedRoute: ignores unmanaged materialized defaults', () => {
  const stored = {
    ...buildRouteConfig(OPTIONS, MODELS),
    timeoutMs: 120_000,
    defaultContextWindow: 1_000_000,
    streamIdleTimeoutMs: 300_000,
    retryPolicy: { maxRetries: 0 },
  }
  const view = managedRouteView(stored)
  assert.deepEqual(Object.keys(view).sort(), ['api', 'apiKeyEnv', 'baseURL', 'displayName', 'headers', 'models'])
  const expected = expectedManagedRoute(stored, buildRouteConfig(OPTIONS, MODELS))
  assert.deepEqual(expected, view)
  assert.equal(routeNeedsWrite(stored, buildRouteConfig(OPTIONS, MODELS)), false)
})

test('routeNeedsWrite: true when absent or any managed field differs', () => {
  const patch = buildRouteConfig(OPTIONS, MODELS)
  assert.equal(routeNeedsWrite(undefined, patch), true)
  assert.equal(routeNeedsWrite(null, patch), true)
  assert.equal(routeNeedsWrite({}, patch), true)
  assert.equal(routeNeedsWrite(buildRouteConfig(OPTIONS, MODELS), patch), false)
  assert.equal(routeNeedsWrite(buildRouteConfig(OPTIONS, [MODELS[1]]), patch), true)
  assert.equal(routeNeedsWrite(buildRouteConfig(resolveOptions({ displayName: 'Other' }), MODELS), patch), true)
  // headers present in the route but missing from the patch survive the merge and still compare equal
  const extraHeader = { ...buildRouteConfig(OPTIONS, MODELS), headers: { 'x-opencode-session': 'ses_dsh_opencode_live', 'x-user': 'yes' } }
  assert.equal(routeNeedsWrite(extraHeader, patch), false)
  // a changed static header is a write
  const staleSession = { ...buildRouteConfig(OPTIONS, MODELS), headers: { 'x-opencode-session': 'old' } }
  assert.equal(routeNeedsWrite(staleSession, patch), true)
})

test('diffModelIds: sorted added/removed ids', () => {
  assert.deepEqual(diffModelIds(['b', 'a'], [{ id: 'c' }, { id: 'b' }]), { added: ['c'], removed: ['a'] })
  assert.deepEqual(diffModelIds(undefined, [{ id: 'x' }]), { added: ['x'], removed: [] })
  assert.deepEqual(diffModelIds(['x', 'y'], []), { added: [], removed: ['x', 'y'] })
})

test('validateModelProfile: accepts mapped profiles', () => {
  for (const [index, model] of MODELS.entries()) assert.deepEqual(validateModelProfile(model, index), [])
  assert.deepEqual(MODEL_ENTRY_FIELDS, ['id', 'name', 'contextWindow', 'maxTokens', 'input', 'reasoningEfforts', 'compat'])
})

test('validateModelProfile: rejects what dsh-llm-pi-ai rejects', () => {
  const cases = [
    [{ id: '', name: 'x', contextWindow: 1, maxTokens: 1, input: ['text'] }, /id must be a non-empty string/],
    [{ id: 'a', name: '', contextWindow: 1, maxTokens: 1, input: ['text'] }, /name/],
    [{ id: 'a', name: 'x', contextWindow: 0, maxTokens: 1, input: ['text'] }, /contextWindow/],
    [{ id: 'a', name: 'x', contextWindow: 1, maxTokens: -1, input: ['text'] }, /maxTokens/],
    [{ id: 'a', name: 'x', contextWindow: 1, maxTokens: 1, input: [] }, /input must be a non-empty array/],
    [{ id: 'a', name: 'x', contextWindow: 1, maxTokens: 1, input: ['text', 'video'] }, /only text\/image are modalities/],
    [{ id: 'a', name: 'x', contextWindow: 1, maxTokens: 1, input: ['text'], provider: 'p' }, /does not accept on a model entry/],
  ]
  for (const [model, pattern] of cases) {
    const errors = validateModelProfile(model, 0)
    assert.ok(errors.length > 0, `expected errors for ${JSON.stringify(model)}`)
    assert.match(errors.join('\n'), pattern)
  }
})

test('validateReasoningEfforts: mirrors resolveModelReasoning rules', () => {
  assert.deepEqual(validateReasoningEfforts({ off: null, low: 'low' }, 'x'), [])
  assert.deepEqual(validateReasoningEfforts({ max: 'max' }, 'x'), [])
  assert.match(validateReasoningEfforts({}, 'x').join(), /empty/)
  assert.match(validateReasoningEfforts({ off: null }, 'x').join(), /offers no level beyond/)
  assert.match(validateReasoningEfforts({ high: null }, 'x').join(), /may not be null/)
  assert.match(validateReasoningEfforts({ high: '' }, 'x').join(), /non-empty wire value/)
  assert.match(validateReasoningEfforts({ ultra: 'ultra' }, 'x').join(), /not a thinking level/)
})

test('validateRouteConfig: accepts a generated route', () => {
  const result = validateRouteConfig(buildRouteConfig(OPTIONS, MODELS))
  assert.deepEqual(result, { ok: true, errors: [] })
})

test('validateRouteConfig: rejects broken routes', () => {
  const good = buildRouteConfig(OPTIONS, MODELS)
  const cases = [
    [{ ...good, displayName: '' }, /displayName/],
    [{ ...good, apiKeyEnv: 'bad ref' }, /apiKeyEnv/],
    [{ ...good, api: 'carrier-pigeon' }, /api must be one of/],
    [{ ...good, baseURL: 'not a url' }, /absolute URL/],
    [{ ...good, baseURL: 'ftp://example.test' }, /http\(s\)/],
    [{ ...good, headers: { 'bad header': 'x' } }, /not valid for Fetch/],
    [{ ...good, compat: { bogusSwitch: true } }, /no wire protocol offers/],
    [{ ...good, compat: { supportsStore: null } }, /needs a value/],
    [{ ...good, models: [] }, /non-empty list/],
    [{ ...good, models: [good.models[0], good.models[0]] }, /more than once/],
    [{ ...good, models: [{ ...good.models[0], contextWindow: 0 }] }, /contextWindow/],
  ]
  for (const [route, pattern] of cases) {
    const result = validateRouteConfig(route)
    assert.equal(result.ok, false, `expected rejection for ${JSON.stringify(route)}`)
    assert.match(result.errors.join('\n'), pattern)
  }
})
