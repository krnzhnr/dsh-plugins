/**
 * Building, comparing and validating the provider route this plugin writes.
 *
 * The route config replaces the whole `providers.<route>` object in the
 * settings document, so it has to be assembled from three sources: the fields
 * the user already declared on that route (headers, retry policy, capacities —
 * all of which this plugin has no opinion about), the fields this plugin owns
 * (`api`, `baseURL`, `models`), and the credential reference, which must be
 * carried over or the write would unbind the API key.
 *
 * @module @local/openrouter-free-models/route
 */

import { isPlainObject } from './options.js'

/** Fields the plugin replaces rather than preserves from the current route. */
const OWNED_FIELDS = Object.freeze(['models', 'modelOverrides', 'api', 'baseURL', 'apiKeyEnv'])

/**
 * Fields whose value the plugin decides, and therefore the only ones a write
 * comparison looks at. `displayName` is conditional — an empty option keeps the
 * route's existing name — which makes it equal on both sides and harmless here.
 */
const COMPARED_FIELDS = Object.freeze(['api', 'baseURL', 'apiKeyEnv', 'displayName'])

/**
 * The per-model fields the plugin authors. Reading the route back through the
 * settings service rounds each entry through the adapter's Config schema, which
 * materializes that schema's defaults (`compat`, an empty `input`, …) beside
 * them; those are not part of what this plugin wrote, so comparing them would
 * report a difference on every cycle and rewrite the profile patch forever.
 */
const COMPARED_MODEL_FIELDS = Object.freeze(['id', 'name', 'contextWindow', 'maxTokens', 'input', 'reasoningEfforts'])

/** Reduce a model list to the fields this plugin authors, in a fixed order. */
function projectModels(models) {
  if (!Array.isArray(models)) return models
  return models.map((model) => {
    if (!isPlainObject(model)) return model
    const projected = {}
    for (const field of COMPARED_MODEL_FIELDS) {
      if (model[field] !== undefined) projected[field] = model[field]
    }
    return projected
  })
}

/**
 * Assemble the route config to write.
 *
 * @param {import('./options.js').SyncOptions} options normalized options.
 * @param {object[]} models selected model profiles.
 * @param {unknown} currentRoute the route as currently stored, when readable.
 * @returns {Record<string, unknown>} the complete route config.
 */
export function buildRouteConfig(options, models, currentRoute) {
  const preserved = {}
  if (isPlainObject(currentRoute)) {
    for (const [key, value] of Object.entries(currentRoute)) {
      if (!OWNED_FIELDS.includes(key)) preserved[key] = value
    }
  }
  const config = {
    ...preserved,
    apiKeyEnv: options.apiKeyEnv,
    api: options.api,
    baseURL: options.baseURL,
    models,
  }
  // An empty displayName means "keep whatever the route already had", which the
  // spread above already did.
  if (options.displayName !== '') config.displayName = options.displayName
  return config
}

/**
 * Serialize a JSON-ish value with sorted keys so two structurally equal
 * configs compare equal regardless of key order.
 *
 * @param {unknown} value value to serialize.
 * @returns {string} stable JSON text.
 */
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map((entry) => stableStringify(entry)).join(',')}]`
  const keys = Object.keys(value).sort()
  const members = keys
    .filter((key) => value[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
  return `{${members.join(',')}}`
}

/**
 * Would writing this config change anything?
 *
 * Only the fields this plugin owns are compared. The settings service rounds a
 * write through the plugin's Config schema, so what is stored beside them
 * carries materialized defaults (`compat`, `headers`, `streamTimeoutMs`, …)
 * that this plugin never authored and must not treat as a difference — doing
 * so would rewrite the profile patch on every refresh and reload the adapter
 * with it, for a catalogue that did not change.
 *
 * A stored `modelOverrides` always needs a write: the adapter refuses it
 * alongside a `models` list, so a route left carrying one would not resolve.
 *
 * @param {unknown} currentRoute the stored route, when known.
 * @param {Record<string, unknown>} nextConfig the config about to be written.
 * @returns {boolean} whether the profile patch needs a write.
 */
export function routeNeedsWrite(currentRoute, nextConfig) {
  if (!isPlainObject(currentRoute)) return true
  const overrides = currentRoute.modelOverrides
  if (isPlainObject(overrides) && Object.keys(overrides).length > 0) return true
  for (const field of COMPARED_FIELDS) {
    if (stableStringify(currentRoute[field]) !== stableStringify(nextConfig[field])) return true
  }
  return stableStringify(projectModels(currentRoute.models)) !== stableStringify(projectModels(nextConfig.models))
}

/**
 * Refuse a config `dsh-llm-pi-ai` would reject, before it is written.
 *
 * The adapter validates a route on write and refuses the whole edit on the
 * first bad field. Checking the same invariants here keeps a malformed
 * catalogue from replacing a working route with nothing: a rejected write
 * would leave the previous route in place, which is the outcome this check
 * makes explicit in the log.
 *
 * @param {Record<string, unknown>} config the route config to check.
 * @returns {{ok: boolean, errors: string[]}} validation result.
 */
export function validateRouteConfig(config) {
  const errors = []
  if (!isPlainObject(config)) return { ok: false, errors: ['route config is not an object'] }
  if (typeof config.api !== 'string' || config.api === '') errors.push('api is missing')
  if (typeof config.apiKeyEnv !== 'string' || config.apiKeyEnv === '') errors.push('apiKeyEnv is missing')
  const models = config.models
  if (!Array.isArray(models) || models.length === 0) {
    errors.push('models must be a non-empty array')
    return { ok: false, errors }
  }
  const seen = new Set()
  for (const model of models) {
    if (!isPlainObject(model)) {
      errors.push('a model entry is not an object')
      continue
    }
    if (typeof model.id !== 'string' || model.id === '') {
      errors.push('a model entry has no id')
      continue
    }
    if (seen.has(model.id)) errors.push(`model "${model.id}" is listed twice`)
    seen.add(model.id)
    if (model.contextWindow !== undefined && !(Number.isInteger(model.contextWindow) && model.contextWindow > 0)) {
      errors.push(`model "${model.id}" contextWindow is not a positive integer`)
    }
    if (model.maxTokens !== undefined && !(Number.isInteger(model.maxTokens) && model.maxTokens > 0)) {
      errors.push(`model "${model.id}" maxTokens is not a positive integer`)
    }
    if (model.input !== undefined && (!Array.isArray(model.input) || model.input.length === 0)) {
      errors.push(`model "${model.id}" input must name at least one modality`)
    }
    if (model.reasoningEfforts !== undefined) {
      if (!isPlainObject(model.reasoningEfforts)) errors.push(`model "${model.id}" reasoningEfforts is not an object`)
      else if (!Object.keys(model.reasoningEfforts).some((level) => level !== 'off')) {
        errors.push(`model "${model.id}" reasoningEfforts offers nothing beyond "off"`)
      }
    }
  }
  return { ok: errors.length === 0, errors }
}

/**
 * Compare the previously served ids with the newly selected ones.
 *
 * @param {string[]|undefined} previousIds ids in the stored route, when known.
 * @param {object[]} models newly selected models.
 * @returns {{added: string[], removed: string[]}} the difference, for the log and status file.
 */
export function diffModelIds(previousIds, models) {
  const before = new Set(Array.isArray(previousIds) ? previousIds : [])
  const after = new Set(models.map((model) => model.id))
  return {
    added: [...after].filter((id) => !before.has(id)),
    removed: [...before].filter((id) => !after.has(id)),
  }
}
