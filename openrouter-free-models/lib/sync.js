/**
 * Sync orchestration: OpenRouter catalogue -> free model profiles -> the
 * `openrouter` provider route.
 *
 * The engine is written against a small slice of the Cordis context
 * (`ctx.get`, `ctx.effect`, `ctx.logger`) and takes its network reader as a
 * dependency, so the decision logic is testable with a fake harness. Every
 * cycle is best effort: no failure path throws out of a timer, an empty listing
 * is never written, and the generated config is validated before the attempt.
 *
 * @module @local/openrouter-free-models/sync
 */

import { mkdirSync, readFileSync, renameSync, watch as fsWatch, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'

import { LOG_PREFIX, MAX_TIMER_DELAY_MS, PLUGIN_ID, PI_AI_PACKAGE_NAME } from './constants.js'
import { fetchListing, selectModels } from './listing.js'
import { isPlainObject, listingURL } from './options.js'
import { buildRouteConfig, diffModelIds, routeNeedsWrite, validateRouteConfig } from './route.js'

/** @typedef {import('./options.js').SyncOptions} SyncOptions */

/**
 * @typedef {object} SyncSummary
 * @property {boolean} ok whether the cycle completed without a handled failure.
 * @property {string} [reason] machine reason when nothing was written.
 * @property {string} [error] human-readable error for the status file.
 * @property {string} trigger which trigger ran this cycle.
 * @property {number} [fetched] catalogue entries received.
 * @property {number} [exposed] free chat models selected.
 * @property {string[]} [added] ids added to the route.
 * @property {string[]} [removed] ids removed from the route.
 * @property {boolean} [changed] whether the route config was written.
 */

/** Return a service registered on the Cordis context, without throwing. */
function serviceOf(ctx, name) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get(name) : undefined
  } catch {
    return undefined
  }
}

/** Safe, single-line diagnostic text from a thrown value. */
export function describeError(error) {
  const message = error instanceof Error && typeof error.message === 'string' ? error.message : String(error)
  return message.length > 400 ? `${message.slice(0, 397)}...` : message
}

/** Sleep helper used between retries; overridable in tests. */
function defaultSleep(ms) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms))
}

/**
 * Run `operation` outside the HMR transaction that mounted this plugin.
 *
 * `settings.update` reaches the settings service, whose config editor wraps its
 * write in `hmr.runExclusive(...)`. That method rejects with *"HMR transactions
 * cannot be nested"* whenever it is called from a context that is already
 * inside a transaction — and `runExclusive` tracks that with an
 * `AsyncLocalStorage`, whose context is inherited by every timer, watcher and
 * promise continuation created inside it. A plugin loaded by HMR (which is how
 * installing a bundle mounts it) therefore cannot write settings from any timer
 * it schedules during `apply()`, no matter how late that timer fires.
 *
 * DSH solves the same problem for its own config watchers by running the
 * registration through `AsyncLocalStorage.exit(...)`, and this does the same:
 * the timers and watchers created here are rooted outside the store, so the
 * write that eventually runs is not nested. The escape is guarded because the
 * HMR store is an implementation detail: when it is absent or shaped
 * differently, the operation runs unwrapped, which is correct for a plugin
 * mounted at boot.
 *
 * @param {object} ctx Cordis plugin context.
 * @param {() => void} operation work to root outside the HMR transaction.
 * @returns {void}
 */
function detachFromHmr(ctx, operation) {
  let store
  try {
    const hmr = typeof ctx?.get === 'function' ? ctx.get('hmr') : undefined
    store = hmr?.executing
  } catch {
    store = undefined
  }
  if (store !== undefined && typeof store.exit === 'function') {
    try {
      store.exit(operation)
      return
    } catch {
      // Fall through to the plain call.
    }
  }
  operation()
}

/**
 * Normalize a logger so the engine can call {info,warn,debug} whether it was
 * handed `ctx.logger` or a double that implements only some methods.
 *
 * @param {unknown} logger logger candidate.
 * @returns {{info: Function, warn: Function, debug: Function}} logger facade.
 */
function loggerOf(logger) {
  const call = (method) => (message) => {
    const target = logger && typeof logger[method] === 'function' ? logger[method] : undefined
    if (target === undefined) return
    try {
      target.call(logger, `${LOG_PREFIX} ${message}`)
    } catch {
      // Logging must never break the sync.
    }
  }
  return { info: call('info'), warn: call('warn'), debug: call('debug') }
}

/**
 * Resolve the DSH home directory (where `plugin-data` lives).
 *
 * @param {object} ctx Cordis context.
 * @returns {string|undefined} absolute home path when one can be determined.
 */
export function resolveDshHome(ctx) {
  const profile = serviceOf(ctx, 'profileContext')
  if (profile !== undefined && typeof profile.home === 'string' && profile.home !== '') return profile.home
  const env = typeof process !== 'undefined' && process.env !== undefined ? process.env : {}
  if (typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim() !== '') return env.DSH_HOME.trim()
  try {
    return join(homedir(), '.dsh')
  } catch {
    return undefined
  }
}

/**
 * Resolve the status document path.
 *
 * @param {object} ctx Cordis context.
 * @returns {string} absolute path, or '' when no home could be determined.
 */
export function resolveStatusFile(ctx) {
  const home = resolveDshHome(ctx)
  return home === undefined ? '' : join(home, 'plugin-data', PLUGIN_ID, 'status.json')
}

/**
 * Resolve the manual refresh trigger path.
 *
 * @param {object} ctx Cordis context.
 * @param {SyncOptions} options normalized options.
 * @returns {string} absolute trigger file path, or '' when watching is disabled.
 */
export function resolveTriggerFile(ctx, options) {
  if (options.watchTrigger === false) return ''
  if (typeof options.triggerFile === 'string' && options.triggerFile !== '') {
    return isAbsolute(options.triggerFile) ? options.triggerFile : join(resolveDshHome(ctx) ?? homedir(), options.triggerFile)
  }
  const home = resolveDshHome(ctx)
  return home === undefined ? '' : join(home, 'plugin-data', PLUGIN_ID, 'refresh.request')
}

/**
 * Locate the settings namespace of the `dsh-llm-pi-ai` entry.
 *
 * The namespace is the loader row id, normally `llm-pi-ai` but discovered
 * rather than assumed: a profile that renames the row would otherwise strand
 * the write. The config editor exposes the running rows; the llm directory and
 * the settings document are fallbacks.
 *
 * @param {object} ctx Cordis context.
 * @param {SyncOptions} options normalized options.
 * @returns {string|undefined} the namespace, when one could be discovered.
 */
export function discoverSettingsNamespace(ctx, options) {
  if (typeof options.settingsNamespace === 'string' && options.settingsNamespace !== '') return options.settingsNamespace

  const editor = serviceOf(ctx, 'configEditor')
  try {
    const rows = typeof editor?.entries === 'function' ? editor.entries() : []
    const match =
      rows.find((row) => row?.options?.name === PI_AI_PACKAGE_NAME) ??
      rows.find((row) => typeof row?.options?.id === 'string' && row.options.id.endsWith('llm-pi-ai'))
    if (typeof match?.options?.id === 'string' && match.options.id !== '') return match.options.id
  } catch {
    // Fall through to the directory/document probes.
  }

  const llm = serviceOf(ctx, 'llm')
  try {
    const directory = typeof llm?.listConfigurableProviders === 'function' ? llm.listConfigurableProviders() : []
    const entry = directory.find((row) => row?.provider === options.providerRoute)
    if (typeof entry?.settingsNs === 'string' && entry.settingsNs !== '') return entry.settingsNs
  } catch {
    // Fall through to the settings document probe.
  }

  const settings = serviceOf(ctx, 'settings')
  try {
    const descriptors = typeof settings?.describe === 'function' ? settings.describe() : []
    const match = descriptors.find((descriptor) => {
      const providers = descriptor?.value?.providers
      return isPlainObject(providers) && Object.hasOwn(providers, options.providerRoute)
    })
    if (typeof match?.ns === 'string' && match.ns !== '') return match.ns
  } catch {
    // Nothing discoverable yet.
  }
  return undefined
}

/**
 * Read the route as currently stored, from the settings document.
 *
 * @param {object} ctx Cordis context.
 * @param {string} namespace settings namespace of the pi-ai entry.
 * @param {string} routeKey provider route key.
 * @returns {{known: boolean, route?: Record<string, unknown>}} current route, when readable.
 */
export function readCurrentRoute(ctx, namespace, routeKey) {
  const settings = serviceOf(ctx, 'settings')
  if (settings === undefined || typeof settings.describe !== 'function') return { known: false }
  try {
    const descriptor = settings.describe().find((entry) => entry?.ns === namespace)
    const providers = descriptor?.value?.providers
    if (!isPlainObject(providers)) return { known: true }
    const route = providers[routeKey]
    return isPlainObject(route) ? { known: true, route } : { known: true }
  } catch {
    return { known: false }
  }
}

/**
 * Create the sync engine for one plugin instance.
 *
 * @param {object} deps dependencies.
 * @param {object} deps.ctx Cordis plugin context.
 * @param {SyncOptions} deps.options normalized options.
 * @param {unknown} [deps.logger] logger (defaults to `ctx.logger`).
 * @param {typeof fetchListing} [deps.fetchListing] listing reader seam.
 * @param {typeof fsWatch} [deps.watch] directory watcher seam.
 * @param {(ms: number) => Promise<void>} [deps.sleep] delay seam.
 * @returns {{start: Function, runSync: Function, dispose: Function, status: Function}} engine handle.
 */
export function createSynchronizer(deps) {
  const ctx = deps.ctx
  const options = deps.options
  const logger = loggerOf(deps.logger ?? (ctx !== null && typeof ctx === 'object' ? ctx.logger : undefined) ?? serviceOf(ctx, 'logger'))
  const sleep = deps.sleep ?? defaultSleep
  const fetchListingImpl = deps.fetchListing ?? fetchListing
  const watch = deps.watch ?? fsWatch

  const state = {
    disposed: false,
    started: false,
    timer: null,
    triggerTimer: null,
    watcher: null,
    running: false,
    namespace: undefined,
    abort: undefined,
    lastSummary: undefined,
    /** Last cycle that actually changed the route, carried across restarts. */
    lastChange: undefined,
    triggerFile: '',
    statusFile: '',
    lastSuccessAt: null,
  }
  const warned = new Set()

  state.statusFile = resolveStatusFile(ctx)
  if (state.statusFile !== '') readPreviousStatus()

  /** Human-readable text for a machine reason. */
  function statusErrorMessage(summary) {
    if (typeof summary.error === 'string' && summary.error !== '') return summary.error
    switch (summary.reason) {
      case 'disabled':
        return 'plugin disabled by config (enabled: false)'
      case 'no-settings':
        return 'settings service is not available in this composition'
      case 'no-credentials':
        return 'no credentials service is mounted'
      case 'credential-error':
        return `could not resolve credential ${options.apiKeyEnv}`
      case 'missing-key':
        return `credential ${options.apiKeyEnv} is not set`
      case 'listing-failed':
        return 'could not read the live OpenRouter model list'
      case 'empty-listing':
        return 'the live listing had no free chat models; the route was left unchanged'
      case 'no-namespace':
        return `could not discover the settings namespace of ${PI_AI_PACKAGE_NAME}`
      case 'invalid-route':
        return 'the generated route config was rejected by local validation'
      case 'write-failed':
        return 'writing the route into the profile patch failed'
      case 'disposed':
        return 'plugin disposed before the sync finished'
      default:
        return typeof summary.reason === 'string' ? summary.reason : 'sync did not complete'
    }
  }

  /** Publish the observable status document; best effort, never throws. */
  function publishStatus(summary, markSuccess = summary.ok === true) {
    if (state.statusFile === '') return
    try {
      if (markSuccess) state.lastSuccessAt = new Date().toISOString()
      // Only a cycle that rewrote the route says what appeared or disappeared;
      // remembering it is what lets a reader answer "did anything new show up
      // since I last looked?" from the status file alone.
      if (summary.changed === true) {
        state.lastChange = {
          at: new Date().toISOString(),
          added: Array.isArray(summary.added) ? summary.added : [],
          removed: Array.isArray(summary.removed) ? summary.removed : [],
        }
      }
      const document = {
        updatedAt: new Date().toISOString(),
        ok: summary.ok === true,
        lastSuccessAt: state.lastSuccessAt,
        lastChangedAt: state.lastChange?.at ?? null,
        lastAdded: state.lastChange?.added ?? [],
        lastRemoved: state.lastChange?.removed ?? [],
        fetched: Number.isInteger(summary.fetched) ? summary.fetched : 0,
        exposed: Number.isInteger(summary.exposed) ? summary.exposed : 0,
        added: Array.isArray(summary.added) ? summary.added : [],
        removed: Array.isArray(summary.removed) ? summary.removed : [],
        written: summary.changed === true,
        error: summary.ok === true ? null : statusErrorMessage(summary),
      }
      const directory = dirname(state.statusFile)
      mkdirSync(directory, { recursive: true })
      const temporary = join(directory, `.status-${process.pid}-${Date.now()}.tmp`)
      writeFileSync(temporary, `${JSON.stringify(document, null, 2)}\n`, 'utf8')
      renameSync(temporary, state.statusFile)
    } catch (error) {
      logger.debug(`could not write the status file: ${describeError(error)}`)
    }
  }

  /** Read the previous status file, to preserve `lastSuccessAt` and the last change across restarts. */
  function readPreviousStatus() {
    try {
      const parsed = JSON.parse(readFileSync(state.statusFile, 'utf8'))
      if (typeof parsed?.lastSuccessAt === 'string' && parsed.lastSuccessAt !== '') state.lastSuccessAt = parsed.lastSuccessAt
      if (typeof parsed?.lastChangedAt === 'string' && parsed.lastChangedAt !== '') {
        state.lastChange = {
          at: parsed.lastChangedAt,
          added: Array.isArray(parsed.lastAdded) ? parsed.lastAdded : [],
          removed: Array.isArray(parsed.lastRemoved) ? parsed.lastRemoved : [],
        }
      }
    } catch {
      // No previous status.
    }
  }

  /** Log a warning once per process for a repeated condition. */
  const warnOnce = (key, message) => {
    if (warned.has(key)) return
    warned.add(key)
    logger.warn(message)
  }

  /** Resolve services, polling briefly while the composition settles after boot. */
  async function resolveServices() {
    let settings
    for (let attempt = 0; attempt < 5; attempt++) {
      settings = serviceOf(ctx, 'settings')
      if (settings !== undefined) break
      if (state.disposed) break
      await sleep(2_000)
    }
    return { settings, credentials: serviceOf(ctx, 'credentials') }
  }

  /** Write the route, retrying once on a stale-revision conflict. */
  async function writeRoute(settings, namespace, routeConfig) {
    const patch = { providers: { [options.providerRoute]: routeConfig } }
    try {
      await settings.update(namespace, patch)
      return
    } catch (error) {
      const conflict = error?.code === 'SETTINGS_CONFLICT' || /changed since it was read|SETTINGS_CONFLICT/u.test(describeError(error))
      if (!conflict) throw error
      logger.warn(`settings namespace "${namespace}" changed while syncing; retrying the write once`)
      await sleep(250)
      await settings.update(namespace, patch)
    }
  }

  /** One full sync cycle. Never throws. */
  async function syncOnce(trigger) {
    /** @type {SyncSummary} */
    const summary = { ok: false, trigger }
    if (!options.enabled) {
      summary.reason = 'disabled'
      return summary
    }
    const { settings, credentials } = await resolveServices()
    if (settings === undefined || typeof settings.update !== 'function') {
      warnOnce('no-settings', 'settings service is not available; the model sync is disabled until the composition mounts it')
      summary.reason = 'no-settings'
      return summary
    }
    if (credentials === undefined || typeof credentials.resolve !== 'function') {
      warnOnce('no-credentials', 'no credentials service is mounted; cannot resolve the OpenRouter API key')
      summary.reason = 'no-credentials'
      return summary
    }

    let credential
    try {
      credential = await credentials.resolve(options.apiKeyEnv)
    } catch (error) {
      logger.warn(`resolving credential ${options.apiKeyEnv} failed: ${describeError(error)}`)
      summary.reason = 'credential-error'
      return summary
    }
    const apiKey = typeof credential?.value === 'string' ? credential.value.trim() : ''
    if (apiKey === '') {
      warnOnce('missing-key', `credential ${options.apiKeyEnv} is not set; leaving the current route unchanged`)
      summary.reason = 'missing-key'
      return summary
    }

    let entries
    const abort = new AbortController()
    state.abort = abort
    try {
      entries = await fetchListingImpl(options, apiKey, {
        logger,
        signal: abort.signal,
        sleep,
        listingURL: listingURL(options),
      })
    } catch (error) {
      if (!state.disposed) {
        logger.warn(`could not read the live OpenRouter model list: ${describeError(error)}; keeping the current route unchanged`)
      }
      summary.reason = 'listing-failed'
      return summary
    } finally {
      state.abort = undefined
    }
    if (state.disposed) {
      summary.reason = 'disposed'
      return summary
    }

    const { models, stats } = selectModels(entries, {
      freeOnly: options.freeOnly,
      maxModels: options.maxModels,
      maxTokensCap: options.maxTokensCap,
      declareReasoning: options.declareReasoning,
    })
    summary.fetched = stats.received
    summary.exposed = models.length
    if (models.length === 0) {
      logger.warn(
        `the live listing had no usable models (${stats.received} entries, ${stats.nonChat} not chat, ${stats.paid} not free, ${stats.invalid} malformed); keeping the current route unchanged`,
      )
      summary.reason = 'empty-listing'
      return summary
    }

    const namespace = state.namespace ?? discoverSettingsNamespace(ctx, options)
    if (namespace !== undefined) state.namespace = namespace
    if (namespace === undefined) {
      warnOnce('no-namespace', `could not discover the settings namespace of ${PI_AI_PACKAGE_NAME}; is the pi-ai adapter installed?`)
      summary.reason = 'no-namespace'
      return summary
    }

    const current = readCurrentRoute(ctx, namespace, options.providerRoute)
    const previousIds = Array.isArray(current.route?.models)
      ? current.route.models.map((model) => (isPlainObject(model) ? model.id : undefined)).filter((id) => typeof id === 'string')
      : undefined

    const routeConfig = buildRouteConfig(options, models, current.route)
    const validation = validateRouteConfig(routeConfig)
    if (!validation.ok) {
      logger.warn(`the generated route config is not acceptable to dsh-llm-pi-ai (${validation.errors.slice(0, 4).join('; ')}); refusing to write`)
      summary.reason = 'invalid-route'
      return summary
    }

    if (!routeNeedsWrite(current.route, routeConfig)) {
      logger.info(`sync(${trigger}): fetched=${stats.received} exposed=${models.length} written=no reason=route-already-current`)
      summary.ok = true
      summary.changed = false
      summary.added = []
      summary.removed = []
      return summary
    }

    if (options.dryRun) {
      logger.info(`sync(${trigger}): fetched=${stats.received} exposed=${models.length} written=no reason=dry-run ids=[${models.map((model) => model.id).join(',')}]`)
      summary.ok = true
      summary.changed = false
      summary.reason = 'dry-run'
      return summary
    }

    try {
      await writeRoute(settings, namespace, routeConfig)
    } catch (error) {
      const detail = describeError(error)
      // The one failure a restart, not a retry, resolves: the sync is running
      // inside the HMR transaction that mounted the plugin, so every settings
      // write from here on is refused. Name it instead of retrying silently.
      const nested = /HMR transactions cannot be nested/u.test(detail)
      logger.warn(
        `writing route "${options.providerRoute}" into settings namespace "${namespace}" failed: ${detail}; the profile was left unchanged`
        + `${nested ? ' (restart the app once so the plugin mounts outside the HMR transaction)' : ''}`,
      )
      summary.reason = 'write-failed'
      summary.error = `writing the route into profile entry "${namespace}" failed: ${detail}`
        + `${nested ? '; restart the app once so the plugin mounts outside the HMR transaction' : ''}`
      return summary
    }

    const { added, removed } = diffModelIds(previousIds, models)
    logger.info(
      `sync(${trigger}): fetched=${stats.received} exposed=${models.length} (${stats.paid} paid hidden, ${stats.nonChat} not chat) added=[${added.join(',')}] removed=[${removed.join(',')}] written=yes`,
    )
    summary.ok = true
    summary.changed = true
    summary.added = added
    summary.removed = removed
    return summary
  }

  /**
   * Run one sync, serialized against overlapping triggers.
   *
   * @param {string} [trigger] trigger label for logs.
   * @returns {Promise<SyncSummary>} summary of the cycle.
   */
  async function runSync(trigger = 'manual') {
    if (state.disposed) return { ok: false, reason: 'disposed', trigger }
    if (state.running) {
      logger.debug(`sync(${trigger}) skipped: another sync is already running`)
      return { ok: false, reason: 'busy', trigger }
    }
    state.running = true
    let summary
    try {
      summary = await syncOnce(trigger)
    } catch (error) {
      logger.warn(`unexpected sync failure: ${describeError(error)}`)
      summary = { ok: false, reason: 'error', error: describeError(error), trigger }
    } finally {
      state.running = false
    }
    state.lastSummary = summary
    publishStatus(summary)
    return summary
  }

  /** Schedule the next periodic cycle. */
  function scheduleNext(delayMs, trigger) {
    if (state.disposed) return
    const delay = Math.max(0, Math.min(Math.trunc(delayMs), MAX_TIMER_DELAY_MS))
    state.timer = setTimeout(() => {
      state.timer = null
      if (state.disposed) return
      void runSync(trigger).then((summary) => {
        if (state.disposed) return
        const nextMs = summary.ok ? options.refreshMinutes * 60_000 : options.failureRetryMinutes * 60_000
        scheduleNext(nextMs, 'interval')
      })
    }, delay)
    if (typeof state.timer?.unref === 'function') state.timer.unref()
  }

  /** Debounced forced sync from the trigger-file watcher. */
  function scheduleTriggeredSync() {
    if (state.disposed) return
    if (state.triggerTimer !== null) clearTimeout(state.triggerTimer)
    state.triggerTimer = setTimeout(() => {
      state.triggerTimer = null
      if (state.disposed) return
      logger.debug('trigger file changed; forcing a sync')
      void runSync('trigger')
    }, options.triggerDebounceMs)
    if (typeof state.triggerTimer?.unref === 'function') state.triggerTimer.unref()
  }

  /** Watch the trigger file's directory; tolerate a missing directory by creating it. */
  function startTriggerWatcher() {
    if (options.watchTrigger === false) return
    const triggerFile = resolveTriggerFile(ctx, options)
    if (triggerFile === '') {
      logger.debug('trigger-file watching is disabled (no DSH home could be determined)')
      return
    }
    state.triggerFile = triggerFile
    try {
      mkdirSync(dirname(triggerFile), { recursive: true })
      const name = basename(triggerFile)
      const watcher = watch(dirname(triggerFile), { persistent: false }, (_event, changedName) => {
        if (changedName === null || changedName === undefined || String(changedName) === name) scheduleTriggeredSync()
      })
      if (typeof watcher?.on === 'function') watcher.on('error', (error) => logger.warn(`trigger-file watcher failed: ${describeError(error)}`))
      state.watcher = watcher
      logger.debug(`trigger file: ${triggerFile} (write/touch it to force a sync)`)
    } catch (error) {
      logger.warn(`could not watch trigger file ${triggerFile}: ${describeError(error)}; periodic sync keeps running`)
    }
  }

  /** Register cleanup and start the schedule. */
  function start() {
    if (state.started) return
    state.started = true
    if (typeof ctx?.effect === 'function') {
      try {
        ctx.effect(() => () => dispose())
      } catch (error) {
        logger.debug(`could not register the dispose effect: ${describeError(error)}`)
      }
    }
    if (!options.enabled) {
      logger.info('plugin is disabled by config (enabled: false); no sync scheduled')
      publishStatus({ ok: false, reason: 'disabled', trigger: 'startup' }, false)
      return
    }
    // Rooted outside the mount transaction: the watcher's callbacks and the
    // first timer must not inherit the HMR store, or the settings write each of
    // them triggers would be rejected as a nested transaction.
    detachFromHmr(ctx, () => {
      startTriggerWatcher()
      logger.info(
        `ready (refresh every ${options.refreshMinutes} min; route "${options.providerRoute}"`
        + `${options.freeOnly ? ', free models only' : ''}; trigger file: ${state.triggerFile === '' ? 'off' : state.triggerFile})`,
      )
      publishStatus({ ok: true, trigger: 'startup', fetched: 0, exposed: 0, added: [], removed: [], changed: false }, false)
      scheduleNext(options.initialDelayMs, 'startup')
    })
  }

  /** Stop timers, watcher and any in-flight request. */
  function dispose() {
    if (state.disposed) return
    state.disposed = true
    if (state.timer !== null) clearTimeout(state.timer)
    state.timer = null
    if (state.triggerTimer !== null) clearTimeout(state.triggerTimer)
    state.triggerTimer = null
    if (state.watcher !== null) {
      try {
        state.watcher.close()
      } catch {
        // Already closed.
      }
      state.watcher = null
    }
    if (state.abort !== undefined) {
      try {
        state.abort.abort()
      } catch {
        // Abort is best-effort.
      }
      state.abort = undefined
    }
  }

  /** Read-only status for tests and diagnostics. */
  function status() {
    return {
      disposed: state.disposed,
      started: state.started,
      running: state.running,
      namespace: state.namespace,
      triggerFile: state.triggerFile,
      statusFile: state.statusFile,
      lastSummary: state.lastSummary,
    }
  }

  return { start, runSync, dispose, status }
}
