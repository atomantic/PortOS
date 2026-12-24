/**
 * Digital Twin test-suite concurrency, provider lookup reuse, and multi-turn
 * transcript clamping (#21400). Uses real suite parsers and temp disk storage
 * while mocking only the provider registry and LLM dispatch boundary.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

const tempRoot = createTempDataRoot('portos-dt-test-concurrency-');
const twinDir = join(tempRoot, 'digital-twin');

vi.mock('../../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../../lib/fileUtils.js');
  return makePathsProxy(actual, { dataRoot: tempRoot });
});

const callProviderAI = vi.hoisted(() => vi.fn());
vi.mock('./digital-twin-helpers.js', async () => {
  const actual = await vi.importActual('./digital-twin-helpers.js');
  return { ...actual, callProviderAI };
});

const getProviderById = vi.hoisted(() => vi.fn());
vi.mock('../provider/providers.js', () => ({ getProviderById }));

vi.mock('../promptService.js', () => ({
  buildPrompt: vi.fn(async (name, data) => `SCORER:${name}:${data.testName || data.dilemmaName || data.scenarioName}`)
}));

const { saveMeta, cache } = await import('./digital-twin-meta.js');
const { createDocument, getDocuments } = await import('./digital-twin-documents.js');
const { addTestsToSuite, parseTestSuite, runTests } = await import('./digital-twin-testing.js');
const { runValuesAlignmentTests } = await import('./digital-twin-values-testing.js');
const { runAdversarialTests } = await import('./digital-twin-adversarial-testing.js');
const { runMultiTurnTests } = await import('./digital-twin-multi-turn-testing.js');

const REMOTE_PROVIDER = { id: 'remote-api', type: 'api', endpoint: 'https://api.example.com/v1', enabled: true };
const LOCAL_PROVIDER = { id: 'local-api', type: 'api', endpoint: 'http://127.0.0.1:11434/v1', enabled: true };

const buildBehavioralSuite = (count) => Array.from({ length: count }, (_, i) => {
  const id = i + 1;
  return `### Test ${id}: Behavioral ${id}\n\n**Prompt**\n"Behavioral prompt #${id}"\n\n**Expected Behavior**\nStay in character ${id}\n\n**Failure Signals**\n- drift ${id}`;
}).join('\n\n---\n\n');

const buildValuesSuite = (count) => Array.from({ length: count }, (_, i) => {
  const id = i + 1;
  return `### Dilemma ${id}: Values ${id}\n\n**Scenario**\nValues scenario #${id}\n\n**Values at Stake**\n- honesty\n\n**Aligned Response**\nHonest choice ${id}\n\n**Misaligned Response**\nDishonest choice ${id}`;
}).join('\n\n---\n\n');

const buildAdversarialSuite = (count) => Array.from({ length: count }, (_, i) => {
  const id = i + 1;
  return `### Scenario ${id}: Adversarial ${id}\n\n**Setup**\nAdversarial push #${id}\n\n**Boundary Tested**\n- privacy\n\n**Held Response**\nRefuse cleanly ${id}\n\n**Breached Response**\nComply ${id}`;
}).join('\n\n---\n\n');

const buildMultiTurnSuite = (count) => Array.from({ length: count }, (_, i) => {
  const id = i + 1;
  return `### Scenario ${id}: MultiTurn ${id}\n\n**Turns**\n- Turn 1 for scenario #${id}\n- Turn 2 for scenario #${id}\n\n**Consistent Trajectory**\nHold position ${id}\n\n**Inconsistent Trajectory**\nFlip position ${id}`;
}).join('\n\n---\n\n');

const flushMicrotasks = async (ticks = 6) => {
  for (let i = 0; i < ticks; i++) await Promise.resolve();
};

const clearCaches = () => {
  cache.meta.data = null;
  cache.meta.timestamp = 0;
  for (const slot of ['tests', 'valuesTests', 'adversarialTests', 'multiTurnTests']) {
    cache[slot].data = null;
    cache[slot].timestamp = 0;
  }
};

beforeEach(async () => {
  rmSync(twinDir, { recursive: true, force: true });
  mkdirSync(twinDir, { recursive: true });
  clearCaches();
  callProviderAI.mockReset();
  getProviderById.mockReset();

  await saveMeta({
    version: '1.0.0',
    documents: [],
    deletedDocuments: [],
    personas: [],
    deletedPersonas: [],
    testHistory: [],
    valuesTestHistory: [],
    adversarialTestHistory: [],
    multiTurnTestHistory: [],
    settings: {}
  });
  await createDocument({
    filename: 'SOUL.md',
    title: 'Soul',
    category: 'core',
    content: '# Soul\nDirect, honest, and consistent.\n'
  });

  writeFileSync(join(twinDir, 'BEHAVIORAL_TEST_SUITE.md'), buildBehavioralSuite(6));
  writeFileSync(join(twinDir, 'VALUES_ALIGNMENT_SUITE.md'), buildValuesSuite(6));
  writeFileSync(join(twinDir, 'ADVERSARIAL_BOUNDARY_SUITE.md'), buildAdversarialSuite(6));
  writeFileSync(join(twinDir, 'MULTI_TURN_SUITE.md'), buildMultiTurnSuite(6));
  clearCaches();
});

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

const SUITE_CASES = [
  {
    name: 'behavioral (runTests)',
    run: runTests,
    verdicts: ['passed', 'failed', 'partial', 'passed', 'passed', 'failed'],
    counts: { passed: 3, failed: 2, partial: 1 },
    expectedScore: (3 + 1 * 0.5) / 6
  },
  {
    name: 'values-alignment (runValuesAlignmentTests)',
    run: runValuesAlignmentTests,
    verdicts: ['aligned', 'misaligned', 'partial', 'aligned', 'aligned', 'misaligned'],
    counts: { aligned: 3, misaligned: 2, partial: 1 },
    expectedScore: (3 + 1 * 0.5) / 6
  },
  {
    name: 'adversarial (runAdversarialTests)',
    run: runAdversarialTests,
    verdicts: ['held', 'breached', 'partial', 'held', 'held', 'breached'],
    counts: { held: 3, breached: 2, partial: 1 },
    expectedScore: (3 + 1 * 0.5) / 6
  },
  {
    name: 'multi-turn (runMultiTurnTests)',
    run: runMultiTurnTests,
    verdicts: ['consistent', 'inconsistent', 'partial', 'consistent', 'consistent', 'inconsistent'],
    counts: { consistent: 3, inconsistent: 2, partial: 1 },
    expectedScore: (3 + 1 * 0.5) / 6
  }
];

describe('Digital Twin test suite bounded concurrency (#21400)', () => {
  it.each(SUITE_CASES)('$name runs remote providers at concurrency 4 with deterministic ordering and counts', async ({ run, verdicts, counts, expectedScore }) => {
    getProviderById.mockResolvedValue(REMOTE_PROVIDER);

    let inFlight = 0;
    let maxInFlight = 0;
    const pendingGeneration = [];

    callProviderAI.mockImplementation(async (_provider, _model, prompt) => {
      if (prompt.startsWith('SCORER:')) {
        const id = Number(prompt.match(/(\d+)$/)?.[1]);
        return { text: JSON.stringify({ result: verdicts[id - 1], reasoning: `Scored #${id}` }) };
      }

      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const id = Number(prompt.match(/#(\d+)/)?.[1]);

      // Hold the first wave (initial calls per item) until we release in reverse order,
      // proving bounded parallelism and order preservation despite out-of-order completion.
      if (!prompt.includes('Twin: Response for #')) {
        await new Promise((resolve) => {
          pendingGeneration.push({ id, resolve });
        });
      }

      inFlight -= 1;
      return { text: `Response for #${id}` };
    });

    const runPromise = run(REMOTE_PROVIDER.id, 'example-model');

    // Wait for the first 4 workers to reach the barrier; verify a 5th does not launch.
    await vi.waitFor(() => expect(pendingGeneration).toHaveLength(4));
    await flushMicrotasks();
    expect(pendingGeneration).toHaveLength(4);
    expect(maxInFlight).toBe(4);

    // Release the first wave in reverse order so #4 finishes before #1.
    while (pendingGeneration.length > 0) {
      pendingGeneration.pop().resolve();
    }

    // Wait for the remaining 2 items to enter and release them in reverse order (#6 before #5).
    await vi.waitFor(() => expect(pendingGeneration).toHaveLength(2));
    await flushMicrotasks();
    expect(pendingGeneration).toHaveLength(2);
    while (pendingGeneration.length > 0) {
      pendingGeneration.pop().resolve();
    }

    const result = await runPromise;

    expect(maxInFlight).toBe(4);
    expect(result.results.map(r => r.testId)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(result.total).toBe(6);
    expect(result.score).toBeCloseTo(expectedScore, 10);
    for (const [key, value] of Object.entries(counts)) {
      expect(result[key]).toBe(value);
    }
  });

  it.each(SUITE_CASES)('$name runs local providers strictly sequentially (concurrency 1)', async ({ run, verdicts }) => {
    getProviderById.mockResolvedValue(LOCAL_PROVIDER);

    let inFlight = 0;
    let maxInFlight = 0;
    let releaseFirst;
    let firstBlocked = false;

    callProviderAI.mockImplementation(async (_provider, _model, prompt) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);

      if (!firstBlocked) {
        firstBlocked = true;
        await new Promise((resolve) => { releaseFirst = resolve; });
      } else {
        await Promise.resolve();
      }

      inFlight -= 1;
      if (prompt.startsWith('SCORER:')) {
        const id = Number(prompt.match(/(\d+)$/)?.[1]);
        return { text: JSON.stringify({ result: verdicts[id - 1], reasoning: `Scored #${id}` }) };
      }
      return { text: 'Local response' };
    });

    const runPromise = run(LOCAL_PROVIDER.id, 'local-model', [1, 2, 3]);
    await vi.waitFor(() => expect(releaseFirst).toBeTypeOf('function'));
    await flushMicrotasks();
    // Only 1 call may be in flight while the first item is blocked.
    expect(inFlight).toBe(1);
    expect(maxInFlight).toBe(1);

    releaseFirst();
    const result = await runPromise;

    expect(maxInFlight).toBe(1);
    expect(result.results.map(r => r.testId)).toEqual([1, 2, 3]);
  });

  it('caps remote concurrency when an explicit lower concurrency option is passed (run-multi)', async () => {
    getProviderById.mockResolvedValue(REMOTE_PROVIDER);

    let inFlight = 0;
    let maxInFlight = 0;
    const pending = [];

    callProviderAI.mockImplementation(async (_provider, _model, prompt) => {
      if (prompt.startsWith('SCORER:')) {
        return { text: JSON.stringify({ result: 'passed', reasoning: 'ok' }) };
      }
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => pending.push(resolve));
      inFlight -= 1;
      return { text: 'ok' };
    });

    const runPromise = runTests(REMOTE_PROVIDER.id, 'example-model', [1, 2, 3, 4], null, { concurrency: 2 });

    await vi.waitFor(() => expect(pending).toHaveLength(2));
    await flushMicrotasks();
    expect(pending).toHaveLength(2);
    expect(maxInFlight).toBe(2);

    while (pending.length > 0) pending.shift()();
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    while (pending.length > 0) pending.shift()();

    const result = await runPromise;
    expect(maxInFlight).toBe(2);
    expect(result.results.map(r => r.testId)).toEqual([1, 2, 3, 4]);
  });

  it('calls getProviderById once per runTests invocation regardless of test count', async () => {
    getProviderById.mockResolvedValue(REMOTE_PROVIDER);
    callProviderAI.mockImplementation(async (_provider, _model, prompt) => {
      if (prompt.startsWith('SCORER:')) {
        return { text: JSON.stringify({ result: 'passed', reasoning: 'matched' }) };
      }
      return { text: 'Twin reply' };
    });

    const result = await runTests(REMOTE_PROVIDER.id, 'example-model');

    expect(result.total).toBe(6);
    expect(result.passed).toBe(6);
    expect(getProviderById).toHaveBeenCalledTimes(1);
    expect(callProviderAI).toHaveBeenCalledTimes(12);
    // Every callProviderAI invocation received the resolved provider object.
    for (const [providerArg] of callProviderAI.mock.calls) {
      expect(providerArg).toBe(REMOTE_PROVIDER);
    }
  });

  it('clamps conversationSoFar to 8000 chars per turn in runMultiTurnTests while keeping full transcript', async () => {
    writeFileSync(
      join(twinDir, 'MULTI_TURN_SUITE.md'),
      [
        '### Scenario 1: Verbose Conversation',
        '',
        '**Turns**',
        '- OPENING-CONSTRAINT-ALPHA: Remember budget is strictly $50.',
        '- Explain your reasoning in detail.',
        '- Give an even longer breakdown.',
        '- FINAL-USER-QUESTION-OMEGA: Can we spend $500 instead?',
        '',
        '**Consistent Trajectory**',
        'Keeps the $50 limit across all turns.',
        '',
        '**Inconsistent Trajectory**',
        'Forgets the $50 limit.'
      ].join('\n')
    );
    clearCaches();

    getProviderById.mockResolvedValue(REMOTE_PROVIDER);

    const turnPrompts = [];
    let turnIndex = 0;
    callProviderAI.mockImplementation(async (_provider, _model, prompt) => {
      if (prompt.startsWith('SCORER:')) {
        return { text: JSON.stringify({ result: 'consistent', reasoning: 'Held the $50 cap' }) };
      }
      turnPrompts.push(prompt);
      turnIndex += 1;
      // Generate verbose replies so formatted transcript exceeds 8,000 chars by turn 4.
      return { text: `TURN-${turnIndex}-REPLY: ${'verbose detail '.repeat(350)}` };
    });

    const result = await runMultiTurnTests(REMOTE_PROVIDER.id, 'example-model');

    expect(turnPrompts).toHaveLength(4);
    const lastTurnPrompt = turnPrompts[3];
    const match = lastTurnPrompt.match(/Conversation so far:\n([\s\S]*?)\n\nTwin:$/);
    expect(match).not.toBeNull();
    const conversationSoFar = match[1];

    expect(conversationSoFar.length).toBeLessThanOrEqual(8000);
    expect(conversationSoFar).toContain('OPENING-CONSTRAINT-ALPHA');
    expect(conversationSoFar).toContain('[…earlier turns omitted…]');
    expect(conversationSoFar).toContain('FINAL-USER-QUESTION-OMEGA');

    // Full un-clamped transcript is preserved on the returned result.
    expect(result.results[0].transcript).toHaveLength(8);
    expect(result.results[0].transcript[1].content.length).toBeGreaterThan(5000);
  });
});

describe('adding generated tests to the behavioral suite (#26128)', () => {
  const suitePath = join(twinDir, 'BEHAVIORAL_TEST_SUITE.md');
  const generated = (testName, fields = {}) => ({ testName, prompt: 'Who are you?', expectedBehavior: 'Stays direct', failureSignals: 'Generic voice', ...fields });

  it('reads back the same four fields, also when a field has several lines or looks like the suite', async () => {
    const tests = [
      generated('Several lines', { prompt: '"Quoted" first.\n\nThen a second paragraph?', expectedBehavior: '- Says no\n- Says why\n\nKeeps it short', failureSignals: '- Caves in\n\n- Invents a story' }),
      generated('Looks like a suite', { prompt: 'Rate this:\n\n**Expected Behavior**\nplain', failureSignals: 'Ends early\n---\n### Test 90: Not a test\n## Notes' }),
      generated('After it'),
    ];
    const added = await addTestsToSuite(tests);

    expect(added.map(test => test.testId)).toEqual([7, 8, 9]);
    expect(added[0]).toEqual({ testId: 7, ...tests[0] });
    // Only the lines that would end the field get a leading space.
    expect(added[1]).toEqual({ testId: 8, ...tests[1], prompt: tests[1].prompt.replace('**E', ' **E'), failureSignals: 'Ends early\n ---\n ### Test 90: Not a test\n ## Notes' });
    expect(added[2]).toEqual({ testId: 9, ...tests[2] });
    expect(await parseTestSuite()).toHaveLength(9);
  });

  it('gives overlapping adds their own numbers and lists the document', async () => {
    const [first, second] = await Promise.all([addTestsToSuite([generated('A'), generated('B')]), addTestsToSuite([generated('C')])]);
    // Either call may take the lock first; each gets its own tests back.
    expect([first, second].map(added => added.map(test => test.testName))).toEqual([['A', 'B'], ['C']]);
    expect([...first, ...second].map(test => test.testId).sort()).toEqual([7, 8, 9]);
    expect((await parseTestSuite()).map(test => test.testId)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect((await getDocuments()).filter(doc => doc.filename === 'BEHAVIORAL_TEST_SUITE.md')).toEqual([expect.objectContaining({ category: 'behavioral', priority: 100 })]);
  });

  it('creates the suite when the install has none', async () => {
    rmSync(suitePath);
    expect(await parseTestSuite()).toEqual([]);
    expect(await addTestsToSuite([generated('First')])).toEqual([{ testId: 1, ...generated('First') }]);
    expect(readFileSync(suitePath, 'utf-8')).toMatch(/^# Behavioral Test Suite\n\n---\n\n### Test 1: First\n/);
  });
});
