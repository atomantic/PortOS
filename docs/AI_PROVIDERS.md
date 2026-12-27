# AI Providers — harnesses, services, presets

**Models → Providers** (`/ai/presets`) is where PortOS decides how an AI run is composed. A run is five independent choices, and the page is three views over them:

```
Harness  ×  Method  ×  Service  ×  Model  ×  Effort
```

| Axis | What it is | Where it lives |
|---|---|---|
| **Harness** | The program that drives a model: Claude Code, OpenCode, Codex, Antigravity, Cursor, Grok, Kimi, Pi, … and `direct` — PortOS's own HTTP runner. | Enabled per install on the Harnesses view |
| **Method** | How the harness is driven: `cli` (headless), `tui` (a PTY the agent runner attaches to), or `api` (the `direct` harness's only method). | Declared per harness |
| **Service** | The backend a harness is pointed at — a hosted API you hold a key for, a local runtime daemon, a subscription the harness signs into, or a fleet peer's gateway. An **instance** is a definition plus the **plan** you declared (`free` / `paid` / `subscription` / `local`), a credential, and the model catalog it last listed. | Service definitions ship with PortOS; instances are stored on this machine |
| **Model** | One entry of the service's catalog, narrowed by its plan. | The instance's `catalog` |
| **Effort** | The reasoning budget, on the harness's ladder (and per model where a model narrows it). | The model catalog |

Any **compatible** combination of enabled parts is runnable without a stored record: `pi.tui@nvidia-nim-free`, `direct.api@ollama`, `claude.cli@anthropic+corp-auth`. The grammar, the resolver, and which surfaces accept a composite id are in [Provider composition](#provider-composition). A **preset** is a *named* combination — the stored provider record every provider, model and effort picker selects — and every picker stays one dropdown of presets with a "Custom…" step that opens the compose flow.

## The three views

### Presets (`/ai/presets`)

For native hosted Claude CLI/TUI presets, **Generation → Claude auto-compact window** selects Claude's own default or an explicit 400K/1M-token window for future launches. This changes when Claude summarizes a conversation, not the model's context capacity or output limit. Larger windows can increase token usage. Local/custom endpoints retain their own context controls. The setting uses Claude Code's documented `CLAUDE_CODE_AUTO_COMPACT_WINDOW` environment option.

Managed coding jobs use the same PortOS Git/forge completion procedure on Claude, Codex and other tool-capable harnesses; they do not require a globally installed slashdo `/do:pr` or `/do:push`. For ordinary managed Claude launches, PortOS uses session-only `skillOverrides` to keep bundled slashdo command descriptions out of model discovery while retaining manual invocation. Explicit slashdo workflows also receive a pinned, on-demand index of their delegated commands, so they do not depend on independently installed workflow versions. Explicit provider settings/skill choices and restricted and lean sessions are preserved. Standalone Claude installations, authentication, and hooks are not modified.


The stored records, **grouped by harness** and ordered within a group by readiness (what can run first, what you switched on but cannot run yet second, what is switched off last). Readiness is still on every card as its color and badge; it no longer decides which section a card lands in. A record this machine's hardware cannot run is parked in a collapsed *Unavailable on this machine* section — kept, because the file is shared with your other machines.

- **Compatibility matrix** — harness rows × service columns, each cell the server's verdict on that pair (computed by the server): **offered** (click for a prefilled "New preset"), **blocked** with its reason (a side switched off, a missing key or endpoint), or **unreachable**.
- **Add Preset** opens the same composer as **Save as preset** on a Splash instance. Choose an enabled harness, a supported method, a compatible runtime or service, and a model. Choose **CLI + TUI** to save both modes together. **Splash instances** lists the primary, Glimmer and configured custom ports even before the first preset exists. Each uses its configured model. The save checks the instance again and stores a standalone preset for that port. Configured services create derived presets. The editor opens after a save from Providers.
- **Add standalone preset** (overflow menu, and a second control when the list is empty) — the hand-written legacy record, for a backend no definition describes. `/ai/presets/new` is still that form.
- The preset editor (`/ai/presets/:presetId`; `/ai/edit/:providerId` is a kept alias) shows a **derived** preset's connection-owned fields — type, command, endpoint, key, inline bootstrap — as *Derived from service …* with a link to the service, because the server re-materializes them from that service on every save and refuses an edit that would move one. Name, arguments, timeouts, model pins, effort and generation settings stay the preset's own. A **legacy** preset is fully hand-editable, as before, and offers *Convert to derived preset* when re-deriving it would change nothing about how it runs.
- A harness with both CLI and TUI modes has one shared provider configuration: catalog, access policy, model and tier pins, effort, fallback, hardware requirements, and generation settings. Saved tasks and peers keep working. When older records conflict on a shared setting, the CLI value takes precedence; if CLI is unset, a configured TUI value is retained. Their model catalogs and known context windows are merged. Arguments, headless-only arguments, timeouts, TUI timing, and CLI transport consent remain mode-specific because they control how each mode launches.
- **Tiers** (Light / Medium / Heavy / Ultra, [Model tiers](#model-tiers)) are pins on a preset, so a `model: "heavy"` selection resolves on whichever preset the task names.

### Recommended local coding presets

In **Models → Providers → Presets**, choose **Disabled** or **All** and look for **Coding** under OpenCode. These optional TUI presets pin a named model and use only its local service:

| Preset | What to have running |
|---|---|
| **Coding · Inkling 2 Mini · OpenCode / Splash** | Splash serving `inkling2-mini` |
| **Coding · Qwen4 35B · OpenCode / Splash** | Splash serving `qwen4-35b-a3b` |
| **Coding · Muse Glimmer 1.5 · OpenCode / Ollama** | Ollama with `muse-glimmer-1.5:30b` installed |

Splash serves one model at a time. Check **Models → Runtimes** for the currently served model before launching either Splash preset. **Refresh models** lists what the runtime serves; it doesn't install or switch models. Adding these presets does not change your active provider, download weights, or restart a runtime.

### Mixture of Agents presets

In **Models → Providers → Presets → Mixture of Agents**, select one aggregator and one to five reference models from enabled API providers. On a text run, the reference models answer in parallel, then the aggregator receives successful answers as advisory context. Each call is billed separately. An explicit selection can also be saved as a Persistent Mind thinking preset using the aggregator model without an effort pin.

Choose the privacy filter for advisor output. **Display** redacts advisor output shown to the caller. **Full** also redacts the advisory block sent to the aggregator. Chief of Staff → Runs keeps the prompt each run was sent, except for features that keep no text in run records, such as Ask.

### Harnesses (`/ai/harnesses`)

One card per registry harness: the **enable switch** (the user's word; a harness with no word follows whether its binary is detected on PATH; `direct` is always on), the detected and latest versions, the methods it runs, how many switched-on services it can reach, the install/update/removal lifecycle for its binary, model catalog refresh, and — for a program that signs into its own vendor — the subscription service only it can reach, with that service's readiness and a link to it. Sign-in itself (the ChatGPT device flow, for instance) stays on the preset card. A toggle here is one write plus a catalog invalidation, so an open picker's compose flow reflects it without a reload.

**Grok Unified.** On macOS and Linux, **Install Grok Unified** downloads the stable native binary from the official release feed, verifies its SHA-256, and checks the executable's version before selecting it. It does not run a remote shell script or remove existing Grok installs. PortOS uses the verified copy for bare `grok` launches on this instance; explicit executable paths stay unchanged. When switching from Grok 1.x, [sign in again on the first Grok 2.x launch](https://docs.grok.com/build/whats-new#sign-in-again-keep-your-setup) from PortOS before running headless jobs. Existing Grok configuration and sessions carry over. **Update** checks the same feed for a PortOS-managed copy. Windows retains the existing npm install path.

**Credential bootstraps** sits under the cards, collapsed until one exists: the launch wrappers a composite's `+<slug>` suffix names (`<command> <args…> <harness-name> [<separator>] <harness args>`), with the per-harness name map a wrapper may use (`claude` → `claude-code`). Saving never spawns anything; the wrapper runs only when a composite naming it executes.

**Antigravity (`agy`) and Google's terms.** Clause 6 of the [Antigravity terms](https://antigravity.google/terms) allows running the unmodified harness through its supported interfaces, including calling it as a tool or subagent from another harness and headless CLI use, which is how PortOS launches `agy`. It forbids using Antigravity OAuth tokens or entitlements directly inside third-party software, modifying the runtime or using it as a raw model proxy, and sharing or pooling an entitlement across users. Never add code that reads or forwards agy's stored credentials. The [Antigravity FAQ](https://antigravity.google/docs/faq#can-i-use-antigravity-cli-headless-mode-from-another-harness-or-share-accounts) confirms that another harness may invoke the unmodified `agy -p` as a tool or subagent. This does not change plan limits or sign-in requirements.

**Never use for code review.** Any preset's Connection tab has this switch (shared by a CLI/TUI pair). Every review run drops that preset's `provider:<id>` token from its resolved reviewer list, and drops a bare reviewer slug (`antigravity`, `codex`, …) once every preset fronting it has the switch on. A tier that ends up empty falls through to the next fallback tier. Direct local code-review requests for it are refused. Saved reviewer lists are left alone, and pickers label the reviewer **review off**.

### Services (`/ai/services`)

One card per instance, grouped by what the **definition** offers rather than by the plan this instance declared:

| Category | Rule |
|---|---|
| **Local** | `definition.family` is `local` (a daemon), whatever plan the instance selected. |
| **Subscriptions** | `definition.family` is `subscription` (the harness signs in). A definition that offers neither free nor paid, but lists `subscription`, lands here too. An account-backed service is not filed under free. |
| **Free + paid** | The definition lists both `free` and `paid`. An OpenRouter, NVIDIA NIM, or OpenCode Zen instance stays here whether this row's plan is free or paid. |
| **Free only** | Not local or subscription, and the definition offers `free` but not `paid` (including a fleet peer, whose plan is free). |
| **Paid only** | The definition offers `paid` but not `free`. |
| **Other/legacy** | No definition, or a shape the rules above cannot name. The row stays visible. |

The instance plan pill (`free`, `paid`, `subscription`, `local`) stays on the card next to that category. Filter chips show a count for each category (and All) after the current search. Search matches the service label, slug, and definition label/id/family. Sort is by name (A→Z), readiness (what can run first), or preset count (busiest first); equal rows break ties by name, then slug. Categories with nothing to show are omitted. The card grid is `auto-fit` with a `min(100%, 18rem)` track, so a narrow viewport stays one column and does not scroll sideways.

**Create preset** on a card opens the same compose flow as Add Preset, with that service selected once a compatible harness and method are chosen. The button stays visible but disabled — and says why — when the service is switched off, not ready, or has no definition. Opening the composer reads local runtime status without generating text. A ready derived preset still owns only its name, arguments, timeouts, model pins, effort, and generation settings; the service keeps the command, endpoint, credential, backend environment, and catalog.

Each card also shows readiness (*Ready*, *Needs a credential*, *Needs an endpoint*, *Switched off*), where its credential comes from (stored here, the environment, the install `.env`, the harness's own sign-in, or a bootstrap wrapper) with a *Get a key* link for a keyed vendor still waiting on one, its endpoints, and its catalog state. **Refresh catalog** is the one action on this page that contacts a provider, and it is never run on mount, on toggle, on display, or on opening compose (see the AI Provider Usage Policy in `AGENTS.md`) — it lists the instance's models through its definition's strategy (probe the endpoint, ask the daemon, ask the program that signs in, or the declared list) and filters them to the plan, then re-derives every preset on the instance.

**Add Service** walks definition → plan → credential / endpoint. A subscription needs neither (the harness signs in); a hosted API takes a key you store, a conventional environment variable, or a bootstrap wrapper; a local runtime needs the endpoint this install reaches it at. A service still named by a preset cannot be deleted.

#### Credential pools

A hosted-API service that runs on a key (stored or env) can hold more than one key. The card's **Credential pool** section lists the primary key, keys added to the pool, and numbered env siblings of the definition's variable (`OPENROUTER_API_KEY_2`, `_3`, … up to the first gap), each with a masked fingerprint and its status. Before a request fails over to another provider, it rotates within the pool:

| Failure | What cools | Default window |
|---|---|---|
| 429 on a per-model provider (Anthropic, OpenRouter) | That model on that key, after one same-key retry. Other models keep using the key. | `Retry-After` / reset hint, else 5m |
| 429 elsewhere | The whole key | `Retry-After` / reset hint, else 5m |
| 402, or a quota/billing body | The whole key | Reset hint, else 1h |
| 401 | The whole key; a key rejected twice in a row stays out until **Reset cooldown** | 15m |

Once every key is cooling, the last failure reaches the existing provider bench and fallback chain unchanged. Strategy is **Fill first** (default: the top healthy key, so a provider prompt cache stays warm, and the next request returns to it once its cooldown ends), **Round robin**, or **Least used**. Rotation runs only for a preset or composite that names the service (`serviceId`) and still runs under its primary key, with at least two keys usable for that endpoint.

An env entry stores only the variable's name, which must be the definition's own variable or a numbered sibling of it, and is read from the process at request time. A stored pool key is bound to the endpoint origin it was added under: once the service's endpoint moves to another origin, the key is withheld until you **Re-bind** it. Env siblings are used only on the definition's shipped host. Cooldowns are kept in memory and clear on restart. The status read never rotates or benches a key, and no response carries a key value.

This view replaces the old Backend Connections drawer: a connection is a service instance, and `/ai/connections/:id` redirects here. A preset names its service outright, and a preset's own settings live on its editor.

## Reaching the views

Every view and every open card is a URL — `/ai/harnesses/:harnessId`, `/ai/services/:serviceSlug`, `/ai/presets/:presetId` — reachable from ⌘K and voice ("AI presets", "AI harnesses", "AI services"). `/ai`, `/ai/new`, `/ai/connections[/:id]` and `/ai/harnesses/:id/connections[/:id]` redirect to their current homes.

## What federates

Nothing on this page. Harness enablement, bootstrap apps, service instances (endpoints, credentials, catalogs) and presets are machine-local: a service instance carries this host's execution environment and credential material (ADR [privacy records machine-local](./decisions/2026-08-08-privacy-records-machine-local.md)), and harness settings describe binaries on this host. A CoS task's provider selection crosses to a peer verbatim; a peer with no preset or service under that id reports it unresolved rather than substituting another.

## Provider composition

A composite selection has the form `<harness>.<method>@<service-slug>[+<bootstrap-slug>]`.
The method is `cli`, `tui` or `api`. A credential bootstrap is allowed for
CLI or TUI. Create combinations with **Custom…** and check them through the
provider catalog and readiness view. A disabled or missing part, an
incompatible route or a required credential that cannot be resolved makes
the saved selection unavailable. PortOS preserves the selection so repairing
the parts can restore it.

Work that picked an unavailable provider stops and names it: an agent task is
blocked, a commission skips that fire with a notice and a Creative Director
project pauses. Three kinds of unattended work go on instead and name the
missing provider on the run: a Schedule task whose pinned preset was deleted
uses the system default, a Series Autopilot run that starts without one of its
providers uses the next choice (the run's, the series' or the default), and
scene evaluation uses an installed local vision model (with none installed, the
project pauses). Fallbacks you configured still cover a provider that is rate
limited or out of quota.

Use **Save as preset** when a surface needs a stored provider. The global
active provider, a preset's fallback field and managed-app task type
overrides accept preset IDs. Derived presets source connection fields from
the service and retain their own model defaults, settings and catalog
narrowing. Edit connection-owned fields on the service. Peer installs resolve
the same saved reference against their own services and credentials.

Execution speed is a separate selection where the runtime supports it.
**Inherit/default** uses the preset’s saved speed if present. For Codex CoS
tasks and schedules without a speed selection, PortOS disables Fast and Ultra
Fast for that launch instead of inheriting the last interactive session’s
setting. Explicit TUI provider arguments still apply. **Standard** explicitly
requests standard service, and **Fast** can use more subscription credits. An
unsupported saved option is shown with a reason and can be cleared. Check
the run's effective tier evidence before treating a request as confirmed.


## Model tiers
Tiers are active routing configuration, not display-only labels. Each **preset**
(a stored provider record — see [Presets](#presets-aipresets)) maps
Light (mechanical work), Medium (routine work), Heavy (complex work), and Ultra
(exceptional frontier reasoning) to its own model. Tiers live on presets, not on
harnesses or services: configure them in Models → Providers → Presets, on the
preset's editor, and a tier name resolves on whichever preset a task names. Astra
and Fable are examples of Ultra choices; use a model supported by the selected
preset's service and plan.

A tier is an explicit request, never an automatic one. CoS runs a task on the tier
or model the task, role, or stage names, and otherwise on the preset's Default
Model — it does not pick a tier from the task description, priority, context size,
or learning history.
Prompt stages use the same four names (Light, Medium, Heavy, Ultra) or Default;
the legacy stage spellings Quick and Coding still resolve to Light and Medium.
An unset tier on a preset inherits its Default Model, so a preset only needs the
tiers it wants to map to a different model.
Dispatch labels communicate capability to planning/claim agents; they are guidance,
not permission to enable providers or spend on a new service.

Use `model:ultra` on an exceptional tracker task. In CoS task metadata, use
`model: "ultra"`; orchestration profiles accept the same tier names in each role's
`model` field. For example, an explicitly configured architect can request Ultra,
with a Medium implementer and Heavy reviewer. Exact model IDs still work and
remain appropriate for model-specific evaluations or compatibility requirements.
The tier resolves on the selected provider, including provider fallback.

A preset's own Default Model and tier pins are always valid for it, even when its
model list has not caught up (except Antigravity, whose list is the CLI's live
catalog). If a run still replaces the model that was asked for, its agent card
names both. The preset editor marks a tier pin that has a newer listed model of
the same family and offers to change it; nothing changes until you choose it and
save.

Model capability and reasoning effort are independent: Ultra does not imply
maximum effort. Provider defaults and scheduled jobs never upgrade to Ultra on
their own.
An unset Ultra mapping falls back to Heavy, then the provider default. Existing
installs receive an optional Ultra field; migration offers Fable additively on standard Claude catalogs, selects Astra/Fable
when advertised by the provider, and preserves all explicit Ultra pins.
No migration calls a provider or starts AI work.

Prefer role/stage tier assignments for portable workflows; keep exact pins for
intentional exceptions. Avoid bulk replacing installed stage pins or changing
scheduled tasks without the user's instruction.


## Curated hosted services

PortOS prioritizes subscription harnesses and local runtimes. Named hosted
services are curated, not a complete API marketplace. In **Models → Providers →
Services → Add service**, use **OpenAI-compatible endpoint** for other
gateways. Provide that service's own endpoint and credentials rather than
reusing a key issued by another service. Catalog refresh is an explicit action.

Nodecode remains supported for existing configured connections, but is no
longer offered as a new named service or seeded as a default preset. Only the
untouched, disabled original preset group is retired; customized records,
credentials, and existing service rows remain available.

See [hosted AI service proposals](../CONTRIBUTING.md#hosted-ai-service-proposals)
for the admission criteria.

## Custom OpenAI-compatible hosted endpoints

In **Models → Providers → Services → Add service**, choose **OpenAI-compatible
endpoint**, give it a descriptive label, enter the vendor's own API base URL
and dedicated key, and explicitly trust that HTTPS origin. Refresh the catalog
when ready. Trust belongs to that service and origin only; changing origin
requires re-entering or clearing the stored key. Cloud metadata destinations
remain blocked. No new domain is added to the shipped endpoint allowlist.

Compose a direct API or OpenCode preset from that service and choose the
intended model. The Free plan is a user declaration: the standard
`/models` listing does not prove that a model is free or that the upstream
will never charge. Use the provider's pricing and spend limits to verify that
before making requests. Trusted free custom presets do not automatically
substitute another PortOS provider or model when unavailable; they fail visibly.
For OpenCode, even its auxiliary model and enabled provider are pinned to the
selected configuration. Paid connections and unrelated subscriptions retain
their existing routing behavior.

## Model access
A provider's model list is what its upstream **advertises**, which for a hosted
gateway is the vendor's whole product line regardless of what your account can
reach. NVIDIA NIM's `/v1/models` answers with 80+ models; only a subset is free
on [build.nvidia.com](https://build.nvidia.com/models). An OpenRouter account may
be limited to the `:free` variants. A vendor key may be scoped to two models out
of thirty.

Entitlement is **not in the catalog response** — NVIDIA's entries carry `id`,
`object`, `created` and `owned_by` and no pricing, tier or entitlement field — so
PortOS cannot detect it. It is declared instead, per provider, in
**Models → Providers → Edit → Models → Model Access**.

## Shipped model additions

On startup, PortOS adds shipped model IDs to matching installed providers.
The update keeps custom IDs, order, defaults and tier selections. Removing an
ID in the Models editor records that opt-out for the provider. Adding the ID back in the editor clears that opt-out.
Existing records without an opt-out list receive missing shipped IDs on the
first reconciliation. Service-backed presets with an explicit model allowlist
keep that allowlist.

## What a policy does

| Mode | Effect |
|------|--------|
| `all` | Everything the provider advertises. The shipped default. |
| `allow` | Only models matching the pattern list. |
| `deny` | Everything except models matching the pattern list. |

Once set, the scope applies to **every model picker in PortOS** — provider cards,
the **Settings → AI Assignments** page, the **Models → AI Services** catalog summaries, CoS agent
and task pickers, pipeline stage pickers, reviewer model selection — and to the
**model comparison chart**, whose default pills and coverage list are built from
the models your providers can dispatch.

One provider is deliberately out of scope: the Codex ChatGPT-subscription
catalog asks the Codex app-server what the
signed-in account may actually run, so it already answers with the account's real
entitlement. A policy on a codex record does not narrow it further.

## Patterns

Case-insensitive globs over the whole model id:

- `*` matches any run of characters, `?` matches exactly one.
- Everything else is literal, so `moonshotai/kimi-k2.5` is an exact pin and
  `gpt-4.1` does not match `gpt-4x1`.
- There is no substring matching: `gemma` does not match `google/gemma-3-4b-it`.
  Write `*gemma*` if that is what you mean — a policy that silently widened
  itself would be one you cannot audit by reading it.

Ticking a model in the editor's catalog list adds its exact id to the same list,
so you can start from globs (`meta/*`) and refine by hand. A check mark on the
right of a row means one of your globs already covers it.

Useful shapes:

```
meta/*                                     # a vendor namespace
*:free                                     # an OpenRouter free variant
nvidia/llama-3.1-nemotron-70b-instruct     # an exact pin
```

## What it never does

- **The stored catalog is never narrowed.** Scoping happens on the way out to a
  reader; the stored provider keeps the real list. Switching back to "All models"
  restores it with no re-probe, and a refresh always re-learns the full catalog.
- **A configured model is never hidden.** A model pinned as the provider's
  default, a Light/Medium/Heavy/Ultra tier, or a fallback stays selectable even
  when the policy would exclude it — a picker whose stored value is missing from
  its options renders blank and re-points the provider on the next save. The
  policy governs what can be chosen *next*, not what the record already says.
- **Execution, accounting and refresh are never scoped.** Usage
  reconciliation, the runner and every harness catalog refresh read the
  unscoped list. The policy is about what a human may pick next, not about what
  already ran or what the upstream advertises.
- **A half-finished policy hides nothing.** Selecting `allow` before typing any
  pattern means "not configured yet", not "hide everything", so model pickers
  stay populated while you work. The editor says so explicitly rather than
  showing a reassuring count.

## Gateway inheritance

A hosted gateway is usually three PortOS records: the `api` provider, its
OpenCode CLI wrapper, and its TUI wrapper. They front the same upstream on one
account, so **a wrapper with no policy of its own inherits the gateway's** —
exactly as it already inherits the gateway's API key. Set the policy once on
`nvidia-nim` and the API, CLI and TUI options all narrow together.

A wrapper that declares its own policy keeps it. A CLI/TUI pair (`<stem>` /
`<stem>-tui`) shares one policy the way it already shares `models`: it is one
program on one backend.
