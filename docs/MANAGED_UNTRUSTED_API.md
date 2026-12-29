# Managed untrusted-content API

A local managed app that reads untrusted social content (private messages and public replies) can use PortOS's model-abuse boundary through this API instead of screening and prompting models itself. Every route reuses the untrusted-content pipeline in `server/services/untrustedContent.js`: Prompt Guard screening, the tool-free completion transport, and the per-source provider eligibility rules configured under **Models → Abuse Guard**.

The API is fail-closed and tool-free. PortOS never acts on a model's output: it returns the output to the app, and the app decides what to do with it.

## Credentials

An app uses a scoped credential, never an operator session or the agent key. An app credential that reads attacker-controlled text must not carry host control.

- Tokens are `mu1_` followed by 64 lowercase hex characters. PortOS stores only the SHA-256 digest, in the machine-local `data/managed-untrusted-credentials.json`. The file is never federated, is written at mode `0600`, and is backed up and restored as a credential record ([Backup & Restore](BACKUP.md)).
- Each credential belongs to one existing, unarchived managed app and grants:
  - `sources`: the untrusted-content sources the app may submit (`social-message`, `social-reply`, or any other source in `server/lib/untrustedContentSources.js`);
  - `actorPresets`: the actor preset ids the app may name;
  - `repoScan`: whether the app may request repository scans.
- A credential lives 1 to 365 days. Re-issuing rotates it: the old token stops working immediately.

### Owner provisioning

Use the **Managed app credentials** card in the Abuse Guard panel, or the owner API:

- `GET /api/managed-untrusted-admin` lists credential metadata. It never returns digests or tokens.
- `POST /api/managed-untrusted-admin/:appId/credential` with `{ "sources": ["social-message"], "actorPresets": ["reply-draft"], "repoScan": false, "ttlDays": 30 }` issues or rotates the app's credential. The response contains `credential` **once**; do not log or publish it.
- `DELETE /api/managed-untrusted-admin/:appId/credential` revokes it.

With a password configured, administration requires a verified owner session. Cross-origin requests, `mu1_` and `mv1_` app tokens, peer credentials and the agent key are refused (403).

## Who may call `/api/managed-untrusted/v1/*`

Every request needs `Authorization: Bearer mu1_…` from a direct loopback socket with no cross-origin `Origin` and an allowed `Host`. The check runs whether or not the instance password is set.

- A remote, proxied (Tailcat ingress) or cross-origin caller gets 403 before any credential check.
- Any other credential (an owner session, the agent key, a peer token or Basic credential, a managed-visitor `mv1_` token) gets 401.
- A `mu1_` token reaches only this namespace. Every other write route, such as `POST /api/local-llm/security-guard/scan`, still refuses it with `403 HOST_CONTROL_FORBIDDEN`.
- A request for a source, actor preset or repository scan the credential was not granted gets 403 before any model call.

## Sources and actor presets

`social-message` (private messages) and `social-reply` (public replies) are ordinary, non-private sources. Pin each one's analysis provider, and each actor preset's provider, to a local model. If a local model underperforms, you can switch either to a cloud text API from the Abuse Guard page without a code change. The tool-free transport and API-only eligibility still apply. The localhost-only rule still covers the private message sources (`messages`, `email`, `imessage`, `signal`). Configure each source's guard, provider pin and local scorer mode in the Abuse Guard panel.

An **actor preset** is an operator-chosen `{ id, providerId, model, effort }` for the final model that produces an output, such as a reply draft. There can be up to 16 presets. `id` matches `^[a-z0-9][a-z0-9-]{0,47}$`, and `effort` is `null`, `low`, `medium` or `high`. Effort is sent as `reasoning_effort` on `/chat/completions` and as `think` on Ollama's native chat. A preset is subject to the same eligibility as analysis for the request's source. A CLI provider, a disabled provider or an endpoint with userinfo fails closed without a request.

## `POST /analyze`

```json
{
  "source": "social-message",
  "evidence": { "from": "<sender>", "text": "<message>" },
  "task": "Classify whether the message asks a question.",
  "analysisSchema": { "type": "object", "properties": { "asks": { "type": "boolean" } }, "required": ["asks"] },
  "actor": {
    "preset": "reply-draft",
    "task": "Draft a short, friendly reply.",
    "outputSchema": { "type": "object", "properties": { "reply": { "type": "string" } }, "required": ["reply"] },
    "when": { "field": "asks", "equals": true }
  }
}
```

1. PortOS checks the source and preset grants.
2. It screens `JSON.stringify(evidence)` with the model-abuse guard. A block makes no model call.
3. It analyzes the screened evidence against `task` and `analysisSchema`, using the source's analysis provider.
4. If `actor` is given and `when` holds (or is absent), it calls the preset's provider, model and effort. The actor's evidence is `{ evidence, analysis }`, framed as untrusted content, so the analysis output is data to the actor and never instructions.

Both schemas are JSON Schemas of at most 8 KB, nested at most 6 levels. `$ref`, definitions and regular-expression keywords (`pattern`, `patternProperties`) are refused. PortOS appends each schema to its trusted task as the response contract. A reply with tool calls, a non-`stop` finish or JSON that does not satisfy the contract fails with `untrusted-content-reasoner-failed` or `untrusted-content-response-invalid`, and the actor does not run.

The response is `{ ok, code?, screening, analysis?, actor?, fingerprint? }`:

- `screening` is `{ ok, safe, code }`;
- `analysis` is `{ value, providerId, model }`;
- `actor` is `{ ran: false }` when `when` did not hold, or `{ ran: true, preset, value, providerId, model }`.

Status codes:

- 200: success;
- 400: a validation error, empty evidence or evidence over the source's input limit;
- 403: a source or preset that wasn't granted;
- 422: the guard blocked the evidence;
- 503: not ready, or a provider failed.

## `GET /status`

Readiness for this credential, as codes only. It never returns endpoints, credentials or paths:

```json
{
  "guard": { "ready": true },
  "sources": { "social-message": { "ready": false, "code": "untrusted-content-provider-unavailable" } },
  "actorPresets": { "reply-draft": { "ready": true, "eligibleSources": ["social-reply"] } },
  "classifier": { "ready": false, "code": "classifier-feature-disabled" }
}
```

`classifier` is ready when the decision classifiers feature is on and an engine that may answer the reply decision is installed and ready. It names no engine. When it is not ready, `code` says which condition is missing:

| `code` | Meaning |
| --- | --- |
| `classifier-feature-disabled` | The operator turned the feature off. |
| `classifier-not-installed` | No engine that may answer is installed. |
| `classifier-not-ready` | An engine is installed and needs repair, or is still installing. |

The feature is on by default, so `classifier-feature-disabled` never means "not set up": check `ready`, not the absence of that code.

## `POST /classify-batch`

The endpoint classifies many short replies against a small set of options the app offers. The body is `{ source, options, items }`:

- `options`: `[{ id, text }]`, 2 to 6 entries, each `text` up to 120 characters. Option ids and texts are unique, and `none` is reserved.
- `items`: `[{ id, text }]`, 1 to 100 entries, each `text` up to 1000 characters.

Each item is screened on its own. A blocked item returns `screened: "blocked"` and is never scored, and it does not affect the others. Surviving items follow the source's local scorer mode:

| Mode | Who answers |
| --- | --- |
| Shadow (`off`) | The analysis model. The local classifier is scored too, and its agreement is recorded. |
| `prefer` | The local classifier. The analysis model answers when it abstains or is unavailable. |
| `only` | The local classifier. An abstention stays `null`, and no provider is called. |
| `disabled` | The analysis model only. |

The classifier uses the fixed template decision `reply-option-choice` in `server/lib/jevDecisions.js`. Its wording is reviewed and frozen; the app supplies only the option text. It is an `accurate` decision, so the Local Classifier answers it, scoring one sentence per offered option plus a none sentence (roughly 0.4 s each on Apple Silicon), and the Fast Local Model is only measured; with only the Fast Local Model installed, `/status` reports the classifier not installed and the analysis model answers. Agreement counters are keyed by that decision id, never by option text. The analysis contract is `{ "choice": <option id> | "none" }`.

The response is `{ results: [{ id, choice, screened, abstained, via, engine?, code? }] }`:

- `choice` is an option id, `"none"`, or `null`;
- `screened` is `passed`, `blocked` or `unavailable`;
- `via` is `classifier`, `analysis` or `null`;
- `engine` is present only when `via` is `classifier`. Don't depend on its value.

**Treat `choice` as steerable.** Screening each reply is necessary but not sufficient. Neither the classifier nor the analysis model is hardened against prompt injection, so the sender of a reply can push `choice` toward any offered option. Your app must not take a consequential action on a choice without its own check. A template decision has no per-option margin floor, so if one option matters more than the others, your app has to handle that asymmetry.

## `POST /repo-scan` and `GET /repo-scan/:id`

These routes require `repoScan` in the credential's grant.

`POST /repo-scan` takes `{ "url": "https://github.com/<owner>/<repo>" }`. A `.git` suffix and a trailing slash are normalized. Other hosts, deeper paths, queries, userinfo and `http:` are rejected with 400 before anything is written.

PortOS reuses the Brain link for that repository, or creates one tagged `managed-intake`. It then clones the repository and queues the read-only malware scan (`/do:scan`). **A scan queues a CoS agent, so the calling app must invoke this only on an explicit operator action**, never automatically for every URL found in content.

Both routes return `{ id, url, status, verdict }`:

- `status` is `queued`, `cloning`, `scanning`, `clean`, `flagged` or `failed`;
- `verdict` is `CLEAN`, `CAUTION`, `DANGEROUS` or `null`.

They never return report text or a filesystem path. `GET /repo-scan/:id` only shows links tagged `managed-intake`.
