/** Shared evaluation suite runner factory for Digital Twin Markdown test suites. */

import { readFile } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { answeringModel, requireEnabledProvider } from './digitalTwinProvider.js';
import { buildPrompt } from '../promptService.js';
import {
  DIGITAL_TWIN_DIR,
  generateId,
  now,
  callProviderAI,
  parseScorerVerdict,
  resolveTestPersona,
  resolveTestConcurrency
} from './digital-twin-helpers.js';
import { loadMeta, mutateMeta, cache, CACHE_TTL_MS } from './digital-twin-meta.js';
import { getDigitalTwinForPrompt } from './digital-twin-context.js';

export const EVALUATION_HISTORY_LIMIT = 50;

const defaultLoadContext = (personaId) =>
  getDigitalTwinForPrompt({ includePrivacyContext: false, ...(personaId ? { personaId } : {}) });

/**
 * Create a cached Markdown suite loader, concurrent runner, verdict tallier,
 * and 50-entry history reader/writer for a Digital Twin evaluation suite.
 */
export function createEvaluationSuiteRunner({
  filename,
  cacheKey,
  historyKey,
  verdicts,
  logPrefix,
  parseContent,
  loadContext = defaultLoadContext,
  prepareRun = null,
  runItem
}) {
  async function parseSuite() {
    const entry = cache[cacheKey];
    if (entry.data && (Date.now() - entry.timestamp) < CACHE_TTL_MS) {
      return entry.data;
    }

    const suiteFile = join(DIGITAL_TWIN_DIR, filename);
    if (!existsSync(suiteFile)) {
      return [];
    }

    const content = await readFile(suiteFile, 'utf-8');
    const items = parseContent(content);

    entry.data = items;
    entry.timestamp = Date.now();

    return items;
  }

  async function runSuite(providerId, model, testIds = null, personaId = null, options = {}) {
    const items = await parseSuite();
    const twinContext = await loadContext(personaId);
    const provider = await requireEnabledProvider(providerId);

    const preMeta = prepareRun ? await loadMeta() : null;
    const prepared = prepareRun ? prepareRun(preMeta) : undefined;

    const toRun = testIds
      ? items.filter(item => testIds.includes(item.testId))
      : items;

    const concurrency = resolveTestConcurrency(provider, options?.concurrency);
    const results = await mapWithConcurrency(
      toRun,
      concurrency,
      (item) => runItem(item, { twinContext, provider, model, prepared })
    );

    let positive = 0;
    let partial = 0;
    let negative = 0;
    for (const result of results) {
      if (result.result === verdicts.positive) positive++;
      else if (result.result === verdicts.negative) negative++;
      else partial++;
    }

    const meta = preMeta ?? await loadMeta();

    const historyEntry = {
      runId: generateId(),
      providerId,
      model: answeringModel(provider, model),
      ...resolveTestPersona(meta.personas, personaId),
      score: toRun.length > 0 ? (positive + partial * 0.5) / toRun.length : 0,
      [verdicts.positive]: positive,
      partial,
      [verdicts.negative]: negative,
      total: toRun.length,
      timestamp: now()
    };

    await mutateMeta((latest) => {
      latest[historyKey] = [
        historyEntry,
        ...(Array.isArray(latest[historyKey]) ? latest[historyKey] : [])
      ].slice(0, EVALUATION_HISTORY_LIMIT);
    });

    console.log(`${logPrefix}: ${positive}/${toRun.length} ${verdicts.positive}`);

    return {
      ...historyEntry,
      results
    };
  }

  async function getHistory(limit = 10) {
    const meta = await loadMeta();
    const entries = meta[historyKey];
    return (Array.isArray(entries) ? entries : []).slice(0, limit);
  }

  return { parseSuite, runSuite, getHistory };
}

/**
 * Score an evaluation response using a shipped prompt template, falling back to
 * an inline prompt if the template is missing and to `partial` on AI error.
 */
export async function scoreWithTemplateFallback({
  templateName,
  scorerData,
  buildInlinePrompt,
  verdicts,
  provider,
  model
}) {
  // Prefer the shipped template; fall back to an inline prompt so scoring works
  // even on an install where the template hasn't been copied yet.
  const prompt = await buildPrompt(templateName, scorerData).catch(() => {
    console.warn(`⚠️ Digital Twin scorer template ${templateName} missing — using inline scorer prompt`);
    return null;
  }) || buildInlinePrompt(scorerData);

  const result = await callProviderAI(provider, model, prompt);

  if (!result.error && result.text) {
    return parseScorerVerdict(result.text, verdicts);
  }

  return { result: 'partial', reasoning: 'Unable to score — defaulting to partial' };
}
