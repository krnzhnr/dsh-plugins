/**
 * Gateway model entry -> DSH model profile mapping.
 *
 * The OpenCode Go gateway listing is substantially richer than a DSH model
 * profile, and `dsh-llm-pi-ai` accepts only a narrow set of fields on a
 * `models` entry (`id`, `name`, `contextWindow`, `maxTokens`, `input`,
 * `reasoningEfforts`, `compat`). Everything here is pure and deterministic so
 * it can be unit-tested and reused by the standalone repair tool.
 *
 * @module @local/opencode-live-models/models
 */

import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  DSH_MODALITIES,
  EFFORT_WIRE,
  THINKING_LEVELS,
} from './constants.js'
import { isPlainObject, isPositiveInt } from './options.js'

/**
 * @typedef {object} ModelProfile
 * @property {string} id request-facing model id.
 * @property {string} name human-readable model name.
 * @property {number} contextWindow context capacity in tokens.
 * @property {number} maxTokens output cap in tokens.
 * @property {('text'|'image')[]} input accepted input modalities.
 * @property {Record<string, string|null>} [reasoningEfforts] selectable reasoning levels.
 */

/** @returns {boolean} whether `value` is a non-empty string. */
export function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

/**
 * Whether a gateway entry is a model this plugin should expose.
 *
 * The gateway currently only lists chat models, but `type` is a documented
 * field and other model classes (embeddings, image generation) would break a
 * chat-adapter route, so non-chat types are skipped. A missing/blank `type`
 * is treated as `chat`: the listing is a chat gateway, and refusing an entry
 * because the server omits a label would silently drop new models.
 *
 * @param {unknown} entry one listing entry.
 * @param {string[]} modelTypes accepted types, lower-case; empty accepts all.
 * @returns {boolean} whether the entry is a chat model for this plugin.
 */
export function isExposedModel(entry, modelTypes) {
  if (!isPlainObject(entry) || !isNonEmptyString(entry.id)) return false
  const rawType = isNonEmptyString(entry.type) ? entry.type.trim().toLowerCase() : 'chat'
  return modelTypes.length === 0 || modelTypes.includes(rawType)
}

/**
 * Map the gateway's declared input modalities onto the two DSH modalities.
 *
 * DSH only models text and image ("audio/video/PDF attachments are not input
 * modalities of an LLM request in the harness"), so any `image` or `image/*`
 * declaration enables image input and text is always included. Under-claiming
 * is the safe direction: pi-ai refuses an image for a model whose profile does
 * not include `image`, while over-claiming fails after the message is durable.
 *
 * @param {unknown} entry one listing entry.
 * @returns {('text'|'image')[]} DSH input modalities.
 */
export function mapInputModalities(entry) {
  const declared = isPlainObject(entry) && isPlainObject(entry.modalities) && Array.isArray(entry.modalities.input) ? entry.modalities.input : []
  const hasImage = declared.some((modality) => {
    if (typeof modality !== 'string') return false
    const normalized = modality.trim().toLowerCase()
    return normalized === 'image' || normalized.startsWith('image/')
  })
  return hasImage ? [...DSH_MODALITIES] : ['text']
}

/**
 * Translate the gateway's reasoning-effort list into a DSH `reasoningEfforts`
 * dict.
 *
 * `dsh-llm-pi-ai` accepts only declared levels as keys and rejects a dict that
 * offers no level beyond `off`, so unknown spellings are skipped and a list
 * that resolves to nothing (or to `off` alone) yields no field at all — the
 * model then keeps the provider default instead of showing a control that
 * cannot change the request.
 *
 * @param {unknown} entry one listing entry.
 * @returns {Record<string, string|null>|undefined} the dict, or undefined.
 */
export function mapReasoningEfforts(entry) {
  const reasoning = isPlainObject(entry) && isPlainObject(entry.capabilities) ? entry.capabilities.reasoning : undefined
  if (!isPlainObject(reasoning) || reasoning.supported !== true) return undefined
  const declared = Array.isArray(reasoning.effort) ? reasoning.effort : []
  /** @type {Map<string, string|null>} */
  const mapped = new Map()
  for (const raw of declared) {
    if (typeof raw !== 'string') continue
    const wire = EFFORT_WIRE[raw.trim().toLowerCase()]
    if (wire === undefined) continue
    mapped.set(wire[0], wire[1])
  }
  if (![...mapped.keys()].some((level) => level !== 'off')) return undefined
  /** @type {Record<string, string|null>} */
  const ordered = {}
  for (const level of THINKING_LEVELS) {
    if (!mapped.has(level)) continue
    ordered[level] = mapped.get(level) ?? null
  }
  return ordered
}

/**
 * Map one gateway entry onto a DSH model profile.
 *
 * Capacities fall back to the harness's own documented defaults rather than a
 * guess at the endpoint (1M context, 128k output), and both are clamped to
 * positive integers because `dsh-llm-pi-ai` rejects anything else before the
 * settings write lands.
 *
 * @param {Record<string, unknown>} entry one listing entry with a usable id.
 * @returns {ModelProfile} the model profile.
 */
export function toModelProfile(entry) {
  const id = String(entry.id).trim()
  const name = isNonEmptyString(entry.name) ? entry.name.trim() : id
  const limit = isPlainObject(entry.limit) ? entry.limit : {}
  const contextWindow = isPositiveInt(limit.context) ? Math.trunc(limit.context) : DEFAULT_CONTEXT_WINDOW
  const declaredOutput = isPositiveInt(limit.output) ? Math.trunc(limit.output) : DEFAULT_MAX_TOKENS
  const maxTokens = Math.max(1, declaredOutput)
  const input = mapInputModalities(entry)
  const reasoningEfforts = mapReasoningEfforts(entry)
  return {
    id,
    name,
    contextWindow,
    maxTokens,
    input,
    ...(reasoningEfforts === undefined ? {} : { reasoningEfforts }),
  }
}

/**
 * Map a whole listing into profiles, skipping non-chat and malformed entries,
 * de-duplicating by id and sorting by id.
 *
 * Sorting makes the generated route config byte-stable: a gateway that
 * reorders its listing does not rewrite the profile patch, which keeps the
 * sync idempotent and the diff empty when nothing actually changed.
 *
 * @param {unknown} entries raw listing entries (`data` array or `models` map values).
 * @param {unknown[]} [modelTypes] accepted types; defaults to chat-only at the caller.
 * @returns {{models: ModelProfile[], stats: {received: number, nonChat: number, invalid: number, duplicates: number}}} mapped result.
 */
export function mapGatewayModels(entries, modelTypes = ['chat']) {
  const list = Array.isArray(entries) ? entries : []
  const acceptedTypes = Array.isArray(modelTypes) ? modelTypes : ['chat']
  /** @type {ModelProfile[]} */
  const models = []
  const seen = new Set()
  let nonChat = 0
  let invalid = 0
  let duplicates = 0
  for (const entry of list) {
    if (!isPlainObject(entry) || !isNonEmptyString(entry.id)) {
      invalid++
      continue
    }
    if (!isExposedModel(entry, acceptedTypes)) {
      nonChat++
      continue
    }
    const profile = toModelProfile(entry)
    if (profile.id === '') {
      invalid++
      continue
    }
    if (seen.has(profile.id)) {
      duplicates++
      continue
    }
    seen.add(profile.id)
    models.push(profile)
  }
  models.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
  return {
    models,
    stats: { received: list.length, nonChat, invalid, duplicates },
  }
}
