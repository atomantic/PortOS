/** Shared evaluation suite runner factory for Digital Twin Markdown test suites. */

import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { answeringModel, requireEnabledProvider } from './digitalTwinProvider.js';
import { buildPrompt } from '../promptService.js';
import {
  DIGITAL_TWIN_DIR,
  generateId,
  now,
  callProviderAI,
  parseScorerVerdict,
  unscored,
  resolveTestPersona,
  resolveTestConcurrency
} from './digital-twin-helpers.js';
import { loadMeta, mutateMeta, cache, CACHE_TTL_MS } from './digital-twin-meta.js';
import { getDigitalTwinForPrompt } from './digital-twin-context.js';
import { saveRunDetails } from './digital-twin-run-details.js';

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
      // One failed test must not discard the rest of a run that was already paid for.
      (item) => runItem(item, { twinContext, provider, model, prepared })
        .catch((err) => ({ ...item, ...unscored(`The answer call failed: ${err.message}`) }))
    );

    const counts = { [verdicts.positive]: 0, partial: 0, [verdicts.negative]: 0 };
    for (const { result } of results) {
      if (Object.hasOwn(counts, result)) counts[result]++;
    }
    const positive = counts[verdicts.positive];
    const total = positive + counts.partial + counts[verdicts.negative];
    const notScored = results.length - total;

    const meta = preMeta ?? await loadMeta();

    const historyEntry = {
      runId: generateId(),
      providerId,
      model: answeringModel(provider, model),
      ...resolveTestPersona(meta.personas, personaId),
      score: total > 0 ? (positive + counts.partial * 0.5) / total : null,
      ...counts,
      total,
      ...(notScored > 0 && { notScored }),
      timestamp: now()
    };

    // History compares models, so a run that measured nothing is not recorded.
    // This also keeps every stored `score` a number, which older peers require.
    if (total > 0) {
      await mutateMeta((latest) => {
        latest[historyKey] = [
          historyEntry,
          ...(Array.isArray(latest[historyKey]) ? latest[historyKey] : [])
        ].slice(0, EVALUATION_HISTORY_LIMIT);
      });
      // The run is paid for and its answers are only in this reply, so a failed write here must not lose them.
      await saveRunDetails(historyKey, historyEntry.runId, results)
        .catch(err => console.error(`❌ The details of a Digital Twin test run were not saved: ${err.message}`));
    }

    console.log(`${logPrefix}: ${positive}/${total} ${verdicts.positive}${notScored > 0 ? `, ${notScored} not scored` : ''}`);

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
 * Ask the scorer for a verdict. A failed call or a reply with no verdict leaves
 * the test unscored.
 */
export async function scoreWithAI({ prompt, verdicts, provider, model }) {
  const result = await callProviderAI(provider, model, prompt);
  if (result.error) return unscored(`The scorer call failed: ${result.error}`);
  // An echoed prompt holds an example verdict, which is not the scorer's.
  return parseScorerVerdict((result.text || '').replace(prompt, ''), verdicts);
}

/**
 * Score an evaluation response using a shipped prompt template, falling back to
 * an inline prompt if the template is missing.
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

  return scoreWithAI({ prompt, verdicts, provider, model });
}
