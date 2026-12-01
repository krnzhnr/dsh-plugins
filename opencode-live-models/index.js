/**
 * opencode-live-models — keep a declared DSH provider route in sync with the
 * live OpenCode Go gateway model list.
 *
 * The bundled pi-ai catalog is a build-time snapshot, so a model the gateway
 * adds after a DSH release never appears in the picker until the app updates.
 * This host plugin complements the catalog: on boot (and periodically) it
 * reads the live gateway listing, maps it onto DSH model profiles, subtracts
 * the ids the shipped `opencode-go` route already serves, and writes the
 * remainder into an extra declared route (`opencode-go-live`) through
 * `ctx.settings.update('llm-pi-ai', {providers: {…}})`. The profile patch is
 * the source of truth for provider routes, so the write hot-applies and the
 * model picker refreshes without a restart.
 *
 * Design constraints this file honours:
 *
 * - Nothing is fetched or written inside `apply()`: the first sync runs from a
 *   timer (`initialDelayMs`, default 5s) and every write happens outside the
 *   plugin-mount HMR transaction, whose nesting is rejected by the loader.
 * - Every failure path is a warning, never a throw: a gateway outage or a
 *   rejected settings write must not affect harness boot.
 * - A failed or empty fetch writes nothing; an empty model list is never
 *   written, and the existing route is left untouched.
 * - The route is compared with the live settings document before writing, so
 *   an unchanged sync is a no-op (no profile-patch churn).
 *
 * @module @local/opencode-live-models
 */

import { OPENCODE_SESSION_HEADER, PLUGIN_ID } from './lib/constants.js'
import { resolveOptions } from './lib/options.js'
import { createSynchronizer } from './lib/sync.js'

/** Cordis plugin name (shown in the loader and logs). */
export const name = PLUGIN_ID

/**
 * Only the settings service is a hard dependency: the write path is the whole
 * point. `llm`, `credentials`, `configEditor` and `profileContext` are looked
 * up defensively per sync, so a composition that mounts them later still
 * starts syncing instead of silently never applying.
 */
export const inject = ['settings']

/** @returns {boolean} whether `value` is a non-null object. */
function isObject(value) {
  return typeof value === 'object' && value !== null
}

/**
 * Isolated header waterfall hook.
 *
 * Two call shapes have to be supported because the event is dispatched as a
 * Cordis waterfall: the documented one hands the listener
 * `(request, headers, next)`, while the current dispatcher passes the request
 * as `this` and calls the listener with `(headers, next)`. The hook detects
 * which shape it got, always calls `next()` exactly once, and never lets its
 * own failure escape: the route's static `x-opencode-session` header remains
 * the fallback.
 *
 * @param {import('./lib/options.js').SyncOptions} options normalized options.
 * @returns {(this: unknown, ...args: unknown[]) => unknown} waterfall listener.
 */
export function createHeaderHook(options) {
  return function opencodeSessionHeaderHook(...args) {
    let result
    try {
      const next = args[args.length - 1]
      if (typeof next !== 'function') return args[0]?.set === undefined ? undefined : args[0]
      let request
      if (args.length >= 3 && isObject(args[0]) && typeof args[0].set !== 'function' && isObject(args[1]) && typeof args[1].set === 'function') {
        request = args[0]
      } else if (isObject(args[0]) && typeof args[0].set === 'function') {
        request = this
      }
      result = next()
      try {
        if (!isObject(request) || request.provider !== options.providerRoute) return result
        const session = typeof request.sessionId === 'string' && request.sessionId !== '' ? request.sessionId : options.sessionId
        if (session === '') return result
        const headers = isObject(result) && typeof result.set === 'function' ? result : args.find((value) => isObject(value) && typeof value.set === 'function')
        if (isObject(headers) && typeof headers.set === 'function') headers.set(OPENCODE_SESSION_HEADER, session)
      } catch {
        // The route's static header is the fallback; never fail a request here.
      }
      return result
    } catch (error) {
      if (result !== undefined) return result
      return undefined
    }
  }
}

/**
 * Plugin entry point.
 *
 * @param {object} ctx Cordis plugin context.
 * @param {unknown} config raw loader-row config from `cordis.patch.yml`.
 */
export function apply(ctx, config) {
  try {
    const options = resolveOptions(config)
    if (typeof ctx?.on === 'function') {
      try {
        ctx.on('llm-pi-ai/request-headers', createHeaderHook(options))
      } catch (error) {
        try {
          ctx.logger?.warn?.(`[${PLUGIN_ID}] could not register the request-header hook: ${error instanceof Error ? error.message : String(error)}`)
        } catch {
          // Logging is best-effort.
        }
      }
    }
    const synchronizer = createSynchronizer({ ctx, options })
    synchronizer.start()
  } catch (error) {
    try {
      ctx?.logger?.warn?.(`[${PLUGIN_ID}] failed to start: ${error instanceof Error ? error.message : String(error)}`)
    } catch {
      // apply() must never throw: a broken sync plugin must not break boot.
    }
  }
}
