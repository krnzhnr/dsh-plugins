/**
 * Read the live OpenCode Go gateway model listing.
 *
 * Read-only: a single authenticated `GET {baseURL}/models`, one retry on a
 * transient failure, a hard deadline per attempt and a bounded body. The API
 * key is never logged and never copied into any error message.
 *
 * @module @local/opencode-live-models/gateway
 */

import { MAX_RESPONSE_BYTES } from './constants.js'
import { isPlainObject, listingURL } from './options.js'

/** @typedef {{type: string, listingURL: string, at: number}} GatewayFailure */

/** A listing failure whose message is safe to log (no credential text). */
export class GatewayError extends Error {
  /**
   * @param {string} message safe diagnostic.
   * @param {{code?: string, retryable?: boolean, status?: number, cause?: unknown}} [details] failure details.
   */
  constructor(message, details = {}) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'GatewayError'
    this.code = details.code ?? 'GATEWAY_FAILED'
    this.retryable = details.retryable === true
    this.status = details.status
  }
}

/** Default no-op logger so the pure fetcher can be used without a harness. */
const SILENT = Object.freeze({
  info() {},
  warn() {},
  debug() {},
  error() {},
})

/**
 * Turn a fetch/network failure into a retryable GatewayError. Node's `fetch`
 * failures are TypeErrors with a `cause`; timeouts may be AbortError/TimeoutError.
 *
 * @param {unknown} error thrown value.
 * @param {string} url listing URL, safe to include.
 * @param {number} timeoutMs deadline that was in force.
 * @returns {GatewayError} classified failure.
 */
function networkFailure(error, url, timeoutMs) {
  const name = error instanceof Error ? error.name : ''
  const message = error instanceof Error ? error.message : String(error)
  const timedOut = name === 'TimeoutError' || name === 'AbortError' || /timeout|aborted/iu.test(message)
  if (timedOut) return new GatewayError(`listing request to ${url} timed out after ${timeoutMs}ms`, { code: 'GATEWAY_TIMEOUT', retryable: true, cause: error })
  const code = error instanceof Error && isPlainObject(error.cause) && typeof error.cause.code === 'string' ? error.cause.code : undefined
  return new GatewayError(`could not reach ${url}${code === undefined ? '' : ` (${code})`}`, { code: 'GATEWAY_UNREACHABLE', retryable: true, cause: error })
}

/**
 * Decide whether an HTTP status should be retried. Auth failures and other
 * client errors are deterministic: retrying cannot help, so one clean warning
 * is better than two failing requests.
 *
 * @param {number} status HTTP status.
 * @returns {boolean} whether a retry may succeed.
 */
function retryableStatus(status) {
  return status === 408 || status === 425 || status === 429 || status >= 500
}

/**
 * Extract listing entries from either envelope the gateway/pi-ai discovery
 * accepts: the standard OpenAI `data` array, or an enriched `models` map whose
 * property keys are the request-facing ids.
 *
 * @param {unknown} body parsed JSON body.
 * @returns {Record<string, unknown>[]|undefined} entries, or undefined when the body is not a listing.
 */
export function extractListingEntries(body) {
  if (!isPlainObject(body)) return undefined
  if (Array.isArray(body.data)) return body.data.filter((entry) => isPlainObject(entry))
  if (isPlainObject(body.models)) {
    const entries = []
    for (const [key, raw] of Object.entries(body.models)) {
      if (!isPlainObject(raw)) continue
      entries.push(typeof raw.id === 'string' && raw.id !== '' ? raw : { ...raw, id: key })
    }
    return entries
  }
  return undefined
}

/**
 * Fetch and parse the gateway model listing.
 *
 * @param {import('./options.js').SyncOptions} options normalized options.
 * @param {string} apiKey resolved credential value (never logged).
 * @param {object} [deps] test seams.
 * @param {typeof fetch} [deps.fetchImpl] fetch implementation.
 * @param {{info: Function, warn: Function, debug: Function}} [deps.logger] logger.
 * @param {number} [deps.attempts] attempts including the first (default 2 = one retry).
 * @param {(ms: number) => Promise<void>} [deps.sleep] delay between attempts.
 * @param {AbortSignal} [deps.signal] optional caller cancellation.
 * @returns {Promise<{entries: Record<string, unknown>[], url: string, status: number, fetchedAt: number}>} listing result.
 * @throws {GatewayError} when the listing cannot be read.
 */
export async function fetchGatewayListing(options, apiKey, deps = {}) {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch
  const logger = deps.logger ?? SILENT
  const attempts = Math.max(1, deps.attempts ?? 2)
  const sleep = deps.sleep ?? ((ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms)))
  const url = listingURL(options)
  /** @type {GatewayError|undefined} */
  let lastFailure

  for (let attempt = 1; attempt <= attempts; attempt++) {
    const timeoutSignal = AbortSignal.timeout(options.requestTimeoutMs)
    const signal = deps.signal === undefined ? timeoutSignal : AbortSignal.any([timeoutSignal, deps.signal])
    let response
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${apiKey}`,
        },
        signal,
      })
    } catch (error) {
      lastFailure = networkFailure(error, url, options.requestTimeoutMs)
      if (!lastFailure.retryable || attempt === attempts) break
      logger.debug(`listing attempt ${attempt} failed (${lastFailure.message}); retrying`)
      await sleep(options.retryDelayMs)
      continue
    }

    if (!response.ok) {
      lastFailure = new GatewayError(`gateway listing ${url} answered HTTP ${response.status}${response.status === 401 || response.status === 403 ? '; check the API key' : ''}`, {
        code: 'GATEWAY_HTTP',
        status: response.status,
        retryable: retryableStatus(response.status),
      })
      if (!lastFailure.retryable || attempt === attempts) break
      logger.debug(`listing attempt ${attempt} failed (${lastFailure.message}); retrying`)
      await sleep(options.retryDelayMs)
      continue
    }

    let text
    try {
      text = await response.text()
    } catch (error) {
      lastFailure = networkFailure(error, url, options.requestTimeoutMs)
      if (!lastFailure.retryable || attempt === attempts) break
      logger.debug(`reading the listing failed (${lastFailure.message}); retrying`)
      await sleep(options.retryDelayMs)
      continue
    }
    if (text.length > MAX_RESPONSE_BYTES) {
      throw new GatewayError(`gateway listing ${url} answered with more than ${MAX_RESPONSE_BYTES} bytes`, { code: 'GATEWAY_TOO_LARGE' })
    }
    let body
    try {
      body = JSON.parse(text)
    } catch {
      throw new GatewayError(`gateway listing ${url} did not answer with JSON`, { code: 'GATEWAY_BAD_JSON' })
    }
    const entries = extractListingEntries(body)
    if (entries === undefined) {
      throw new GatewayError(`gateway listing ${url} has neither a "data" array nor a "models" object`, { code: 'GATEWAY_BAD_SHAPE' })
    }
    return { entries, url, status: response.status, fetchedAt: Date.now() }
  }

  throw lastFailure ?? new GatewayError(`could not read the gateway listing ${url}`)
}
