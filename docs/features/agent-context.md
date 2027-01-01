# Agent Tools (MCP)

PortOS can expose bounded context, governed semantic tools, and saved read recipes to CoS agents running on the same machine. The surface uses MCP Streamable HTTP, is disabled by default, and never initiates an LLM request. Context scopes, semantic reads, semantic writes, and recipe invocation are independently granted.

## Enable it

Open **Settings → API Access → Agent Tools (MCP)** and enable **local MCP context**. The setting is stored machine-locally in the existing `settings.json` store; no context data is copied into a new store. Enabling the transport does not grant semantic reads, writes, or saved recipes; every action grant defaults off.

The endpoint is:

```text
/api/agent-context/mcp
```

Use `http://127.0.0.1:5555` when PortOS is running over HTTP. When PortOS HTTPS is enabled, local scripts can use the loopback HTTP mirror on `http://127.0.0.1:5553`. The runtime manifest is available at `GET /api/agent-context/manifest` even while the MCP endpoint is disabled.

## Network and authentication boundary

The route checks the TCP socket address, not forwarding headers, and accepts only IPv4 or IPv6 loopback callers. A supplied `Origin` header must also identify a loopback origin. Tailnet, LAN, public, proxied, and federated callers are rejected.

The normal PortOS authentication gate runs before this route. If an instance password is enabled, the MCP client must also send a valid PortOS session, Bearer token, or Basic credential.

A CoS agent spawned by PortOS already holds one: the server mints a loopback session token and injects it as `PORTOS_API_TOKEN` (`server/services/agent/agentApiAuth.js`), so an agent authenticates with `-H "Authorization: Bearer ${PORTOS_API_TOKEN:-}"` on any PortOS API call. The variable is empty when no instance password is set, and it is never given to a public-content review stage.

This first transport is intentionally stateless: it emits no MCP session identifier, accepts JSON responses to POST, and returns `405` for GET/DELETE on the MCP endpoint. It implements protocol version `2025-11-25` and recognizes the compatible `2025-03-26` and `2025-06-18` request headers.

## Disclosure profiles and scopes

The default profile is **Metadata only** with only **Navigation** and **Workspaces** enabled.

| Profile | Returned content |
|---|---|
| Metadata only | Generic record labels, bounded counts, routes, and opaque stable references. Search matches against redacted text (secrets, PII, and redaction markers are stripped before matching) and never returns record bodies. |
| Redacted summaries | Selected source summaries after high-confidence secret, email, IP address, home-directory, phone, and explicit coordinate redaction. This is an additional opt-in, not an anonymization guarantee. |

Scopes are independently configurable:

| Scope | Source | Privacy behavior |
|---|---|---|
| Navigation | PortOS navigation manifest | Page labels, aliases, sections, and routes only. |
| Workspaces | Workspace context summaries | Task counts; repository paths, branches, shell sessions, and raw app identifiers are excluded. Workspace identifiers become opaque hashes. |
| Brain | Brain search projections | Opaque record references in metadata mode; redacted projected text only in summary mode. Only projected fields become context candidates; attachments, embeddings, and full records are never returned. |
| Identity | Legacy identity-export preview | Section labels and presence only. Raw export records and generated export files are never returned. |

Privacy Vault records, credentials, secrets, authentication material, federation peers, network topology, machine identity, command/browser/message history, health records, and raw personal exports are excluded from every profile.

## Context tools and budgets

All context tools carry MCP `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, and `openWorldHint: false`. Their advertised JSON Schemas are generated from the same [PortOS schemas](../../server/lib/schema/) that validate runtime calls and outputs.

| Tool | Purpose |
|---|---|
| `context_profile` | Inspect active scopes, profile, exclusions, and budgets before querying. |
| `search_context` | Search one or more enabled scopes. |
| `get_context` | Resolve one stable opaque reference. |
| `list_context` | Page through one enabled scope. |
| `resolve_navigation` | Resolve a PortOS page alias when Navigation is enabled. |

Calls are capped at 25 returned items, 1,000 inspected source items per scope, 320 characters per summary, 200 characters per query, 20,000 serialized characters, and approximately 5,000 tokens per structured result. Source failures produce an MCP tool error rather than masquerading as an empty result. A capped scan sets `sourceTruncated: true`; search/list also set `truncated: true`, so partial coverage cannot look complete. Data-bearing results also expose `sourceStatus: "fresh" | "stale"`, so a retained snapshot cannot be mistaken for a live read.

## Semantic action grants

The same MCP endpoint can advertise the curated `portos_tool` catalog used by Persistent Mind and the authenticated HTTP tool adapter. It never turns the HTTP route catalog into callable functions.

| Grant | Default | Capability |
|---|---|---|
| Semantic PortOS reads | Off | Bounded Brain, goals, journal, calendar, health-summary, feed, catalog, time/weather, process-status, and CoS-status adapters. |
| Semantic PortOS updates | Off | Typed Brain capture, journal append, goal progress/notes, health logging, and feed-state actions. Also `browser.request_human`, which [asks the user for help with a browser tab](./browser.md#ask-the-user-for-help-with-a-tab). |
| Saved read recipes | Off | Invoke eligible recipes from the machine-local Persistent Mind library. Recipe authoring remains Mind-only, and every underlying semantic read grant is still required. |
| Federated Eidoverse guest travel and chat (`visitEidoversePeers`) | Off | Visit registered peers as a guest and exchange live chat. Enable it under **Settings → API Access → Allow federated Eidoverse guest travel and chat**. |
| Private Eidoverse world management (`manageEidoverse`) | Off | Project resources (also needs semantic reads), build bounded content, manage world roles, and speak as the persistent Chief of Staff identity, in this install's private world. Enable it under **Settings → API Access → Allow private Eidoverse world management**. |
| Website login fill (`browserVaultFill`) | Off | `browser.vault.list` (login metadata: label, exact origins, masked username, `hasTotp`) and `browser.vault.fill` (the host types a saved credential or current 2FA code into a managed-browser tab whose live origin exactly matches). The agent never receives the password, setup key or code. Enable it under **Settings → API Access → Allow website login fill**. Not available to the Persistent Mind. See [the fill contract](./browser.md#model-blind-website-login-fill). |

Every semantic tool has a stable namespaced ID, a provider-safe MCP name, a closed input schema, side-effect/idempotency annotations, and a normalized result. MCP `tools/list` includes only actions granted in Settings. Shell/filesystem access, raw HTTP, arbitrary URLs, SQL, browser control, process control, paid generation, credential disclosure, and Persistent Mind task creation are not part of the CoS-agent MCP catalog. The only messaging to another install is the Eidoverse chat grant. There are two browser actions. The website login fill grant above fills a credential the agent can't read and never navigates or submits. `browser.request_human` only notifies the user and never touches the tab.

Saved recipes are re-read on every stateless `tools/list`, manifest, HTTP catalog, and invocation. A recipe is advertised only when its active revision contains one to five read steps that are all available in agent scope and the agent holds the recipe grant plus every underlying read grant. Each child executes with freshly loaded Agent Tools authority; revoking access stops later children and immediately denies a cached recipe name. Agent calls receive a local five-child budget when no Persistent Mind turn budget exists.

Native catalog records expose only recipe provenance, active revision, underlying tool names, availability, and a bounded disabled reason. OpenAI, Anthropic, and MCP formats receive the recipe purpose, input schema, and a short local-recipe revision suffix. Definition literals, bindings, revision history, and execution results are never included. Updating, archiving, or restoring a recipe changes the HTTP catalog `ETag` so stateless clients can re-list without session notifications.

For retry-safe semantic writes, send an `Idempotency-Key` header with the MCP POST. PortOS binds it to the normalized tool call; a repeated key with different content fails rather than executing a different action.

## Context contract evaluation

The public manifest and tool-call contract have a fixture-backed black-box suite. It creates a fresh in-memory contract for every case, replaces every navigation/workspace/Brain/identity source with sanitized fake records, and never reads the running instance, a real workspace, the Privacy Vault, or an AI provider.

Run it from the repository root:

```bash
npm run --silent eval:agent-context -- --failure-threshold 0
```

The command writes one JSON report to stdout and exits non-zero when `fail + error` exceeds the threshold. Every case reports `pass`, `fail`, `error`, or `skip` plus its fixture source and tool pointer. Use `--fixture <path>` to evaluate another declarative suite with the same schema. The checked-in cases cover manifest/runtime parity, read-only annotations, search/list/get/navigation/profile calls, scope and privacy boundaries, result and approximate-token budgets, unknown records, source errors, and stale-source signaling.

## Protocol example

Initialize before listing or calling tools:

```bash
curl -sS http://127.0.0.1:5555/api/agent-context/mcp \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "initialize",
    "params": {
      "protocolVersion": "2025-11-25",
      "capabilities": {},
      "clientInfo": { "name": "Example Client", "version": "1.0" }
    }
  }'
```

Then send `notifications/initialized` and use `tools/list` or `tools/call` on the same URL. Since the server is stateless, there is no session token to retain.
