/**
 * Route-configuration building, comparison and validation.
 *
 * The generated object is what `ctx.settings.update('llm-pi-ai', {providers:
 * {<route>: …}})` writes into the profile patch, so it has to satisfy the
 * `dsh-llm-pi-ai` schema and resolution rules or the write is rejected (the
 * settings editor validates the next config before persisting, and the loader
 * runs the plugin's own `internal/config` check on apply). The validators here
 * mirror the rules in `dsh-llm-pi-ai` that matter for a hand-declared route:
 *
 * - route: api is one of the supported protocols, baseURL non-empty, header
 *   names/values valid for Fetch, apiKeyEnv is a credential reference;
 * - models: unique non-empty ids, non-empty names, positive integer
 *   contextWindow/maxTokens, a non-empty input modality list drawn from
 *   `text`/`image`;
 * - reasoningEfforts: keys are declared thinking levels, a non-`off` level
 *   must carry the wire value dispatch sends, `off` may be `null`, and at
 *   least one level beyond `off` must be offered (otherwise resolution fails
 *   with "offers no level beyond off").
 *
 * @module @local/opencode-live-models/route
 */

import {
  CREDENTIAL_REF_PATTERN,
  DEFAULT_API,
  DSH_MODALITIES,
  OPENCODE_SESSION_HEADER,
  SUPPORTED_PROTOCOLS,
  THINKING_LEVELS,
} from './constants.js'
import { isPlainObject, isPositiveInt } from './options.js'

/** Route keys this plugin owns; everything else on the route is left alone. */
export const MANAGED_ROUTE_KEYS = Object.freeze(['displayName', 'apiKeyEnv', 'api', 'baseURL', 'headers', 'compat', 'models'])

/**
 * Every pi-ai compat switch `dsh-llm-pi-ai` offers for one protocol or
 * another. Kept as the union so an optional user-supplied `routeCompat` block
 * is checked before it can reach a settings write.
 */
export const OFFERED_COMPAT_FIELDS = Object.freeze([
  'supportsStore',
  'supportsDeveloperRole',
  'supportsReasoningEffort',
  'supportsUsageInStreaming',
  'supportsFinishReason',
  'maxTokensField',
  'requiresToolResultName',
  'requiresAssistantAfterToolResult',
  'requiresThinkingAsText',
  'requiresReasoningContentOnAssistantMessages',
  'thinkingFormat',
  'chatTemplateKwargs',
  'chatTemplateArgs',
  'supportsThinkingTokenBudget',
  'thinkingTokenBudgetField',
  'vllmPriority',
  'supportsMaxOutputTokens',
  'supportsStrictMode',
  'cacheControlFormat',
  'supportsLongCacheRetention',
  'supportsEagerToolInputStreaming',
  'supportsCacheControlOnTools',
  'supportsTemperature',
  'forceAdaptiveThinking',
  'allowEmptySignature',
  'supportsStrictTools',
])

/** Model fields `dsh-llm-pi-ai` accepts on a `models` entry. */
export const MODEL_ENTRY_FIELDS = Object.freeze(['id', 'name', 'contextWindow', 'maxTokens', 'input', 'reasoningEfforts', 'compat'])

/**
 * JSON with object keys sorted recursively, so equal structures serialize
 * identically regardless of key insertion order. Used for both the
 * "did anything change" comparison and the in-memory dedupe of last writes.
 *
 * @param {unknown} value JSON-shaped value.
 * @returns {string} canonical JSON.
 */
export function stableStringify(value) {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'string') return JSON.stringify(value)
  if (value === undefined) return 'undefined'
  if (Array.isArray(value)) return `[${value.map((entry) => stableStringify(entry)).join(',')}]`
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/**
 * Deep merge matching the settings editor's own `mergeLayers`: plain objects
 * merge recursively, every other value (arrays included) replaces the lower
 * layer wholesale. Used to predict exactly what `ctx.settings.update()` will
 * produce before deciding whether a write is needed.
 *
 * @param {unknown} under current value.
 * @param {unknown} over patch value.
 * @returns {unknown} merged value.
 */
export function mergeRouteLayers(under, over) {
  if (!isPlainObject(under) || !isPlainObject(over)) return over
  const merged = { ...under }
  for (const [key, value] of Object.entries(over)) {
    merged[key] = Object.hasOwn(merged, key) ? mergeRouteLayers(merged[key], value) : value
  }
  return merged
}

/**
 * The static headers of the declared route: `extraHeaders` first, then the
 * stable `x-opencode-session` routing header (`sessionId` wins over a same-named
 * entry in `extraHeaders`, so the knob always does what it says).
 *
 * @param {import('./options.js').SyncOptions} options normalized options.
 * @returns {Record<string, string>} headers to declare on the route.
 */
export function buildStaticHeaders(options) {
  const headers = { ...options.extraHeaders }
  if (typeof options.sessionId === 'string' && options.sessionId !== '') {
    headers[OPENCODE_SESSION_HEADER] = options.sessionId
  }
  return headers
}

/**
 * Build the route configuration a sync writes.
 *
 * @param {import('./options.js').SyncOptions} options normalized options.
 * @param {import('./models.js').ModelProfile[]} models models to expose.
 * @returns {Record<string, unknown>} route config.
 */
export function buildRouteConfig(options, models) {
  const headers = buildStaticHeaders(options)
  return {
    displayName: options.displayName,
    apiKeyEnv: options.apiKeyEnv,
    api: options.api ?? DEFAULT_API,
    baseURL: options.baseURL,
    ...(Object.keys(headers).length === 0 ? {} : { headers }),
    ...(isPlainObject(options.routeCompat) && Object.keys(options.routeCompat).length === 0 ? {} : { compat: { ...options.routeCompat } }),
    models: models.map((model) => ({
      id: model.id,
      name: model.name,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      input: [...model.input],
      ...(model.reasoningEfforts === undefined ? {} : { reasoningEfforts: { ...model.reasoningEfforts } }),
    })),
  }
}

/**
 * The keys of a route this plugin owns, as currently stored.
 *
 * Unmanaged keys (retryPolicy, timeouts, request-image budgets, a route-level
 * `reasoning`, …) are deliberately excluded: the profile schema materializes
 * defaults for many of them, and comparing those would make every sync look
 * like a change.
 *
 * @param {unknown} route stored route config, when any.
 * @returns {Record<string, unknown>} managed-key view.
 */
export function managedRouteView(route) {
  /** @type {Record<string, unknown>} */
  const view = {}
  if (!isPlainObject(route)) return view
  for (const key of MANAGED_ROUTE_KEYS) {
    if (!Object.hasOwn(route, key) || route[key] === undefined) continue
    view[key] = route[key]
  }
  return view
}

/**
 * Predict the managed-key view the settings write would produce.
 *
 * @param {unknown} current currently stored route config (may be undefined).
 * @param {Record<string, unknown>} patch route config this sync wants to write.
 * @returns {Record<string, unknown>} expected managed-key view.
 */
export function expectedManagedRoute(current, patch) {
  /** @type {Record<string, unknown>} */
  const expected = {}
  if (isPlainObject(current)) {
    for (const key of MANAGED_ROUTE_KEYS) {
      if (Object.hasOwn(current, key) && current[key] !== undefined) expected[key] = current[key]
    }
  }
  for (const key of MANAGED_ROUTE_KEYS) {
    if (key === 'headers') continue
    if (patch[key] !== undefined) expected[key] = patch[key]
  }
  const currentHeaders = isPlainObject(current) && isPlainObject(current.headers) ? current.headers : {}
  const patchHeaders = isPlainObject(patch.headers) ? patch.headers : {}
  const mergedHeaders = { ...currentHeaders, ...patchHeaders }
  if (Object.keys(mergedHeaders).length === 0) delete expected.headers
  else expected.headers = mergedHeaders
  return expected
}

/**
 * Whether the settings write would change anything.
 *
 * @param {unknown} current currently stored route config (may be undefined).
 * @param {Record<string, unknown>} patch route config this sync wants to write.
 * @returns {boolean} true when the stored route must change.
 */
export function routeNeedsWrite(current, patch) {
  if (!isPlainObject(current)) return true
  return stableStringify(managedRouteView(current)) !== stableStringify(expectedManagedRoute(current, patch))
}

/**
 * Compare two id lists.
 *
 * @param {Iterable<string>|undefined|null} previousIds ids stored before this sync.
 * @param {{id: string}[]} models models after this sync.
 * @returns {{added: string[], removed: string[]}} sorted added/removed ids.
 */
export function diffModelIds(previousIds, models) {
  const before = new Set(previousIds ?? [])
  const after = new Set(models.map((model) => model.id))
  const added = [...after].filter((id) => !before.has(id)).sort()
  const removed = [...before].filter((id) => !after.has(id)).sort()
  return { added, removed }
}

/**
 * Validate one model profile against `dsh-llm-pi-ai`'s rules.
 *
 * @param {unknown} model candidate profile.
 * @param {number} index position in the list, for diagnostics.
 * @returns {string[]} errors (empty when valid).
 */
export function validateModelProfile(model, index = 0) {
  const where = `models[${index}]`
  /** @type {string[]} */
  const errors = []
  if (!isPlainObject(model)) return [`${where} is not an object`]
  for (const key of Object.keys(model)) {
    if (!MODEL_ENTRY_FIELDS.includes(key)) errors.push(`${where} sets "${key}", which dsh-llm-pi-ai does not accept on a model entry`)
  }
  if (typeof model.id !== 'string' || model.id.trim() === '') errors.push(`${where}.id must be a non-empty string`)
  if (model.name !== undefined && (typeof model.name !== 'string' || model.name.trim() === '')) errors.push(`${where}.name must be a non-empty string`)
  if (!isPositiveInt(model.contextWindow)) errors.push(`${where}.contextWindow must be a positive integer`)
  if (!isPositiveInt(model.maxTokens)) errors.push(`${where}.maxTokens must be a positive integer`)
  if (model.input !== undefined) {
    if (!Array.isArray(model.input) || model.input.length === 0) errors.push(`${where}.input must be a non-empty array`)
    else {
      for (const modality of model.input) {
        if (!DSH_MODALITIES.includes(modality)) errors.push(`${where}.input names "${String(modality)}", but only ${DSH_MODALITIES.join('/')} are modalities`)
      }
    }
  }
  if (model.reasoningEfforts !== undefined) errors.push(...validateReasoningEfforts(model.reasoningEfforts, where))
  if (model.compat !== undefined && !isPlainObject(model.compat)) errors.push(`${where}.compat must be an object`)
  return errors
}

/**
 * Validate a `reasoningEfforts` dict the way `resolveModelReasoning` does.
 *
 * @param {unknown} efforts candidate dict.
 * @param {string} where diagnostic prefix.
 * @returns {string[]} errors (empty when valid).
 */
export function validateReasoningEfforts(efforts, where) {
  /** @type {string[]} */
  const errors = []
  if (!isPlainObject(efforts)) return [`${where}.reasoningEfforts must be an object`]
  const keys = Object.keys(efforts)
  if (keys.length === 0) return [`${where}.reasoningEfforts is empty; omit the field or declare the offered levels`]
  let beyondOff = 0
  for (const [level, wire] of Object.entries(efforts)) {
    if (!THINKING_LEVELS.includes(level)) {
      errors.push(`${where}.reasoningEfforts.${level} is not a thinking level (${THINKING_LEVELS.join(', ')})`)
      continue
    }
    if (wire === null) {
      if (level !== 'off') errors.push(`${where}.reasoningEfforts.${level} may not be null; only "off" may leave the wire value empty`)
      continue
    }
    if (typeof wire !== 'string' || wire.length === 0) {
      errors.push(`${where}.reasoningEfforts.${level} must be a non-empty wire value or null for "off"`)
      continue
    }
    if (level !== 'off') beyondOff++
  }
  if (beyondOff === 0) errors.push(`${where}.reasoningEfforts offers no level beyond "off"; omit the field for a model whose gateway declares no effort list`)
  return errors
}

/**
 * Validate a whole route config against the rules a `dsh-llm-pi-ai` settings
 * write enforces.
 *
 * @param {unknown} route candidate route config.
 * @returns {{ok: boolean, errors: string[]}} validation result.
 */
export function validateRouteConfig(route) {
  /** @type {string[]} */
  const errors = []
  if (!isPlainObject(route)) return { ok: false, errors: ['route config is not an object'] }
  if (typeof route.displayName !== 'string' || route.displayName.trim() === '') errors.push('displayName must be a non-empty string')
  if (typeof route.apiKeyEnv !== 'string' || !CREDENTIAL_REF_PATTERN.test(route.apiKeyEnv)) {
    errors.push('apiKeyEnv must be a credential reference such as OPENCODE_GO_API_KEY')
  }
  if (typeof route.api !== 'string' || !SUPPORTED_PROTOCOLS.includes(route.api)) {
    errors.push(`api must be one of ${SUPPORTED_PROTOCOLS.join(', ')}`)
  }
  if (typeof route.baseURL !== 'string' || route.baseURL === '') {
    errors.push('baseURL must be a non-empty string')
  } else {
    try {
      const parsed = new URL(route.baseURL)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') errors.push('baseURL must be an http(s) URL')
    } catch {
      errors.push('baseURL must be an absolute URL')
    }
  }
  if (route.headers !== undefined) {
    if (!isPlainObject(route.headers)) errors.push('headers must be an object')
    else {
      for (const [name, value] of Object.entries(route.headers)) {
        if (typeof value !== 'string') {
          errors.push(`headers["${name}"] must be a string`)
          continue
        }
        try {
          new Headers([[name, value]])
        } catch {
          errors.push(`headers["${name}"] is not valid for Fetch; use a valid field name and a single-line value`)
        }
      }
    }
  }
  if (route.compat !== undefined) {
    if (!isPlainObject(route.compat)) errors.push('compat must be an object')
    else {
      for (const [field, value] of Object.entries(route.compat)) {
        if (!OFFERED_COMPAT_FIELDS.includes(field)) errors.push(`compat sets "${field}", which no wire protocol offers`)
        else if (value === null || value === undefined) errors.push(`compat.${field} needs a value`)
      }
    }
  }
  if (!Array.isArray(route.models) || route.models.length === 0) {
    errors.push('models must be a non-empty list')
  } else {
    const seen = new Set()
    for (const [index, model] of route.models.entries()) {
      errors.push(...validateModelProfile(model, index))
      if (isPlainObject(model) && typeof model.id === 'string') {
        if (seen.has(model.id)) errors.push(`models[${index}].id "${model.id}" is listed more than once`)
        else seen.add(model.id)
      }
    }
  }
  return { ok: errors.length === 0, errors }
}
