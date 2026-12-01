/**
 * Shared vocabulary for the OpenCode Go live-model sync plugin.
 *
 * Kept in one module so the runtime plugin, the standalone repair tool
 * (`bin/sync-apply.mjs`), the smoke test, and the unit tests all agree on the
 * same defaults and validation rules.
 *
 * @module @local/opencode-live-models/constants
 */

/** Plugin id used in loader rows, the profile patch and log lines. */
export const PLUGIN_ID = 'opencode-live-models'

/** Prefix every log line of this plugin uses. */
export const LOG_PREFIX = '[opencode-live-models]'

/** Provider route key of the route this plugin maintains. */
export const DEFAULT_PROVIDER_ROUTE = 'opencode-go-live'

/** Route display name shown as the provider group in the model picker. */
export const DEFAULT_DISPLAY_NAME = 'OpenCode Go (live)'

/** OpenAI-compatible base URL of the OpenCode Go gateway. */
export const DEFAULT_BASE_URL = 'https://opencode.ai/inference/go/openai/v1'

/** Credential reference the route (and the sync itself) resolves. */
export const DEFAULT_API_KEY_ENV = 'OPENCODE_GO_API_KEY'

/** Configurable route whose stale installed catalog the live route complements. */
export const DEFAULT_SOURCE_ROUTE = 'opencode-go'

/** Stable routing header the OpenCode Go gateway expects on every request. */
export const OPENCODE_SESSION_HEADER = 'x-opencode-session'

/** Stable session value used as the static route header. */
export const DEFAULT_SESSION_ID = 'ses_dsh_opencode_live'

/** Wire protocol the declared route speaks. */
export const DEFAULT_API = 'openai-completions'

/** Wire protocols `dsh-llm-pi-ai` can serve for a hand-declared route. */
export const SUPPORTED_PROTOCOLS = Object.freeze(['openai-completions', 'openai-responses', 'anthropic-messages'])

/** Every input modality a DSH model profile may declare. */
export const DSH_MODALITIES = Object.freeze(['text', 'image'])

/** Every reasoning level a DSH model profile may declare, in escalation order. */
export const THINKING_LEVELS = Object.freeze(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

/**
 * Gateway reasoning-effort spelling -> DSH reasoningEfforts entry.
 *
 * `none` means "not thinking" and is the only level whose wire value may be
 * empty in `dsh-llm-pi-ai` (`off: null` means "send nothing"). Every other
 * level must carry the exact value dispatch sends; the gateway uses the same
 * spelling as DSH, so the value is the level itself.
 */
export const EFFORT_WIRE = Object.freeze({
  none: Object.freeze(['off', null]),
  minimal: Object.freeze(['minimal', 'minimal']),
  low: Object.freeze(['low', 'low']),
  medium: Object.freeze(['medium', 'medium']),
  high: Object.freeze(['high', 'high']),
  xhigh: Object.freeze(['xhigh', 'xhigh']),
  max: Object.freeze(['max', 'max']),
})

/** Fallback context window for a gateway entry that declares none. */
export const DEFAULT_CONTEXT_WINDOW = 1_000_000

/** Fallback output cap for a gateway entry that declares none. */
export const DEFAULT_MAX_TOKENS = 128_000

/** Credential references are POSIX shell identifiers (same grammar as DSH). */
export const CREDENTIAL_REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u

/** Provider route keys are loader dict keys; keep them boring and addressable. */
export const PROVIDER_ROUTE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u

/** Model ids key a dict on the DSH side; require a non-empty printable token. */
export const MODEL_ID_PATTERN = /^[^\s#/]+$/u

/** Upper bound on a listing body we are willing to parse. */
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024

/** Largest delay `setTimeout` accepts without overflowing. */
export const MAX_TIMER_DELAY_MS = 2_147_483_647
