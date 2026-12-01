/**
 * Minimal reader for the DSH `.credentials.yaml` file.
 *
 * The plugin itself resolves credentials through `ctx.credentials`; this parser
 * exists only for the standalone tools (`bin/sync-apply.mjs`,
 * `test/sync-smoke.mjs`) that run without a harness. It reads just the
 * top-level `refs:` mapping of simple `NAME: value` entries, which is the
 * format `dsh-credentials-local` writes. Values are never logged by callers.
 *
 * @module @local/opencode-live-models/credentials
 */

import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

/** Strip one layer of matching single or double quotes. */
function unquote(value) {
  const trimmed = value.trim()
  if (trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

/**
 * Parse the `refs:` mapping out of a `.credentials.yaml` document.
 *
 * @param {string} text YAML text.
 * @returns {Record<string, string>} reference name -> value.
 */
export function parseCredentialRefs(text) {
  /** @type {Record<string, string>} */
  const refs = {}
  let inRefs = false
  let refsIndent = -1
  for (const raw of String(text).split(/\r?\n/u)) {
    if (/^refs:\s*(?:#.*)?$/u.test(raw)) {
      inRefs = true
      refsIndent = -1
      continue
    }
    if (!inRefs) continue
    if (raw.trim() === '' || raw.trim().startsWith('#')) continue
    const indent = /^(\s*)/u.exec(raw)?.[1].length ?? 0
    if (refsIndent < 0) {
      if (indent === 0) {
        inRefs = false
        continue
      }
      refsIndent = indent
    }
    if (indent < refsIndent) {
      inRefs = false
      continue
    }
    if (indent !== refsIndent) continue
    const match = /^\s+([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/u.exec(raw)
    if (match === null) continue
    const value = unquote(match[2])
    if (value !== '') refs[match[1]] = value
  }
  return refs
}

/**
 * Locate the credentials file for a standalone run.
 *
 * Candidates, in order: the explicit path, `DSH_HOME/.credentials.yaml`, the
 * DSH home inferred from the profile patch path
 * (`<home>/profiles/<name>/cordis.patch.yml`), then `~/.dsh/.credentials.yaml`.
 *
 * @param {{explicit?: string, profilePatchFile?: string}} request where to look.
 * @returns {string|undefined} the first existing candidate.
 */
export function findCredentialsFile(request) {
  /** @type {string[]} */
  const candidates = []
  if (typeof request.explicit === 'string' && request.explicit !== '') candidates.push(resolve(request.explicit))
  const env = typeof process !== 'undefined' && process.env !== undefined ? process.env : {}
  if (typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim() !== '') candidates.push(join(resolve(env.DSH_HOME.trim()), '.credentials.yaml'))
  if (typeof request.profilePatchFile === 'string' && request.profilePatchFile !== '') {
    candidates.push(join(resolve(dirname(resolve(request.profilePatchFile)), '..', '..'), '.credentials.yaml'))
  }
  try {
    candidates.push(join(homedir(), '.dsh', '.credentials.yaml'))
  } catch {
    // No home directory; fall through.
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/**
 * Read and parse a credentials document.
 *
 * @param {string} path absolute path.
 * @returns {Promise<Record<string, string>>} reference name -> value.
 */
export async function readCredentialRefs(path) {
  return parseCredentialRefs(await readFile(path, 'utf8'))
}
