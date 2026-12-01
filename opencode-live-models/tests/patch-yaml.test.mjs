import test from 'node:test'
import assert from 'node:assert/strict'

import { PatchEditError, dumpYamlLines, rewriteRouteBlock } from '../lib/patch-yaml.js'
import { resolveOptions } from '../lib/options.js'
import { buildRouteConfig } from '../lib/route.js'

const PROFILE_FIXTURE = `# Your patch layer for this dsh profile.
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      opencode-go:
        apiKeyEnv: OPENCODE_GO_API_KEY
      opencode-go-live:
        displayName: "OpenCode Go (live)"
        apiKeyEnv: OPENCODE_GO_API_KEY
        api: openai-completions
        baseURL: "https://opencode.ai/inference/go/openai/v1"
        headers:
          x-opencode-session: "ses_old"
        models:
          - id: hy4-flash-free
            name: "Hy4 flash Free"
            contextWindow: 1048576
            maxTokens: 65536
            input:
              - text
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: opencode-go-live
    model: hy4-flash-free
`

const ROUTE_CONFIG = buildRouteConfig(resolveOptions({ refreshMinutes: 1 }), [
  {
    id: 'hy4-flash-free',
    name: 'Hy4 flash Free',
    contextWindow: 1_048_576,
    maxTokens: 65_536,
    input: ['text', 'image'],
    reasoningEfforts: { off: null, high: 'high' },
  },
  { id: 'qwen4-max', name: 'Qwen4 Max', contextWindow: 1_000_000, maxTokens: 262_144, input: ['text', 'image'], reasoningEfforts: { low: 'low' } },
])

test('dumpYamlLines: deterministic block YAML for the route shape', () => {
  assert.deepEqual(dumpYamlLines({ a: 1, b: 'x y', c: null, d: false }, 0), ['a: 1', 'b: "x y"', 'c: null', 'd: false'])
  assert.deepEqual(dumpYamlLines({ list: ['text', 'image'], empty: {}, none: [] }, 2), [
    '  list:',
    '    - "text"',
    '    - "image"',
    '  empty: {}',
    '  none: []',
  ])
  assert.deepEqual(dumpYamlLines([{ id: 'a', name: 'A' }, { id: 'b' }], 2), [
    '  - id: "a"',
    '    name: "A"',
    '  - id: "b"',
  ])
  assert.deepEqual(dumpYamlLines({ 'off': null, high: 'high' }, 4), ['    "off": null', '    high: "high"'])
})

test('rewriteRouteBlock: replaces only the owned route block', () => {
  const result = rewriteRouteBlock(PROFILE_FIXTURE, { markerId: 'llm-pi-ai', routeKey: 'opencode-go-live', routeConfig: ROUTE_CONFIG })
  assert.equal(result.changed, true)
  assert.equal(result.createdRoute, false)

  // Every line of the unrelated providers entry survives byte for byte.
  for (const line of ['      opencode-go:', '        apiKeyEnv: OPENCODE_GO_API_KEY']) assert.ok(result.text.includes(line), line)
  // The following loader row is untouched.
  assert.ok(result.text.includes('- id: agent-default-model\n  name: "@deepseek-ai/dsh-agent-default-model"\n'))
  // Old route content is gone, new content is present.
  assert.equal(result.text.includes('ses_old'), false)
  assert.ok(result.text.includes('x-opencode-session: "ses_dsh_opencode_live"'))
  assert.ok(result.text.includes('- id: "qwen4-max"'))
  assert.ok(result.text.includes('reasoningEfforts:'))
  // Header comment and trailing newline survive.
  assert.ok(result.text.startsWith('# Your patch layer for this dsh profile.'))
  assert.ok(result.text.endsWith('\n'))
})

test('rewriteRouteBlock: idempotent on the generated text', () => {
  const first = rewriteRouteBlock(PROFILE_FIXTURE, { markerId: 'llm-pi-ai', routeKey: 'opencode-go-live', routeConfig: ROUTE_CONFIG })
  const second = rewriteRouteBlock(first.text, { markerId: 'llm-pi-ai', routeKey: 'opencode-go-live', routeConfig: ROUTE_CONFIG })
  assert.equal(second.changed, false)
  assert.equal(second.text, first.text)
})

test('rewriteRouteBlock: creates a missing route inside an existing providers block', () => {
  const fixture = PROFILE_FIXTURE.replace(/\n      opencode-go-live:[\s\S]*?(?=\n- id: agent-default-model)/u, '\n')
  const result = rewriteRouteBlock(fixture, { markerId: 'llm-pi-ai', routeKey: 'opencode-go-live', routeConfig: ROUTE_CONFIG })
  assert.equal(result.changed, true)
  assert.equal(result.createdRoute, true)
  assert.ok(result.text.includes('      opencode-go:'))
  assert.ok(result.text.includes('      opencode-go-live:'))
  assert.ok(result.text.includes('- id: "hy4-flash-free"'))
  assert.ok(result.text.includes('- id: agent-default-model'))
})

test('rewriteRouteBlock: creates a missing providers/config block', () => {
  const withoutProviders = `- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    timeoutMs: 120000
- id: other
  name: "@x/other"
`
  const providersCreated = rewriteRouteBlock(withoutProviders, { markerId: 'llm-pi-ai', routeKey: 'opencode-go-live', routeConfig: ROUTE_CONFIG })
  assert.equal(providersCreated.createdRoute, true)
  assert.ok(providersCreated.text.includes('    timeoutMs: 120000'))
  assert.ok(providersCreated.text.includes('    providers:'))
  assert.ok(providersCreated.text.includes('      opencode-go-live:'))

  const withoutConfig = `- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
- id: other
  name: "@x/other"
`
  const configCreated = rewriteRouteBlock(withoutConfig, { markerId: 'llm-pi-ai', routeKey: 'opencode-go-live', routeConfig: ROUTE_CONFIG })
  assert.ok(configCreated.text.includes('  config:\n    providers:\n      opencode-go-live:'))
  assert.ok(configCreated.text.includes('- id: other'))
})

test('rewriteRouteBlock: refuses to invent a missing loader row unless asked', () => {
  const fixture = '- id: subagent\n  name: "@deepseek-ai/dsh-subagent"\n'
  assert.throws(
    () => rewriteRouteBlock(fixture, { markerId: 'llm-pi-ai', routeKey: 'opencode-go-live', routeConfig: ROUTE_CONFIG }),
    (error) => error instanceof PatchEditError && error.code === 'ENTRY_NOT_FOUND',
  )
  const created = rewriteRouteBlock(fixture, {
    markerId: 'llm-pi-ai',
    routeKey: 'opencode-go-live',
    routeConfig: ROUTE_CONFIG,
    createEntry: true,
    entryName: '@deepseek-ai/dsh-llm-pi-ai',
  })
  assert.equal(created.createdRoute, true)
  assert.ok(created.text.includes('- id: llm-pi-ai\n  name: "@deepseek-ai/dsh-llm-pi-ai"\n  config:\n    providers:\n      opencode-go-live:'))
  assert.ok(created.text.includes('- id: subagent'))
})

test('rewriteRouteBlock: preserves CRLF line endings and BOM', () => {
  const crlf = PROFILE_FIXTURE.replace(/\n/gu, '\r\n')
  const result = rewriteRouteBlock(crlf, { markerId: 'llm-pi-ai', routeKey: 'opencode-go-live', routeConfig: ROUTE_CONFIG })
  assert.equal(result.text.includes('\n'), true)
  assert.equal(/\r\n/u.test(result.text), true)
  // No lone-LF lines were introduced.
  assert.equal(/(?<!\r)\n/u.test(result.text), false)

  const withBom = `\uFEFF${PROFILE_FIXTURE}`
  const bomResult = rewriteRouteBlock(withBom, { markerId: 'llm-pi-ai', routeKey: 'opencode-go-live', routeConfig: ROUTE_CONFIG })
  assert.ok(bomResult.text.startsWith('\uFEFF'))
})

test('rewriteRouteBlock: rejects invalid requests', () => {
  assert.throws(() => rewriteRouteBlock('[]\n', { markerId: '', routeKey: 'x', routeConfig: {} }), PatchEditError)
  assert.throws(() => rewriteRouteBlock('[]\n', { markerId: 'llm-pi-ai', routeKey: '', routeConfig: {} }), PatchEditError)
  assert.throws(() => rewriteRouteBlock('[]\n', { markerId: 'llm-pi-ai', routeKey: 'x', routeConfig: null }), PatchEditError)
})
