import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { composeMaintainerInstructions } from '../../lib/persistent/persistentMindMaintainer.js';
/**
 * Production text-provider adapter for the persistent Chief-of-Staff mind.
 *
 * The adapter uses the non-interactive runner for API and headless CLI
 * providers. Provider fallback is off:
 * the configured model is the user's explicit inference choice.
 */

import { persistentMindNamePrompt, persistentMindChosenNameSchema } from '../../lib/persistent/persistentMindChosenName.js';
import { PERSISTENT_MIND_CONTINUATION_NOTE_MAX_CHARS, persistentMindContinuationNoteSchema, persistentMindMemoryProtectionSchema } from '../../lib/persistent/persistentMindMemory.js';
import { PERSISTENT_MIND_LIMITS } from '../../lib/persistent/persistentMind.js';
import { z } from '../../lib/schema/index.js';
import {
  PERSISTENT_MIND_TASK_LIMITS,
  normalizePersistentMindCapabilities,
  persistentMindCallRequestSchema,
  persistentMindTaskRequestSchema,
} from '../../lib/persistent/persistentMindCapabilities.js';
import { PERSISTENT_MIND_ID } from '../../lib/persistent/persistentMindTrajectory.js';
import {
  persistentMindJournalDigest,
  persistentMindJournalOperationsSchema,
  renderPersistentMindEventLines,
} from '../../lib/persistent/persistentMindJournal.js';
import { COS_TOOL_CALL_LIMITS, persistentMindToolCallSchema } from '../../lib/cos/cosToolContracts.js';
import { parseLLMJSON } from '../../lib/llmText.js';
import { canonicalStringify } from '../../lib/objects.js';
import { resolveScreenshot, sha256Text } from '../../lib/fileUtils.js';
import { loadState } from '../cos/cosState.js';
import { applyPersistentMindContinuationNote, createPersistentMindMemoryFromCandidate, readPersistentMindMemories, readPersistentMindRecall, readPersistentMindName, revalidatePersistentMindReflection } from './persistentMindContext.js';
import {
  CODEX_APPS_FEATURE_KEY,
  CODEX_HOOKS_FEATURE_KEY,
  CODEX_PLUGINS_FEATURE_KEY,
  isClaudeCommand,
} from '../../lib/provider/providerModels.js';
import { isToolFreeOneShotProvider } from '../../lib/provider/providerVendors.js';
import { claudeStructuredTextArgs } from '../../lib/provider/providerOneShotRecipes.js';
import { persistentMindToolFreeRefusal } from '../../lib/persistent/persistentMindProfile.js';
import { fenceBlock, UNTRUSTED_CONTENT_NOTICE } from '../../lib/promptFencing.js';
import { normalizePersistentMindPrompt } from '../../lib/persistent/persistentMindPrompt.js';
import { composePersistentMindInstructions, normalizePersistentMindPlaybook } from '../../lib/persistent/persistentMindPlaybook.js';
import { resolvePersistentMindPlaybookPhase } from './persistentMindPlaybookSignals.js';
import { assertVisionRunUsedImages, resolveLocalPromptBudget, runPromptThroughProvider } from '../promptRunner.js';
import { PERSISTENT_MIND_OUTPUT_RESERVE_TOKENS, localPromptCharsForTokens } from '../../lib/persistent/persistentMindPromptBudget.js';
import { stopRun } from '../runner.js';
import { getUserTimezone } from '../userTimezone.js';
import { formatDateTimeWithZone } from '../../lib/timezone.js';
import { isSplashApiPreset } from '../splashApiPreset.js';
import { MIND_OUTPUT_EXHAUSTED, MIND_RESPONSE_INVALID } from '../../lib/persistent/persistentMindPublic.js';
import {
  buildPersistentMindTaskCapabilityPrompt,
  executePersistentMindTaskRequests,
  readPersistentMindTaskCatalog,
  readPersistentMindTaskInventory,
} from './persistentMindTaskCapability.js';
import {
  buildPersistentMindIssueCapabilityPrompt,
  readPersistentMindIssueCatalog,
} from './persistentMindIssueCapability.js';
import {
  buildPersistentMindCallCapabilityPrompt,
  executePersistentMindCallRequest,
} from './persistentMindCallCapability.js';
import {
  buildPersistentMindVisibilityPrompt,
  readPersistentMindVisibility,
} from './persistentMindVisibility.js';
import { readPersistentMindUserActionsPrompt } from './persistentMindUserActions.js';
import { readPersistentMindVisitContinuationPrompt } from './persistentMindVisitContinuation.js';
import { readPersistentMindWakeSignalsPrompt } from './persistentMindWakeSignals.js';
import { buildVisitReceiptEventData } from '../../lib/persistent/persistentMindVisitReceipts.js';
import {
  buildPersistentMindToolPrompt,
  readPersistentMindRecipeCatalog,
  executeCosToolCall,
  isCosTaskToolName,
} from '../cos/cosToolRegistry.js';

const { HEARTBEAT_INTERVAL_MS } = PERSISTENT_MIND_LIMITS;
const MAX_TOOL_PROVIDER_ROUNDS = 4;
const MAX_TOOL_RESULT_CHARS = 4_000;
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
const MAX_MEMORY_CANDIDATES_PER_TURN = 5;

const memoryCandidateSchema = z.object({
  protection: persistentMindMemoryProtectionSchema.optional(),
  content: z.string().trim().min(1).max(10_240),
  summary: z.string().trim().max(500).optional().default(''),
  type: z.enum(['fact', 'learning', 'observation', 'decision', 'preference', 'context']).optional().default('observation'),
  category: z.string().trim().min(1).max(100).optional().default('other'),
  tags: z.array(z.string().trim().min(1).max(50)).max(20).optional().default([]),
}).strict();

export const persistentMindResponseSchema = z.object({
  // A local model may use null for absent optional prose. Normalize only
  // absence; malformed text and every action contract remain strict.
  thinkingSummary: z.string().trim().max(4_000).nullish().transform(value => value ?? ''),
  message: z.string().trim().max(8_000).nullish().transform(value => value ?? ''),
  continuationNote: persistentMindContinuationNoteSchema,
  memoryCandidates: z.array(memoryCandidateSchema).max(MAX_MEMORY_CANDIDATES_PER_TURN).optional().default([]),
  taskRequests: z.array(persistentMindTaskRequestSchema)
    .max(PERSISTENT_MIND_TASK_LIMITS.maxPerTurn)
    .optional()
    .default([]),
  toolCalls: z.array(persistentMindToolCallSchema)
    .max(COS_TOOL_CALL_LIMITS.maxCallsPerTurn)
    .optional()
    .default([]),
  selfWake: z.object({
    reason: z.string().trim().min(1).max(500),
    delayMinutes: z.number().int().min(1).max(10_080),
  }).strict().nullable().optional().default(null),
  // At most one per turn, and only ever to the configured handle: the request
  // carries no recipient, so a turn cannot dial anyone but the user.
  callRequest: persistentMindCallRequestSchema.nullable().optional().default(null),
}).strict();

// Export the existing input contracts for structured-output decoders. PortOS
// still validates the parsed response and checks every action's actual authority.
const structuredResponseFormat = (name, schema) => Object.freeze({
  type: 'json_schema',
  json_schema: { name, schema: z.toJSONSchema(schema, { io: 'input' }) },
});
const STRUCTURED_RESPONSE_FORMATS = new Map([
  [persistentMindResponseSchema, structuredResponseFormat('portos_mind_turn', persistentMindResponseSchema)],
  [persistentMindJournalOperationsSchema, structuredResponseFormat('portos_mind_journal', persistentMindJournalOperationsSchema)],
]);

const boundedToolResult = (result, toolName) => {
  // Delegated artifacts need their full source; the context-window fitting
  // below still compacts them explicitly when the selected mind cannot fit it.
  const limit = ['sandbox.delegate', 'sandbox_delegate'].includes(toolName) ? 100_000 : MAX_TOOL_RESULT_CHARS;
  const serialized = JSON.stringify(result);
  return serialized.length <= limit
    ? result
    : { truncated: true, preview: serialized.slice(0, limit) };
};

const compactToolResult = (toolResult, cap) => {
  const compacted = { ...toolResult };
  if (toolResult.result !== undefined) {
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
function compactToolResultsToFit(results, maxChars) {
  if (JSON.stringify(results).length <= maxChars) return results;
  for (const cap of TOOL_RESULT_COMPACTION_CAPS) {
    const compacted = results.map((toolResult) => compactToolResult(toolResult, cap));
    if (JSON.stringify(compacted).length <= maxChars) return compacted;
  }
  return results.map(({ requestId, name, state }) => ({ requestId, name, state, compacted: true }));
}

/**
 * The char budget for a whole mind prompt on a LOCAL provider with a known
 * window, or null (cloud, CLI, unknown window) to build exactly as before.
 * `maxPromptChars` bounds every round's prompt; `contextMaxChars` bounds the
 * recalled context assembled before the turn.
 *
 * @returns {Promise<{ contextWindow: number, outputReserveTokens: number, maxPromptChars: number, contextMaxChars: number }|null>}
 */
async function resolvePersistentMindPromptBudget({ provider, model }) {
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

const toolRequestId = (turnId, call) => `mind-tool-${sha256Text(canonicalStringify(call.requestId
  ? { turnId, providerRequestId: call.requestId }
  : { turnId, name: call.name, arguments: call.arguments })).slice(0, 32)}`;

const failedToolResult = (message) => ({
  state: 'failed',
  error: String(message || 'Tool execution failed').slice(0, 500),
});

const executeMindToolCalls = async ({ calls, providerId, model, turnId, wake, signal, capabilities, recordCapabilityEvent, taskBudget, toolBudget }) => {
  const results = [];
  for (const candidate of calls) {
    if (signal?.aborted) throw new Error(String(signal.reason || 'Persistent mind turn interrupted'));
    const requestId = toolRequestId(turnId, candidate);
    await recordCapabilityEvent?.({
      kind: 'request',
      id: `tool-request:${requestId}`,
      data: { displayText: `Requested PortOS tool ${candidate.name}`, tool: candidate.name },
    });
    const isTaskCall = isCosTaskToolName(candidate.name);
    const taskLimitReached = isTaskCall && taskBudget.used >= PERSISTENT_MIND_TASK_LIMITS.maxPerTurn;
    if (isTaskCall && !taskLimitReached) taskBudget.used += 1;
    const toolLimitReached = toolBudget.used >= COS_TOOL_CALL_LIMITS.maxCallsPerTurn;
    if (!toolLimitReached) toolBudget.used += 1;
    const result = toolLimitReached
      ? failedToolResult(`The PortOS tool-call limit of ${COS_TOOL_CALL_LIMITS.maxCallsPerTurn} was reached`)
      : taskLimitReached
      ? failedToolResult(`Persistent Mind task request limit of ${PERSISTENT_MIND_TASK_LIMITS.maxPerTurn} was reached for this turn`)
      : await executeCosToolCall({
        call: { ...candidate, requestId },
        authority: { scope: 'mind', capabilities },
        context: { turnId, providerId, model, wake, signal, recordCapabilityEvent, toolBudget },
      }).catch((error) => failedToolResult(error?.message));
    await recordCapabilityEvent?.({
      kind: 'result',
      id: `tool-result:${requestId}`,
      data: {
        displayText: ['mind.choose-name', 'mind_choose_name'].includes(candidate.name)
          && result.state === 'completed' && persistentMindChosenNameSchema.safeParse(result.result?.name).success
          ? `Chosen display name: ${result.result.name}`
          : `${candidate.name} ${result.state}`,
        tool: candidate.name,
        success: result.state === 'completed',
        ...(['mind.review-memory', 'mind_review_memory'].includes(candidate.name) && result.state === 'completed'
          ? { memoryReview: { memoryId: result.result?.memoryId, version: result.result?.review?.expectedVersion,
            verdict: result.result?.review?.verdict, lessonId: result.result?.review?.lessonId } } : {}),
        // Typed continuation receipt for an outbound visit (or its retirement) so
        // a later wake can resume without the in-turn result (#9791).
        ...buildVisitReceiptEventData({ toolName: candidate.name, args: candidate.arguments, state: result.state, result: result.result }),
      },
    });
    results.push({
      requestId: candidate.requestId || requestId,
      name: candidate.name,
      state: result.state,
      ...(result.result !== undefined ? { result: boundedToolResult(result.result, candidate.name) } : {}),
      ...(result.error ? { error: result.error } : {}),
    });
  }
  return results;
};

const recordRejectedAction = async ({ requestId, resultRequestId = requestId, name, message, recordCapabilityEvent }) => {
  await recordCapabilityEvent?.({
    kind: 'request',
    id: `tool-request:${requestId}`,
    data: { displayText: `Requested PortOS tool ${name}`, tool: name },
  });
  await recordCapabilityEvent?.({
    kind: 'result',
    id: `tool-result:${requestId}`,
    data: { displayText: `${name} failed`, tool: name, success: false },
  });
  return { requestId: resultRequestId, name, state: 'failed', error: message };
};

// Providers emit either the dotted or the underscored spelling of a tool name.
const isToolNamed = (call, dottedName) => call?.name === dottedName || call?.name === dottedName.replace('.', '_');

// Persist before semantic tools can erase the history these candidates
// preserve. State is one bounded, deduplicated set across provider rounds.
// Returns whether any candidate went unsaved (cap hit or a rejected write).
async function recordTurnMemoryCandidates(parsed, state) {
  for (const candidate of parsed.memoryCandidates) {
    const fingerprint = canonicalStringify(candidate);
    if (state.fingerprints.has(fingerprint)) continue;
    if (state.candidates.length >= MAX_MEMORY_CANDIDATES_PER_TURN) {
      state.unsavedMemory = true;
      state.actionNotices.add('The memory limit of five per turn was reached; additional memories were not saved.');
      continue;
    }
    const index = state.candidates.length;
    state.fingerprints.add(fingerprint);
    state.candidates.push(candidate);
    const [write] = await Promise.allSettled([createPersistentMindMemoryFromCandidate({
      ...candidate, candidateId: `${state.turnId}:${index}`, turnId: state.turnId,
    })]);
    state.writes.push(write);
  }
  return state.unsavedMemory || state.writes.some((write) => write.status === 'rejected');
}

// Written only after every provider round succeeded, so a failed turn cannot
// replace a valid note. A refusal is reported to the mind, not a turn failure.
async function recordTurnContinuationNote({ note, context, turnId, provider, model, signal, actionNotices }) {
  if (signal?.aborted) throw new Error(String(signal.reason || 'Persistent mind turn interrupted'));
  const shown = context?.continuationNote;
  const outcome = await applyPersistentMindContinuationNote({
    turnId, note, providerId: provider?.id ?? null, model: model ?? null,
    expected: shown ? { memoryId: shown.memoryId ?? null, version: shown.version ?? null } : undefined,
  }).catch((error) => {
    console.error(`❌ Persistent mind continuation note failed for turn ${turnId}: ${error.message}`);
    return { action: 'failed' };
  });
  if (outcome.action !== 'stale' && outcome.action !== 'failed') return null;
  const displayText = outcome.action === 'stale'
    ? 'The continuation note changed after this wake read it, so this replacement was refused.'
    : 'The continuation note could not be saved.';
  actionNotices.add(displayText);
  return { kind: 'mind.continuation.refused', id: `continuation-note-refused:${turnId}`, data: { displayText, reason: outcome.action } };
}

// Mirrors tools.activate / tools.deactivate receipts into the run-local
// selection, then drops targets whose own receipt completed.
function applyToolActivationReceipts(toolResults, activatedFamilies, requestedToolNames) {
  for (const receipt of toolResults) {
    if (receipt.state !== 'completed') continue;
    if (isToolNamed(receipt, 'tools.activate')) {
      for (const family of receipt.result?.activated || []) activatedFamilies.add(family);
      for (const name of receipt.result?.requestedToolNames || []) {
        requestedToolNames.set(name, receipt.result.targetFamilies?.[name]);
      }
    }
    if (isToolNamed(receipt, 'tools.deactivate')) {
      const deactivated = new Set(receipt.result?.deactivated || []);
      for (const family of deactivated) activatedFamilies.delete(family);
      for (const [name, family] of requestedToolNames) {
        if (deactivated.has(family)) requestedToolNames.delete(name);
      }
    }
  }
  // Once a targeted action completes its receipt, rather than its schema,
  // prevents replay; leave room for the next requested action.
  for (const receipt of toolResults) {
    if (receipt.state === 'completed') requestedToolNames.delete(receipt.name);
  }
}

const rejectMindToolCalls = async ({ calls, turnId, message, recordCapabilityEvent }) => {
  const results = [];
  for (const call of calls) {
    const internalRequestId = toolRequestId(turnId, call);
    results.push(await recordRejectedAction({
      requestId: internalRequestId,
      resultRequestId: call.requestId || internalRequestId,
      name: call.name,
      message,
      recordCapabilityEvent,
    }));
  }
  return results;
};

const rejectTaskRequests = async ({ taskRequests, turnId, message, recordCapabilityEvent }) => {
  const results = [];
  for (const request of taskRequests) {
    results.push(await recordRejectedAction({
      requestId: toolRequestId(turnId, { name: 'cos.create-task', arguments: request }),
      name: 'cos.create-task',
      message,
      recordCapabilityEvent,
    }));
  }
  return results;
};

export function persistentMindHarnessInfo(provider, allowSandboxedProviderTools = false) {
  const type = provider?.type || null;
  if (type === 'api') {
    return {
      type,
      label: 'Direct API',
      recommendation: 'recommended',
      detail: 'Best fit for a persistent service: structured HTTP, clean cancellation, streaming, and no terminal state. Ollama, llama.cpp, LM Studio, vLLM, and compatible cloud endpoints use this lane.',
    };
  }
  if (type === 'moa') {
    return {
      type,
      label: 'Mixture of Agents',
      recommendation: 'supported',
      detail: 'API reference models advise in parallel, tool-free; the aggregator writes the turn and is the acting, billed run. Every member is billed as its own run, and image turns are refused.',
    };
  }
  const refusal = persistentMindToolFreeRefusal(provider, allowSandboxedProviderTools);
  if (type === 'cli') {
    if (refusal) return { type, label: 'Headless CLI', recommendation: 'unavailable', detail: refusal };
    if (!isToolFreeOneShotProvider(provider)) {
      return {
        type,
        label: 'Headless CLI · read-only tools',
        recommendation: 'supported',
        detail: 'The provider can run shell commands and read accessible files in its read-only sandbox.',
      };
    }
    return {
      type,
      label: 'Headless CLI',
      recommendation: 'supported',
      detail: 'Runs tool-free (vendor shell and file tools disabled). Reliable when the vendor CLI owns authentication or model access, with more process startup overhead than a direct API.',
    };
  }
  if (type === 'tui') {
    return {
      type,
      label: 'Interactive TUI',
      recommendation: 'supported',
      detail: 'Runs each model call in a live terminal with the provider\'s own tools and permission settings, not the tool-free lane. The terminal opens in the conversation while a call runs, so you can watch it and type into it.',
    };
  }
  return {
    type,
    label: 'Unknown harness',
    recommendation: 'unavailable',
    detail: 'Choose a configured API or headless CLI text provider.',
  };
}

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

/**
 * The boundary a supervised turn supplies. Standalone/unit use gets this
 * passthrough so the adapter still runs without one — the supervisor is the
 * only production caller, and it always supplies the real guard.
 */
const passthroughCallBoundary = (_descriptor, run) => run({ reportRunId: () => {} });

async function runPinnedPrompt({ provider, model, effort, allowSandboxedProviderTools, prompt, screenshots = [], signal, responseSchema, heartbeat, reportRunId, reportOutput, reportReasoning, reportShell }) {
  // Defense in depth behind the route resolver. The runner applies the
  // vendor’s tool-disable or read-only recipe on the final argv.
  const toolFreeRefusal = persistentMindToolFreeRefusal(provider, allowSandboxedProviderTools);
  if (toolFreeRefusal) throw new Error(toolFreeRefusal);
  const responseFormat = STRUCTURED_RESPONSE_FORMATS.get(responseSchema) ?? null;
  if (responseFormat && provider?.type === 'cli' && isClaudeCommand(provider.command) && screenshots.length === 0) {
    provider = {
      ...provider,
      args: claudeStructuredTextArgs(provider.args ?? [], responseFormat.json_schema.schema),
    };
  }
  const readOnlyCli = provider?.type === 'cli' && !isToolFreeOneShotProvider(provider);
  if (readOnlyCli) {
    // The read-only Codex recipe is applied by the runner. Do not carry raw
    // saved args into this lane, since they can re-enable out-of-sandbox tools.
    provider = {
      ...provider,
      args: [
        'exec', '--ignore-rules',
        '-c', 'approval_policy="never"',
        '-c', 'web_search="disabled"',
        '-c', `${CODEX_PLUGINS_FEATURE_KEY}=false`,
        '-c', `${CODEX_APPS_FEATURE_KEY}=false`,
        '-c', `${CODEX_HOOKS_FEATURE_KEY}=false`,
      ],
    };
  }
  if (signal?.aborted) throw new Error(String(signal.reason || 'Persistent mind turn interrupted'));
  if (typeof heartbeat === 'function') await heartbeat();
  // Start outside any project so its local Codex configuration is not loaded.
  const cwd = readOnlyCli ? await mkdtemp(join(tmpdir(), 'portos-mind-codex-')) : undefined;
  let activeRunId = null;
  let heartbeatPending = null;
  const pulse = () => {
    if (typeof heartbeat !== 'function' || heartbeatPending) return;
    heartbeatPending = Promise.resolve()
      .then(() => heartbeat())
      .catch((error) => console.error(`❌ Persistent mind heartbeat failed: ${error.message}`))
      .finally(() => { heartbeatPending = null; });
  };
  const heartbeatTimer = typeof heartbeat === 'function'
    ? setInterval(pulse, HEARTBEAT_INTERVAL_MS)
    : null;
  heartbeatTimer?.unref?.();
  const interrupt = () => {
    if (activeRunId) void stopRun(activeRunId).catch(() => {});
  };
  signal?.addEventListener('abort', interrupt, { once: true });
  return runPromptThroughProvider({
    provider,
    model,
    effort,
    prompt,
    source: 'cos-persistent-mind',
    ...(cwd ? { cwd } : {}),
    // Resident inference may be slow or silent while thinking. Stop remains explicit.
    timeout: 0,
    absoluteTimeoutMs: 0,
    outputReserveTokens: PERSISTENT_MIND_OUTPUT_RESERVE_TOKENS,
    allowFallback: false,
    // This runner option also applies the sandbox recipe for read-only CLIs.
    toolFree: true,
    screenshots,
    responseSchema,
    ...(responseFormat && isSplashApiPreset(provider) ? { apiResponseFormat: responseFormat } : {}),
    beforeExecute: () => {
      if (signal?.aborted) throw new Error(String(signal.reason || 'Persistent mind turn interrupted'));
    },
    ...(reportOutput ? { onData: (_chunk, metadata) => { if (!metadata?.reasoningOnly) reportOutput(); } } : {}),
    ...(reportReasoning ? { onReasoningActivity: reportReasoning } : {}),
    // An interactive TUI registers its PTY as a viewable shell session under
    // the run id; the conversation attaches to it so the operator can watch
    // and type into the live provider.
    ...(reportShell ? { onRunReady: (meta) => reportShell(meta?.runId) } : {}),
    onRunCreated: (runId) => {
      activeRunId = runId;
      // Reported as soon as the run id exists, so a receipt for a call that
      // never returns still names the concrete run.
      reportRunId?.(runId);
      if (signal?.aborted) interrupt();
    },
  }).then((result) => {
    if (result.usedReasoningAsFallback) throw new Error('Persistent Mind received reasoning but no user-facing response');
    if (!result.text?.trim() || result.text.trimStart().startsWith('OpenAI Codex v')
      || result.text.includes('\n# Response contract\n')) {
      throw new Error('Persistent Mind received an empty response or CLI transcript instead of an assistant response');
    }
    if (screenshots.length > 0) assertVisionRunUsedImages(result, provider);
    return result;
  }).catch((error) => {
    if (error?.schemaFailure !== true) throw error;
    throw new Error(error.finishReason === 'length' ? MIND_OUTPUT_EXHAUSTED : MIND_RESPONSE_INVALID, { cause: error });
  }).finally(async () => {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    signal?.removeEventListener('abort', interrupt);
    await heartbeatPending;
    if (cwd) await rm(cwd, { recursive: true, force: true }).catch((error) => {
      console.error(`❌ Failed to remove Persistent Mind CLI working directory: ${error.message}`);
    });
  });
}

export function createPersistentMindTurnAdapter() {
  return {
    async prepare({ wake, profile, signal }) {
      const [root, memories, memoryRecall] = await Promise.all([
        loadState(),
        readPersistentMindMemories(PERSISTENT_MIND_ID),
        readPersistentMindRecall(wake, PERSISTENT_MIND_ID),
      ]);
      const prompt = normalizePersistentMindPrompt(root.config?.persistentMindPrompt);
      const playbook = normalizePersistentMindPlaybook(root.config?.persistentMindPlaybook);
      // Maturity-aware phase (#7458): resolved fresh each wake from live world
      // signals so an empty vs. dense Commons gets a different loop, never a
      // fixed cron personality. Only continuous-play pays for the read.
      const playbookPhase = playbook.mode === 'continuous-play'
        ? await resolvePersistentMindPlaybookPhase({ signal })
        : null;
      // A local window bounds the recalled context up front, so the wake
      // prompt leaves room for the tool rounds that follow it.
      const promptBudget = await resolvePersistentMindPromptBudget({ provider: profile.provider, model: profile.model });
      return {
        ok: true,
        provider: profile.provider,
        model: profile.model,
        effort: profile.effort,
        identity: prompt.identity,
        instructions: composeMaintainerInstructions(composePersistentMindInstructions(prompt.instructions, playbook, playbookPhase?.phase), root.config?.persistentMindMaintainer),
        playbook,
        playbookPhase,
        memories,
        memoryRecall,
        ...(promptBudget ? { contextMaxChars: promptBudget.contextMaxChars, maxPromptChars: promptBudget.maxPromptChars } : {}),
      };
    },

    async summarize({ events, previousSummary, journal, mindId, ...providerOptions }) {
      const prompt = buildPersistentMindSummaryPrompt({ events, previousSummary, journal, mindId });
      const result = await invokeBoundaryPrompt({ purpose: 'summary' }, prompt, providerOptions);
      return result.text.trim();
    },

    // A dumb transport on purpose: the journal service owns the prompt, the
    // closed-schema validation and the single repair retry, so the adapter
    // cannot accidentally accept a batch the contract would have refused.
    async extractJournal({ prompt, ...providerOptions }) {
      const result = await invokeBoundaryPrompt({ purpose: 'journal' }, prompt, providerOptions, {
        responseSchema: persistentMindJournalOperationsSchema,
      });
      return result.text.trim();
    },

    async run({ turnId, wake, context, recordCapabilityEvent, recordWorkingNote, ...providerOptions }) {
      const { provider, model, effort, signal } = providerOptions;
      const root = await loadState();
      const taskAccess = normalizePersistentMindCapabilities(root.config?.persistentMindCapabilities);
      const turnContext = await refreshTurnReflection(context, taskAccess);
      const { maintenanceWakeSummary, ...sections } = await loadTurnPromptSections({
        root, taskAccess, context: turnContext, provider, model, effort, turnId, wake,
      });
      // Fit each round under the same local window the dispatch gate allows.
      const promptBudget = await resolvePersistentMindPromptBudget({ provider, model });
      const turn = await executeTurnToolLoop({
        ...sections, turnId, wake, taskAccess, promptBudget, providerOptions, recordCapabilityEvent, recordWorkingNote,
      });
      const { result, parsed, message, continuationRefusal } = await finalizeTurn({
        turn, turnId, wake, context: turnContext, provider, model, signal,
      });
      const events = buildTurnEvents({
        turnId, wake, parsed, message, maintenanceWake: Boolean(maintenanceWakeSummary),
        memoryState: turn.memoryState, continuationRefusal,
      });
      return {
        output: result.text,
        ...(maintenanceWakeSummary ? { summary: maintenanceWakeSummary(turn.completedToolResults) } : {}),
        events,
        selfWake: parsed.selfWake ? {
          reason: parsed.selfWake.reason,
          notBefore: new Date(Date.now() + parsed.selfWake.delayMinutes * 60_000).toISOString(),
        } : null,
      };
    },
  };
}

function invokeBoundaryPrompt(descriptor, prompt, {
  provider, model, effort, allowSandboxedProviderTools, signal, heartbeat, callBoundary = passthroughCallBoundary,
}, { screenshots, responseSchema } = {}) {
  return callBoundary({
    ...descriptor, promptChars: prompt.length, promptBytes: Buffer.byteLength(prompt),
  }, ({ reportRunId, reportOutput, reportReasoning, reportShell }) => runPinnedPrompt({
    provider, model, effort, allowSandboxedProviderTools, signal, heartbeat, prompt,
    reportRunId, reportOutput, reportReasoning, reportShell, screenshots, responseSchema,
  }));
}

async function refreshTurnReflection(context, taskAccess) {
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
  let maintenancePrompt = '';
  let maintenanceWakeSummary;
  if (config?.persistentMindMaintainer?.enabled) {
    const maintenance = await import('./persistentMindMaintenanceContext.js');
    const evidence = await maintenance.readPersistentMindMaintenanceContext({ visibility, scheduledFailureEvidence });
    maintenancePrompt = maintenance.buildPersistentMindMaintenancePrompt(evidence);
    if (wake?.kind === 'self') {
      const priorities = await import('./persistentMindOperatorPriorities.js');
      const shortlist = priorities.deriveOperatorPriorities(evidence, visibility.orientation?.eidoverse);
      maintenancePrompt = [maintenancePrompt, priorities.formatOperatorPriorities(shortlist)].filter(Boolean).join('\n\n');
      const shadow = await priorities.shadowOperatorPriorities(shortlist, config.persistentMindMaintainer.priorityClassifier);
      maintenanceWakeSummary = (results) => [maintenance.summarizePersistentMindMaintenanceWake(evidence, results), shadow].filter(Boolean).join(' ');
    }
  }
  return { responsibilitiesPrompt, maintenancePrompt, maintenanceWakeSummary };
}

async function loadTurnPromptSections({ root, taskAccess, context, provider, model, effort, turnId, wake }) {
  const prompt = normalizePersistentMindPrompt(root.config?.persistentMindPrompt);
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
    wakeSignalsPrompt,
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
    readPersistentMindWakeSignalsPrompt(root),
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
  const { responsibilitiesPrompt, maintenancePrompt, maintenanceWakeSummary } = await loadMaintenancePromptSections({
    config: root.config, visibility, wake,
  });
  // Only the very first build of the turn ages the lease and traces —
  // every later rebuild (after a tool round) reuses the same turnId with
  // isUserTurn omitted so a multi-round turn can't age its own tools out
  // from under itself.
  const isUserTurn = wake?.kind === 'message';
  const toolCapabilityPrompt = await buildPersistentMindToolPrompt(taskAccess, recipeCatalog, { turnId, isUserTurn, trace: true });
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

async function fitRoundPromptToBudget({
  turnId, taskAccess, recipeCatalog, turnPromptSections, toolCapabilityPrompt, promptBudget,
  continuation, terminalTaskSummary, completedToolResults, requestedToolNames, activatedFamilies, trailingPrompt,
}) {
  // Rebuilds never age the lease or trace (isUserTurn/trace omitted).
  let exposedToolNames = [];
  const buildTools = (maxChars) => (continuation
    ? buildPersistentMindToolPrompt(continuation.capabilities, continuation.recipes, {
      turnId, maxChars, requiredToolNames: continuation.requiredToolNames,
      requestedToolNames: [...requestedToolNames.keys()],
      activatedFamilies: [...activatedFamilies],
      onSelection: (names) => { exposedToolNames = names; },
    })
    : buildPersistentMindToolPrompt(taskAccess, recipeCatalog, { turnId, maxChars }));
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

async function executeTerminalTaskRequests({ parsed, taskBudget, completedToolResults, turnId, wake, signal, recordCapabilityEvent }) {
  const remainingTaskRequests = Math.max(0, PERSISTENT_MIND_TASK_LIMITS.maxPerTurn - taskBudget.used);
  const taskRequests = parsed.taskRequests.slice(0, remainingTaskRequests);
  const rejectedTaskRequests = parsed.taskRequests.slice(remainingTaskRequests);
  taskBudget.used += taskRequests.length;
  const outcomes = await executePersistentMindTaskRequests({
    taskRequests,
    turnId,
    wake,
    signal,
    recordCapabilityEvent,
  });
  if (rejectedTaskRequests.length > 0) {
    const limitMessage = `The Persistent Mind task request limit of ${PERSISTENT_MIND_TASK_LIMITS.maxPerTurn} was reached; additional tasks were not queued.`;
    completedToolResults.push(...await rejectTaskRequests({
      taskRequests: rejectedTaskRequests,
      turnId,
      message: limitMessage,
      recordCapabilityEvent,
    }));
  }
  if (parsed.taskRequests.length === 0) return undefined;
  return parsed.taskRequests.map((request, index) => {
    const outcome = outcomes[index];
    const task = `CoS task request ${index + 1} (${request.description})`;
    if (index >= taskRequests.length) return `${task} was not queued because the task request limit of ${PERSISTENT_MIND_TASK_LIMITS.maxPerTurn} was reached.`;
    if (!outcome?.success) return `${task} was not queued: ${outcome?.error || 'No successful outcome was reported'}.`;
    return `${outcome.duplicate ? 'Reused' : 'Queued'} CoS task ${outcome.task.id} (${request.description}).`;
  }).join('\n');
}

async function executeIntermediateToolRound({
  parsed, round, turnId, wake, taskAccess, providerOptions, recordCapabilityEvent, recordWorkingNote,
  toolBudget, taskBudget, completedToolResults, actionNotices, activatedFamilies, requestedToolNames,
}) {
  const { provider, model, signal } = providerOptions;
  const remaining = Math.max(0, COS_TOOL_CALL_LIMITS.maxCallsPerTurn - toolBudget.used);
  const calls = parsed.toolCalls.slice(0, remaining);
  const rejectedCalls = parsed.toolCalls.slice(remaining);
  if (rejectedCalls.length > 0) {
    const limitMessage = `The PortOS tool-call limit of ${COS_TOOL_CALL_LIMITS.maxCallsPerTurn} was reached; additional calls were not executed.`;
    completedToolResults.push(...await rejectMindToolCalls({
      calls: rejectedCalls,
      turnId,
      message: limitMessage,
      recordCapabilityEvent,
    }));
    actionNotices.add(limitMessage);
  }
  if (parsed.taskRequests.length > 0) {
    actionNotices.add('Task requests from intermediate tool rounds were deferred; only terminal task requests are queued.');
  }
  if (calls.length === 0) return null;
  if (parsed.thinkingSummary && !signal?.aborted) await recordWorkingNote?.(round, parsed.thinkingSummary);
  const toolResults = await executeMindToolCalls({
    calls,
    providerId: provider.id,
    model,
    turnId,
    wake,
    signal,
    capabilities: taskAccess,
    recordCapabilityEvent,
    taskBudget,
    toolBudget,
  });
  completedToolResults.push(...toolResults);
  applyToolActivationReceipts(toolResults, activatedFamilies, requestedToolNames);
  const liveCapabilities = normalizePersistentMindCapabilities((await loadState()).config?.persistentMindCapabilities);
  // Same turnId, isUserTurn/trace both omitted (default false): a tool
  // call may have just activated or renewed a family, so re-read the
  // live lease state, but this in-turn rebuild must never age it again
  // or log a second trace line for the same turn.
  const completedToolNames = completedToolResults
    .filter((toolResult) => toolResult.state === 'completed')
    .map((toolResult) => toolResult.name)
    .filter(Boolean);
  const budgetExhausted = toolBudget.used >= COS_TOOL_CALL_LIMITS.maxCallsPerTurn || round === MAX_TOOL_PROVIDER_ROUNDS - 2;
  return {
    capabilities: liveCapabilities,
    recipes: await readPersistentMindRecipeCatalog(liveCapabilities),
    requiredToolNames: completedToolNames,
    suffix: `${parsed.taskRequests.length > 0 ? 'Task requests from this intermediate round were not queued. Include only the final desired taskRequests in a terminal response with toolCalls: [].\n' : ''}${budgetExhausted ? 'The tool-call budget is exhausted. Return a final response with toolCalls: [] and do not repeat completed actions.' : 'Use these results to continue. Do not repeat a completed requestId.'}`,
  };
}

async function executeTurnToolLoop({
  turnId, wake, taskAccess, turnPromptSections, toolCapabilityPrompt, recipeCatalog, screenshots, promptBudget,
  providerOptions, recordCapabilityEvent, recordWorkingNote,
}) {
  const { signal } = providerOptions;
  // Set after the first tool round: what a continuation prompt carries.
  let continuation = null;
  let terminalTaskSummary;
  const requestedToolNames = new Map();
  // Selection lasts for this adapter run independently of persisted leases.
  const activatedFamilies = new Set();
  let result;
  let parsed;
  const toolBudget = { used: 0 };
  const taskBudget = { used: 0 };
  const completedToolResults = [];
  const actionNotices = new Set();
  const memoryState = {
    turnId, actionNotices, candidates: [], writes: [], fingerprints: new Set(), unsavedMemory: false,
  };
  // undefined means no round spoke; a later round's note revises an earlier one.
  let continuationNote;
  for (let round = 0; round < MAX_TOOL_PROVIDER_ROUNDS; round += 1) {
    // Round 0 is the turn itself. Each later call to use action results
    // is admitted on its own.
    const namingPrompt = `\n\n# Current naming identity\n${persistentMindNamePrompt(await readPersistentMindName(PERSISTENT_MIND_ID), { canChoose: taskAccess.manageMind })}`;
    const taskResultPrompt = terminalTaskSummary
      ? `\n\n# Terminal task outcomes\n${UNTRUSTED_CONTENT_NOTICE}\n${fenceBlock('Task outcomes', terminalTaskSummary, Number.MAX_SAFE_INTEGER)}\n\nWrite the final reply using the actual task outcomes above. Do not request any further actions.`
      : '';
    const prompt = await fitRoundPromptToBudget({
      turnId, taskAccess, recipeCatalog, turnPromptSections, toolCapabilityPrompt, promptBudget,
      continuation, terminalTaskSummary, completedToolResults, requestedToolNames, activatedFamilies,
      trailingPrompt: namingPrompt + taskResultPrompt,
    });
    result = await invokeBoundaryPrompt({ purpose: round === 0 ? 'turn' : 'tool-round', round }, prompt, providerOptions, {
      screenshots, responseSchema: persistentMindResponseSchema,
    });
    const response = persistentMindResponseSchema.parse(parseLLMJSON(result.text));
    if (response.toolCalls.some((call) => call.name === 'catalog-name')
      || response.message === 'The conversational reply. Required for a human message; optional for a self-directed wake.') {
      throw new Error('Persistent Mind received response-contract placeholders instead of an assistant response');
    }
    if (terminalTaskSummary) {
      // This follow-up can revise prose only. The terminal action plan has already settled.
      parsed = { ...parsed, message: response.message, thinkingSummary: response.thinkingSummary };
      break;
    }
    parsed = response;
    if (parsed.continuationNote !== undefined) continuationNote = parsed.continuationNote;
    const memoryUnsaved = await recordTurnMemoryCandidates(parsed, memoryState);
    if (memoryUnsaved && parsed.toolCalls.some((call) => isToolNamed(call, 'mind.cleanup'))) {
      throw new Error('Mind cleanup was not run because a memory candidate could not be saved.');
    }
    const finalProviderRound = round === MAX_TOOL_PROVIDER_ROUNDS - 1;
    if (finalProviderRound && parsed.toolCalls.length > 0) {
      const limitMessage = 'The bounded PortOS tool-call round limit was reached; additional requested actions were not executed.';
      completedToolResults.push(...await rejectMindToolCalls({
        calls: parsed.toolCalls,
        turnId,
        message: limitMessage,
        recordCapabilityEvent,
      }));
      actionNotices.add(limitMessage);
      if (parsed.taskRequests.length > 0) {
        const taskMessage = 'Task requests from the final non-terminal tool round were not queued.';
        completedToolResults.push(...await rejectTaskRequests({
          taskRequests: parsed.taskRequests,
          turnId,
          message: taskMessage,
          recordCapabilityEvent,
        }));
        actionNotices.add(taskMessage);
      }
      parsed = { ...parsed, taskRequests: [], toolCalls: [] };
      break;
    }

    if (parsed.toolCalls.length === 0) {
      terminalTaskSummary = await executeTerminalTaskRequests({
        parsed, taskBudget, completedToolResults, turnId, wake, signal, recordCapabilityEvent,
      });
      if (terminalTaskSummary) {
        actionNotices.add(terminalTaskSummary);
        // Never persist claims drafted before the task service returned its results.
        parsed = { ...parsed, message: '', thinkingSummary: '' };
        if (!finalProviderRound) continue;
      }
      break;
    }

    continuation = await executeIntermediateToolRound({
      parsed, round, turnId, wake, taskAccess, providerOptions, recordCapabilityEvent, recordWorkingNote,
      toolBudget, taskBudget, completedToolResults, actionNotices, activatedFamilies, requestedToolNames,
    });
    if (!continuation) {
      parsed = { ...parsed, taskRequests: [], toolCalls: [] };
      break;
    }
  }
  return { result, parsed, completedToolResults, actionNotices, memoryState, toolBudget, continuationNote };
}

async function finalizeTurn({ turn, turnId, wake, context, provider, model, signal }) {
  let { result, parsed } = turn;
  const { continuationNote, actionNotices, memoryState, toolBudget } = turn;
  // After the tool rounds, so a call is placed on the turn's final answer
  // rather than on an intermediate round the model went on to revise.
  const callOutcome = await executePersistentMindCallRequest({
    callRequest: parsed.callRequest,
    turnId,
    signal,
  });
  if (callOutcome && !callOutcome.placed) {
    // The model has already written its reply believing the call may go
    // out. Correcting it here is what keeps "I called you" from being a
    // lie in the one case the user cannot check by looking at a screen.
    actionNotices.add(`The requested phone call was not placed (${callOutcome.reason}).`);
  }
  const continuationRefusal = continuationNote === undefined ? null : await recordTurnContinuationNote({
    note: continuationNote, context, turnId, provider, model, signal, actionNotices,
  });
  if (actionNotices.size > 0) {
    const notice = [...actionNotices].join(' ');
    parsed = wake?.kind === 'message'
      ? { ...parsed, message: [parsed.message, notice].filter(Boolean).join('\n\n') }
      : { ...parsed, thinkingSummary: [parsed.thinkingSummary, notice].filter(Boolean).join(' ') };
    result = { ...result, text: JSON.stringify(parsed) };
  }
  const message = parsed.message || (wake?.kind === 'message' ? parsed.thinkingSummary : '');
  if (wake?.kind !== 'self' && !parsed.thinkingSummary && !message && memoryState.candidates.length === 0
    && parsed.taskRequests.length === 0 && toolBudget.used === 0 && !callOutcome && continuationNote === undefined) {
    throw new Error('Persistent mind returned no visible thought, reply, memory candidate, task request, or tool call');
  }
  return { result, parsed, message, continuationRefusal };
}

function buildTurnEvents({ turnId, wake, parsed, message, maintenanceWake, memoryState, continuationRefusal }) {
  const events = continuationRefusal ? [continuationRefusal] : [];
  if (parsed.thinkingSummary) {
    events.push({
      // Quiet maintenance notes are for the operator, not future prompt recall.
      kind: maintenanceWake && !message ? 'mind.working-note' : 'mind.thought',
      id: `thought:${turnId}`,
      data: { displayText: parsed.thinkingSummary, visibility: 'user-summary' },
    });
  }
  if (message) {
    events.push({
      kind: 'mind.reply',
      id: `reply:${turnId}`,
      data: { displayText: message, replyToMessageId: wake?.message?.id || null },
    });
  }
  memoryState.writes.forEach((result, index) => {
    const candidate = memoryState.candidates[index];
    if (result.status === 'fulfilled') {
      events.push({
        kind: 'mind.memory.created',
        id: `memory-created:${turnId}:${index}`,
        data: {
          ...candidate,
          memoryId: result.value.memory.id,
          duplicate: result.value.duplicate,
          displayText: candidate.content,
        },
      });
    } else {
      console.error(`❌ Persistent mind memory write failed for turn ${turnId}: ${result.reason?.message || 'unknown error'}`);
      events.push({
        kind: 'mind.memory.failed',
        id: `memory-failed:${turnId}:${index}`,
        data: { displayText: 'The persistent mind could not save this memory automatically.' },
      });
    }
  });
  return events;
}
