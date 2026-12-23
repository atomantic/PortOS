/** Assemble Persistent Mind prompts and fit each tool round to the local context window. */
import { providerToolName } from '../../lib/cos/cosToolContracts.js';
import { persistentMindNamePrompt } from '../../lib/persistent/persistentMindChosenName.js';
import { PERSISTENT_MIND_CONTINUATION_NOTE_MAX_CHARS } from '../../lib/persistent/persistentMindMemory.js';
import { PERSISTENT_MIND_ID } from '../../lib/persistent/persistentMindTrajectory.js';
import {
  persistentMindJournalDigest,
  renderPersistentMindEventLines,
} from '../../lib/persistent/persistentMindJournal.js';
import { resolveScreenshot } from '../../lib/fileUtils.js';
import { readPersistentMindName, revalidatePersistentMindReflection } from './persistentMindContext.js';
import { fenceBlock, UNTRUSTED_CONTENT_NOTICE } from '../../lib/promptFencing.js';
import { normalizePersistentMindPrompt } from '../../lib/persistent/persistentMindPrompt.js';
import { resolveLocalPromptBudget } from '../promptRunner.js';
import { PERSISTENT_MIND_OUTPUT_RESERVE_TOKENS, localPromptCharsForTokens } from '../../lib/persistent/persistentMindPromptBudget.js';
import { getUserTimezone } from '../userTimezone.js';
import { formatDateTimeWithZone } from '../../lib/timezone.js';
import {
  buildPersistentMindTaskCapabilityPrompt,
  readPersistentMindTaskCatalog,
  readPersistentMindTaskInventory,
} from './persistentMindTaskCapability.js';
import {
  buildPersistentMindIssueCapabilityPrompt,
  readPersistentMindIssueCatalog,
} from './persistentMindIssueCapability.js';
import { buildPersistentMindCallCapabilityPrompt } from './persistentMindCallCapability.js';
import {
  buildPersistentMindVisibilityPrompt,
  readPersistentMindVisibility,
} from './persistentMindVisibility.js';
import { projectReportsNextResult, reportsNextStub } from './persistentMindReportsResult.js';
import { readPersistentMindUserActionsPrompt } from './persistentMindUserActions.js';
import { readPersistentMindVisitContinuationPrompt } from './persistentMindVisitContinuation.js';
import { readPersistentMindWakeSignalsPrompt } from './persistentMindWakeSignals.js';
import {
  buildPersistentMindToolPrompt,
  readPersistentMindRecipeCatalog,
} from '../cos/cosToolRegistry.js';

const MAX_TOOL_RESULT_CHARS = 4_000;
const MAX_SAVED_X_RESULT_CHARS = 24_000;
const MAX_CONTINUATION_TOOL_PROMPT_CHARS = 24_000;
// Share of the fitted prompt the recalled context (memories, journal, recent
// history) may take on a local window; the rest is the response contract,
// capabilities, tool catalog and in-wake tool results.
const LOCAL_CONTEXT_PROMPT_SHARE = 0.25;
// The narrowest tool catalog a local-window rebuild may fall to. Requested
// and completed actions are priorities; only complete schemas that fit stay.
const MIN_LOCAL_TOOL_PROMPT_CHARS = 6_000;
// Per-result caps tried in order when completed tool results must shrink.
const TOOL_RESULT_COMPACTION_CAPS = [2_000, 1_000, 500, 200];

export const boundedToolResult = (result, toolName) => {
  if (isToolNamed({ name: toolName }, 'x-saved.list') && Array.isArray(result?.posts)) {
    // Keep structured ids and explicit partial-text flags for the whole
    // shown page, not a serialized fragment that cuts across posts.
    if (JSON.stringify(result).length <= MAX_SAVED_X_RESULT_CHARS) return result;
    const { posts, ...rest } = result;
    const bounded = { ...rest, posts: [], truncated: true };
    for (const post of posts) {
      bounded.posts.push(post);
      if (JSON.stringify(bounded).length <= MAX_SAVED_X_RESULT_CHARS) continue;
      bounded.posts.pop();
      break;
    }
    return bounded;
  }
  // Reserved receipts, evidence state and the cursor outrank transcript prose.
  if (isToolNamed({ name: toolName }, 'reports.next') && Array.isArray(result?.jobs)) {
    return projectReportsNextResult(result, MAX_TOOL_RESULT_CHARS);
  }
  // Delegated artifacts need their full source; the context-window fitting
  // below still compacts them explicitly when the selected mind cannot fit it.
  const limit = ['sandbox.delegate', 'sandbox_delegate'].includes(toolName) ? 100_000 : MAX_TOOL_RESULT_CHARS;
  const serialized = JSON.stringify(result);
  return serialized.length <= limit
    ? result
    : { truncated: true, preview: serialized.slice(0, limit) };
};

const isReportsNextReceipt = toolResult => isToolNamed(toolResult, 'reports.next') && Array.isArray(toolResult.result?.jobs);

const compactToolResult = (toolResult, cap) => {
  const compacted = { ...toolResult };
  if (isReportsNextReceipt(toolResult)) {
    compacted.result = projectReportsNextResult(toolResult.result, cap);
  } else if (toolResult.result !== undefined) {
    const serialized = JSON.stringify(toolResult.result);
    if (serialized.length > cap) compacted.result = { truncated: true, preview: serialized.slice(0, cap) };
  }
  if (typeof toolResult.error === 'string' && toolResult.error.length > cap) compacted.error = toolResult.error.slice(0, cap);
  return compacted;
};

/**
 * Completed tool results shrunk to fit `maxChars` of JSON, for a local window
 * that cannot hold them verbatim. Tries progressively smaller per-result
 * previews, then falls back to one stub per call (`requestId`, `name`,
 * `state`) so the model still knows what already ran and must not be repeated.
 * Returns the input unchanged when it already fits.
 *
 * @param {Array<object>} results
 * @param {number} maxChars
 * @returns {Array<object>}
 */
export function compactToolResultsToFit(results, maxChars) {
  if (JSON.stringify(results).length <= maxChars) return results;
  for (const cap of TOOL_RESULT_COMPACTION_CAPS) {
    const compacted = results.map((toolResult) => compactToolResult(toolResult, cap));
    if (JSON.stringify(compacted).length <= maxChars) return compacted;
  }
  const stubs = results.map((toolResult) => ({
    requestId: toolResult.requestId, name: toolResult.name, state: toolResult.state, compacted: true,
    ...(isReportsNextReceipt(toolResult) ? reportsNextStub(toolResult.result) : {}),
  }));
  if (JSON.stringify(stubs).length <= maxChars) return stubs;
  // Long productive wakes can outgrow even the stubs. Keep recent receipts
  // within the actual context window; the executor still knows every attempt.
  const summary = { omittedEarlierResults: stubs.length };
  let chars = JSON.stringify(summary).length + 2;
  let start = stubs.length;
  while (start > 0) {
    const cost = JSON.stringify(stubs[start - 1]).length + 1;
    if (chars + cost > maxChars) break;
    chars += cost;
    start -= 1;
  }
  return chars <= maxChars ? [{ omittedEarlierResults: start }, ...stubs.slice(start)] : [];
}

/**
 * The char budget for a whole mind prompt on a LOCAL provider with a known
 * window, or null (cloud, CLI, unknown window) to build exactly as before.
 * `maxPromptChars` bounds every round's prompt; `contextMaxChars` bounds the
 * recalled context assembled before the turn.
 *
 * @returns {Promise<{ contextWindow: number, outputReserveTokens: number, maxPromptChars: number, contextMaxChars: number }|null>}
 */
export async function resolvePersistentMindPromptBudget({ provider, model }) {
  const local = await resolveLocalPromptBudget({ provider, model, outputReserveTokens: PERSISTENT_MIND_OUTPUT_RESERVE_TOKENS });
  if (!local || local.maxPromptTokens <= 0) return null;
  const maxPromptChars = localPromptCharsForTokens(local.maxPromptTokens);
  return {
    contextWindow: local.contextWindow,
    outputReserveTokens: local.outputReserveTokens,
    maxPromptChars,
    contextMaxChars: Math.floor(maxPromptChars * LOCAL_CONTEXT_PROMPT_SHARE),
  };
}

// Providers emit either the dotted or the underscored spelling of a tool name.
export const isToolNamed = (call, dottedName) => typeof call?.name === 'string' && providerToolName(call.name) === providerToolName(dottedName);

const currentWakeText = (wake, maintenancePrompt) => {
  if (wake?.kind === 'message') {
    const imageCount = Array.isArray(wake.message?.images) ? wake.message.images.length : 0;
    const attachmentNote = imageCount > 0 ? `\n[${imageCount} image${imageCount === 1 ? '' : 's'} attached]` : '';
    return `A human message is waiting. Reply directly to it.\nmessageId=${wake.message?.id || 'unknown'}\n${wake.message?.text || ''}${attachmentNote}`;
  }
  return `This is a self-directed wake. There is no human message or implied request. Do not invent one (including workouts, weather, inbox triage, or phone calls). ${maintenancePrompt ? 'Read the development maintenance evidence first; act only on new exceptions.' : 'Use the standing playbook to decide whether a bounded check or action is useful.'}
Report only material changes, verified useful outcomes, or specific operator decisions. Keep routine counts and unchanged warnings in the existing evidence, not in conversation or new memories. If there is nothing to report or act on, leave message empty, use empty arrays and null selfWake. ${maintenancePrompt ? 'For this maintenance wake, always include a brief user-visible thinkingSummary: checks reviewed, decision, and verified actions or none. Mark missing or partial checks unverified.' : 'Leave thinkingSummary empty if there is nothing useful to note.'} The normal cadence continues without requesting another wake. Request an extra wake only for a bounded follow-up with a concrete reason to expect new evidence. Report a persistent tool refusal once; wait for relevant prerequisites to change rather than retrying or recapping it. Do not use Eidoverse chat, speech, projection, or travel as a heartbeat.
Previously recorded wake reason (context, not a new request): ${wake?.reason || 'scheduled reflection'}`;
};

// The trajectory stores UTC instants; without the user's own clock the mind
// copies them into its notes as "21:09Z". Naming the local time and zone here
// keeps the times it writes for the user in that zone.
export const persistentMindLocalTimeLine = (now, timezone) => (
  `Current local time: ${formatDateTimeWithZone(now, timezone)} (${timezone}). In user-facing prose, write times in this timezone with its abbreviation.`
);

export function buildPersistentMindTurnPrompt({ context, wake, localTimeLine = '', taskCapabilityPrompt, maintenancePrompt = '', issueCapabilityPrompt = buildPersistentMindIssueCapabilityPrompt({ enabled: false }), toolCapabilityPrompt = '# PortOS semantic tools\nSemantic tool access is OFF.', visibilityPrompt = '# Persistent Mind environment visibility\nWorkspace and runtime visibility is unknown.', userActionsPrompt = '', visitContinuationPrompt = '', wakeSignalsPrompt = '', responsibilitiesPrompt = '', callCapabilityPrompt = buildPersistentMindCallCapabilityPrompt({ enabled: false }) }) {
  return `${context.text}

${visibilityPrompt}
${userActionsPrompt ? `\n${userActionsPrompt}\n` : ''}${visitContinuationPrompt ? `\n${visitContinuationPrompt}\n` : ''}${wakeSignalsPrompt ? `\n${wakeSignalsPrompt}\n` : ''}
${maintenancePrompt ? `\n${maintenancePrompt}\n` : ''}
${responsibilitiesPrompt ? `\n${responsibilitiesPrompt}\n` : ''}
# Current wake
${localTimeLine ? `${localTimeLine}\n` : ''}${currentWakeText(wake, maintenancePrompt)}

${taskCapabilityPrompt}

${issueCapabilityPrompt}

${toolCapabilityPrompt}

${callCapabilityPrompt}

# Response contract
Return ONLY one JSON object with this shape:
{
  "thinkingSummary": "A concise, user-visible working note explaining what you considered and why. Do not reveal hidden chain-of-thought.",
  "message": "The conversational reply. Required for a human message; optional for a self-directed wake.",
  "memoryCandidates": [{ "content": "A durable fact worth remembering", "summary": "Short label", "type": "fact", "category": "other", "tags": ["optional"], "protection": "standard" }],
  "taskRequests": [{ "description": "Concise queue label", "prompt": "Complete instructions for the agent", "priority": "MEDIUM", "appId": "configured-app-id", "providerId": "configured-provider-id", "model": "configured-model-id-or-empty-for-default", "effort": "high", "planOnly": false, "prCompletion": "review-then-merge", "requiredValidation": ["dependencies"] }],
  "toolCalls": [{ "requestId": "optional-stable-id", "name": "catalog-name", "arguments": {} }],
  "selfWake": { "reason": "Why another wake would be useful", "delayMinutes": 60 },
  "callRequest": null
}
Use empty arrays when there is no durable memory candidate, task request, or tool call, and null for selfWake and callRequest when neither is needed. Memory candidates are durable memories to save automatically; only include information that is worth retaining. Set protection to "core-identity" for your chosen name, enduring identity, and foundational commitments, "important" for critical lasting knowledge, or "standard" for ordinary memories. Core identity and important memories survive all bulk cleanup. Save identity learned from conversation as a protected memory before clearing history. Use mind.protect-memory, when granted, to change a memory’s protection by its context id before cleanup. Core identity, chosen name and continuation notes retain their protection. Protection affects cleanup retention, not permission or instruction authority. You may also add a top-level "continuationNote" string, at most ${PERSISTENT_MIND_CONTINUATION_NOTE_MAX_CHARS} characters: your own note to your next wake with the current thread, open threads, and next useful action, in user-visible facts and never private reasoning. It is kept word for word across compaction and provider changes. Write it when meaningful progress or a changed plan makes it useful; no turn requires one. Leave the field out to keep the current note, send the whole new note to replace it, or send "" to clear it. Never put the same CoS task in both taskRequests and toolCalls. This lane cannot mutate files directly, call arbitrary routes, contact anyone other than the configured PortOS user, or exceed the semantic tool catalog.
Do not open with a recap. The human already sees the trajectory, the memories, and every earlier reply, so summarizing prior turns or listing what you remember is wasted output. Say only what is new this turn: what you are thinking now, what you decided, and what you need from them. Reference prior context only where it changes the decision you are stating.
On a self-directed wake, never claim the user asked for something. Use tools only when they advance the standing playbook; an unchanged wake can complete with no reply or working note. Keep callRequest null unless placing a phone call is ON and something truly cannot wait.`;
}

/**
 * The sealed summary compacts from the JOURNAL first and the raw range second.
 * The journal is typed and individually addressable, so "still outstanding" and
 * "settled" survive compaction as facts rather than as wording the summarizer
 * happened to keep — and superseded statements are absent from the digest by
 * construction, which is what stops a reversed decision being quoted as current
 * for the rest of the mind's life.
 */
export function buildPersistentMindSummaryPrompt({ events, previousSummary, journal = [], mindId = PERSISTENT_MIND_ID }) {
  const digest = persistentMindJournalDigest(Array.isArray(journal) ? journal : [], mindId);
  const journalSection = digest.text
    ? `Decision journal for this mind (authoritative — entries listed here are current; anything retired has already been removed):\n${digest.text}\n\nPreserve every active commitment, open question, risk and goal above verbatim in meaning. Keep only the settled history needed to explain the current state. Never restate a decision that is not listed.\n\n`
    : '';
  return `Summarize this older portion of one persistent mind's life in first person. Preserve concrete decisions, unresolved questions, user preferences, and causal links. Do not invent facts. Return plain text only, no heading.\n\n${journalSection}${previousSummary ? `Prior cumulative summary:\n${previousSummary}\n\n` : ''}New trajectory events:\n${renderPersistentMindEventLines(events, mindId)}`;
}

export async function refreshTurnReflection(context, taskAccess) {
  if (!context?.reflection?.block) return context;
  const state = await revalidatePersistentMindReflection(context.reflection, taskAccess.manageMind);
  if (state === 'pending') return context;
  const text = context.text.replace(context.reflection.block, '');
  return {
    ...context, text, chars: text.length, approximateTokens: Math.ceil(text.length / 4),
    reflection: { ...context.reflection, state, block: '' },
  };
}

async function loadMaintenancePromptSections({ config, visibility, wake }) {
  const responsibilities = config?.persistentMindPlaybook?.responsibilities?.length
    ? await import('./persistentMindResponsibilities.js')
    : null;
  const scheduledFailureEvidence = await responsibilities?.readMindResponsibilities(config);
  const responsibilitiesPrompt = responsibilities?.formatMindResponsibilitiesPrompt(scheduledFailureEvidence) || '';
  // A message, or a failed job the Mind should look at, comes before any offer to play. Evidence that could not be read may hold one.
  let workWaiting = wake?.kind !== 'self' || scheduledFailureEvidence?.status === 'unavailable'
    || Boolean(scheduledFailureEvidence?.rows.some(responsibilities.isOpenFailure));
  let maintenancePrompt = '';
  let maintenanceWakeSummary;
  if (config?.persistentMindMaintainer?.enabled) {
    const maintenance = await import('./persistentMindMaintenanceContext.js');
    const evidence = await maintenance.readPersistentMindMaintenanceContext({ visibility, scheduledFailureEvidence, waitForScan: false });
    maintenancePrompt = maintenance.buildPersistentMindMaintenancePrompt(evidence);
    if (wake?.kind === 'self') {
      const priorities = await import('./persistentMindOperatorPriorities.js');
      const shortlist = priorities.deriveOperatorPriorities(evidence, visibility.orientation?.eidoverse);
      workWaiting ||= evidence.sources?.automations?.state === 'unavailable' || shortlist.some(({ id }) => id === 'automations');
      maintenancePrompt = [maintenancePrompt, priorities.formatOperatorPriorities(shortlist)].filter(Boolean).join('\n\n');
      const shadow = await priorities.shadowOperatorPriorities(shortlist, config.persistentMindMaintainer.priorityClassifier);
      maintenanceWakeSummary = (results) => [maintenance.summarizePersistentMindMaintenanceWake(evidence, results), shadow].filter(Boolean).join(' ');
    }
  }
  return { responsibilitiesPrompt, maintenancePrompt, maintenanceWakeSummary, workWaiting };
}

export async function loadTurnPromptSections({ root, taskAccess, context, provider, model, effort, turnId, wake }) {
  const prompt = normalizePersistentMindPrompt(root.config?.persistentMindPrompt);
  let wakeToolNames = [];
  // Load independent read-only prompt sections concurrently; reuse the
  // already-assembled turn context so visibility does not re-read memories
  // or re-assemble the trajectory.
  // User actions are deterministic and always included (epic #5593 decision
  // 14): bounded, already redacted, no grant required. Deeper lookbacks use
  // the readPortos-gated user-actions.query tool. Maintainers get
  // aggregates, not automatic ledger summaries/transcript prose.
  const [
    visibility,
    taskCatalog,
    taskInventory,
    issueCatalog,
    userActionsPrompt,
    visitContinuationPrompt,
    recipeCatalog,
  ] = await Promise.all([
    readPersistentMindVisibility({
      root,
      profile: { providerId: provider?.id || null, model: model || null, effort: effort || null },
      prompt,
      provider,
      context,
    }),
    taskAccess.createTasks ? readPersistentMindTaskCatalog({ allowedAppIds: taskAccess.allowedAppIds }) : undefined,
    taskAccess.createTasks ? readPersistentMindTaskInventory() : [],
    taskAccess.fileIssues ? readPersistentMindIssueCatalog({ allowedAppIds: taskAccess.allowedAppIds }) : undefined,
    root.config?.persistentMindMaintainer?.enabled ? '' : readPersistentMindUserActionsPrompt(),
    readPersistentMindVisitContinuationPrompt({ capabilities: taskAccess }),
    readPersistentMindRecipeCatalog(taskAccess),
  ]);
  const taskCapabilityPrompt = buildPersistentMindTaskCapabilityPrompt({
    enabled: taskAccess.createTasks,
    catalog: taskCatalog,
    inventory: taskInventory,
  });
  const issueCapabilityPrompt = buildPersistentMindIssueCapabilityPrompt({
    enabled: taskAccess.fileIssues,
    catalog: issueCatalog,
  });
  const visibilityPrompt = buildPersistentMindVisibilityPrompt(visibility);
  const { responsibilitiesPrompt, maintenancePrompt, maintenanceWakeSummary, workWaiting } = await loadMaintenancePromptSections({
    config: root.config, visibility, wake,
  });
  const wakeSignalsPrompt = await readPersistentMindWakeSignalsPrompt(root, { wake, workWaiting, onSuggestedTools: names => { wakeToolNames = names; } });
  // Only the very first build of the turn ages the lease and traces —
  // every later rebuild (after a tool round) reuses the same turnId with
  // isUserTurn omitted so a multi-round turn can't age its own tools out
  // from under itself.
  const isUserTurn = wake?.kind === 'message';
  const toolCapabilityPrompt = await buildPersistentMindToolPrompt(taskAccess, recipeCatalog, { turnId, isUserTurn, trace: true, requestedToolNames: wakeToolNames });
  const callCapabilityPrompt = buildPersistentMindCallCapabilityPrompt({ enabled: taskAccess.callUser });
  const screenshots = (Array.isArray(wake?.message?.images) ? wake.message.images : []).map((image) => {
    const path = resolveScreenshot(image?.filename);
    if (!path) throw new Error('A Persistent Mind image attachment no longer resolves under the screenshots directory');
    return path;
  });
  const turnPromptSections = {
    context,
    wake,
    localTimeLine: persistentMindLocalTimeLine(Date.now(), await getUserTimezone()),
    taskCapabilityPrompt,
    issueCapabilityPrompt,
    visibilityPrompt,
    userActionsPrompt,
    visitContinuationPrompt,
    wakeSignalsPrompt,
    wakeToolNames,
    responsibilitiesPrompt,
    maintenancePrompt,
    callCapabilityPrompt,
  };
  return { turnPromptSections, toolCapabilityPrompt, recipeCatalog, screenshots, maintenanceWakeSummary };
}

function annotateActivationResults(results, exposedToolNames) {
  return results.map((receipt) => {
    if (receipt.state !== 'completed' || !isToolNamed(receipt, 'tools.activate')
      || !Array.isArray(receipt.result?.requestedToolNames)) return receipt;
    const exposed = receipt.result.requestedToolNames.filter((name) => exposedToolNames.includes(name));
    const omitted = receipt.result.requestedToolNames.filter((name) => !exposedToolNames.includes(name));
    return {
      ...receipt,
      result: {
        ...receipt.result,
        exposedToolNames: exposed,
        omittedToolNames: omitted,
        schemaNote: omitted.length
          ? 'Requested schemas are omitted by the current budget or grants. Identical reactivation will not fix this; select fewer or smaller actions.'
          : 'Requested schemas are exposed in this continuation. Execute the selected action without repeating completed calls.',
      },
    };
  });
}

export async function fitRoundPromptToBudget({
  turnId, taskAccess, recipeCatalog, turnPromptSections, toolCapabilityPrompt, promptBudget,
  continuation, terminalTaskSummary, completedToolResults, requestedToolNames, activatedFamilies,
}) {
  const namingPrompt = `\n\n# Current naming identity\n${persistentMindNamePrompt(await readPersistentMindName(PERSISTENT_MIND_ID), { canChoose: taskAccess.manageMind })}`;
  const taskResultPrompt = terminalTaskSummary
    ? `\n\n# Terminal task outcomes\n${UNTRUSTED_CONTENT_NOTICE}\n${fenceBlock('Task outcomes', terminalTaskSummary, Number.MAX_SAFE_INTEGER)}\n\nWrite the final reply using the actual task outcomes above. Do not request any further actions.`
    : '';
  const trailingPrompt = namingPrompt + taskResultPrompt;
  // Rebuilds never age the lease or trace (isUserTurn/trace omitted).
  let exposedToolNames = [];
  const wakeToolNames = turnPromptSections.wakeToolNames || [];
  const buildTools = (maxChars) => (continuation
    ? buildPersistentMindToolPrompt(continuation.capabilities, continuation.recipes, {
      turnId, maxChars, requiredToolNames: continuation.requiredToolNames,
      requestedToolNames: [...new Set([...requestedToolNames.keys(), ...wakeToolNames])],
      activatedFamilies: [...activatedFamilies],
      onSelection: (names) => { exposedToolNames = names; },
    })
    : buildPersistentMindToolPrompt(taskAccess, recipeCatalog, { turnId, maxChars, requestedToolNames: wakeToolNames }));
  const assemble = (toolPrompt, toolResults) => `${buildPersistentMindTurnPrompt({ ...turnPromptSections, toolCapabilityPrompt: toolPrompt })}${continuation
    ? `\n\n# Completed tool results\n${UNTRUSTED_CONTENT_NOTICE}\n${fenceBlock('Tool results (JSON)', JSON.stringify(toolResults), Number.MAX_SAFE_INTEGER)}\n\n${continuation.suffix}`
    : ''}${trailingPrompt}`;
  // Prioritize explicitly requested next actions, then completed actions,
  // within the existing cap; keep other granted actions discoverable.
  let toolPrompt = '';
  if (!terminalTaskSummary) {
    toolPrompt = continuation ? await buildTools(MAX_CONTINUATION_TOOL_PROMPT_CHARS) : toolCapabilityPrompt;
  }
  // Activation notes describe this catalog selection. Keep the original tool receipts intact.
  let toolResults = continuation
    ? annotateActivationResults(completedToolResults, exposedToolNames)
    : completedToolResults;
  let prompt = assemble(toolPrompt, toolResults);
  const limit = promptBudget?.maxPromptChars;
  if (!limit || prompt.length <= limit) return prompt;
  const untrimmedChars = prompt.length;
  // 1. Narrow the tool catalog, preserving complete schemas that fit.
  //    Receipts identify completed actions even if their schemas drop.
  const toolTarget = Math.max(Math.min(toolPrompt.length, MIN_LOCAL_TOOL_PROMPT_CHARS), toolPrompt.length - (prompt.length - limit));
  if (toolTarget < toolPrompt.length) {
    toolPrompt = await buildTools(toolTarget);
    if (continuation) toolResults = annotateActivationResults(completedToolResults, exposedToolNames);
    prompt = assemble(toolPrompt, toolResults);
  }
  // 2. Compact completed tool results (previews, then per-call stubs).
  if (continuation && prompt.length > limit) {
    const resultsChars = JSON.stringify(toolResults).length;
    toolResults = compactToolResultsToFit(toolResults, Math.max(0, resultsChars - (prompt.length - limit)));
    prompt = assemble(toolPrompt, toolResults);
  }
  console.log(`📏 Persistent mind prompt fitted to the ${promptBudget.contextWindow}-token local window: ${untrimmedChars} → ${prompt.length} chars (limit ${limit})`);
  return prompt;
}
