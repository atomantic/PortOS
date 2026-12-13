/**
 * Memory Classifier Service
 *
 * Uses an LLM to intelligently evaluate agent output and extract useful memories.
 * Falls back to pattern-based extraction if no classifier is assigned or the call cannot be made.
 */

import { existsSync } from 'fs';
import { join } from 'path';
import { getStageTemplate } from '../promptService.js';
import { atomicWrite, ensureDir, readJSONFileStrict, unreadableStoreError, PATHS } from '../../lib/fileUtils.js';
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { extractJson } from '../../lib/jsonExtract.js';
import { getMemories } from './memoryBackend.js';
import { isPersistentMindPrivateMemory } from '../../lib/memoryQuery.js';
import { isToolFreeOneShotProvider } from '../../lib/provider/providerVendors.js';
import { getSettings } from '../settings.js';
import { getProviderById } from '../provider/providers.js';
import { probeOpenAiModels } from '../../lib/openAiModelsProbe.js';
import { evaluateSecretEndpoint } from '../../lib/aiToolkit/endpointGuard.js';
import { findCommandOnPath } from '../../lib/processEnv.js';
import { applyCredentialBootstrap } from '../../lib/credentialBootstrap.js';
import { MEMORY_GATE_SKIPPED } from './memoryExtractionGate.js';

const HEALTH_CHECK_TIMEOUT_MS = 5000;

const MEMORY_CONFIG_FILE = join(PATHS.data, 'memory-classifier-config.json');

// Default configuration
const DEFAULT_CONFIG = {
  enabled: true,
  timeout: 60000,
  fallbackToPatterns: true
};

const queueConfigWrite = createFileWriteQueue();
let configCache = null;
let cacheGeneration = 0;

/**
 * Load classifier configuration
 */
async function loadConfig() {
  if (configCache) return configCache;

  const generation = cacheGeneration;
  const { ok, value } = await readJSONFileStrict(MEMORY_CONFIG_FILE, null, { allowArray: false });
  if (!ok) {
    // Serve defaults to readers without caching, so a repaired file is picked up.
    console.warn('⚠️ Memory classifier config unreadable, using defaults');
    return DEFAULT_CONFIG;
  }
  if (generation !== cacheGeneration) return loadConfig();
  configCache = value ? { ...DEFAULT_CONFIG, ...value } : DEFAULT_CONFIG;
  return configCache;
}

// The only classifier is the one assigned in Settings → AI assignments. An
// unassigned install runs the extractor's pattern fallback with no model call;
// a legacy `enabled: false` still reads as an explicit opt-out.
async function resolveClassifier() {
  const [config, { memoryClassifier }] = await Promise.all([loadConfig(), getSettings()]);
  const providerId = memoryClassifier?.providerId || null;
  return { config, providerId, model: memoryClassifier?.model, disabled: providerId ? providerId === 'none' : config.enabled === false };
}

async function resolveToolFreeProvider(providerId) {
  const provider = await getProviderById(providerId);
  return provider?.enabled !== false && isToolFreeOneShotProvider(provider) ? provider : null;
}

// updateConfig refuses while the stored bytes are unreadable, so defaults
// served to readers are never persisted over the user's config.
async function assertConfigWritable() {
  const { ok } = await readJSONFileStrict(MEMORY_CONFIG_FILE, null, { allowArray: false, logError: false });
  if (!ok) throw unreadableStoreError(MEMORY_CONFIG_FILE);
}

/**
 * Get current configuration
 */
export async function getConfig() {
  return loadConfig();
}

/**
 * Update configuration
 */
export async function updateConfig(updates) {
  return queueConfigWrite(async () => {
    await assertConfigWritable();
    const config = await loadConfig();
    const newConfig = { ...config, ...updates };

    if (!existsSync(PATHS.data)) {
      await ensureDir(PATHS.data);
    }

    await atomicWrite(MEMORY_CONFIG_FILE, newConfig);
    cacheGeneration += 1;
    configCache = newConfig;

    return newConfig;
  });
}

export function invalidateCache() {
  cacheGeneration += 1;
  configCache = null;
}

/** Hold config mutations through live backup transfer and cache reconciliation. */
export const withLiveRestore = (restore) => queueConfigWrite(() => restore(invalidateCache));

/**
 * Load existing active + pending memories as a summary for the LLM prompt.
 * Defense-in-depth: the LLM sees what's already stored so it avoids proposing
 * duplicates. The backend dedup in memoryExtractor is the actual safety net.
 */
async function loadExistingMemorySummary(appId) {
  if (!appId) return '';
  const scope = { appId, limit: 30, includeCount: false, excludePersistentMind: true };
  const [active, pending] = await Promise.all([
    getMemories({ ...scope, status: 'active', sortBy: 'importance', sortOrder: 'desc' })
      .catch(() => ({ memories: [] })),
    getMemories({ ...scope, status: 'pending_approval' })
      .catch(() => ({ memories: [] }))
  ]);

  const allMemories = [...active.memories, ...pending.memories].filter(m => !isPersistentMindPrivateMemory(m));
  if (allMemories.length === 0) return '';

  // getMemories() returns index/metadata rows without \`content\` — fall back
  // to \`summary\` so each bullet has a real sentence instead of an empty string.
  const lines = allMemories.slice(0, 30).map(m => {
    const text = (m.content || m.summary || '').substring(0, 150);
    return `- [${m.type}] ${text}`;
  });
  return lines.join('\n');
}

/**
 * Build the classification prompt
 */
async function buildClassificationPrompt(task, agentOutput) {
  // Try to load the template
  const template = await getStageTemplate('memory-evaluate').catch(() => null);

  // Load existing memories to inject into the prompt
  const existingMemories = await loadExistingMemorySummary(task.metadata?.app);

  if (!template) {
    // Fallback inline template
    return buildFallbackPrompt(task, agentOutput, existingMemories);
  }

  // Apply variables to template
  const variables = {
    taskId: task.id || 'unknown',
    taskDescription: task.description || 'No description',
    taskStatus: task.status || 'completed',
    appName: task.metadata?.app || 'PortOS',
    agentOutput: agentOutput,
    existingMemories: existingMemories || 'No existing memories yet.'
  };

  // One pass with a replacer function: agent output is inserted verbatim, so its
  // `$'` / `$&` is not expanded and its own `{{…}}` is not substituted again.
  return template.replace(/\{\{(\w+)\}\}/g, (match, key) => (
    Object.hasOwn(variables, key) ? variables[key] : match
  ));
}

/**
 * Fallback prompt if template not found
 */
function buildFallbackPrompt(task, agentOutput, existingMemories = '') {
  const existingSection = existingMemories
    ? `\n## Existing Memories (DO NOT duplicate these)\nThe following memories are already stored. Do NOT propose any memory that overlaps with or restates these:\n${existingMemories}\n`
    : '';

  return `Analyze this agent output and extract memories about the USER — their values, preferences, work patterns, and qualities they care about.

Task: ${task.description || 'Unknown task'}
Output:
${agentOutput}
${existingSection}
Return JSON with memories array. Each memory should have:
- type: preference|decision|learning
- category: values|workflow|preferences|communication|aesthetics|patterns
- content: the actual memory about the user
- confidence: 0.7-1.0
- tags: relevant tags
- reasoning: what this reveals about the user

DO NOT include:
- Implementation details (file paths, function names, CSS values, component structures)
- Architecture descriptions (easily discoverable from code)
- Task completion summaries (that's git history)
- Generic best practices any developer would know
- One-time code observations or status assessments
- Anything already captured in the existing memories listed above

Most outputs should produce ZERO memories. Only extract when you observe something genuinely revealing about the user's values, preferences, or work patterns that is NOT already stored.

Return: {"memories": [...], "rejected": [...]}`;
}

/**
 * Parse LLM response to extract memories
 */
function parseLLMResponse(response, promptToStrip = '') {
  const source = promptToStrip && response?.includes(promptToStrip)
    ? response.replace(promptToStrip, '')
    : response;
  const { value: parsed } = extractJson(source, {
    // The classifier prompt includes a schema object. Walk all candidates and
    // prefer the response shape so a prompt echo cannot look like an empty
    // classification result.
    skipInnerFence: true,
    shapePredicate: (value) => value && typeof value === 'object' && !Array.isArray(value)
      && Array.isArray(value.memories),
  });

  if (parsed === undefined || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    console.log('⚠️ Could not find JSON in LLM response');
    return { memories: [], rejected: [], parseError: true };
  }

  // Validate structure
  if (!Array.isArray(parsed.memories)) {
    return { memories: [], rejected: parsed.rejected || [], parseError: false };
  }

  // Validate each memory — reject implementation details and low-value noise
  const validMemories = parsed.memories.filter(m => {
    if (!m || typeof m !== 'object') return false;
    if (!m.type || !m.content || typeof m.confidence !== 'number') return false;
    if (m.confidence < 0.7) return false;
    if (m.content.length < 15) return false;

    // Reject obvious task echoes
    if (/^Task\s+['"].*['"]\s*:/i.test(m.content)) return false;
    if (/was\s+(completed|successful|done)/i.test(m.content) && m.content.length < 80) return false;

    // Reject implementation details — file paths, function names, CSS values
    if (/\.(jsx?|tsx?|css|json|md|py|sh|yml)\b/i.test(m.content) && m.type !== 'preference') return false;
    if (/\b\d+px\b/.test(m.content)) return false;
    if (/(?<!\w)#[0-9a-f]{6}\b/i.test(m.content) && m.type !== 'preference') return false;
    if (/\bport\s+\d{4}\b/i.test(m.content)) return false;

    // Reject architecture descriptions (easily discoverable from code)
    if (/\b(?:uses?\s+(?:express|react|vite|pm2|tailwind|socket\.io|zod))\b/i.test(m.content) && m.type === 'fact') return false;

    // Reject positive status assessments (not memories)
    if (/\b(?:no\s+issues?\s+found|well[- ]optimized|already\s+(?:has|implements)|no\s+(?:fixes?|changes?)\s+(?:required|needed))\b/i.test(m.content)) return false;

    // Reject one-time observations about code state
    if (/\b(?:imported?\s+but\s+(?:not\s+used|unused|never)|is\s+sized|has\s+\d+\s+lines?)\b/i.test(m.content)) return false;

    return true;
  });

  return {
    memories: validMemories,
    rejected: parsed.rejected || [],
    parseError: false
  };
}

/**
 * Main classification function
 *
 * @param {Object} task - Task object with id, description, metadata
 * @param {string} agentOutput - The agent's output text
 * @param {{ gate?: { skips: () => Promise<boolean> } }} [options] - The run's extraction gate (`memoryExtractionGate.js`)
 * @returns {Object} { memories: [], rejected: [], usedLLM: boolean, error?: string }
 */
export async function classifyMemories(task, agentOutput, { gate = null } = {}) {
  const { config, providerId, model, disabled } = await resolveClassifier();

  // Skip if output is too short
  if (!agentOutput || agentOutput.length < 100) {
    return { memories: [], rejected: [], usedLLM: false, skipped: 'output-too-short' };
  }

  // Skip if disabled
  if (disabled) {
    return { memories: [], rejected: [], usedLLM: false, skipped: 'classifier-disabled' };
  }

  if (!providerId) {
    return { memories: [], rejected: [], usedLLM: false, skipped: 'classifier-unassigned' };
  }

  const provider = await resolveToolFreeProvider(providerId);
  if (!provider) {
    return { memories: [], rejected: [], usedLLM: false, skipped: 'classifier-unavailable' };
  }

  const prompt = await buildClassificationPrompt(task, agentOutput);
  // The prompt is sent whole or not at all: count it against the assigned
  // model's window and skip rather than cut the agent's closing summary.
  const { completionContextRefusal } = await import('../chatCompletionExchange.js');
  if (await completionContextRefusal(provider, model || provider.defaultModel || null, prompt)) {
    console.log(`📏 Memory classifier skipped: ${agentOutput.length}-char output does not fit the assigned model's context window`);
    return { memories: [], rejected: [], usedLLM: false, skipped: 'output-over-limit', fallbackAvailable: config.fallbackToPatterns };
  }

  // INVARIANT: this branch is the gate's whole authority. A `skip` avoids the
  // call below and every other answer makes the same call as before; nothing is
  // stored, released or authorized on the verdict. That is why the premise needs
  // no screening although agent output can carry text from outside the install
  // (tool results, fetched pages, issue bodies) and a classifier is not a guard:
  // the most such text can do is what it could already do to the chat model,
  // which is to leave this run without a memory.
  if (await gate?.skips()) {
    return { memories: [], rejected: [], usedLLM: false, skipped: MEMORY_GATE_SKIPPED };
  }

  const llmResponse = await callAssignedClassifier(provider, model, prompt, config.timeout).catch(() => {
    console.log('⚠️ LLM classification request failed');
    return null;
  });

  if (!llmResponse) {
    return {
      memories: [],
      rejected: [],
      usedLLM: false,
      error: 'LLM call failed',
      fallbackAvailable: config.fallbackToPatterns
    };
  }

  const result = parseLLMResponse(llmResponse, prompt);

  if (result.parseError) {
    console.log(`⚠️ Failed to parse LLM response (${llmResponse.length} chars)`);
    return {
      memories: [],
      rejected: [],
      usedLLM: true,
      error: 'Failed to parse LLM response',
      fallbackAvailable: config.fallbackToPatterns
    };
  }

  console.log(`🧠 LLM classified ${result.memories.length} memories, rejected ${result.rejected.length}`);

  return {
    memories: result.memories,
    rejected: result.rejected,
    usedLLM: true
  };
}

async function callAssignedClassifier(provider, model, prompt, timeout) {
  const { runPromptThroughProvider } = await import('../promptRunner.js');
  const { text } = await runPromptThroughProvider({
    provider, model, prompt, source: 'memory-classifier',
    timeout, maxTokens: 2000,
    // Agent output is untrusted. Run it without host tools or a provider swap.
    toolFree: true, allowFallback: false,
  });
  return text;
}

/** Check reachability without submitting any agent output or starting inference. */
export async function getClassifierAvailability() {
  const { providerId, model, disabled } = await resolveClassifier();
  if (disabled) return { available: false, disabled: true };
  if (!providerId) return { available: false, disabled: false, unassigned: true };

  const provider = await resolveToolFreeProvider(providerId);
  if (!provider) return { available: false, disabled: false };

  if (provider.type === 'cli') {
    // Check executable discovery only. A status read must not launch a provider.
    const { command } = applyCredentialBootstrap(provider, provider.command, []);
    const available = Boolean(findCommandOnPath(command, { env: { ...process.env, ...provider.envVars } }));
    return { available, disabled: false };
  }

  if (provider.apiKey && !evaluateSecretEndpoint(provider.endpoint, {
    allowCustomEndpoint: provider.allowCustomEndpoint === true,
  }).allowed) {
    return { available: false, disabled: false };
  }

  const probe = await probeOpenAiModels(provider.endpoint, { apiKey: provider.apiKey, timeoutMs: HEALTH_CHECK_TIMEOUT_MS });
  const selectedModel = model || provider.defaultModel;
  const available = probe.reachable && Array.isArray(probe.models) && (
    !selectedModel || probe.models.some(id => id === selectedModel || id === `${selectedModel}:latest`)
  );
  return { available, disabled: false };
}
