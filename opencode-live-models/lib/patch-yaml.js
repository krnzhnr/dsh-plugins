/**
 * Tiny dependency-free YAML helpers for the standalone repair tool.
 *
 * The plugin itself never edits YAML text: it writes through `ctx.settings`,
 * whose profile-patch editor owns formatting. `bin/sync-apply.mjs` has no
 * harness to write through, so it must rewrite the one block it owns in
 * `cordis.patch.yml` without disturbing any other byte of the file. This
 * module provides exactly two things:
 *
 * - `dumpYamlLines(value, indent)`: a deterministic YAML block for the plain
 *   JSON-shaped data a route config contains (objects, arrays, strings,
 *   numbers, booleans, null).
 * - `rewriteRouteBlock(text, …)`: locate the configured loader row and replace
 *   (or create) `config.providers.<routeKey>` inside it, preserving every
 *   other line, the file's line endings and the trailing newline.
 *
 * The generator always emits double-quoted strings and block-style
 * collections, which is valid YAML 1.2 (and therefore parseable by the YAML
 * library the harness itself uses), if not the prettiest output.
 *
 * @module @local/opencode-live-models/patch-yaml
 */

/** Failure to locate or rewrite the targeted profile-patch block. */
export class PatchEditError extends Error {
  /**
   * @param {string} message safe diagnostic.
   * @param {string} code stable machine code.
   */
  constructor(message, code = 'PATCH_EDIT_FAILED') {
    super(message)
    this.name = 'PatchEditError'
    this.code = code
  }
}

/** @returns {boolean} whether `value` is a plain data object. */
function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** Escape one string as a double-quoted YAML scalar. */
function quote(value) {
  let escaped = ''
  for (const char of value) {
    const code = char.codePointAt(0)
    if (char === '\\') escaped += '\\\\'
    else if (char === '"') escaped += '\\"'
    else if (char === '\n') escaped += '\\n'
    else if (char === '\r') escaped += '\\r'
    else if (char === '\t') escaped += '\\t'
    else if (code !== undefined && code < 0x20) escaped += `\\x${code.toString(16).padStart(2, '0')}`
    else escaped += char
  }
  return `"${escaped}"`
}

/** Render one scalar in YAML. Strings are always double-quoted. */
function scalar(value) {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new PatchEditError(`cannot render non-finite number ${String(value)} as YAML`)
    return String(value)
  }
  if (typeof value === 'string') return quote(value)
  throw new PatchEditError(`cannot render a ${typeof value} as a YAML scalar`)
}

/** Render one mapping key, quoting it unless it is a safe plain scalar. */
function mappingKey(key) {
  const safe = /^[A-Za-z_][A-Za-z0-9_.-]*$/u.test(key) && !/^(?:true|false|null|yes|no|on|off|~)$/iu.test(key)
  return safe ? key : quote(key)
}

/** @returns {boolean} whether `value` is scalar-shaped for YAML rendering. */
function isScalar(value) {
  return value === null || value === undefined || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
}

/**
 * Render a JSON-shaped value as YAML lines (block style, no line endings).
 *
 * @param {unknown} value value to render.
 * @param {number} [indent] leading-space count of the first line.
 * @returns {string[]} YAML lines.
 */
export function dumpYamlLines(value, indent = 0) {
  const pad = ' '.repeat(indent)
  if (isScalar(value)) return [`${pad}${scalar(value)}`]
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${pad}[]`]
    /** @type {string[]} */
    const lines = []
    for (const item of value) {
      if (isScalar(item)) {
        lines.push(`${pad}- ${scalar(item)}`)
      } else if (Array.isArray(item)) {
        if (item.length === 0) lines.push(`${pad}- []`)
        else {
          lines.push(`${pad}-`)
          lines.push(...dumpYamlLines(item, indent + 2))
        }
      } else if (isPlainObject(item)) {
        const entries = Object.entries(item)
        if (entries.length === 0) {
          lines.push(`${pad}- {}`)
          continue
        }
        const [firstKey, firstValue] = entries[0]
        if (isScalar(firstValue)) lines.push(`${pad}- ${mappingKey(firstKey)}: ${scalar(firstValue)}`)
        else if (isPlainObject(firstValue) && Object.keys(firstValue).length === 0) lines.push(`${pad}- ${mappingKey(firstKey)}: {}`)
        else if (Array.isArray(firstValue) && firstValue.length === 0) lines.push(`${pad}- ${mappingKey(firstKey)}: []`)
        else {
          lines.push(`${pad}- ${mappingKey(firstKey)}:`)
          lines.push(...dumpYamlLines(firstValue, indent + 4))
        }
        for (const [key, child] of entries.slice(1)) {
          const childIndent = indent + 2
          if (isScalar(child)) lines.push(`${' '.repeat(childIndent)}${mappingKey(key)}: ${scalar(child)}`)
          else if (isPlainObject(child) && Object.keys(child).length === 0) lines.push(`${' '.repeat(childIndent)}${mappingKey(key)}: {}`)
          else if (Array.isArray(child) && child.length === 0) lines.push(`${' '.repeat(childIndent)}${mappingKey(key)}: []`)
          else {
            lines.push(`${' '.repeat(childIndent)}${mappingKey(key)}:`)
            lines.push(...dumpYamlLines(child, childIndent + 2))
          }
        }
      } else {
        throw new PatchEditError('cannot render a non-JSON value as YAML')
      }
    }
    return lines
  }
  if (isPlainObject(value)) {
    const entries = Object.entries(value)
    if (entries.length === 0) return [`${pad}{}`]
    /** @type {string[]} */
    const lines = []
    for (const [key, child] of entries) {
      if (isScalar(child)) lines.push(`${pad}${mappingKey(key)}: ${scalar(child)}`)
      else if (isPlainObject(child) && Object.keys(child).length === 0) lines.push(`${pad}${mappingKey(key)}: {}`)
      else if (Array.isArray(child) && child.length === 0) lines.push(`${pad}${mappingKey(key)}: []`)
      else {
        lines.push(`${pad}${mappingKey(key)}:`)
        lines.push(...dumpYamlLines(child, indent + 2))
      }
    }
    return lines
  }
  throw new PatchEditError('cannot render a non-JSON value as YAML')
}

/** Indentation width of a line, or -1 for a blank line. */
function indentOf(line) {
  const match = /^(\s*)/u.exec(line)
  return match === null ? -1 : match[1].length
}

/** Whether a line carries no content (blank or comment-only). */
function isIgnorable(line) {
  const trimmed = line.trim()
  return trimmed === '' || trimmed.startsWith('#')
}

/** Escape a string for use inside a regular expression. */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/** Find the last top-level `- id: <markerId>` row in the patch. */
function findEntryRow(lines, markerId) {
  for (let index = lines.length - 1; index >= 0; index--) {
    const match = /^-\s+id:\s*(?:"([^"]*)"|'([^']*)'|([^\s#]+))\s*(?:#.*)?$/u.exec(lines[index])
    if (match === null) continue
    const id = match[1] ?? match[2] ?? match[3]
    if (id !== markerId) continue
    let end = lines.length
    for (let next = index + 1; next < lines.length; next++) {
      if (/^-\s/u.test(lines[next]) || /^-\s*$/u.test(lines[next])) {
        end = next
        break
      }
    }
    return { start: index, end }
  }
  return undefined
}

/** First index >= from in [from, end) that is a real (non-comment) line at or left of `maxIndent`. */
function findBlockEnd(lines, from, end, maxIndent) {
  for (let index = from; index < end; index++) {
    if (isIgnorable(lines[index])) continue
    if (indentOf(lines[index]) <= maxIndent) return index
  }
  return end
}

/** Last index in [from, end) carrying real content. */
function lastContentIndex(lines, from, end) {
  for (let index = end - 1; index >= from; index--) {
    if (!isIgnorable(lines[index])) return index
  }
  return from - 1
}

/** Describe a rewrite outcome. */
export class RewriteResult {
  /**
   * @param {{text: string, changed: boolean, createdRoute: boolean, routeIndent: number}} details outcome details.
   */
  constructor(details) {
    this.text = details.text
    this.changed = details.changed
    this.createdRoute = details.createdRoute
    this.routeIndent = details.routeIndent
  }
}

/**
 * Rewrite (or create) one provider route block inside the loader row named
 * `markerId` of a profile patch text.
 *
 * @param {string} text the profile patch YAML text.
 * @param {object} request what to write.
 * @param {string} request.markerId loader row id to edit (e.g. `llm-pi-ai`).
 * @param {string} request.routeKey provider route key to replace/create.
 * @param {Record<string, unknown>} request.routeConfig complete route config to emit.
 * @param {boolean} [request.createEntry] append a full loader row when the id is absent.
 * @param {string} [request.entryName] loader package name used when creating a row.
 * @returns {RewriteResult} rewrite outcome.
 * @throws {PatchEditError} when the file cannot be edited safely.
 */
export function rewriteRouteBlock(text, request) {
  const { markerId, routeKey, routeConfig } = request
  if (typeof markerId !== 'string' || markerId === '') throw new PatchEditError('markerId must be a non-empty string', 'INVALID_REQUEST')
  if (typeof routeKey !== 'string' || routeKey === '') throw new PatchEditError('routeKey must be a non-empty string', 'INVALID_REQUEST')
  if (!isPlainObject(routeConfig)) throw new PatchEditError('routeConfig must be an object', 'INVALID_REQUEST')

  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : ''
  const body = bom === '' ? text : text.slice(1)
  const eol = body.includes('\r\n') ? '\r\n' : '\n'
  const lines = body.split(/\r?\n/u)

  const entry = findEntryRow(lines, markerId)
  if (entry === undefined) {
    if (!request.createEntry) {
      throw new PatchEditError(
        `profile patch has no loader row "- id: ${markerId}"; refusing to add one because a new row's config would replace the inherited ${markerId} configuration. ` +
          'Add the row yourself (keeping its existing providers) or re-run with --create-entry if you are sure the profile owns no inherited config for it.',
        'ENTRY_NOT_FOUND',
      )
    }
    const entryName = request.entryName ?? markerId
    const created = [
      '',
      `- id: ${markerId}`,
      `  name: ${quote(entryName)}`,
      '  config:',
      '    providers:',
      `      ${mappingKey(routeKey)}:`,
      ...dumpYamlLines(routeConfig, 8),
    ]
    const base = lines.join(eol)
    const prefix = base === '' ? '' : base.endsWith(eol) ? base : `${base}${eol}`
    return new RewriteResult({ text: bom + `${prefix}${created.join(eol)}${eol}`, changed: true, createdRoute: true, routeIndent: 8 })
  }

  const entryStart = entry.start
  const entryEnd = entry.end
  let configLine = -1
  let configIndent = -1
  for (let index = entryStart + 1; index < entryEnd; index++) {
    if (isIgnorable(lines[index])) continue
    const match = /^(\s+)config:\s*(?:#.*)?$/u.exec(lines[index])
    if (match !== null) {
      configLine = index
      configIndent = match[1].length
      break
    }
  }

  /** @type {string[]} */
  let generated = []
  const replaceRange = (start, end) => {
    const trailingBlank = []
    let cursor = end - 1
    while (cursor >= start && lines[cursor].trim() === '') {
      trailingBlank.unshift(lines[cursor])
      cursor--
    }
    const replacement = [...generated, ...trailingBlank]
    const changed = replacement.length !== end - start || replacement.some((line, offset) => line !== lines[start + offset])
    return { start, end, replacement, changed }
  }

  if (configLine < 0) {
    // No config block: append `config:` + `providers:` + route block at the end of the row.
    const insertAt = lastContentIndex(lines, entryStart, entryEnd) + 1
    const routeKeyIndent = 6
    const block = [
      '  config:',
      '    providers:',
      `${' '.repeat(routeKeyIndent)}${mappingKey(routeKey)}:`,
      ...dumpYamlLines(routeConfig, routeKeyIndent + 2),
    ]
    const next = [...lines.slice(0, insertAt), ...block, ...lines.slice(insertAt)]
    return new RewriteResult({ text: bom + next.join(eol), changed: true, createdRoute: true, routeIndent: routeKeyIndent + 2 })
  }

  const configEnd = findBlockEnd(lines, configLine + 1, entryEnd, configIndent)
  let providersLine = -1
  let providersIndent = -1
  for (let index = configLine + 1; index < configEnd; index++) {
    if (isIgnorable(lines[index])) continue
    const match = /^(\s+)providers:\s*(?:#.*)?$/u.exec(lines[index])
    if (match !== null) {
      providersLine = index
      providersIndent = match[1].length
      break
    }
  }

  if (providersLine < 0) {
    // No providers block: append it (and the route) at the end of config.
    const insertAt = lastContentIndex(lines, configLine + 1, configEnd) + 1
    const routeKeyIndent = configIndent + 4
    const block = [
      `${' '.repeat(configIndent + 2)}providers:`,
      `${' '.repeat(routeKeyIndent)}${mappingKey(routeKey)}:`,
      ...dumpYamlLines(routeConfig, routeKeyIndent + 2),
    ]
    const next = [...lines.slice(0, insertAt), ...block, ...lines.slice(insertAt)]
    return new RewriteResult({ text: bom + next.join(eol), changed: true, createdRoute: true, routeIndent: routeKeyIndent + 2 })
  }

  const providersEnd = findBlockEnd(lines, providersLine + 1, configEnd, providersIndent)
  const routePattern = new RegExp(`^(\\s+)${escapeRegExp(routeKey)}:\\s*(?:#.*)?$`, 'u')
  let routeLine = -1
  let routeKeyIndent = providersIndent + 2
  for (let index = providersLine + 1; index < providersEnd; index++) {
    if (isIgnorable(lines[index])) continue
    const match = routePattern.exec(lines[index])
    if (match !== null) {
      routeLine = index
      routeKeyIndent = match[1].length
      break
    }
  }

  if (routeLine < 0) {
    // Providers exists, route does not: insert the route at the end of providers.
    const insertAt = lastContentIndex(lines, providersLine + 1, providersEnd) + 1
    generated = [`${' '.repeat(routeKeyIndent)}${mappingKey(routeKey)}:`, ...dumpYamlLines(routeConfig, routeKeyIndent + 2)]
    const next = [...lines.slice(0, insertAt), ...generated, ...lines.slice(insertAt)]
    return new RewriteResult({ text: bom + next.join(eol), changed: true, createdRoute: true, routeIndent: routeKeyIndent + 2 })
  }

  const routeEnd = findBlockEnd(lines, routeLine + 1, providersEnd, routeKeyIndent)
  generated = [`${' '.repeat(routeKeyIndent)}${mappingKey(routeKey)}:`, ...dumpYamlLines(routeConfig, routeKeyIndent + 2)]
  const edit = replaceRange(routeLine, routeEnd)
  if (!edit.changed) return new RewriteResult({ text, changed: false, createdRoute: false, routeIndent: routeKeyIndent + 2 })
  const next = [...lines.slice(0, edit.start), ...edit.replacement, ...lines.slice(edit.end)]
  return new RewriteResult({ text: bom + next.join(eol), changed: true, createdRoute: false, routeIndent: routeKeyIndent + 2 })
}

/**
 * Split argv into positional and `--flag` pairs (`--flag value` or `--flag`).
 * Unknown flags are returned too so the caller can reject them explicitly.
 *
 * @param {string[]} argv process arguments after the script path.
 * @returns {{flags: Map<string, string|boolean>, positionals: string[]}} parsed arguments.
 */
export function parseArgs(argv) {
  /** @type {Map<string, string|boolean>} */
  const flags = new Map()
  /** @type {string[]} */
  const positionals = []
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]
    if (!argument.startsWith('--')) {
      positionals.push(argument)
      continue
    }
    const name = argument.slice(2)
    const next = argv[index + 1]
    if (next === undefined || next.startsWith('--')) {
      flags.set(name, true)
    } else {
      flags.set(name, next)
      index++
    }
  }
  return { flags, positionals }
}
