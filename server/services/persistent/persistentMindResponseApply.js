/** Validate Persistent Mind responses and apply memory, task, call and trajectory changes. */
import { persistentMindContinuationNoteSchema, persistentMindMemoryProtectionSchema } from '../../lib/persistent/persistentMindMemory.js';
import { z } from '../../lib/schema/index.js';
import {
  PERSISTENT_MIND_TASK_LIMITS,
  persistentMindCallRequestSchema,
  persistentMindTaskRequestSchema,
} from '../../lib/persistent/persistentMindCapabilities.js';
import { persistentMindJournalOperationsSchema } from '../../lib/persistent/persistentMindJournal.js';
import { COS_TOOL_CALL_LIMITS, persistentMindToolCallSchema } from '../../lib/cos/cosToolContracts.js';
import { parseLLMJSON } from '../../lib/llmText.js';
import { canonicalStringify } from '../../lib/objects.js';
import { sha256Text } from '../../lib/fileUtils.js';
import { applyPersistentMindContinuationNote, createPersistentMindMemoryFromCandidate } from './persistentMindContext.js';
import { executePersistentMindTaskRequests } from './persistentMindTaskCapability.js';
import { executePersistentMindCallRequest } from './persistentMindCallCapability.js';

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

export const responseFormatFor = (schema) => STRUCTURED_RESPONSE_FORMATS.get(schema) ?? null;

export function parseTurnResponse(text) {
  const response = persistentMindResponseSchema.parse(parseLLMJSON(text));
  if (response.toolCalls.some((call) => call.name === 'catalog-name')
    || response.message === 'The conversational reply. Required for a human message; optional for a self-directed wake.') {
    throw new Error('Persistent Mind received response-contract placeholders instead of an assistant response');
  }
  return response;
}

// Persist before semantic tools can erase the history these candidates
// preserve. State is one bounded, deduplicated set across provider rounds.
// Returns whether any candidate went unsaved (cap hit or a rejected write).
export async function recordTurnMemoryCandidates(parsed, state) {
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

export const toolRequestId = (turnId, call) => `mind-tool-${sha256Text(canonicalStringify(call.requestId
  ? { turnId, providerRequestId: call.requestId }
  : { turnId, name: call.name, arguments: call.arguments })).slice(0, 32)}`;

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

export const rejectMindToolCalls = async ({ calls, turnId, message, recordCapabilityEvent }) => {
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

export const rejectTaskRequests = async ({ taskRequests, turnId, message, recordCapabilityEvent }) => {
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

export async function executeTerminalTaskRequests({ parsed, taskBudget, completedToolResults, turnId, wake, signal, recordCapabilityEvent }) {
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

export async function finalizeTurn({ turn, turnId, wake, context, provider, model, signal }) {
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

export function buildTurnEvents({ turnId, wake, parsed, message, maintenanceWake, memoryState, continuationRefusal }) {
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
