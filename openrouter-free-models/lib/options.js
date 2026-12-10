/**
 * Configuration resolution for the OpenRouter free-model sync plugin.
 *
 * The plugin is registered from a loader row whose `config` is raw YAML. This
 * package exports no schemastery schema, so it stays free of DSH-internal
 * imports; every field is validated by hand. Invalid or missing values fall
 * back to the defaults below instead of throwing, because a misconfigured sync
 * plugin must never take the harness down with it.
 *
 * @module @local/openrouter-free-models/options
 */

import {
  CREDENTIAL_REF_PATTERN,
  DEFAULT_API,
  DEFAULT_API_KEY_ENV,
  DEFAULT_BASE_URL,
  DEFAULT_DISPLAY_NAME,
  DEFAULT_PROVIDER_ROUTE,
  PROVIDER_ROUTE_PATTERN,
  SUPPORTED_PROTOCOLS,
} from './constants.js'

/**
 * Absolute path defaults are resolved from the host at run time, so they are
 * not listed here; `lib/sync.js` owns them.
 *
 * @typedef {object} SyncOptions
 * @property {boolean} enabled run the sync at all.
 * @property {string} providerRoute provider route key this plugin maintains.
 * @property {string} displayName provider group name ('' keeps the existing one).
 * @property {string} baseURL OpenRouter-compatible base URL.
 * @property {string} api wire protocol of the declared route.
 * @property {string} apiKeyEnv credential reference resolved for listing and requests.
 * @property {number} refreshMinutes periodic sync interval.
 * @property {number} initialDelayMs delay before the first sync after mount.
 * @property {number} failureRetryMinutes retry delay after a failed sync.
 * @property {number} requestTimeoutMs per-request deadline for the listing GET.
 * @property {number} retryDelayMs pause between the listing GET and its one retry.
 * @property {string} modelsURL explicit listing URL ('' = baseURL + /models).
 * @property {boolean} freeOnly expose only models whose request costs nothing.
 * @property {boolean} declareReasoning offer each model's own effort levels.
 * @property {number} maxTokensCap clamp reported output capability to this ceiling (0 = keep reported).
 * @property {number} maxModels expose at most this many models (0 = unlimited).
 * @property {string} settingsNamespace settings namespace of dsh-llm-pi-ai ('' = auto-discover).
 * @property {boolean} dryRun log the computed route instead of writing it.
 * @property {boolean} watchTrigger watch the trigger file for forced syncs.
 * @property {string} triggerFile watch path that forces a sync ('' = default path).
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
  refreshMinutes: 60,
  initialDelayMs: 6_000,
  failureRetryMinutes: 10,
  requestTimeoutMs: 20_000,
  retryDelayMs: 800,
  modelsURL: '',
  freeOnly: true,
  declareReasoning: true,
  maxTokensCap: 0,
  maxModels: 0,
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

  const refreshMinutes = intInRange(input.refreshMinutes, DEFAULT_OPTIONS.refreshMinutes, 1, 10_080)
  const failureRetryMinutes = intInRange(input.failureRetryMinutes, DEFAULT_OPTIONS.failureRetryMinutes, 1, refreshMinutes)

  return {
    enabled: input.enabled !== false,
    providerRoute,
    displayName: typeof input.displayName === 'string' ? input.displayName.trim() : DEFAULT_DISPLAY_NAME,
    baseURL: baseUrlOr(input.baseURL) || DEFAULT_BASE_URL,
    api,
    apiKeyEnv,
    refreshMinutes,
    initialDelayMs: intInRange(input.initialDelayMs, DEFAULT_OPTIONS.initialDelayMs, 0, 300_000),
    failureRetryMinutes,
    requestTimeoutMs: intInRange(input.requestTimeoutMs, DEFAULT_OPTIONS.requestTimeoutMs, 1_000, 120_000),
    retryDelayMs: intInRange(input.retryDelayMs, DEFAULT_OPTIONS.retryDelayMs, 0, 10_000),
    modelsURL: baseUrlOr(input.modelsURL),
    freeOnly: input.freeOnly !== false,
    declareReasoning: input.declareReasoning !== false,
    maxTokensCap: intInRange(input.maxTokensCap, DEFAULT_OPTIONS.maxTokensCap, 0, 8_388_608),
    maxModels: intInRange(input.maxModels, DEFAULT_OPTIONS.maxModels, 0, 10_000),
    settingsNamespace: textOr(input.settingsNamespace, ''),
    dryRun: input.dryRun === true,
    watchTrigger: input.watchTrigger !== false,
    triggerFile: typeof input.triggerFile === 'string' ? input.triggerFile.trim() : '',
    triggerDebounceMs: intInRange(input.triggerDebounceMs, DEFAULT_OPTIONS.triggerDebounceMs, 0, 10_000),
  }
}

/**
 * The listing URL: an explicit `modelsURL`, else the declared base URL plus
 * `/models` — the OpenAI-compatible convention, which is also where OpenRouter
 * publishes its catalogue.
 *
 * @param {SyncOptions} options normalized options.
 * @returns {string} absolute listing URL.
 */
export function listingURL(options) {
  const base = options.baseURL.replace(/\/+$/u, '')
  return options.modelsURL !== '' ? options.modelsURL : `${base}/models`
}
