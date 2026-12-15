/** Run pinned Persistent Mind provider calls and bounded tool rounds under the supervised call boundary. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { persistentMindChosenNameSchema } from '../../lib/persistent/persistentMindChosenName.js';
import { PERSISTENT_MIND_LIMITS } from '../../lib/persistent/persistentMind.js';
import {
  PERSISTENT_MIND_TASK_LIMITS,
  normalizePersistentMindCapabilities,
} from '../../lib/persistent/persistentMindCapabilities.js';
import { COS_TOOL_CALL_LIMITS } from '../../lib/cos/cosToolContracts.js';
import { loadState } from '../cos/cosState.js';
import {
  CODEX_APPS_FEATURE_KEY,
  CODEX_HOOKS_FEATURE_KEY,
  CODEX_PLUGINS_FEATURE_KEY,
  isClaudeCommand,
} from '../../lib/provider/providerModels.js';
import { isToolFreeOneShotProvider } from '../../lib/provider/providerVendors.js';
import { claudeStructuredTextArgs } from '../../lib/provider/providerOneShotRecipes.js';
import { persistentMindToolFreeRefusal } from '../../lib/persistent/persistentMindProfile.js';
import { assertVisionRunUsedImages, runPromptThroughProvider } from '../promptRunner.js';
import { PERSISTENT_MIND_OUTPUT_RESERVE_TOKENS } from '../../lib/persistent/persistentMindPromptBudget.js';
import { stopRun } from '../runner.js';
import { isSplashApiPreset } from '../splashApiPreset.js';
import { MIND_OUTPUT_EXHAUSTED, MIND_RESPONSE_INVALID } from '../../lib/persistent/persistentMindPublic.js';
import { buildVisitReceiptEventData } from '../../lib/persistent/persistentMindVisitReceipts.js';
import {
  readPersistentMindRecipeCatalog,
  executeCosToolCall,
  isCosTaskToolName,
} from '../cos/cosToolRegistry.js';
import { boundedToolResult, fitRoundPromptToBudget, isToolNamed } from './persistentMindPromptBuilder.js';
import {
  executeTerminalTaskRequests,
  parseTurnResponse,
  persistentMindResponseSchema,
  recordTurnMemoryCandidates,
  rejectMindToolCalls,
  rejectTaskRequests,
  responseFormatFor,
  toolRequestId,
} from './persistentMindResponseApply.js';

const { HEARTBEAT_INTERVAL_MS } = PERSISTENT_MIND_LIMITS;
const MAX_TOOL_PROVIDER_ROUNDS = 4;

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
  const responseFormat = responseFormatFor(responseSchema);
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

export function invokeBoundaryPrompt(descriptor, prompt, {
  provider, model, effort, allowSandboxedProviderTools, signal, heartbeat, callBoundary = passthroughCallBoundary,
}, { screenshots, responseSchema } = {}) {
  return callBoundary({
    ...descriptor, promptChars: prompt.length, promptBytes: Buffer.byteLength(prompt),
  }, ({ reportRunId, reportOutput, reportReasoning, reportShell }) => runPinnedPrompt({
    provider, model, effort, allowSandboxedProviderTools, signal, heartbeat, prompt,
    reportRunId, reportOutput, reportReasoning, reportShell, screenshots, responseSchema,
  }));
}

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

export async function executeTurnToolLoop({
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
    const prompt = await fitRoundPromptToBudget({
      turnId, taskAccess, recipeCatalog, turnPromptSections, toolCapabilityPrompt, promptBudget,
      continuation, terminalTaskSummary, completedToolResults, requestedToolNames, activatedFamilies,
    });
    result = await invokeBoundaryPrompt({ purpose: round === 0 ? 'turn' : 'tool-round', round }, prompt, providerOptions, {
      screenshots, responseSchema: persistentMindResponseSchema,
    });
    const response = parseTurnResponse(result.text);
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
