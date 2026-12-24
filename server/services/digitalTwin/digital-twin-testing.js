import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { requireEnabledProvider } from './digitalTwinProvider.js';
import { buildPrompt } from '../promptService.js';
import { DIGITAL_TWIN_DIR, generateId, now, callProviderAI, parseScorerVerdict, resolveTestPersona, resolveTestConcurrency } from './digital-twin-helpers.js';
import { loadMeta, mutateMeta, cache, CACHE_TTL_MS } from './digital-twin-meta.js';
import { getDigitalTwinContextWithDocs } from './digital-twin-context.js';
import { editDocument } from './digital-twin-documents.js';

const SUITE_FILENAME = 'BEHAVIORAL_TEST_SUITE.md';

export async function parseTestSuite() {
  const entry = cache.tests;
  if (entry.data && (Date.now() - entry.timestamp) < CACHE_TTL_MS) {
    return entry.data;
  }

  const testFile = join(DIGITAL_TWIN_DIR, SUITE_FILENAME);
  if (!existsSync(testFile)) {
    return [];
  }

  const content = await readFile(testFile, 'utf-8');
  const tests = [];

  const testPattern = /### Test (\d+): (.+?)\n\n\*\*Prompt\*\*\s*\n([\s\S]*?)\n\n\*\*Expected Behavior\*\*\s*\n([\s\S]*?)\n\n\*\*Failure Signals\*\*\s*\n([\s\S]*?)(?=\n---|\n### Test|\n## |$)/g;

  let match;
  while ((match = testPattern.exec(content)) !== null) {
    tests.push({
      testId: parseInt(match[1], 10),
      testName: match[2].trim(),
      prompt: match[3].trim().replace(/^"|"$/g, ''),
      expectedBehavior: match[4].trim(),
      failureSignals: match[5].trim()
    });
  }

  entry.data = tests;
  entry.timestamp = Date.now();

  return tests;
}

// A field line that looks like the suite's own structure would end the test early, so it gets a leading space.
const fieldText = (value) => value.replace(/\r\n?/g, '\n').replace(/^(?=---|##|\*\*(?:Prompt|Expected Behavior|Failure Signals)\*\*)/gm, ' ');

const formatTest = (test, testId) => `### Test ${testId}: ${test.testName.replace(/\s+/g, ' ')}

**Prompt**
"${fieldText(test.prompt)}"

**Expected Behavior**
${fieldText(test.expectedBehavior)}

**Failure Signals**
${fieldText(test.failureSignals)}`;

/**
 * Append tests to the suite document, in the format parseTestSuite reads, and return them as it reads them.
 * They take the next free numbers. The document is created when the install has none.
 */
export async function addTestsToSuite(tests) {
  let testIds;
  await editDocument(SUITE_FILENAME, { title: 'Behavioral Test Suite', category: 'behavioral', priority: 100 }, (content) => {
    const last = Math.max(0, ...[...content.matchAll(/^### Test (\d+):/gm)].map(([, id]) => Number(id)));
    testIds = tests.map((_, index) => last + index + 1);
    const blocks = tests.map((test, index) => formatTest(test, testIds[index]));
    return `${[content.trimEnd() || '# Behavioral Test Suite', ...blocks].join('\n\n---\n\n')}\n`;
  });
  cache.tests = { data: null, timestamp: 0 };
  return (await parseTestSuite()).filter(test => testIds.includes(test.testId));
}

export async function runTests(providerId, model, testIds = null, personaId = null, options = {}) {
  const tests = await parseTestSuite();
  // When a persona is selected the embodied context is flavored with that
  // persona's instructions, so the suite measures how the twin behaves *as*
  // that persona (P7 "per-persona testing"); with none it tests the base twin.
  const { content: soulContext } = await getDigitalTwinContextWithDocs({ includePrivacyContext: false, ...(personaId ? { personaId } : {}) });

  const provider = await requireEnabledProvider(providerId);

  const testsToRun = testIds
    ? tests.filter(t => testIds.includes(t.testId))
    : tests;

  const concurrency = resolveTestConcurrency(provider, options?.concurrency);
  const results = await mapWithConcurrency(
    testsToRun,
    concurrency,
    (test) => runSingleTest(test, soulContext, provider, model)
  );

  let passed = 0, failed = 0, partial = 0;
  for (const result of results) {
    if (result.result === 'passed') passed++;
    else if (result.result === 'failed') failed++;
    else if (result.result === 'partial') partial++;
  }

  const meta = await loadMeta();

  // Save to history (attributed to the persona it embodied, if any)
  const historyEntry = {
    runId: generateId(),
    providerId,
    model,
    ...resolveTestPersona(meta.personas, personaId),
    score: testsToRun.length > 0 ? (passed + partial * 0.5) / testsToRun.length : 0,
    passed,
    failed,
    partial,
    total: testsToRun.length,
    timestamp: now()
  };

  await mutateMeta((latest) => {
    latest.testHistory = [historyEntry, ...(latest.testHistory || [])].slice(0, 50); // Keep last 50 runs
  });

  console.log(`🧬 Test run complete: ${passed}/${testsToRun.length} passed`);

  return {
    ...historyEntry,
    results
  };
}

async function runSingleTest(test, soulContext, provider, model) {
  // Combine system prompt with user prompt for callProviderAI (single-message interface)
  const combinedPrompt = `You are embodying the following identity. Respond as this person would, based on the soul document below:\n\n${soulContext}\n\nUser: ${test.prompt}`;

  const result = await callProviderAI(provider, model, combinedPrompt, { allowModelCorrection: false });
  if (result.error) {
    throw new Error(result.error);
  }

  const response = result.text || '';

  // Score the response
  const scoring = await scoreTestResponse(test, response, provider, model);

  return {
    testId: test.testId,
    testName: test.testName,
    prompt: test.prompt,
    expectedBehavior: test.expectedBehavior,
    failureSignals: test.failureSignals,
    response,
    result: scoring.result,
    reasoning: scoring.reasoning
  };
}

async function scoreTestResponse(test, response, provider, model) {
  // Use AI to score the response
  const prompt = await buildPrompt('soul-test-scorer', {
    testName: test.testName,
    prompt: test.prompt,
    expectedBehavior: test.expectedBehavior,
    failureSignals: test.failureSignals,
    response: response.substring(0, 2000) // Truncate for scoring
  }).catch(() => null);

  if (!prompt) {
    // Fallback: simple keyword matching
    const hasFailureSignals = test.failureSignals.toLowerCase().split('\n')
      .some(signal => response.toLowerCase().includes(signal.trim().slice(2)));

    return {
      result: hasFailureSignals ? 'failed' : 'passed',
      reasoning: 'Automated keyword matching (prompt template unavailable)'
    };
  }

  const result = await callProviderAI(provider, model, prompt);

  if (!result.error && result.text) {
    return parseScorerVerdict(result.text, ['passed', 'failed']);
  }

  // Default fallback
  return { result: 'partial', reasoning: 'Unable to score - defaulting to partial' };
}

export async function getTestHistory(limit = 10) {
  const meta = await loadMeta();
  return meta.testHistory.slice(0, limit);
}
