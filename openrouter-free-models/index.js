/**
 * openrouter-free-models — keep the `openrouter` provider route in sync with
 * the live OpenRouter catalogue, exposing only models that cost nothing.
 *
 * The bundled pi-ai catalogue is a build-time snapshot, so it shows whatever
 * OpenRouter offered on the DSH release date: paid and free models mixed
 * together, and none of the models published since. This host plugin replaces
 * that snapshot for the route with the live answer: on mount (and periodically)
 * it reads OpenRouter's `/models` listing, keeps the entries that are both free
 * and chat-capable, maps them onto DSH model profiles, and writes them into the
 * route through `ctx.settings.update('llm-pi-ai', {providers: {openrouter: …}})`.
 * The profile patch is the source of truth for provider routes, so the write
 * hot-applies and the model picker refreshes without a restart or an app update.
 *
 * Design constraints this file honours:
 *
 * - Nothing is fetched or written inside `apply()`: the first sync runs from a
 *   timer (`initialDelayMs`, default 6s) and every write happens outside the
 *   plugin-mount HMR transaction, whose nesting the loader rejects.
 * - Every failure path is a warning, never a throw: an OpenRouter outage or a
 *   rejected settings write must not affect harness boot.
 * - A failed or empty fetch writes nothing; an empty model list is never
 *   written, and the existing route is left untouched.
 * - The route is compared with the live settings document before writing, so an
 *   unchanged catalogue is a no-op (no profile-patch churn).
 *
 * @module @local/openrouter-free-models
 */

import { PLUGIN_ID } from './lib/constants.js'
import { resolveOptions } from './lib/options.js'
import { createSynchronizer } from './lib/sync.js'

/** Cordis plugin name (shown in the loader and logs). */
export const name = PLUGIN_ID

/**
 * Only the settings service is a hard dependency: the write path is the whole
 * point. `credentials`, `llm`, `configEditor` and `profileContext` are looked up
 * defensively per sync, so a composition that mounts them later still starts
 * syncing instead of silently never applying.
 */
export const inject = ['settings']

/**
 * Plugin entry point.
 *
 * @param {object} ctx Cordis plugin context.
 * @param {unknown} config raw loader-row config from `cordis.patch.yml`.
 */
export function apply(ctx, config) {
  try {
    const options = resolveOptions(config)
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
