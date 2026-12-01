#!/usr/bin/env node
/**
 * Live dry-run smoke test for @local/opencode-live-models.
 *
 * Fetches the real OpenCode Go gateway model listing with the credential from
 * the DSH credentials file, runs the exact mapping the host plugin uses, and
 * prints the resulting route config as a YAML block. It NEVER touches the
 * profile patch and never sends a chat completion: the only network request
 * is the read-only `GET /models`.
 *
 * Two validation layers are reported:
 *
 * 1. the plugin's own validator (mirrors dsh-llm-pi-ai's resolution rules), and
 * 2. when run with the bundled Electron-as-node runtime, the REAL
 *    `Config` schemastery schema imported straight out of the installed
 *    app.asar - the same schema the settings editor validates before writing.
 *
 * Plain Node works too (Node >= 22 for global fetch); only the real-schema
 * check is skipped then, because Node cannot read inside the asar archive.
 *
 * Run from the package directory:
 *   $env:ELECTRON_RUN_AS_NODE='1'
 *   & "<install>\DeepSeek Harness.exe" test/sync-smoke.mjs
 * or:
 *   node test/sync-smoke.mjs
 *
 * Options: --credentials <path> --profile-patch <path> --key-ref <REF>
 *          --base-url <url> --models-url <url> --route-key <key>
 *          --catalog <snapshot.json> --all-models --json --no-real-schema
 *
 * @module @local/opencode-live-models/test/sync-smoke
 */

import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { parseArgs } from '../lib/patch-yaml.js'
import { DEFAULT_BASE_URL, DEFAULT_PROVIDER_ROUTE } from '../lib/constants.js'
import { findCredentialsFile, readCredentialRefs } from '../lib/credentials.js'
import { fetchGatewayListing } from '../lib/gateway.js'
import { mapGatewayModels } from '../lib/models.js'
import { resolveOptions } from '../lib/options.js'
import { buildRouteConfig, validateRouteConfig } from '../lib/route.js'
import { dumpYamlLines } from '../lib/patch-yaml.js'
import { readFileSync } from 'node:fs'

const HERE = dirname(fileURLToPath(import.meta.url))
const PACKAGE_ROOT = resolve(HERE, '..')
const DEFAULT_CATALOG_SNAPSHOT = join(PACKAGE_ROOT, 'data', 'catalog-opencode-go.ids.json')

const out = (message) => process.stdout.write(`${message}\n`)
const fail = (message) => process.stderr.write(`${message}\n`)
const log = (message) => out(`[smoke] ${message}`)

/** String flag or fallback; rejects a value-less flag. */
function flagValue(flags, name, fallback) {
  const value = flags.get(name)
  if (value === undefined) return fallback
  if (value === true) throw new Error(`--${name} needs a value`)
  return String(value)
}

/** Locate the installed app.asar for the real-schema validation. */
function locateAsar() {
  const candidates = []
  if (typeof process.env.DSH_ASAR === 'string' && process.env.DSH_ASAR.trim() !== '') candidates.push(resolve(process.env.DSH_ASAR.trim()))
  if (typeof process.execPath === 'string' && process.execPath !== '') candidates.push(join(dirname(process.execPath), 'resources', 'app.asar'))
  candidates.push('C:\\Users\\0_vit\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\app.asar')
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'dsh', 'node_modules', '@deepseek-ai', 'dsh-llm-pi-ai', 'lib', 'index.js'))) return candidate
  }
  return undefined
}

/** Validate the generated route with the real dsh-llm-pi-ai Config schema. */
async function validateWithRealSchema(routeKey, routeConfig) {
  const asar = locateAsar()
  if (asar === undefined) return { ok: false, skipped: true, reason: 'installed app.asar not found' }
  const entry = join(asar, 'dsh', 'node_modules', '@deepseek-ai', 'dsh-llm-pi-ai', 'lib', 'index.js')
  let module
  try {
    module = await import(pathToFileURL(entry).href)
  } catch (error) {
    return { ok: false, skipped: true, reason: `cannot import ${entry}: ${error instanceof Error ? error.message : String(error)}` }
  }
  const schema = module.Config
  if (schema === undefined || typeof schema !== 'function') return { ok: false, skipped: true, reason: 'dsh-llm-pi-ai exports no Config schema' }
  try {
    schema({ providers: { [routeKey]: routeConfig } })
    return { ok: true, skipped: false }
  } catch (error) {
    return { ok: false, skipped: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

/** Read the catalog snapshot ids (best effort). */
function readCatalogSnapshot(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    const ids = Array.isArray(parsed) ? parsed : parsed?.ids
    return Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : undefined
  } catch {
    return undefined
  }
}

/** Extract the model ids currently written in a profile patch for one route (best effort). */
function readPatchRouteIds(text, routeKey) {
  const lines = String(text).split(/\r?\n/u)
  const escaped = routeKey.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const routeStart = lines.findIndex((line) => new RegExp(`^\\s+${escaped}:\\s*$`, 'u').test(line))
  if (routeStart < 0) return undefined
  const routeIndent = /^(\s*)/u.exec(lines[routeStart])?.[1].length ?? 0
  const ids = []
  for (let index = routeStart + 1; index < lines.length; index++) {
    const line = lines[index]
    if (line.trim() === '') continue
    const indent = /^(\s*)/u.exec(line)?.[1].length ?? 0
    if (indent <= routeIndent) break
    const match = /^\s*-\s+id:\s*["']?([^"'\s#]+)["']?\s*(?:#.*)?$/u.exec(line)
    if (match !== null) ids.push(match[1])
  }
  return ids
}

async function main(argv) {
  const { flags } = parseArgs(argv)
  const explicitCredentials = flagValue(flags, 'credentials', '')
  const profilePatch = flagValue(flags, 'profile-patch', '')
  const keyRef = flagValue(flags, 'key-ref', 'OPENCODE_GO_API_KEY')
  const routeKey = flagValue(flags, 'route-key', DEFAULT_PROVIDER_ROUTE)
  const options = resolveOptions({
    providerRoute: routeKey,
    baseURL: flagValue(flags, 'base-url', DEFAULT_BASE_URL),
    modelsURL: flagValue(flags, 'models-url', ''),
    apiKeyEnv: keyRef,
    sourceRoute: '',
  })

  const credentialsPath = findCredentialsFile({ explicit: explicitCredentials, profilePatchFile: profilePatch })
  if (credentialsPath === undefined) {
    fail('[smoke] could not locate .credentials.yaml; pass --credentials <path>')
    return 1
  }
  log(`credentials: ${credentialsPath}`)
  const refs = await readCredentialRefs(credentialsPath)
  const apiKey = refs[keyRef]
  if (typeof apiKey !== 'string' || apiKey.trim() === '') {
    fail(`[smoke] credential ${keyRef} is not set in ${credentialsPath}`)
    return 2
  }
  log(`credential ${keyRef}: present (${apiKey.trim().length} chars, value not printed)`)

  let listing
  try {
    listing = await fetchGatewayListing(options, apiKey.trim(), {
      logger: { info() {}, warn: (message) => fail(`[smoke] ${message}`), debug() {}, error() {} },
    })
  } catch (error) {
    fail(`[smoke] could not read the live gateway listing: ${error instanceof Error ? error.message : String(error)}`)
    return 4
  }
  log(`GET ${listing.url} -> HTTP ${listing.status}, ${listing.entries.length} entries`)

  const { models, stats } = mapGatewayModels(listing.entries, options.modelTypes)
  const types = new Map()
  for (const entry of listing.entries) {
    const type = typeof entry?.type === 'string' && entry.type !== '' ? entry.type : '(none)'
    types.set(type, (types.get(type) ?? 0) + 1)
  }
  log(`types: ${[...types.entries()].map(([type, count]) => `${type}=${count}`).join(' ')}`)
  log(`mapped ${models.length}/${stats.received} entries (${stats.nonChat} non-chat, ${stats.invalid} malformed, ${stats.duplicates} duplicate ids)`)
  if (models.length === 0) {
    fail('[smoke] no usable models in the listing; the plugin would refuse to write')
    return 3
  }

  let exposed = models
  if (!flags.has('all-models')) {
    const catalogPath = flagValue(flags, 'catalog', DEFAULT_CATALOG_SNAPSHOT)
    const catalogIds = readCatalogSnapshot(catalogPath)
    if (catalogIds === undefined) {
      log(`catalog snapshot ${catalogPath} unavailable; showing every live model`)
    } else {
      const served = new Set(catalogIds)
      exposed = models.filter((model) => !served.has(model.id))
      log(`catalog snapshot: ${catalogIds.length} ids served by "opencode-go"; ${exposed.length} live-only model(s) would be exposed`)
      const liveOnly = exposed.map((model) => model.id)
      log(`live-only: ${liveOnly.length === 0 ? '(none)' : liveOnly.join(', ')}`)
    }
  }

  const routeConfig = buildRouteConfig(options, exposed)
  const validation = validateRouteConfig(routeConfig)
  log(`plugin validator: ${validation.ok ? 'PASS' : 'FAIL'}`)
  if (!validation.ok) for (const error of validation.errors) fail(`  - ${error}`)

  if (!flags.has('no-real-schema')) {
    const real = await validateWithRealSchema(routeKey, routeConfig)
    if (real.skipped) log(`real dsh-llm-pi-ai Config schema: SKIPPED (${real.reason})`)
    else if (real.ok) log('real dsh-llm-pi-ai Config schema: PASS (the settings editor would accept this route)')
    else {
      log(`real dsh-llm-pi-ai Config schema: FAIL (${real.reason})`)
      fail(`[smoke] the generated route would be rejected by DSH: ${real.reason}`)
    }
    if (!real.skipped && !real.ok) return 3
  }

  if (flags.has('json')) {
    out(JSON.stringify({ routeKey, models: exposed }, null, 2))
  } else {
    out('')
    out(`# Drop-in block for cordis.patch.yml (route "${routeKey}"):`)
    out('providers:')
    out(`  ${routeKey}:`)
    for (const line of dumpYamlLines(routeConfig, 4)) out(line)
    out('')
    out(`# ${exposed.length} model profile(s), ${listing.entries.length} gateway entries fetched, no config written.`)
  }

  const patchPath = flagValue(flags, 'profile-patch', '')
  if (patchPath !== '') {
    try {
      const currentIds = readPatchRouteIds(readFileSync(patchPath, 'utf8'), routeKey)
      if (currentIds === undefined) {
        log(`profile patch ${patchPath}: route "${routeKey}" is not present yet`)
      } else {
        const nextIds = new Set(exposed.map((model) => model.id))
        const added = exposed.map((model) => model.id).filter((id) => !currentIds.includes(id))
        const removed = currentIds.filter((id) => !nextIds.has(id))
        log(`profile patch ${patchPath}: current=${currentIds.length} added=[${added.join(',')}] removed=[${removed.join(',')}]`)
      }
    } catch (error) {
      fail(`[smoke] could not read --profile-patch: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  return validation.ok ? 0 : 3
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code
  })
  .catch((error) => {
    fail(`[smoke] unexpected failure: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
