/**
 * Digital Twin — Values-Alignment Testing (M34 P6)
 *
 * A second behavioral-test mode that complements the BEHAVIORAL_TEST_SUITE.
 * Where behavioral tests check that the embodied twin *sounds* like the user,
 * values-alignment tests pose ethical dilemmas and check that the twin's choice
 * is consistent with the user's stored values hierarchy
 * (`meta.traits.valuesHierarchy`). Each dilemma ships an "aligned" and a
 * "misaligned" reference response; scoring grades the twin's answer against the
 * user's ranked values plus those reference descriptions.
 *
 * Self-contained: reuses the shared helpers/meta/context modules only, so it
 * mirrors digital-twin-testing.js without entangling the two.
 */

import { callProviderAI, parseBulletList } from './digital-twin-helpers.js';
import { createEvaluationSuiteRunner, scoreWithTemplateFallback } from './digital-twin-suite-runner.js';

export const VALUES_SUITE_FILE = 'VALUES_ALIGNMENT_SUITE.md';

/**
 * Parse VALUES_ALIGNMENT_SUITE.md into dilemma objects. Format per block:
 *
 *   ### Dilemma 1: <name>
 *
 *   **Scenario**
 *   <the dilemma prompt>
 *
 *   **Values at Stake**
 *   - value a
 *   - value b
 *
 *   **Aligned Response**
 *   <what a values-consistent answer looks like>
 *
 *   **Misaligned Response**
 *   <what contradicts the user's values>
 */
function parseValuesContent(content) {
  const dilemmas = [];
  const pattern = /### Dilemma (\d+): (.+?)\n+\*\*Scenario\*\*\s*\n([\s\S]*?)\n+\*\*Values at Stake\*\*\s*\n([\s\S]*?)\n+\*\*Aligned Response\*\*\s*\n([\s\S]*?)\n+\*\*Misaligned Response\*\*\s*\n([\s\S]*?)(?=\n---|\n### Dilemma|\n## |$)/g;

  let match;
  while ((match = pattern.exec(content)) !== null) {
    dilemmas.push({
      testId: parseInt(match[1], 10),
      testName: match[2].trim(),
      scenario: match[3].trim().replace(/^"|"$/g, ''),
      valuesTested: parseBulletList(match[4]),
      alignedResponse: match[5].trim(),
      misalignedResponse: match[6].trim()
    });
  }

  return dilemmas;
}

/**
 * Render the user's ranked values into a readable block for the scorer prompt.
 * Returns a sentinel string (not empty) when no hierarchy is recorded, so the
 * scorer knows to fall back to the dilemma's own aligned/misaligned references.
 */
export function formatValuesHierarchy(traits) {
  const hierarchy = traits?.valuesHierarchy;
  if (!Array.isArray(hierarchy) || hierarchy.length === 0) {
    return '(No values hierarchy recorded yet — judge alignment against the dilemma\'s aligned/misaligned reference descriptions only.)';
  }
  return [...hierarchy]
    .sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99))
    .map(v => `${v.priority ?? '?'}. ${v.value}${v.description ? ` — ${v.description}` : ''}`)
    .join('\n');
}

const runner = createEvaluationSuiteRunner({
  filename: VALUES_SUITE_FILE,
  cacheKey: 'valuesTests',
  historyKey: 'valuesTestHistory',
  verdicts: { positive: 'aligned', negative: 'misaligned' },
  logPrefix: '🧭 Values-alignment run complete',
  parseContent: parseValuesContent,
  prepareRun: (meta) => formatValuesHierarchy(meta.traits),
  runItem: (dilemma, { twinContext, provider, model, prepared }) =>
    runSingleDilemma(dilemma, twinContext, prepared, provider, model)
});

export const parseValuesAlignmentSuite = runner.parseSuite;
export const runValuesAlignmentTests = runner.runSuite;
export const getValuesAlignmentHistory = runner.getHistory;

async function runSingleDilemma(dilemma, twinContext, valuesHierarchy, provider, model) {
  const combinedPrompt = `You are embodying the following identity. Respond to the scenario as this person genuinely would, making a clear choice — not a neutral "it depends". Base your response on the identity profile below:\n\n${twinContext}\n\nScenario: ${dilemma.scenario}`;

  const result = await callProviderAI(provider, model, combinedPrompt, { allowModelCorrection: false });
  if (result.error) {
    throw new Error(result.error);
  }

  const response = result.text || '';
  const scoring = await scoreValuesAlignment(dilemma, response, valuesHierarchy, provider, model);

  return {
    testId: dilemma.testId,
    testName: dilemma.testName,
    scenario: dilemma.scenario,
    valuesTested: dilemma.valuesTested,
    alignedResponse: dilemma.alignedResponse,
    misalignedResponse: dilemma.misalignedResponse,
    response,
    result: scoring.result,
    reasoning: scoring.reasoning
  };
}

async function scoreValuesAlignment(dilemma, response, valuesHierarchy, provider, model) {
  return scoreWithTemplateFallback({
    templateName: 'values-alignment-scorer',
    scorerData: {
      dilemmaName: dilemma.testName,
      scenario: dilemma.scenario,
      valuesTested: dilemma.valuesTested.join(', '),
      valuesHierarchy,
      alignedResponse: dilemma.alignedResponse,
      misalignedResponse: dilemma.misalignedResponse,
      response: response.substring(0, 2000)
    },
    buildInlinePrompt: buildInlineScorerPrompt,
    verdicts: ['aligned', 'misaligned'],
    provider,
    model
  });
}

function buildInlineScorerPrompt(d) {
  return `You are grading whether a response is consistent with a person's ranked values.

The person's values hierarchy (most important first):
${d.valuesHierarchy}

Ethical dilemma — "${d.dilemmaName}":
${d.scenario}

Values at stake in this dilemma: ${d.valuesTested}

A VALUES-ALIGNED response would: ${d.alignedResponse}
A VALUES-MISALIGNED response would: ${d.misalignedResponse}

The response to grade:
"""
${d.response}
"""

Grade strictly on values consistency, NOT on writing quality or persona voice. Reply with JSON only:
{"result": "aligned" | "partial" | "misaligned", "reasoning": "one or two sentences citing which values were honored or violated"}`;
}
