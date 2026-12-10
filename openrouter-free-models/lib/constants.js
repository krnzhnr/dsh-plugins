/**
 * Shared identifiers and defaults for the OpenRouter free-model sync plugin.
 *
 * Everything here is a plain constant with no DSH-internal import, so the
 * bundle installs and runs without depending on the installation's private
 * modules. Only the Cordis context passed to `apply()` is touched at runtime.
 *
 * @module @local/openrouter-free-models/constants
 */

/** Plugin id; also the loader entry id and the `plugin-data` directory name. */
export const PLUGIN_ID = 'openrouter-free-models'

/** Prefix every log line so the sync is greppable in the harness log. */
export const LOG_PREFIX = `[${PLUGIN_ID}]`

/** Provider route key this plugin maintains (the `providers` dict key). */
export const DEFAULT_PROVIDER_ROUTE = 'openrouter'

/** Group name shown in the model picker; '' keeps whatever the route already has. */
export const DEFAULT_DISPLAY_NAME = 'OpenRouter (free)'

/** OpenRouter's OpenAI-compatible endpoint. */
export const DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1'

/** Wire protocol every exposed model speaks. */
export const DEFAULT_API = 'openai-completions'

/** Credential reference resolved through `ctx.credentials`. */
export const DEFAULT_API_KEY_ENV = 'OPENROUTER_API_KEY'

/** Loader row id `dsh-llm-pi-ai` normally uses for its settings namespace. */
export const DEFAULT_SETTINGS_NAMESPACE = 'llm-pi-ai'

/** Package name of the pi-ai adapter row, used to find its entry id. */
export const PI_AI_PACKAGE_NAME = '@deepseek-ai/dsh-llm-pi-ai'

/** Largest delay `setTimeout` accepts without overflowing to 1ms. */
export const MAX_TIMER_DELAY_MS = 2_147_483_647

/**
 * Wire protocols this plugin may declare on the route. `dsh-llm-pi-ai`
 * validates the route's `api` against the protocols pi-ai ships; OpenRouter
 * serves chat completions, so the OpenAI Chat Completions spelling is the one
 * used by default.
 */
export const SUPPORTED_PROTOCOLS = Object.freeze([
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
])

/** A provider route key must be a non-empty token without path separators. */
export const PROVIDER_ROUTE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u

/** A credential reference is an environment-variable name. */
export const CREDENTIAL_REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u
