/**
 * Reading OpenRouter's live catalogue and turning it into DSH model profiles.
 *
 * Two decisions live here and are unit-testable in isolation:
 *
 * 1. **What counts as free.** OpenRouter publishes a per-token price for every
 *    entry. A model is treated as free only when both the prompt and the
 *    completion price are exactly zero (and the optional per-request price is
 *    zero too). A missing or unparseable price block disqualifies the entry:
 *    exposing something whose price could not be read would be the one mistake
 *    this plugin exists to prevent.
 * 2. **What counts as chat.** OpenRouter also lists image, audio and video
 *    models, and some of those are free. A chat picker can only use entries
 *    that answer with text, so an entry is kept only when its declared output
 *    modalities are text and nothing else. An entry that declares no output
 *    modalities at all is kept, because the field postdates some entries and
 *    rejecting them would hide working models.
 *
 * @module @local/openrouter-free-models/listing
 */

import { isPositiveInt } from './options.js'

/** Parse a price field that OpenRouter encodes as a string, keeping 0 distinct from "unknown". */
function priceOf(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

/** The first usable positive integer among the candidates. */
function capacity(...candidates) {
  for (const candidate of candidates) {
    if (isPositiveInt(candidate)) return candidate
  }
  return undefined
}

/** The first non-empty string among the candidates. */
function label(...candidates) {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
  }
  return undefined
}

/**
 * The thinking levels this harness can offer, in escalation order.
 *
 * These are exactly the names OpenRouter uses in `reasoning.supported_efforts`
 * and in `reasoning.effort`, so a level passes through unchanged rather than
 * being translated — which is why every supported effort can be offered
 * instead of a conservative subset.
 */
const THINKING_LEVELS = Object.freeze(['minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

/**
 * The reasoning efforts one entry accepts, in the shape `dsh-llm-pi-ai` takes.
 *
 * OpenRouter publishes the authoritative answer per model, so nothing is
 * inferred from `supported_parameters`: `reasoning.supported_efforts` names the
 * accepted levels, and a model that omits the object has no configurable
 * reasoning at all. A model whose list is empty reasons without an adjustable
 * effort, and declaring levels for it would be a promise the endpoint rejects.
 *
 * `off` is offered only when `none` is among the accepted efforts. A model
 * that declares reasoning `mandatory` rejects `none`, and pi-ai can only
 * express "off" as `reasoning.effort: "none"`, so offering the choice there
 * would produce a request the model refuses; omitting `off` instead makes
 * pi-ai send no reasoning parameter when no effort is selected.
 *
 * @param {unknown} entry one catalogue entry.
 * @returns {Record<string, string>|undefined} the efforts dict, or undefined when nothing is configurable.
 */
export function reasoningEffortsOf(entry) {
  const declared = entry?.reasoning?.supported_efforts
  if (!Array.isArray(declared)) return undefined
  const offered = new Set(
    declared.filter((value) => typeof value === 'string').map((value) => value.toLowerCase()),
  )
  const offeredLevels = THINKING_LEVELS.filter((level) => offered.has(level))
  if (offeredLevels.length === 0) return undefined
  const efforts = {}
  if (offered.has('none')) efforts.off = 'none'
  for (const level of offeredLevels) efforts[level] = level
  return efforts
}

/**
 * Is this entry free to use?
 *
 * @param {unknown} entry one catalogue entry.
 * @returns {boolean} whether the entry costs nothing per token.
 */
export function isFreeEntry(entry) {
  const pricing = entry?.pricing
  if (pricing === null || typeof pricing !== 'object') return false
  const prompt = priceOf(pricing.prompt)
  const completion = priceOf(pricing.completion)
  if (prompt !== 0 || completion !== 0) return false
  // `request` is the per-call surcharge some entries publish; when present it
  // must be zero as well, or a "free" model still bills each request.
  const request = priceOf(pricing.request)
  if (request !== undefined && request !== 0) return false
  return true
}

/**
 * Can this entry answer a chat request?
 *
 * @param {unknown} entry one catalogue entry.
 * @returns {boolean} whether the entry produces text and only text.
 */
export function isChatEntry(entry) {
  const modalities = entry?.architecture?.output_modalities
  if (!Array.isArray(modalities) || modalities.length === 0) return true
  const declared = modalities
    .filter((value) => typeof value === 'string')
    .map((value) => value.toLowerCase())
  if (!declared.includes('text')) return false
  return declared.every((value) => value === 'text')
}

/**
 * The request modalities an entry accepts, in DSH's spelling.
 *
 * DSH models declare `text` and `image`; OpenRouter additionally lists `video`,
 * `audio` and `file`, which this harness has no request support for, so they
 * are not claimed. Declaring a modality the harness cannot send would be dead
 * weight; claiming one the endpoint refuses would fail mid-turn, so only
 * `image` is added beyond the `text` floor.
 *
 * @param {unknown} entry one catalogue entry.
 * @returns {string[]} modalities to declare on the model profile.
 */
export function inputModalities(entry) {
  const declared = entry?.architecture?.input_modalities
  if (!Array.isArray(declared)) return ['text']
  const supportsImage = declared.some(
    (value) => typeof value === 'string' && value.toLowerCase() === 'image',
  )
  return supportsImage ? ['text', 'image'] : ['text']
}

/**
 * Map one catalogue entry onto a `dsh-llm-pi-ai` model profile.
 *
 * Capacities are emitted only when the catalogue actually reports them: an
 * absent value must fall through to the route's own defaults rather than be
 * invented here. `maxTokens` is deliberately the model's reported output
 * capability; the caller may clamp it with the `maxTokensCap` option.
 *
 * @param {unknown} entry one catalogue entry.
 * @param {{maxTokensCap?: number, declareReasoning?: boolean}} [options] mapping options.
 * @returns {{id: string, name: string, contextWindow?: number, maxTokens?: number, input: string[], reasoningEfforts?: Record<string, string>}|undefined} profile, or undefined when the entry is unusable.
 */
export function toModelProfile(entry, options = {}) {
  const id = label(entry?.id)
  if (id === undefined) return undefined
  const name = label(entry?.name, entry?.display_name, entry?.displayName) ?? id
  const profile = { id, name, input: inputModalities(entry) }
  const contextWindow = capacity(
    entry?.context_length,
    entry?.context_window,
    entry?.contextWindow,
    entry?.top_provider?.context_length,
    entry?.limit?.context,
  )
  if (contextWindow !== undefined) profile.contextWindow = contextWindow
  const reportedMax = capacity(
    entry?.top_provider?.max_completion_tokens,
    entry?.max_completion_tokens,
    entry?.max_output_tokens,
    entry?.maxTokens,
    entry?.limit?.output,
  )
  if (reportedMax !== undefined) {
    const cap = isPositiveInt(options.maxTokensCap) ? options.maxTokensCap : undefined
    profile.maxTokens = cap === undefined ? reportedMax : Math.min(reportedMax, cap)
  }
  if (options.declareReasoning !== false) {
    const efforts = reasoningEffortsOf(entry)
    if (efforts !== undefined) profile.reasoningEfforts = efforts
  }
  return profile
}

/**
 * Select the free chat models from a raw `/models` reply.
 *
 * The result is sorted by id so an unchanged catalogue produces an unchanged
 * configuration: without that, provider-side reordering would rewrite the
 * profile patch on every sync.
 *
 * @param {unknown} entries raw catalogue entries.
 * @param {{freeOnly?: boolean, maxModels?: number, maxTokensCap?: number, declareReasoning?: boolean}} [options] selection options.
 * @returns {{models: object[], stats: {received: number, free: number, nonChat: number, paid: number, invalid: number, capped: boolean}}} selected profiles and a count breakdown.
 */
export function selectModels(entries, options = {}) {
  const list = Array.isArray(entries) ? entries : []
  const freeOnly = options.freeOnly !== false
  const maxModels = isPositiveInt(options.maxModels) ? options.maxModels : 0
  const stats = { received: list.length, free: 0, nonChat: 0, paid: 0, invalid: 0, capped: false }
  const selected = []
  for (const entry of list) {
    if (!isChatEntry(entry)) {
      stats.nonChat += 1
      continue
    }
    if (freeOnly && !isFreeEntry(entry)) {
      stats.paid += 1
      continue
    }
    const profile = toModelProfile(entry, options)
    if (profile === undefined) {
      stats.invalid += 1
      continue
    }
    if (freeOnly) stats.free += 1
    selected.push(profile)
  }
  selected.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
  if (maxModels > 0 && selected.length > maxModels) {
    stats.capped = true
    return { models: selected.slice(0, maxModels), stats }
  }
  return { models: selected, stats }
}

/**
 * Read the raw entries from a decoded `/models` reply.
 *
 * OpenRouter answers with `{ data: [...] }`. A compatible gateway may instead
 * answer with a `models` array or map, so both are accepted; anything else is
 * a protocol error rather than an empty catalogue, because reporting "no
 * models" would silently freeze the route.
 *
 * @param {unknown} body decoded JSON reply.
 * @returns {unknown[]} raw entries.
 * @throws {Error} when the reply is not a model listing.
 */
export function readListingEntries(body) {
  if (body !== null && typeof body === 'object') {
    const data = body.data
    if (Array.isArray(data)) return data
    const models = body.models
    if (Array.isArray(models)) return models
    if (models !== null && typeof models === 'object') {
      return Object.entries(models)
        .filter(([, value]) => value !== null && typeof value === 'object')
        .map(([key, value]) => ({ id: key, ...value }))
    }
  }
  throw new Error('the endpoint\'s model listing has neither a "data" array nor a "models" collection')
}

/**
 * Fetch the live catalogue.
 *
 * One retry covers a transient network blip; the request is bounded by
 * `requestTimeoutMs` through an `AbortController`, and the reply body is read
 * as text so a non-JSON answer produces a readable diagnostic instead of a
 * parse stack.
 *
 * @param {import('./options.js').SyncOptions} options normalized options.
 * @param {string} apiKey resolved credential value.
 * @param {{signal?: AbortSignal, logger?: {warn: Function, debug: Function}, sleep?: (ms: number) => Promise<void>, fetchImpl?: typeof fetch, listingURL: string}} deps dependencies.
 * @returns {Promise<unknown[]>} raw catalogue entries.
 */
export async function fetchListing(options, apiKey, deps) {
  const fetchImpl = deps.fetchImpl ?? fetch
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  const url = deps.listingURL
  let lastError
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) {
      deps.logger?.debug(`retrying ${url} after: ${lastError instanceof Error ? lastError.message : String(lastError)}`)
      if (options.retryDelayMs > 0) await sleep(options.retryDelayMs)
    }
    const controller = new AbortController()
    const forwardAbort = () => controller.abort()
    if (deps.signal !== undefined) {
      if (deps.signal.aborted) controller.abort()
      else deps.signal.addEventListener('abort', forwardAbort, { once: true })
    }
    const timer = setTimeout(() => controller.abort(), options.requestTimeoutMs)
    if (typeof timer?.unref === 'function') timer.unref()
    try {
      const response = await fetchImpl(url, {
        method: 'GET',
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${apiKey}`,
        },
        signal: controller.signal,
      })
      if (!response.ok) {
        throw new Error(`${url} answered ${response.status}${response.status === 401 || response.status === 403 ? '; check the API key' : ''}`)
      }
      const text = await response.text()
      let body
      try {
        body = JSON.parse(text)
      } catch {
        throw new Error(`${url} did not answer with JSON`)
      }
      return readListingEntries(body)
    } catch (error) {
      lastError = error
      if (deps.signal?.aborted) throw new Error('listing request aborted')
      // A 4xx is deterministic: retrying the same request cannot succeed.
      if (error instanceof Error && /answered 4\d\d/u.test(error.message)) break
    } finally {
      clearTimeout(timer)
      if (deps.signal !== undefined) deps.signal.removeEventListener('abort', forwardAbort)
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}
