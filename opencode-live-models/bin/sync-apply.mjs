#!/usr/bin/env node
/**
 * Standalone fallback/repair tool for the OpenCode Go live-model route.
 *
 * Runs on plain Node (no DSH, no dependencies): reads the gateway API key from
 * `.credentials.yaml`, fetches the live model listing, maps it onto the same
 * DSH model profiles the host plugin writes, and rewrites ONLY
 * `- id: llm-pi-ai` → `config.providers.<routeKey>` in a profile patch
 * (`cordis.patch.yml`). Every other byte of the file is preserved, a
 * timestamped backup is written next to it, and a second run is a no-op.
 *
 * This exists so the route can be activated or repaired without a running
 * harness (or when the plugin entry is disabled). The plugin remains the
 * primary path: it discovers the shipped catalog live and writes through
 * `ctx.settings`, while this tool uses the catalog snapshot in `data/`.
 *
 * Usage:
 *   node bin/sync-apply.mjs --file <cordis.patch.yml> [--dry-run]
 *        [--route-key opencode-go-live] [--key-ref OPENCODE_GO_API_KEY]
 *        [--credentials <path>] [--base-url <url>] [--models-url <url>]
 *        [--session-id <value>] [--catalog <snapshot.json>] [--all-models]
 *        [--entry-id llm-pi-ai] [--create-entry] [--print-models] [--print-patch]
 *
 * Exit codes: 0 ok/unchanged, 1 usage or file error, 2 credential missing,
 * 3 generated config invalid, 4 gateway listing failed.
 *
 * @module @local/opencode-live-models/bin/sync-apply
 */

import { copyFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { DEFAULT_BASE_URL, DEFAULT_PROVIDER_ROUTE, DEFAULT_SESSION_ID } from '../lib/constants.js'
import { findCredentialsFile, readCredentialRefs } from '../lib/credentials.js'
import { fetchGatewayListing } from '../lib/gateway.js'
import { mapGatewayModels } from '../lib/models.js'
import { resolveOptions } from '../lib/options.js'
import { dumpYamlLines, parseArgs, rewriteRouteBlock } from '../lib/patch-yaml.js'
import { buildRouteConfig, diffModelIds, validateRouteConfig } from '../lib/route.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const PACKAGE_ROOT = resolve(HERE, '..')
const DEFAULT_CATALOG_SNAPSHOT = join(PACKAGE_ROOT, 'data', 'catalog-opencode-go.ids.json')

// A closed stdout (e.g. `| head`) must not turn a completed run into a crash.
process.stdout.on('error', (error) => {
  if (error?.code === 'EPIPE') process.exit(0)
  throw error
})

/** Console logger with a stable prefix and no timestamp noise. */
const log = (message) => process.stdout.write(`[opencode-live-models] ${message}\n`)
const problem = (message) => process.stderr.write(`[opencode-live-models] ${message}\n`)

function usage() {
  process.stdout.write(
    [
      'Usage: node bin/sync-apply.mjs --file <cordis.patch.yml> [options]',
      '',
      '  --file <path>          profile patch to edit (required)',
      '  --dry-run              print the outcome, write nothing',
      '  --route-key <key>      provider route to maintain (default opencode-go-live)',
      '  --key-ref <REF>        credential reference (default OPENCODE_GO_API_KEY)',
      '  --credentials <path>   .credentials.yaml path (default: DSH_HOME or profile)',
      '  --base-url <url>       gateway base URL (default https://opencode.ai/inference/go/openai/v1)',
      '  --models-url <url>     explicit listing URL (default <base-url>/models)',
      '  --session-id <value>   static x-opencode-session value',
      '  --catalog <path>       catalog snapshot to subtract (default data/catalog-opencode-go.ids.json)',
      '  --all-models           do not subtract the catalog snapshot',
      '  --entry-id <id>        loader row id to edit (default llm-pi-ai)',
      '  --create-entry         append the llm-pi-ai row when it is absent (unsafe: replaces inherited config)',
      '  --print-models         print the generated model profiles as JSON',
      '  --print-patch          print the resulting patch text (implies nothing about writing)',
      '  --help                 show this help',
      '',
    ].join('\n'),
  )
}

/**
 * Read a catalog id snapshot.
 *
 * @param {string} path snapshot path.
 * @returns {string[]|undefined} ids, or undefined when unreadable.
 */
function readCatalogSnapshot(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (Array.isArray(parsed)) return parsed.filter((id) => typeof id === 'string')
    if (parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.ids)) return parsed.ids.filter((id) => typeof id === 'string')
    return undefined
  } catch {
    return undefined
  }
}

/**
 * Atomically replace the patch file, after making a timestamped backup.
 *
 * @param {string} path target path.
 * @param {string} text new content.
 * @returns {string} backup path.
 */
function writePatchWithBackup(path, text) {
  const backup = `${path}.bak-${Date.now()}`
  copyFileSync(path, backup)
  const temporary = `${path}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(temporary, text, 'utf8')
  renameSync(temporary, path)
  return backup
}

/** Fast structured JSON argument check: `--flag` must not take a value it was given accidentally. */
function stringFlag(flags, name, fallback) {
  const value = flags.get(name)
  if (value === undefined) return fallback
  if (value === true) throw new Error(`--${name} needs a value`)
  return value
}

async function main(argv) {
  const { flags } = parseArgs(argv)
  if (flags.has('help')) {
    usage()
    return 0
  }
  const fileValue = flags.get('file')
  if (fileValue === undefined || fileValue === true) {
    usage()
    problem('--file <cordis.patch.yml> is required')
    return 1
  }
  const file = resolve(String(fileValue))
  let original
  try {
    original = readFileSync(file, 'utf8')
  } catch (error) {
    problem(`cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }

  const dryRun = flags.has('dry-run')
  const printModels = flags.has('print-models')
  const printPatch = flags.has('print-patch')
  const routeKey = stringFlag(flags, 'route-key', DEFAULT_PROVIDER_ROUTE)
  const keyRef = stringFlag(flags, 'key-ref', 'OPENCODE_GO_API_KEY')
  const entryId = stringFlag(flags, 'entry-id', 'llm-pi-ai')

  const options = resolveOptions({
    providerRoute: routeKey,
    apiKeyEnv: keyRef,
    baseURL: stringFlag(flags, 'base-url', DEFAULT_BASE_URL),
    modelsURL: stringFlag(flags, 'models-url', ''),
    sessionId: stringFlag(flags, 'session-id', DEFAULT_SESSION_ID),
    sourceRoute: '',
  })

  const credentialsPath = findCredentialsFile({ explicit: stringFlag(flags, 'credentials', ''), profilePatchFile: file })
  if (credentialsPath === undefined) {
    problem('could not locate .credentials.yaml; pass --credentials <path> or set DSH_HOME')
    return 1
  }
  const refs = await readCredentialRefs(credentialsPath)
  const apiKey = refs[keyRef]
  if (typeof apiKey !== 'string' || apiKey.trim() === '') {
    problem(`credential ${keyRef} is not set in ${credentialsPath}`)
    return 2
  }

  let listing
  try {
    listing = await fetchGatewayListing(options, apiKey.trim(), {
      logger: { info() {}, warn: (message) => problem(message), debug() {}, error() {} },
    })
  } catch (error) {
    problem(`could not read the live gateway model listing: ${error instanceof Error ? error.message : String(error)}`)
    return 4
  }

  const { models, stats } = mapGatewayModels(listing.entries, options.modelTypes)
  if (models.length === 0) {
    problem(`gateway listing returned no usable models (${stats.received} entries); refusing to write an empty model list`)
    return 3
  }
  if (printModels) process.stdout.write(`${JSON.stringify(models, null, 2)}\n`)

  let exposed = models
  if (!flags.has('all-models')) {
    const catalogPath = stringFlag(flags, 'catalog', DEFAULT_CATALOG_SNAPSHOT)
    const catalogIds = isAbsolute(catalogPath) ? readCatalogSnapshot(catalogPath) : readCatalogSnapshot(resolve(PACKAGE_ROOT, catalogPath))
    if (catalogIds === undefined) {
      log(`catalog snapshot ${catalogPath} is unavailable; exposing every live gateway model this run`)
    } else {
      const served = new Set(catalogIds)
      exposed = models.filter((model) => !served.has(model.id))
      log(`subtracted ${models.length - exposed.length} model(s) already listed by the catalog snapshot`)
    }
  }
  if (exposed.length === 0) {
    problem('all live gateway models are already in the catalog snapshot; nothing to expose')
    return 3
  }

  const routeConfig = buildRouteConfig(options, exposed)
  const validation = validateRouteConfig(routeConfig)
  if (!validation.ok) {
    problem(`generated route config is invalid: ${validation.errors.join('; ')}`)
    return 3
  }

  const beforeIds = extractRouteModelIds(original, entryId, routeKey)
  let rewritten
  try {
    rewritten = rewriteRouteBlock(original, {
      markerId: entryId,
      routeKey,
      routeConfig,
      createEntry: flags.has('create-entry'),
      entryName: '@deepseek-ai/dsh-llm-pi-ai',
    })
  } catch (error) {
    problem(error instanceof Error ? error.message : String(error))
    return 1
  }

  const { added, removed } = diffModelIds(beforeIds, exposed)
  const summary = `fetched=${models.length} exposed=${exposed.length} added=[${added.join(',')}] removed=[${removed.join(',')}] changed=${rewritten.changed ? 'yes' : 'no'}`

  if (rewritten.createdRoute) log(`route "${routeKey}" did not exist in - id: ${entryId}; it will be created`)
  if (!rewritten.changed) {
    log(`${summary} (already up to date)`)
    if (printPatch) process.stdout.write(rewritten.text)
    return 0
  }

  if (printPatch) process.stdout.write(rewritten.text)
  if (dryRun) {
    log(`dry run: ${summary}; ${file} was not modified`)
    log('new route block:')
    process.stdout.write(`${dumpYamlLines(routeConfig, rewritten.routeIndent).join('\n')}\n`)
    return 0
  }

  let backup
  try {
    backup = writePatchWithBackup(file, rewritten.text)
  } catch (error) {
    problem(`could not write ${file}: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
  log(`${summary} written=yes file=${file} backup=${backup}`)
  return 0
}

/**
 * Best-effort extraction of the route's current model ids from the patch text.
 * Used only for the added/removed summary, so a simple scan is enough.
 *
 * @param {string} text patch text.
 * @param {string} entryId loader row id.
 * @param {string} routeKey provider route key.
 * @returns {string[]|undefined} ids, or undefined when the route is absent.
 */
function extractRouteModelIds(text, entryId, routeKey) {
  const lines = String(text).split(/\r?\n/u)
  const entryStart = lines.findIndex((line) => new RegExp(`^-\\s+id:\\s*["']?${entryId.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}["']?\\s*$`, 'u').test(line))
  if (entryStart < 0) return undefined
  const routeStart = lines.findIndex((line, index) => index > entryStart && new RegExp(`^\\s+${routeKey.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}:\\s*$`, 'u').test(line))
  if (routeStart < 0) return undefined
  const routeIndent = /^(\s*)/u.exec(lines[routeStart])?.[1].length ?? 0
  const ids = []
  for (let index = routeStart + 1; index < lines.length; index++) {
    if (lines[index].trim() === '') continue
    const indent = /^(\s*)/u.exec(lines[index])?.[1].length ?? 0
    if (indent <= routeIndent) break
    const match = /^\s*-\s+id:\s*["']?([^"'\s#]+)["']?\s*(?:#.*)?$/u.exec(lines[index])
    if (match !== null) ids.push(match[1])
  }
  return ids
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code
  })
  .catch((error) => {
    problem(`unexpected failure: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
