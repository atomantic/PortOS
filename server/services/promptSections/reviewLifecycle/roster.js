import { DEFAULT_REVIEWER, DEFAULT_REVIEW_STOP_MODE, ZERO_REVIEWER_COVERAGE_NOTE, isOptionalReviewer, isToolFreeReviewer, isProviderReviewer, MODEL_CAPABLE_CLI_REVIEWERS, isCliReviewer, reviewerCliBinary, normalizeReviewUsernames, normalizeOptionalReviewers, normalizeReviewerMaxRounds, reviewerEffortArgs, reviewerModelArg, reviewerModelFlag, resolveKeyedReviewers, buildReviewWithArgs, prioritizeToolFreeReviewers } from '../../../lib/reviewerConfig.js';
import { shellQuote } from '../../../lib/shellQuote.js';
import { LOCAL_REVIEW_BRIDGE_SCRIPT, buildLocalReviewShell } from '../../../lib/localReviewBridge.js';

// A large model reviewing a large diff should not be cut off at the HTTP
// route's 600000ms cap (`server/routes/codeReview.js`) — the bridge spreads
// this straight into `runLocalCodeReview`'s own `timeoutMs`, so there is no
// route-imposed ceiling to work around.
const LOCAL_LLM_REVIEW_TIMEOUT_MS = 1_800_000;

/**
 * The reviewer roster this loop drives, resolved once from task metadata: who
 * reviews, in what order, which of them are optional, what each one's pinned
 * model / effort / round cap is, and every label built from that list. Split
 * out of `buildReviewLoopFollowUpSection` so the phase composition below reads
 * as composition rather than as reviewer bookkeeping.
 */
export function resolveReviewRoster(metadata, { reviewerPositions = [] } = {}) {
  // Arbitrary GitHub reviewer usernames (gate-only PR reviewers), appended to
  // the review flow after the keyed reviewers.
  const usernames = normalizeReviewUsernames(metadata.reviewLoopReviewerUsernames);
  // Ordered keyed reviewer list (back-compat: legacy single `reviewLoopReviewer`).
  // `reviewLoopReviewers` from spawnReviewLoopFollowUp is authoritative (copilot
  // already stripped on non-GitHub forges); resolveKeyedReviewers keeps an
  // explicit empty list empty when usernames carry the review (username-only).
  const reviewerSource = Array.isArray(metadata.reviewLoopReviewers)
    ? metadata.reviewLoopReviewers
    : (metadata.reviewLoopReviewer ? [metadata.reviewLoopReviewer] : undefined);
  const reviewers = prioritizeToolFreeReviewers(resolveKeyedReviewers(reviewerSource, usernames.length > 0));
  // Reviewer identities marked non-blocking — emitted with slashdo's `~opt`.
  const optionalReviewers = normalizeOptionalReviewers(metadata.reviewLoopOptionalReviewers) || [];
  // Per-reviewer `~max=<n>` iteration caps, keyed by emitted token. An absent key
  // leaves slashdo's built-in per-loop default; `0` means "loop until clean".
  const reviewerMaxRounds = normalizeReviewerMaxRounds(metadata.reviewLoopReviewerMaxRounds) || {};
  const stopMode = metadata.reviewLoopStopMode || DEFAULT_REVIEW_STOP_MODE;
  const hasCopilot = reviewers.includes(DEFAULT_REVIEWER);
  const hasLocalLlm = reviewers.some(r => isToolFreeReviewer(r));
  // Spawnable-CLI reviewers, in configured order.
  const cliReviewers = reviewers.filter(isCliReviewer);
  const hasCli = cliReviewers.length > 0;
  const hasGithubUser = usernames.length > 0;
  const configuredReviewerPositions = (Array.isArray(reviewerPositions) ? reviewerPositions : [])
    .filter(entry => entry && typeof entry.reviewer === 'string' && Number.isInteger(entry.position));
  const reviewerPositionLabel = configuredReviewerPositions.length
    ? configuredReviewerPositions.map(({ reviewer, position }) => `\`${reviewer}\`=${position}`).join(', ')
    : '';
  // Optional per-reviewer model pins (Code Review Defaults panel, or the task's own
  // ReviewerPicker row), threaded as a reviewer-keyed map. A model-capable CLI
  // reviewer in this loop's list gets a `<reviewer> --model <id>` note; a local-LLM
  // reviewer's pin goes into its `/api/code-review/local` request body instead.
  // Absent = let that reviewer use its own default. For an Ollama-backed
  // `claude` reviewer the id is the local Ollama model. Falls back to the legacy
  // codex-scalar metadata key so a follow-up task persisted by an older install
  // still threads its codex model.
  const reviewerModelMap = (metadata.reviewLoopReviewerModels && typeof metadata.reviewLoopReviewerModels === 'object')
    ? metadata.reviewLoopReviewerModels
    : (typeof metadata.reviewLoopCodexModel === 'string' && metadata.reviewLoopCodexModel
        ? { codex: metadata.reviewLoopCodexModel }
        : {});
  // Optional per-reviewer reasoning-effort pins, same two sources as the models.
  // A CLI reviewer's effort becomes a flag on the command line the agent runs
  // (`--effort high` for claude/agy, `-c model_reasoning_effort=high` for codex —
  // `reviewerEffortArgs` owns that shape, and returns nothing for cursor, whose
  // level is folded into `--model` by `reviewerModelArg`); a local-LLM reviewer's becomes the
  // `reasoning_effort` field of its `/api/code-review/local` body. There is
  // no slashdo `--review-with` suffix for effort, which is why it rides the
  // invocation rather than `equivArgs`.
  const reviewerEffortMap = (metadata.reviewLoopReviewerEfforts && typeof metadata.reviewLoopReviewerEfforts === 'object')
    ? metadata.reviewLoopReviewerEfforts
    : {};
  // One entry per CLI reviewer carrying a pinned model and/or effort, rendered as
  // the literal command line the agent must run. Reviewers are listed rather than
  // filtered to MODEL_CAPABLE_CLI_REVIEWERS up front because a CLI reviewer may
  // carry only one of the two pins (and `grok` carries neither). The per-flag
  // gates below decide what each entry renders; an entry with no flags drops out.
  const reviewerPinEntries = cliReviewers
    .map((r) => {
      const flags = [];
      // Thread each configured model id VERBATIM. We deliberately don't env-map it
      // here (e.g. bare Claude tier → Bedrock form): this is a text-template layer
      // with only a providerId, not the merged spawn env (process.env + settings.json
      // + provider.envVars) the CLI argv builder normalizes against — and the nested
      // reviewer CLI is spawned by the agent, not PortOS, so the argv chokepoint never
      // runs. The Code Review Defaults model field is free-text for exactly this
      // reason: the user configures the id their environment needs (a Bedrock-form id
      // on a Bedrock box, an installed Ollama model for an Ollama-backed `claude`).
      if (MODEL_CAPABLE_CLI_REVIEWERS.includes(r) && typeof reviewerModelMap[r] === 'string' && reviewerModelMap[r]) {
        // `reviewerModelArg` (not the raw id) because cursor carries its
        // reasoning effort INSIDE the model id — `gpt-5[effort=max]` — so the
        // pinned pair must render as ONE `--model`, never a `--effort` cursor
        // rejects. Every other reviewer gets the id back verbatim.
        // `reviewerModelFlag` because the flag itself is per-CLI: `opencode`
        // spells it `-m`, everyone else `--model`. Rendering the wrong one sends
        // the follow-up agent probing for a flag its reviewer does not document.
        flags.push(`${reviewerModelFlag(r)} ${reviewerModelArg(r, reviewerModelMap[r], reviewerEffortMap[r])}`);
      }
      const effortArgs = reviewerEffortArgs(r, reviewerEffortMap[r], reviewerModelMap[r], metadata.reviewLoopReviewerCatalogs?.[r]);
      if (effortArgs.length) flags.push(effortArgs.join(' '));
      // Binary, not slug: this renders a literal command line, and the
      // `antigravity` slug names no executable.
      return flags.length ? `\`${reviewerCliBinary(r) || r} ${flags.join(' ')} …\`` : null;
    })
    .filter(Boolean);
  const reviewerPinNote = reviewerPinEntries.length
    ? ` When invoking a reviewer with a pinned model or reasoning effort, pass it: ${reviewerPinEntries.join(', ')}.`
    : '';
  // Each configured CLI reviewer paired with the command the agent must actually
  // run. Resolved ONCE — the slug-vs-binary distinction is the whole point of
  // this block, so every string below reads it from here rather than restating
  // the `|| slug` fallback. Unmapped slug ⇒ falls back to itself.
  const cliBinaries = cliReviewers.map(slug => ({ slug, binary: reviewerCliBinary(slug) || slug }));
  // `**codex / agy / claude**` — the CLI reviewers THIS loop configured, named by
  // the binary. Previously a fixed "codex / antigravity / claude / grok" string,
  // which both listed reviewers that weren't configured and named `antigravity`,
  // a command that exists on no PATH.
  const cliReviewerHeading = cliBinaries.map(c => c.binary).join(' / ');
  // Spell out slug → binary for any reviewer whose command differs from its
  // slug, so the agent can reconcile the configured list / `--review-with` token
  // with the executable named in the invocation table.
  const cliBinaryAliases = cliBinaries
    .filter(c => c.binary !== c.slug)
    .map(c => `the \`${c.slug}\` reviewer runs the \`${c.binary}\` binary (there is no \`${c.slug}\` command)`);
  const cliBinaryNote = cliBinaryAliases.length
    ? ` Reviewer slug → command: ${cliBinaryAliases.join('; ')}.`
    : '';
  const isOptional = reviewer => isOptionalReviewer(reviewer, optionalReviewers);
  // "multi" reflects the TOTAL number of review sources (keyed reviewers +
  // username reviewers) so the ordered per-reviewer loop wording kicks in as
  // soon as there's more than one thing to satisfy.
  const multi = (reviewers.length + usernames.length) > 1;
  const optionalConfiguredReviewers = [
    ...reviewers.filter(isOptional).map(reviewer => `\`${reviewer}\``),
    ...usernames.filter(username => isOptional(`@${username}`)).map(username => `\`@${username}\``),
  ];
  // `reviewerApplies: false`, always: a reviewer consuming public PR/MR content
  // never receives write authority, and the orchestrator applies independently
  // validated findings in a later step. Deliberately stricter than slashdo, whose
  // loop grants an editing pass to `codex` alone — so the rendered note only ever
  // states the off case, and `metadata.reviewLoopReviewerApplies` cannot turn it on.
  const equivArgs = buildReviewWithArgs(reviewers, { stopMode, reviewerApplies: false, usernames, optionalReviewers, reviewerMaxRounds, reviewerModels: reviewerModelMap });
  return {
    usernames, reviewers, reviewerMaxRounds, stopMode,
    reviewerModelMap, reviewerEffortMap, hasCopilot, hasLocalLlm, hasCli, hasGithubUser,
    cliReviewers, cliBinaries, cliReviewerHeading, cliBinaryNote, reviewerPinNote, multi,
    configuredReviewerPositions, reviewerPositionLabel, optionalConfiguredReviewers,
    // Spawnable-CLI reviewers split by whether a missing binary blocks.
    requiredCliBinaries: cliBinaries.filter(reviewer => !isOptional(reviewer.slug)),
    optionalCliBinaries: cliBinaries.filter(reviewer => isOptional(reviewer.slug)),
    localLlmBackends: reviewers.filter(isToolFreeReviewer),
    reviewerLabel: [
      ...reviewers.map(r => `\`${r}\``),
      ...usernames.map(u => `\`@${u}\``),
    ].join(' → '),
    optionalReviewNote: optionalConfiguredReviewers.length
      ? `**Optional reviewers (~opt):** ${optionalConfiguredReviewers.join(', ')} still run and their findings must still be fixed, but a timeout, skipped/incomplete pass, or missing/malformed/no-verdict result from one of them is non-blocking; provider/transport failure from one of them is also non-blocking. If every configured reviewer returns a configuration fault and none produces a verdict, report this distinct run-summary state: ${ZERO_REVIEWER_COVERAGE_NOTE} This remains non-blocking when every reviewer is marked \`~opt\`; do not use that wording when any reviewer produces a verdict. An unresolved accepted finding or rejection, failed build/test, or push failure still blocks.`
      : '',
    equiv: equivArgs ? ` (equivalent to \`/do:pr ${equivArgs}\`)` : '',
  };
}

/**
 * The `lmstudio`/`ollama` reviewer recipe. Those backends have no CLI the agent
 * can spawn, so the agent pipes the diff into the auth-independent local-review
 * bridge (`LOCAL_REVIEW_BRIDGE_SCRIPT` → `server/scripts/run-local-code-review.mjs`)
 * — the same transport the CoS claim procedure already uses for every tool-free
 * reviewer (`buildLocalReviewerInstructions` in `cosTaskPrompts.js`). The bridge
 * calls `runLocalCodeReview` directly, so it needs no `/api/*` credential and is
 * not bound by the HTTP route's `timeoutMs` cap (`server/routes/codeReview.js`).
 *
 * A pinned local-LLM model can't ride the bridge's own default: that reads the
 * GLOBAL settings scalar and has never seen this task. So when the user pinned
 * one on the reviewer's row, name it in the request object — `model` overrides
 * the configured default (see `run-local-code-review.mjs`). Absent pin ⇒ omit
 * the key entirely rather than sending `""`, which would be a model id the
 * backend can't resolve. The pinned reasoning effort rides the same object as
 * `effort`, under the same absent-vs-empty contract.
 *
 * The `backend` value is derived from the reviewers THIS run configured rather
 * than a fixed `<lmstudio|ollama>` placeholder, so a single configured backend
 * needs no substitution step at all.
 */
export function buildLocalLlmInvocation({ localLlmBackends, reviewerModelMap, reviewerEffortMap, diffCommand }) {
  const backendToken = localLlmBackends.length === 1
    ? localLlmBackends[0]
    : `<${localLlmBackends.join('|')}>`;
  // Each configured provider is an exact account/model/effort identity. Emit
  // executable requests for each one instead of asking an agent to substitute
  // a backend and then reconstruct its pins from prose.
  if (localLlmBackends.length > 1 && localLlmBackends.some(isProviderReviewer)) {
    return {
      backendToken,
      invocation: localLlmBackends.map(backend => `\n\n### ${backend}\n\n${buildLocalLlmInvocation({
        localLlmBackends: [backend], reviewerModelMap, reviewerEffortMap, diffCommand,
      }).invocation}`).join(''),
    };
  }
  const backendNote = localLlmBackends.length === 1
    ? ''
    : ` Substitute the active reviewer name for \`${backendToken}\`.`;
  const pinnedString = (map, r) => (typeof map[r] === 'string' && map[r] ? map[r] : null);
  const pins = localLlmBackends
    .map(r => ({ reviewer: r, model: pinnedString(reviewerModelMap, r), effort: pinnedString(reviewerEffortMap, r) }))
    .filter(p => p.model || p.effort);
  const providerRequest = isProviderReviewer(backendToken) ? {
    backend: backendToken,
    // The maps already resolved task/default precedence, including explicit
    // clears; never let the bridge restore a global provider pin.
    inheritDefaults: false,
    ...(pinnedString(reviewerModelMap, backendToken) ? { model: reviewerModelMap[backendToken] } : {}),
    ...(pinnedString(reviewerEffortMap, backendToken) ? { effort: reviewerEffortMap[backendToken] } : {}),
    timeoutMs: LOCAL_LLM_REVIEW_TIMEOUT_MS,
  } : null;
  const reviewInput = providerRequest
    ? `${JSON.stringify(providerRequest)} + { diff: . }`
    : `{ backend: "${backendToken}", timeoutMs: ${LOCAL_LLM_REVIEW_TIMEOUT_MS}, diff: . }`;
  const pinNote = pins.map(({ reviewer, model, effort }) => {
    const keys = [
      ...(model ? [`"model": "${model}"`] : []),
      ...(effort ? [`"effort": "${effort}"`] : [])
    ];
    return `\`${reviewer}\` → \`${keys.join(', ')}\``;
  });
  // Both strings derive from the same `pins` array rather than the jq line
  // reading a Set the note's `.map` filled as a side effect — that coupling meant
  // hoisting one line above the other silently emptied the key list. The jq
  // example names only the keys THIS run pins: an effort-only run that was shown
  // a `model: "…"` placeholder would have the agent send the literal ellipsis,
  // and the bridge's `request.model || configured` prefers that truthy junk over
  // the install default — turning a pinned-effort review into a model-not-found
  // error.
  const pinJq = [
    `backend: "${backendToken}"`,
    ...(pins.some(p => p.model) ? ['model: "…"'] : []),
    ...(pins.some(p => p.effort) ? ['effort: "…"'] : []),
    `timeoutMs: ${LOCAL_LLM_REVIEW_TIMEOUT_MS}`,
    'diff: .'
  ].join(', ');
  const invocation = `Pipe the diff into PortOS's local-review bridge and extract its review text before evaluating it.${backendNote}
\`\`\`bash
${buildLocalReviewShell(`${diffCommand} | jq -Rs ${shellQuote(reviewInput)} | node ${shellQuote(LOCAL_REVIEW_BRIDGE_SCRIPT)}`)}
\`\`\`
Only an \`ok: true\` response with a validated \`clean\` or \`findings\` verdict and a successfully extracted \`.findings\` value is review text; treat it like any other reviewer's findings.${pinNote.length && !providerRequest
  ? ` This run pins settings for ${pinNote.join(', ')} — add those keys to the JSON object (\`jq -Rs '{ ${pinJq} }'\`) so the review runs with them instead of the install defaults. Send ONLY the keys named above; a key with no pinned value overrides the install default with junk.`
  : ''}`;
  return { backendToken, invocation };
}
