#!/usr/bin/env node
/**
 * Regenerate `data/catalog-opencode-go.ids.json` from the installed DSH app.
 *
 * The snapshot is only used by the standalone repair tool (`bin/sync-apply.mjs`)
 * and the live smoke test: unlike the host plugin it has no `ctx.llm` to ask
 * which models the shipped `opencode-go` catalog route already serves, so it
 * reads the same catalog data file directly from the installed app.asar.
 *
 * Run it with the bundled Electron-as-node runtime (plain Node cannot read
 * inside an asar archive):
 *
 *   $env:ELECTRON_RUN_AS_NODE='1'
 *   & "<install>\DeepSeek Harness.exe" bin/catalog-snapshot.mjs
 *
 * The plugin itself never reads this file.
 *
 * @module @local/opencode-live-models/bin/catalog-snapshot
 */

import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PACKAGE_ROOT = resolve(HERE, '..')
const OUTPUT = join(PACKAGE_ROOT, 'data', 'catalog-opencode-go.ids.json')

/** Candidate app.asar locations for this host. */
function asarCandidates() {
  const candidates = []
  if (typeof process.env.DSH_ASAR === 'string' && process.env.DSH_ASAR.trim() !== '') candidates.push(resolve(process.env.DSH_ASAR.trim()))
  if (typeof process.execPath === 'string' && process.execPath !== '') {
    candidates.push(join(dirname(process.execPath), 'resources', 'app.asar'))
  }
  candidates.push('C:\\Users\\0_vit\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\app.asar')
  return [...new Set(candidates)]
}

const RELATIVE_CATALOG = join('dsh', 'node_modules', '@earendil-works', 'pi-ai', 'dist', 'providers', 'data', 'opencode-go.json')

async function locateCatalog() {
  for (const asar of asarCandidates()) {
    const candidate = join(asar, RELATIVE_CATALOG)
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

const catalogPath = await locateCatalog()
if (catalogPath === undefined) {
  process.stderr.write('catalog-snapshot: could not find the installed pi-ai catalog; run this with the bundled Electron-as-node runtime\n')
  process.exitCode = 1
} else {
  const catalog = JSON.parse(await readFile(catalogPath, 'utf8'))
  /** @type {Map<string, string>} */
  const ids = new Map()
  for (const group of Object.values(catalog)) {
    if (group === null || typeof group !== 'object') continue
    for (const entry of Object.values(group)) {
      if (entry === null || typeof entry !== 'object') continue
      const id = entry.id
      const api = entry.api
      if (typeof id === 'string' && id !== '') ids.set(id, typeof api === 'string' ? api : 'unknown')
    }
  }
  const snapshot = {
    provider: 'opencode-go',
    generatedAt: new Date().toISOString(),
    source: 'app.asar/dsh/node_modules/@earendil-works/pi-ai/dist/providers/data/opencode-go.json',
    note: 'Snapshot of the ids the installed pi-ai catalog serves for the opencode-go provider. Used only by bin/sync-apply.mjs and test/sync-smoke.mjs; the host plugin asks the running harness instead.',
    ids: [...ids.keys()].sort(),
    apis: Object.fromEntries([...ids.entries()].sort(([left], [right]) => (left < right ? -1 : 1))),
  }
  await writeFile(OUTPUT, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8')
  process.stdout.write(`catalog-snapshot: wrote ${snapshot.ids.length} ids to ${OUTPUT}\n`)
}
