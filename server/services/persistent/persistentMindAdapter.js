/**
 * Production text-provider adapter for the persistent Chief-of-Staff mind.
 *
 * The adapter uses the non-interactive runner for API and headless CLI
 * providers. Provider fallback is off:
 * the configured model is the user's explicit inference choice.
 */

import { composeMaintainerInstructions } from '../../lib/persistent/persistentMindMaintainer.js';
import { normalizePersistentMindCapabilities } from '../../lib/persistent/persistentMindCapabilities.js';
import { PERSISTENT_MIND_ID } from '../../lib/persistent/persistentMindTrajectory.js';
import { persistentMindJournalOperationsSchema } from '../../lib/persistent/persistentMindJournal.js';
import { loadState } from '../cos/cosState.js';
import { readPersistentMindMemories, readPersistentMindRecall } from './persistentMindContext.js';
import { isToolFreeOneShotProvider } from '../../lib/provider/providerVendors.js';
import { persistentMindToolFreeRefusal } from '../../lib/persistent/persistentMindProfile.js';
import { normalizePersistentMindPrompt } from '../../lib/persistent/persistentMindPrompt.js';
import { composePersistentMindInstructions, normalizePersistentMindPlaybook } from '../../lib/persistent/persistentMindPlaybook.js';
import { resolvePersistentMindPlaybookPhase } from './persistentMindPlaybookSignals.js';
import {
  buildPersistentMindSummaryPrompt,
  loadTurnPromptSections,
  refreshTurnReflection,
  resolvePersistentMindPromptBudget,
} from './persistentMindPromptBuilder.js';
import { executeTurnToolLoop, invokeBoundaryPrompt } from './persistentMindToolLoop.js';
import { buildTurnEvents, finalizeTurn } from './persistentMindResponseApply.js';

export { buildPersistentMindSummaryPrompt, buildPersistentMindTurnPrompt, persistentMindLocalTimeLine } from './persistentMindPromptBuilder.js';
export { persistentMindResponseSchema } from './persistentMindResponseApply.js';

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
