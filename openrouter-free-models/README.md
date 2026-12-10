# @local/openrouter-free-models

A **DeepSeek Harness host plugin** that keeps the `openrouter` provider route in
step with **OpenRouter's live catalogue**, exposing only models that cost
nothing.

The pi-ai catalogue that ships inside DSH is a build-time snapshot of OpenRouter.
Two consequences follow, and this plugin exists for both:

- **Paid models appear.** The snapshot lists roughly 400 OpenRouter chat models,
  most of them paid, and the picker shows every one of them.
- **New free models are missing.** A free model OpenRouter publishes after the
  DSH release — for example `meta/muse-ember-1.1:free` — is not in the snapshot,
  so it never appears until the app updates.

The plugin replaces that snapshot for the route with the live answer: it reads
`GET https://openrouter.ai/api/v1/models`, keeps the entries that are both free
and chat-capable, and writes them onto the route.

- Zero dependencies, plain Node ESM, host-side only (no Web/client code).
- Read-only catalogue discovery; it never sends a chat completion.
- Writes through `ctx.settings.update('llm-pi-ai', { providers: … })`, which
  hot-applies — no restart is needed for the model list itself.
- Failure-safe: an unreachable catalogue, a missing key or a rejected write logs
  a warning and leaves the current route untouched. An empty list is never
  written.
- Idempotent: the profile patch is only rewritten when the computed route
  actually differs from what is stored.

## What is exposed

A catalogue entry becomes a model on the route only when all three hold:

| Test | Why |
| --- | --- |
| `pricing.prompt` and `pricing.completion` are exactly `0` (and `pricing.request`, when published, is `0`) | Anything else is a paid model. A missing or unparseable price block also disqualifies the entry: exposing a model whose price could not be read is the one mistake this plugin exists to prevent. |
| The declared output modalities are `text` and nothing else | OpenRouter also lists free image, audio and video models (for example the Lyria music models). A chat picker can only use text-in, text-out entries. An entry that declares no output modalities at all is kept, because the field postdates some entries. |
| The entry carries a usable `id` | Without an id the model cannot be requested. |

Each selected model gets:

- `id` — OpenRouter's model slug, which is also what a request sends.
- `name` — OpenRouter's display name.
- `contextWindow` — `context_length`, when reported.
- `maxTokens` — `top_provider.max_completion_tokens`, when reported, optionally
  clamped by `maxTokensCap`.
- `input` — `["text"]`, plus `"image"` when OpenRouter declares image input.

Capacities are emitted only when OpenRouter reports them; an absent value falls
through to the route's own defaults rather than being invented.

## Reasoning depth

Each model offers exactly the thinking levels OpenRouter publishes for it, in
the per-model `reasoning` object of `/models`:

```json
"reasoning": { "supported_efforts": ["max", "xhigh", "high", "medium", "low", "minimal"], "mandatory": true }
```

OpenRouter's effort names are the same ones this harness uses, so a level passes
through to the request unchanged (`reasoning: { effort: "high" }`) instead of
being translated — no conservative subset is needed.

- A model with an empty `supported_efforts` reasons without an adjustable
  effort, and gets no levels. Declaring levels it does not accept would be a
  promise the endpoint rejects mid-turn.
- `Off` is offered only when `none` is among the accepted efforts. A model that
  declares reasoning `mandatory` rejects `none`, and pi-ai can only express
  "off" as `reasoning.effort: "none"`, so for those the choice is omitted and
  unset means "send no reasoning parameter" (the model's own default).
- A model with no `reasoning` object at all gets no levels.

Set `declareReasoning: false` to leave every model with no selectable depth.

## Route fields

The write replaces the whole `providers.openrouter` object, so the config is
assembled from three sources: fields the user already declared on that route
(`headers`, `retryPolicy`, capacities, `compat` — the plugin has no opinion about
them and preserves them), the fields the plugin owns (`api`, `baseURL`,
`models`), and `apiKeyEnv`, which is carried over so the write cannot unbind the
API key.

`api: openai-completions` is set on the route rather than on each model. The
shipped OpenRouter catalogue spans several protocols, so the adapter has no
single protocol to infer for a model it does not describe; a free model it has
never heard of would otherwise be refused at resolution time with *"needs an
api"*.

## Timing

```
initialDelayMs (6s) ──► sync ──► refreshMinutes (60) ──► sync ──► …
```

The first sync runs shortly after the plugin mounts, deliberately outside the
plugin-mount HMR transaction, because the settings write takes its own loader
lock and nested transactions are rejected. That is not just a delay: the lock
(`hmr.runExclusive`) tracks its transaction with an `AsyncLocalStorage`, whose
context every timer and watcher created inside it inherits — including timers
created during `apply()` when the plugin is mounted by a hot install. So the
first timer *and* the trigger watcher are registered through the same
`AsyncLocalStorage.exit(...)` DSH uses for its own config watchers. Without that
escape a bundle installed into a running app could never write, no matter how
long it waited; a plugin mounted at boot is unaffected either way.

A failed cycle retries after `failureRetryMinutes` (10) instead of waiting the
full interval.

To force a sync without restarting, touch the trigger file:

```powershell
New-Item -Force "$env:DSH_HOME\plugin-data\openrouter-free-models\refresh.request" | Out-Null
```

The last cycle is published to
`$DSH_HOME\plugin-data\openrouter-free-models\status.json`:

```json
{
  "updatedAt": "2026-12-10T16:16:36.000Z",
  "ok": true,
  "lastSuccessAt": "2026-12-10T16:16:36.000Z",
  "lastChangedAt": "2026-12-10T15:16:24.000Z",
  "lastAdded": [],
  "lastRemoved": ["particle-ai/particle-1:free"],
  "fetched": 438,
  "exposed": 12,
  "added": [],
  "removed": [],
  "written": false,
  "error": null
}
```

`written` describes the cycle that just ran, so a run on an unchanged catalogue
reports `false` with empty `added`/`removed`. `lastChangedAt`, `lastAdded` and
`lastRemoved` describe the last cycle that *did* rewrite the route, and survive
restarts — they answer "has anything new appeared since I last looked?" without
comparing model lists by hand.

## Failure behaviour

| Situation | Behaviour |
| --- | --- |
| Key missing / credentials service absent | warning (once), no write, status `ok: false` |
| Catalogue unreachable / HTTP error / bad JSON | one retry, warning, no write, status `ok: false` |
| Listing has no free chat models | warning, no write (never empties the route) |
| Generated route rejected by local validation | warning naming the field, no write |
| Settings write rejected | warning, no write, the previous route stays in force |

## Configuration

Every field is optional and documented in `cordis.patch.yml`. The ones worth
knowing:

- `freeOnly` — `true` by default. Setting it to `false` exposes the whole
  catalogue through the same live sync, which is how to get auto-refresh without
  the free filter.
- `declareReasoning` — `true` by default; see *Reasoning depth* above.
- `refreshMinutes` — 60 by default.
- `maxTokensCap` — `0` (keep the reported capability) by default. Set it, for
  example to `65536`, if an endpoint rejects a very large `max_tokens`.
- `maxModels` — `0` (unlimited) by default.
- `dryRun` — `true` logs the computed route instead of writing it.

## Uninstall

Disable the `openrouter-free-models` row, or remove the bundle. The route written
into the profile patch stays behind; delete its `models` list (or the whole
`openrouter` entry) with **Settings → Models** to return to the shipped
catalogue.
