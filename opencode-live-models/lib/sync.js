/**
 * Sync orchestration: gateway listing -> model profiles -> declared route.
 *
 * The engine is written against a small slice of the Cordis context
 * (`ctx.get(name)`, `ctx.effect`, `ctx.emit`, `ctx.logger`) and takes its
 * network access as a dependency, so the whole decision logic is unit-testable
 * with a fake harness. Everything it does is best-effort: no failure path
 * throws out of a timer or a watcher, an empty or partial listing is never
 * written, and the route config it writes is validated before the attempt.
 *
 * @module @local/opencode-live-models/sync
 */

import { mkdirSync, readFileSync, renameSync, watch as fsWatch, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'

import { LOG_PREFIX, MAX_TIMER_DELAY_MS, PLUGIN_ID } from './constants.js'
import { fetchGatewayListing } from './gateway.js'
import { mapGatewayModels } from './models.js'
import { isPlainObject } from './options.js'
import { buildRouteConfig, diffModelIds, routeNeedsWrite, stableStringify, validateRouteConfig } from './route.js'

/** Loader row id `dsh-llm-pi-ai` uses when it owns the default settings namespace. */
export const DEFAULT_SETTINGS_NAMESPACE = 'llm-pi-ai'

/** Package name of the pi-ai adapter row, used to find its configurable entry id. */
export const PI_AI_PACKAGE_NAME = '@deepseek-ai/dsh-llm-pi-ai'

/** Optional services the sync looks up lazily (none is required to boot). */
const OPTIONAL_SERVICES = Object.freeze(['settings', 'configEditor', 'llm', 'credentials', 'profileContext'])

/**
 * @typedef {object} SyncSummary
 * @property {boolean} ok whether the sync completed without a handled failure.
 * @property {string} [reason] machine reason when nothing was written.
 * @property {string} [error] human-readable error for the status file.
 * @property {string} trigger which trigger ran this cycle.
 * @property {number} [fetched] gateway entries received.
 * @property {number} [exposed] models selected for the declared route.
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
 * Normalize a logger so the engine can call {info,warn,debug,error} whether it
 * was handed `ctx.logger` or a test double with a subset of methods.
 *
 * @param {unknown} logger logger candidate.
 * @returns {{info: Function, warn: Function, debug: Function, error: Function}} logger facade.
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
  return { info: call('info'), warn: call('warn'), debug: call('debug'), error: call('error') }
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
 * Resolve the manual refresh trigger path.
 *
 * @param {object} ctx Cordis context.
 * @param {import('./options.js').SyncOptions} options normalized options.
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
 * Resolve the status file path (`<DSH_HOME>/plugin-data/opencode-live-models/status.json`).
 *
 * @param {object} ctx Cordis context.
 * @returns {string} absolute status path, or '' when no home could be determined.
 */
export function resolveStatusFile(ctx) {
  const home = resolveDshHome(ctx)
  return home === undefined ? '' : join(home, 'plugin-data', PLUGIN_ID, 'status.json')
}

/**
 * Locate the settings namespace of the `llm-pi-ai` entry.
 *
 * The namespace is the loader row id (`entry.options.id`), which is normally
 * `llm-pi-ai` but is discovered rather than assumed: a profile that renames
 * the row would otherwise strand the write. The `configEditor` service exposes
 * the running rows; the llm directory and the settings document are fallbacks.
 *
 * @param {object} ctx Cordis context.
 * @param {import('./options.js').SyncOptions} options normalized options.
 * @returns {string|undefined} the namespace, when one could be discovered.
 */
export function discoverSettingsNamespace(ctx, options) {
  if (typeof options.settingsNamespace === 'string' && options.settingsNamespace !== '') return options.settingsNamespace

  const editor = serviceOf(ctx, 'configEditor')
  try {
    const rows = typeof editor?.entries === 'function' ? editor.entries() : []
    const match =
      rows.find((row) => row?.options?.name === PI_AI_PACKAGE_NAME) ??
      rows.find((row) => row?.options?.id === DEFAULT_SETTINGS_NAMESPACE) ??
      rows.find((row) => typeof row?.options?.id === 'string' && row.options.id.endsWith('llm-pi-ai'))
    if (typeof match?.options?.id === 'string' && match.options.id !== '') return match.options.id
  } catch {
    // Fall through to the directory/document probes.
  }

  const llm = serviceOf(ctx, 'llm')
  try {
    const directory = typeof llm?.listConfigurableProviders === 'function' ? llm.listConfigurableProviders() : []
    const entry =
      directory.find((row) => row?.provider === options.providerRoute) ?? directory.find((row) => row?.provider === options.sourceRoute)
    if (typeof entry?.settingsNs === 'string' && entry.settingsNs !== '') return entry.settingsNs
  } catch {
    // Fall through to the settings document probe.
  }

  const settings = serviceOf(ctx, 'settings')
  try {
    const descriptors = typeof settings?.describe === 'function' ? settings.describe() : []
    const match = descriptors.find((descriptor) => {
      const providers = descriptor?.value?.providers
      return isPlainObject(providers) && (Object.hasOwn(providers, options.providerRoute) || Object.hasOwn(providers, options.sourceRoute))
    })
    if (typeof match?.ns === 'string' && match.ns !== '') return match.ns
  } catch {
    // Nothing discoverable yet.
  }
  return undefined
}

/**
 * Read the declared route's current config from the settings document.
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
 * @param {import('./options.js').SyncOptions} deps.options normalized options.
 * @param {unknown} [deps.logger] logger (defaults to `ctx.logger`).
 * @param {typeof fetchGatewayListing} [deps.fetchListing] listing reader seam.
 * @param {typeof fsWatch} [deps.watch] directory watcher seam.
 * @param {(ms: number) => Promise<void>} [deps.sleep] delay seam.
 * @returns {object} engine handle with `start`, `runSync`, `dispose`, `status`.
 */
export function createSynchronizer(deps) {
  const ctx = deps.ctx
  const options = deps.options
  const logger = loggerOf(deps.logger ?? (ctx !== null && typeof ctx === 'object' ? ctx.logger : undefined) ?? serviceOf(ctx, 'logger'))
  const sleep = deps.sleep ?? defaultSleep
  const fetchListing = deps.fetchListing ?? fetchGatewayListing
  const watch = deps.watch ?? fsWatch

  /** @type {{disposed: boolean, started: boolean, timer: any, triggerTimer: any, watcher: any, running: boolean, namespace?: string, abort?: AbortController, lastSummary?: SyncSummary, triggerFile: string, statusFile: string, lastSuccessAt: string|null}} */
  const state = {
    disposed: false,
    started: false,
    timer: null,
    triggerTimer: null,
    watcher: null,
    running: false,
    triggerFile: '',
    statusFile: '',
    lastSuccessAt: null,
  }
  const warned = new Set()

  // Resolve the observable status path eagerly so a sync triggered before
  // start() (or a manual runSync from a repair hook) still publishes status.
  state.statusFile = resolveStatusFile(ctx)
  if (state.statusFile !== '') readPreviousStatus()

  /** Publish the observable status document; best effort, never throws. */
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
        return 'could not read the live gateway model list'
      case 'empty-listing':
        return 'live gateway listing returned no usable models'
      case 'no-namespace':
        return `could not discover the settings namespace of ${PI_AI_PACKAGE_NAME}`
      case 'invalid-route':
        return 'generated route config was rejected by local validation'
      case 'write-failed':
        return 'writing the route into the profile patch failed'
      case 'disposed':
        return 'plugin disposed before the sync finished'
      case 'error':
        return 'unexpected sync failure'
      default:
        return typeof summary.reason === 'string' ? summary.reason : 'sync did not complete'
    }
  }

  /** Publish the observable status document; best effort, never throws. */
  function publishStatus(summary, markSuccess = summary.ok === true) {
    if (state.statusFile === '') return
    try {
      if (markSuccess) state.lastSuccessAt = new Date().toISOString()
      const document = {
        updatedAt: new Date().toISOString(),
        ok: summary.ok === true,
        lastSuccessAt: state.lastSuccessAt,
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

  /** Read the previous status file, to preserve `lastSuccessAt` across restarts. */
  function readPreviousStatus() {
    if (state.statusFile === '') return
    try {
      const parsed = JSON.parse(readFileSync(state.statusFile, 'utf8'))
      if (typeof parsed?.lastSuccessAt === 'string' && parsed.lastSuccessAt !== '') state.lastSuccessAt = parsed.lastSuccessAt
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
    return {
      settings,
      editor: serviceOf(ctx, 'configEditor'),
      llm: serviceOf(ctx, 'llm'),
      credentials: serviceOf(ctx, 'credentials'),
    }
  }

  /** Read the ids the configured source route already serves, retrying a boot-time race. */
  async function readServedModelIds(llm, route) {
    if (llm === undefined || typeof llm.listModels !== 'function' || route === '') {
      warnOnce('no-llm', `cannot read the models served by "${route || '(unset sourceRoute)'}" (no llm service or no source route); exposing every live gateway model this cycle`)
      return { known: false, ids: new Set() }
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      if (state.disposed) return { known: false, ids: new Set() }
      try {
        const models = await llm.listModels(route)
        if (!Array.isArray(models)) throw new Error('llm.listModels() did not return a list')
        const ids = new Set()
        for (const model of models) if (typeof model?.id === 'string' && model.id !== '') ids.add(model.id)
        return { known: true, ids }
      } catch (error) {
        if (attempt === 2) {
          logger.warn(
            `could not read the served models of "${route}" (${describeError(error)}); exposing every live gateway model this cycle and not deleting anything`,
          )
          return { known: false, ids: new Set() }
        }
        await sleep(1_000)
      }
    }
    return { known: false, ids: new Set() }
  }

  /** Write the route and retry once on a stale-revision conflict. */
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
    const { settings, llm, credentials } = await resolveServices()
    if (settings === undefined || typeof settings.update !== 'function') {
      warnOnce('no-settings', 'settings service is not available; model sync is disabled until the composition mounts it')
      summary.reason = 'no-settings'
      return summary
    }

    if (credentials === undefined || typeof credentials.resolve !== 'function') {
      warnOnce('no-credentials', 'no credentials service is mounted; cannot resolve the gateway API key')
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

    let listing
    const abort = new AbortController()
    state.abort = abort
    try {
      listing = await fetchListing(options, apiKey, { logger, signal: abort.signal })
    } catch (error) {
      if (!state.disposed) logger.warn(`could not read the live gateway model list: ${describeError(error)}; keeping the current route unchanged`)
      summary.reason = 'listing-failed'
      return summary
    } finally {
      state.abort = undefined
    }
    if (state.disposed) {
      summary.reason = 'disposed'
      return summary
    }

    const { models, stats } = mapGatewayModels(listing.entries, options.modelTypes)
    summary.fetched = models.length
    if (models.length === 0) {
      logger.warn(
        `live gateway listing returned no usable models (${stats.received} entries, ${stats.nonChat} non-chat, ${stats.invalid} malformed); keeping the current route unchanged`,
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
    const served = await readServedModelIds(llm, options.sourceRoute)
    const exposed = served.known ? models.filter((model) => !served.ids.has(model.id)) : models
    summary.exposed = exposed.length

    if (exposed.length === 0) {
      logger.info(`sync(${trigger}): fetched=${models.length} exposed=0 written=no reason=all-live-models-already-served-by-"${options.sourceRoute}"`)
      summary.ok = true
      summary.reason = 'empty-diff'
      summary.changed = false
      return summary
    }

    const routeConfig = buildRouteConfig(options, exposed)
    const validation = validateRouteConfig(routeConfig)
    if (!validation.ok) {
      logger.warn(`generated route config is not acceptable to dsh-llm-pi-ai (${validation.errors.slice(0, 4).join('; ')}); refusing to write`)
      summary.reason = 'invalid-route'
      return summary
    }
    const needsWrite = routeNeedsWrite(current.route, routeConfig)
    if (!needsWrite) {
      logger.info(
        `sync(${trigger}): fetched=${models.length} exposed=${exposed.length} added=- removed=- written=no reason=route-already-current`,
      )
      summary.ok = true
      summary.changed = false
      summary.added = []
      summary.removed = []
      return summary
    }
    if (options.dryRun) {
      logger.info(`sync(${trigger}): fetched=${models.length} exposed=${exposed.length} written=no reason=dry-run`)
      summary.ok = true
      summary.changed = false
      summary.reason = 'dry-run'
      return summary
    }

    try {
      await writeRoute(settings, namespace, routeConfig)
    } catch (error) {
      logger.warn(`writing route "${options.providerRoute}" into settings namespace "${namespace}" failed: ${describeError(error)}; the profile was left unchanged`)
      summary.reason = 'write-failed'
      return summary
    }

    const { added, removed } = diffModelIds(previousIds, exposed)
    const servedNote = served.known ? `${models.length - exposed.length} already in "${options.sourceRoute}"` : 'catalog unavailable, exposing all live models'
    logger.info(
      `sync(${trigger}): fetched=${models.length} exposed=${exposed.length} (${servedNote}) added=[${added.join(',')}] removed=[${removed.join(',')}] written=yes`,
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
    /** @type {SyncSummary} */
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
      logger.debug(`trigger file changed; forcing a sync`)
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
    startTriggerWatcher()
    logger.info(
      `ready (refresh every ${options.refreshMinutes} min; route "${options.providerRoute}" from "${options.sourceRoute}"; trigger file: ${state.triggerFile === '' ? 'off' : state.triggerFile}; status file: ${state.statusFile === '' ? 'off' : state.statusFile})`,
    )
    publishStatus({ ok: true, trigger: 'startup', fetched: 0, exposed: 0, added: [], removed: [], changed: false }, false)
    scheduleNext(options.initialDelayMs, 'startup')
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
      lastSummary: state.lastSummary,
      lastSignature: state.lastSummary === undefined ? undefined : stableStringify(state.lastSummary),
    }
  }

  return { start, runSync, dispose, status }
}
