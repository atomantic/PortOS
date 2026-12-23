# Stacker News stewardship

PortOS provides a Comms > Stacker News workspace for independently configured
Stacker News accounts and the communities they monitor or own. PortOS ships no
account, territory, rule, or schedule defaults; each install manages only the
accounts its user explicitly adds.

## Safety model

- Reads default to the signed-in pinned browser, so no API key is required to
  verify identity or sync a territory. Stacker News grants API keys on request
  only — there is no self-serve setting — so the key is optional and needed only
  for reviewed publishing.
- API keys are encrypted in dedicated credential records, separate from account
  configuration. They are never returned by the API, logged, placed in model
  prompts, or shared with the browser.
- Both read transports are closed registries of named operations. The API
  transport exposes typed GraphQL operations at the fixed Stacker News endpoint;
  the browser transport navigates fixed URLs on the fixed origin and runs fixed
  internal extractors over the page's server-rendered data. Callers name an
  operation and supply a territory slug or cursor — never GraphQL, an endpoint,
  a header, a URL, a selector, or a script. API reads may retry transient
  failures; writes never retry because that could duplicate content.
- A browser read verifies the final URL is still on `https://stacker.news`,
  applies the same public-address pin as every other PortOS navigation, closes
  its scratch tab, and re-normalizes the extracted payload server-side. Browser
  and API items are indistinguishable downstream: same bounding, same content
  hash, same untrusted-content screening, same columns.
- Posts, comments, URLs, images, and browser content are untrusted. The
  complete bounded title and body cross the shared phase-1 boundary
  (`screenUntrustedContent`, source `stacker-news`) before any model runs, so
  the deterministic hidden-content checks and Llama Prompt Guard 2 apply here
  exactly as they do to every other ingress, and content over the configured
  input limit is refused rather than truncated and scanned as a prefix. The
  policy is configurable under **Models → Abuse Guard**; the source is
  public, so it is not restricted to a loopback classifier. A block persists a
  `policy` row naming the screening code and escalates the item. Screening
  fails closed: with the classifier not installed, and the shipped `required`
  mode, analysis escalates every item for review rather than falling back to
  an unscreened model call — install it, or set this source to `optional`. The local
  instruction-shaped-text regexes still run as a second signal, and a match
  prevents text and images from reaching an Ollama model. The complete bounded
  title and body are hashed even though the
  model copy is shorter, and image URLs are included in the hash, so edits
  outside the model window or changed media still invalidate an analysis or
  approval.
- Remote images use the strict public-network fetch posture, a five-megabyte
  download cap, MIME and pixel limits, and a single-frame Sharp decode. SVG and
  other active formats are rejected. Ollama receives only an in-memory,
  re-encoded PNG; raw remote bytes are never persisted.
- Ollama text and vision results must match a strict JSON schema and are merged
  conservatively, preserving the highest risk from either stage. Results record
  their source-content hash, effective-rules hash, model, stage, provider, and
  policy version. If content changes during analysis, the result is stale and
  cannot drive an action.
- The deterministic policy layer, not model output, resolves account and
  territory rules and chooses whether a suggestion is eligible for review.

## Approval and execution

Every proposed action enters `pending_review`. Approval and execution are
separate user actions. Immediately before execution PortOS rechecks the selected
account identity, source-content hash, effective rule hash, action age, action
budgets, territory ownership evidence, state transition, and idempotency key.
The reviewed username, territory slug, and remote item ID are snapshotted and
must still match, so editing account or territory configuration cannot redirect
an already-approved action. Terminal actions may be submitted as a fresh review.
Every transition is appended to the action ledger. Pending actions also appear
in Review Hub and drill back to the correct account.

An approval expires after 24 hours. The queue then shows **Re-submit for
review** instead of the handoff button, and the action needs a new approval
before it can run. A fresh approval cannot be moved back. Expired approvals, and
actions still `executing` after an hour, no longer block **Queue zap** or **Queue
moderation**. An interrupted or failed publish is never retried: its outcome may
be unknown, so check Stacker News before queueing it again.

Publishing discussions and comments uses reviewed API operations. Stacker News
may return a payment-required `PayIn` state; PortOS records that as a safe
failure and asks the user to complete payment manually. It never operates a
wallet or Lightning extension.

Browser work uses PortOS's existing CDP browser and only fixed primitives:

1. navigate to `https://stacker.news`;
2. run PortOS's internal identity extractor in the pinned page session;
3. require that username to match the selected account; and
4. open an internally constructed item or territory-settings URL on the same
   fixed origin.

Browser *reads* use the same primitives with the same constraints: a fixed
`https://stacker.news/~<slug>/new` URL (plus an opaque `cursor` parameter for
later pages) and a fixed internal extractor. A read closes its tab afterwards; a
handoff leaves its tab open because the open tab is the deliverable.

The API, UI, and models cannot supply a URL, selector, browser script, click, or
wallet action. Zap, downzap, boost, and territory-setting work stop at a browser
handoff for the user to complete.

## Capability matrix

| Capability | Transport | Automation boundary |
| --- | --- | --- |
| Verify account identity | Pinned-browser `me` (default) or named GraphQL `me` | Read only |
| Refresh territory settings/ownership | Pinned-browser `sub` (default) or named GraphQL `sub` | Read only |
| Monitor recent posts and comments | Pinned-browser `items` (default) or named GraphQL `items` | Explicit sync or an effective account/territory opt-in; each sync is capped to the configured newest-item limit per community |
| Analyze text/images | Local Ollama | Strict schema; no tools, credentials, or write access |
| Publish a discussion/comment | Named GraphQL mutations | Separate human approval and execution; no write retry |
| Open an item or territory settings | Fixed-origin CDP handoff | Identity match required; no clicks or DOM supplied by callers |
| Zap/downzap/boost | Fixed item handoff | Human completes it in the browser |
| Wallet/payment settlement | Unsupported | Never automated |
| Arbitrary GraphQL/URL/selector/JavaScript | Unsupported | Never exposed |

## Setup

1. Open **Comms > Stacker News > Automation & accounts** and choose **Add account**.
   The account form opens in a drawer grouped into Identity, Monitoring & models,
   Stewardship, and Budgets tabs; the open tab is kept in the URL.
2. Sign the pinned PortOS browser into the same Stacker News account and run
   **Check browser identity**. This is the whole credential step for reads — the
   account's **Read transport** defaults to the pinned browser.
3. Add an API key only if reviewed publishing is needed. Stacker News grants
   keys on request (users post an "[API Key Request]" thread); there is no
   self-serve setting, so PortOS treats the key as optional. With a key stored,
   **Check API identity** verifies it, and the account can be switched to the
   API read transport.
4. Add each territory, mark whether the account owns it, and choose whether it
   inherits account rules and monitoring. Communities can be edited or removed
   later as ownership and stewardship responsibilities change.
5. Configure account and territory guidance, themes, escalation cues, and action
   budgets. Each account keeps its own effective rules.
6. In **Monitoring & models**, set the newest-item limit per community (30 by
   default), choose installed Ollama text and vision models, and decide whether
   scheduled monitoring should analyze new or changed items automatically.
   Image-first posts use the configured Ollama vision model after their images
   are normalized; analysis remains off until explicitly enabled or run on
   demand.
7. Open **Triage queue**. Every newest item has direct **Prepare reply**,
   **Queue zap**, **Queue moderation**, and Ollama analysis actions. Zap and
   moderation buttons create review-gated browser handoffs; the final action is
   always completed manually in the verified browser.
8. Run **Sync newest** once to verify territory ownership and inspect the first
   snapshots. Enable scheduled monitoring only when ready.

Every tab is scoped to one account. The header carries an account switcher that
keeps the current tab, and each section names the account it operates on, so a
Communities, Triage queue, Compose, or Activity list is never mistaken for a
global one.

The Automation strip and each account card show the last completed sync and, when
a run failed, the time and reason. A community that cannot be read does not stop
the others; the error names it. A sync in which no community could be read is not
recorded as completed. With automatic analysis on, an item whose analysis failed
outright is retried while it remains among the newest items; analyzed, unchanged
content is not run again.

Monitoring is off by default. Boot may arm a schedule the user already enabled,
including a territory override on an otherwise quiet account, but it never
performs an immediate sync or cold-start model call. The account form can also
explicitly remove a stored API key without exposing its value.
