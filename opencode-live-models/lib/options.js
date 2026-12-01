/**
 * Configuration resolution for the OpenCode Go live-model sync plugin.
 *
 * The plugin is registered from a bundle/profiler loader row whose `config` is
 * raw YAML (this package exports no schemastery schema, so it stays free of
 * DSH-internal imports). Every field is optional: invalid or missing values
 * fall back to the defaults below instead of failing boot, because a
 * misconfigured sync plugin must never take the harness down with it.
 *
 * @module @local/opencode-live-models/options
 */

import {
  CREDENTIAL_REF_PATTERN,
  DEFAULT_API,
  DEFAULT_API_KEY_ENV,
  DEFAULT_BASE_URL,
  DEFAULT_DISPLAY_NAME,
  DEFAULT_PROVIDER_ROUTE,
  DEFAULT_SESSION_ID,
  DEFAULT_SOURCE_ROUTE,
  PROVIDER_ROUTE_PATTERN,
  SUPPORTED_PROTOCOLS,
} from './constants.js'

/** @typedef {import('./constants.js').EFFORT_WIRE} EffortWire */

/**
 * Absolute path defaults are resolved from the host, so they are not listed
 * here; `resolveTriggerFile` in `lib/sync.js` owns that.
 *
 * @typedef {object} SyncOptions
 * @property {boolean} enabled run the sync at all (default true).
 * @property {string} providerRoute provider route key this plugin maintains.
 * @property {string} displayName provider group name shown in the model picker.
 * @property {string} baseURL OpenAI-compatible gateway base URL.
 * @property {string} api wire protocol of the declared route.
 * @property {string} apiKeyEnv credential reference resolved for listing and requests.
 * @property {string} sourceRoute route whose served models are subtracted.
 * @property {number} refreshMinutes periodic sync interval.
 * @property {number} initialDelayMs delay before the first sync after boot.
 * @property {number} failureRetryMinutes retry delay after a failed sync.
 * @property {number} requestTimeoutMs per-request deadline for the listing GET.
 * @property {number} retryDelayMs pause between the listing GET and its one retry.
 * @property {string} modelsURL explicit listing URL ('' = `baseURL + /models`).
 * @property {string} sessionId static `x-opencode-session` value ('' disables).
 * @property {Record<string, string>} extraHeaders extra static route headers.
 * @property {string[]} modelTypes gateway entry types to expose ([] = all).
 * @property {Record<string, unknown>} routeCompat optional route-level pi-ai compat switches.
 * @property {string} settingsNamespace settings namespace of `dsh-llm-pi-ai` ('' = auto).
 * @property {boolean} dryRun log the computed route instead of writing it.
 * @property {boolean} watchTrigger watch `triggerFile` for forced syncs.
 * @property {string} triggerFile watch path that forces a sync when it changes ('' = default path).
 * @property {number} triggerDebounceMs debounce for the trigger file watcher.
 */

/** Default sync configuration. Every value is documented in `cordis.patch.yml`. */
export const DEFAULT_OPTIONS = Object.freeze({
  enabled: true,
  providerRoute: DEFAULT_PROVIDER_ROUTE,
  displayName: DEFAULT_DISPLAY_NAME,
  baseURL: DEFAULT_BASE_URL,
  api: DEFAULT_API,
  apiKeyEnv: DEFAULT_API_KEY_ENV,
  sourceRoute: DEFAULT_SOURCE_ROUTE,
  refreshMinutes: 360,
  initialDelayMs: 5_000,
  failureRetryMinutes: 15,
  requestTimeoutMs: 15_000,
  retryDelayMs: 800,
  modelsURL: '',
  sessionId: DEFAULT_SESSION_ID,
  extraHeaders: Object.freeze({}),
  modelTypes: Object.freeze(['chat']),
  routeCompat: Object.freeze({}),
  settingsNamespace: '',
  dryRun: false,
  watchTrigger: true,
  triggerFile: '',
  triggerDebounceMs: 500,
})

/** @returns {boolean} whether `value` is a plain data object. */
export function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** @returns {boolean} whether `value` is a usable positive integer. */
export function isPositiveInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

/** Clamp a numeric option into `[min, max]`, falling back to `fallback`. */
function intInRange(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const rounded = Math.trunc(value)
  if (rounded < min) return min
  if (rounded > max) return max
  return rounded
}

/** Trim a string option, falling back when it is not a non-empty string. */
function textOr(value, fallback) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
}

/** Normalize a URL-ish option: trim and drop trailing slashes. */
function baseUrlOr(value) {
  const raw = textOr(value, '')
  return raw === '' ? '' : raw.replace(/\/+$/u, '')
}

/** Copy only string->string members; reject everything else silently. */
function stringDictOr(value) {
  if (!isPlainObject(value)) return {}
  const output = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof key !== 'string' || key.trim() === '' || typeof entry !== 'string') continue
    output[key.trim()] = entry
  }
  return output
}

/** Copy a plain-data compat object, keeping only JSON-ish scalar values. */
function compatObjectOr(value) {
  if (!isPlainObject(value)) return {}
  const output = {}
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) continue
    if (entry === null || typeof entry === 'string' || typeof entry === 'number' || typeof entry === 'boolean') output[key] = entry
  }
  return output
}

/**
 * Resolve one raw loader-row config into a normalized option set.
 *
 * @param {unknown} config raw loader row config (YAML value; usually an object).
 * @returns {SyncOptions} normalized options.
 */
export function resolveOptions(config) {
  const input = isPlainObject(config) ? config : {}

  const providerRoute = PROVIDER_ROUTE_PATTERN.test(textOr(input.providerRoute, ''))
    ? textOr(input.providerRoute, DEFAULT_PROVIDER_ROUTE)
    : DEFAULT_PROVIDER_ROUTE

  const api = SUPPORTED_PROTOCOLS.includes(input.api) ? input.api : DEFAULT_API

  const apiKeyEnv = CREDENTIAL_REF_PATTERN.test(textOr(input.apiKeyEnv, ''))
    ? textOr(input.apiKeyEnv, DEFAULT_API_KEY_ENV)
    : DEFAULT_API_KEY_ENV

  const modelTypes = Array.isArray(input.modelTypes)
    ? [...new Set(input.modelTypes.filter((entry) => typeof entry === 'string' && entry.trim() !== '').map((entry) => entry.trim().toLowerCase()))]
    : [...DEFAULT_OPTIONS.modelTypes]

  const refreshMinutes = intInRange(input.refreshMinutes, DEFAULT_OPTIONS.refreshMinutes, 1, 10_080)
  const failureRetryMinutes = intInRange(input.failureRetryMinutes, DEFAULT_OPTIONS.failureRetryMinutes, 1, refreshMinutes)

  return {
    enabled: input.enabled !== false,
    providerRoute,
    displayName: textOr(input.displayName, DEFAULT_DISPLAY_NAME),
    baseURL: baseUrlOr(input.baseURL) || DEFAULT_BASE_URL,
    api,
    apiKeyEnv,
    sourceRoute: typeof input.sourceRoute === 'string' ? input.sourceRoute.trim() : DEFAULT_SOURCE_ROUTE,
    refreshMinutes,
    initialDelayMs: intInRange(input.initialDelayMs, DEFAULT_OPTIONS.initialDelayMs, 0, 300_000),
    failureRetryMinutes,
    requestTimeoutMs: intInRange(input.requestTimeoutMs, DEFAULT_OPTIONS.requestTimeoutMs, 1_000, 120_000),
    retryDelayMs: intInRange(input.retryDelayMs, DEFAULT_OPTIONS.retryDelayMs, 0, 10_000),
    modelsURL: baseUrlOr(input.modelsURL),
    sessionId: typeof input.sessionId === 'string' ? input.sessionId.trim() : DEFAULT_SESSION_ID,
    extraHeaders: stringDictOr(input.extraHeaders),
    modelTypes,
    routeCompat: compatObjectOr(input.routeCompat),
    settingsNamespace: textOr(input.settingsNamespace, ''),
    dryRun: input.dryRun === true,
    watchTrigger: input.watchTrigger !== false,
    triggerFile: typeof input.triggerFile === 'string' ? input.triggerFile.trim() : '',
    triggerDebounceMs: intInRange(input.triggerDebounceMs, DEFAULT_OPTIONS.triggerDebounceMs, 0, 10_000),
  }
}

/**
 * The listing URL: explicit `modelsURL`, else the declared base URL plus
 * `/models` (the OpenAI-compatible convention, which is also what
 * `dsh-llm-pi-ai`'s own discovery uses).
 *
 * @param {SyncOptions} options normalized options.
 * @returns {string} absolute listing URL.
 */
export function listingURL(options) {
  const base = options.baseURL.replace(/\/+$/u, '')
  return options.modelsURL !== '' ? options.modelsURL : `${base}/models`
}
