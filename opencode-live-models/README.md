# @local/opencode-live-models

A **DeepSeek Harness host plugin** that keeps an extra declared model provider route
(`opencode-go-live`) in sync with the **live OpenCode Go gateway model list**, so models
the gateway adds after a DSH release (for example `Hy4 flash Free`) show up in the model
picker without an app update.

- Zero dependencies, plain Node ESM, host-side only (no Web/client code).
- Read-only gateway discovery (`GET /models`); it never sends a chat completion.
- Writes through `ctx.settings.update('llm-pi-ai', { providers: … })`, which hot-applies —
  no restart is needed for the model list itself.
- Failure-safe: an unreachable gateway, a missing key or a rejected write logs a warning
  and leaves the current route untouched. An empty model list is never written.
- Idempotent: the profile patch is only rewritten when the computed route actually
  differs from what is stored.

## Installation

[Install from GitHub in the DeepSeek Harness plugin manager](./INSTALL.md).

## How it works

```
            ┌──────────────────────────── your profile (cordis.patch.yml) ───────────────────────────┐
            │ - id: llm-pi-ai                                                                          │
            │   config.providers:                                                                      │
            │     opencode-go:        (shipped, static catalog — left untouched)                       │
            │     opencode-go-live:   (this plugin keeps this one in sync) ─────────────────────────┐  │
            └──────────────────────────────────────────────────────────────────────────────────────┼──┘
                                                                                                    │
 1. resolve credential (ctx.credentials.resolve("OPENCODE_GO_API_KEY"))                            │
 2. GET https://opencode.ai/inference/go/openai/v1/models   (read-only, 15s deadline, 1 retry)     │
 3. map each chat entry -> DSH model profile:                                                      │
      id, name, contextWindow=limit.context, maxTokens=limit.output,                              │
      input=[text(,image)], reasoningEfforts={none->off, low..max}                                 │
 4. subtract ids the shipped catalog route already serves (ctx.llm.listModels("opencode-go"))      │
 5. compare with the stored route; write only on change ────────────────────────────────────────┘
```

The first sync runs `initialDelayMs` (default 5 s) after the plugin mounts — deliberately
outside the plugin-mount HMR transaction, because the settings write takes its own loader
lock and nested transactions are rejected. After that the plugin resyncs every
`refreshMinutes` (default 360), or immediately when the trigger file is touched.

### What is exposed, and what is deliberately skipped

- **Only models missing from the bundled catalog route.** The shipped `dsh-llm-pi-ai`
  catalog is a build-time snapshot of a provider named `opencode-go`. Models it already
  serves stay there; the live route carries only the remainder, so the picker shows each
  model once. If the catalog route cannot be read, the plugin falls back to exposing every
  live model for that cycle (logged as a warning) rather than writing nothing forever.
- **Chat models only** (`type: "chat"`, or a missing type, which the gateway only omits for
  chat models today). Other model classes are skipped.
- **All chat models are exposed regardless of `recommended_api`.** The gateway translates
  text models across API families, and a single declared `openai-completions` route can
  serve models whose metadata recommends `responses` or `messages` (verified end to end).

### Failure behaviour

| Situation | Behaviour |
| --- | --- |
| Key missing / credentials service absent | warning (once), no write, status `ok: false` |
| Gateway unreachable / HTTP error / bad JSON | one retry, warning, no write, status `ok: false` |
| Listing has no usable chat models | warning, no write (never empties the route) |
| Every live model already in the catalog | info line `exposed=0 written=no`, nothing to do |
| Generated config rejected by `dsh-llm-pi-ai` | warning, no write; the editor validates first anyway |
| Settings write fails / conflicts | warning (conflict retried once), profile unchanged |
| Plugin unloaded / hot-reloaded | timer, watcher and in-flight request are disposed; no leak |

## Configuration

All knobs are optional. The bundle ships the defaults below; a profile-patch row with the
same id **replaces** the whole config object (Cordis patch semantics), and any key you
leave out falls back to the code default — so `- id: opencode-live-models` with just
`refreshMinutes: 1` keeps every other default.

| key | default | meaning |
| --- | --- | --- |
| `enabled` | `true` | run the sync at all |
| `providerRoute` | `"opencode-go-live"` | provider route key this plugin owns |
| `displayName` | `"OpenCode Go (live)"` | provider group shown in the model picker |
| `baseURL` | `"https://opencode.ai/inference/go/openai/v1"` | OpenAI-compatible gateway base |
| `api` | `"openai-completions"` | wire protocol of the declared route |
| `apiKeyEnv` | `"OPENCODE_GO_API_KEY"` | credential reference to resolve |
| `sourceRoute` | `"opencode-go"` | catalog route whose models are subtracted (`""` = expose all) |
| `refreshMinutes` | `360` | periodic sync interval (1..10080) |
| `failureRetryMinutes` | `15` | retry interval after a failed sync |
| `initialDelayMs` | `5000` | delay before the first sync after mount |
| `requestTimeoutMs` | `15000` | deadline per listing request |
| `retryDelayMs` | `800` | pause before the one retry |
| `modelsURL` | `""` | explicit listing URL (default `baseURL + "/models"`) |
| `sessionId` | `"ses_dsh_opencode_live"` | static `x-opencode-session` value (`""` omits it) |
| `extraHeaders` | `{}` | extra static route headers, string → string |
| `modelTypes` | `["chat"]` | gateway entry types to expose (`[]` = all types) |
| `routeCompat` | `{}` | optional route-level pi-ai compat switches (advanced) |
| `settingsNamespace` | `""` | `llm-pi-ai` settings namespace (`""` = auto-discover) |
| `dryRun` | `false` | log the computed route instead of writing |
| `watchTrigger` | `true` | watch the refresh trigger file |
| `triggerFile` | `""` | explicit trigger path (default depends on `DSH_HOME`) |
| `triggerDebounceMs` | `500` | trigger debounce |

### Bundle row (`cordis.patch.yml` in this package)

```yaml
- insert:
    - id: opencode-live-models
      name: '@local/opencode-live-models'
      config:
        enabled: true
        providerRoute: opencode-go-live
        displayName: 'OpenCode Go (live)'
        baseURL: 'https://opencode.ai/inference/go/openai/v1'
        apiKeyEnv: OPENCODE_GO_API_KEY
        sourceRoute: opencode-go
        refreshMinutes: 360
        sessionId: ses_dsh_opencode_live
```

A profile-level override of any knob looks like this (restate only what you change; patch
config replaces, code defaults fill the rest):

```yaml
- id: opencode-live-models
  config:
    refreshMinutes: 1
```

## Observability

### Status file

After every sync attempt the plugin atomically writes
`<DSH_HOME>/plugin-data/opencode-live-models/status.json` (best effort, tiny):

```json
{
  "updatedAt": "2026-11-18T20:30:00.000Z",
  "ok": true,
  "lastSuccessAt": "2026-11-18T20:30:00.000Z",
  "fetched": 32,
  "exposed": 10,
  "added": ["hy4-flash-free", "qwen4-max"],
  "removed": [],
  "written": true,
  "error": null
}
```

`lastSuccessAt` survives restarts. `error` carries a short human message on failure paths
(missing credential, no pi-ai entry, gateway failure, write failure, …).

### Logs

One INFO line per sync, for example:

```
[opencode-live-models] ready (refresh every 360 min; route "opencode-go-live" from "opencode-go"; trigger file: …; status file: …)
[opencode-live-models] sync(startup): fetched=32 exposed=10 (22 already in "opencode-go") added=[beam-free,gemini-4-argon,...] removed=[] written=yes
```

Failures are single warning lines (no stack spam).

### Forcing an immediate sync

Touch the trigger file (the plugin watches its directory, moving the plugin reloads it
cleanly):

```powershell
# default: $env:DSH_HOME\plugin-data\opencode-live-models\refresh.request
New-Item -ItemType File -Force "$env:DSH_HOME\plugin-data\opencode-live-models\refresh.request" | Out-Null
# or simply
Get-Date | Out-File -Append "$env:DSH_HOME\plugin-data\opencode-live-models\refresh.request"
```

Writing the same file again triggers another sync (debounced by `triggerDebounceMs`).
Changing `refreshMinutes` in the profile patch and letting the plugin hot-reload also
reschedules the periodic timer.

## Standalone repair tool (no harness required)

`bin/sync-apply.mjs` does the same fetch → map → route-config step on **plain Node** and
rewrites only `- id: llm-pi-ai` → `config.providers.<routeKey>` in a profile patch. It
preserves every other byte of the file, writes a timestamped `.bak` next to it, and is
idempotent. Unlike the plugin it cannot ask the running harness which models the catalog
serves, so it subtracts the snapshot in `data/catalog-opencode-go.ids.json`
(regenerate with `bin/catalog-snapshot.mjs` under the bundled Electron-as-node runtime).

```powershell
node bin/sync-apply.mjs --file "$env:DSH_HOME\profiles\desktop\cordis.patch.yml" --dry-run
node bin/sync-apply.mjs --file "$env:DSH_HOME\profiles\desktop\cordis.patch.yml"
```

Useful flags: `--dry-run`, `--print-models` (JSON), `--print-patch`, `--route-key`,
`--key-ref`, `--credentials`, `--all-models`, `--catalog`, `--entry-id`, `--create-entry`.
Exit codes: `0` ok/unchanged, `1` usage/file error, `2` credential missing,
`3` invalid generated config, `4` gateway listing failed.

## Smoke test

`test/sync-smoke.mjs` performs a live **read-only** dry run (gateway GET + mapping, no
config writes) and prints the route config as a YAML block:

```powershell
# full check, including validation against the REAL dsh-llm-pi-ai Config schema read
# from the installed app.asar:
$env:ELECTRON_RUN_AS_NODE='1'
& "C:\...\DeepSeek Harness.exe" test/sync-smoke.mjs

# plain Node: everything except the real-schema check
node test/sync-smoke.mjs
```

Options: `--credentials`, `--profile-patch` (prints added/removed versus the current
route), `--key-ref`, `--base-url`, `--models-url`, `--route-key`, `--catalog`,
`--all-models`, `--json`, `--no-real-schema`. The API key is read from
`.credentials.yaml` and never printed.

## Unit tests

```powershell
node --test tests/
```

59 tests cover option resolution, entry → DSH profile mapping, route building and
validation, idempotency/merge comparison, profile-patch rewriting, the sync decision
matrix (success, no-op, catalog-unavailable fallback, failures, conflict retry, busY,
dispose, trigger file, status file) and the request-header hook.

## Requirements and compatibility

- DeepSeek Harness **0.2.2-rc.1** (tested); any DSH build that provides
  `ctx.settings`, `ctx.llm` and `ctx.credentials` and accepts `dsh-llm-pi-ai`
  `providers.<route>` config.
- Node >= 22 for the standalone tools (global `fetch`).
- No host file writes except the profile patch (through the settings service) and the
  small `status.json`/`refresh.request` files under `<DSH_HOME>/plugin-data/`.

## Limitations and risks

- **Separate provider group.** The live models appear under their own provider group
  (`OpenCode Go (live)`); they are not merged into the shipped `opencode-go` group.
- **Only models missing from the bundled catalog.** As the bundled catalog is updated by
  DSH releases, models migrate from the live group into the shipped one; duplicates are
  prevented by construction, but the grouping may change across app updates.
- **Stale route retention.** Because an empty model list is never written, a live route
  that becomes fully covered by a newer catalog keeps its previous models until the plugin
  next sees a non-empty difference (or the user removes the route). This is the safe
  trade-off: a transient bad listing can never wipe the route.
- **Shared `x-opencode-session` header.** The route declares a stable static session value
  so requests are accepted; a waterfall hook additionally forwards the real
  `request.sessionId` when the harness provides one (the static header is the fallback).
- **Reasoning effort dispatch** uses pi-ai's OpenAI-completions defaults (the gateway
  accepts `reasoning_effort`); verify a specific model before relying on level selection.
- **Catalog detection depends on the running harness.** If `ctx.llm.listModels("opencode-go")`
  is unavailable during boot, one cycle may expose models that are also in the catalog;
  the next cycle corrects it.
- **Default model references.** If a profile sets `agent-default-model` to a model on this
  route, and the gateway ever drops that model, the default model must be changed. The
  plugin never deletes models from the shipped catalog route or any other provider.

## Uninstall

Remove the bundle from `dsh.profile.bundles` / the inserted row from your profile patch,
then either remove the `opencode-go-live` row from `config.providers` (or set
`enabled: false` to stop syncing but keep the last known model list). Nothing else is
modified by the plugin.

## Package layout

```
index.js                    plugin entry: name/inject/apply, header waterfall hook
lib/constants.js            shared vocabulary and defaults
lib/options.js              config normalization (never throws)
lib/models.js               gateway entry -> DSH model profile mapping
lib/route.js                route build/compare/validate (mirrors dsh-llm-pi-ai rules)
lib/gateway.js              read-only listing GET (timeout, one retry, bounded body)
lib/sync.js                 sync engine: discovery, diff, settings write, timers, watcher, status
lib/patch-yaml.js           standalone-tool YAML block dump + profile-patch rewrite
lib/credentials.js          .credentials.yaml reader for the standalone tools
bin/sync-apply.mjs          standalone fallback/repair tool (plain Node)
bin/catalog-snapshot.mjs    regenerate data/catalog-opencode-go.ids.json from app.asar
data/catalog-opencode-go.ids.json  catalog snapshot for the standalone tools only
cordis.patch.yml            bundle layer: inserts the plugin row with default config
test/sync-smoke.mjs         live read-only dry run
tests/*.test.mjs            node:test unit tests
```

## Manual refresh / verification quick reference

```powershell
# force a sync (any write/touch of the trigger file)
"refresh $(Get-Date -Format o)" | Out-File -Append "$env:DSH_HOME\plugin-data\opencode-live-models\refresh.request"
# read the observable result
Get-Content "$env:DSH_HOME\plugin-data\opencode-live-models\status.json"
# preview the route without writing (live gateway)
node test/sync-smoke.mjs --profile-patch "$env:DSH_HOME\profiles\desktop\cordis.patch.yml"
```
