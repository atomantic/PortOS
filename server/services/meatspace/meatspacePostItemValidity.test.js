/**
 * POST drill word scoring with the decision classifier, through `scoreLlmDrill`
 * over the real own-text rung, router, registry and engine order.
 *
 * Only the edges are doubled: the chat provider, both engines (status and
 * scoring), the feature flag, the settings read and the data root the
 * counters are written under.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { mockPathsDataRoot } from '../../lib/mockPathsDataRoot.js';

const mocks = vi.hoisted(() => ({
  read: vi.fn(), decide: vi.fn(), laya: vi.fn(), feature: vi.fn(), jevStatus: vi.fn(), layaStatus: vi.fn(),
  provider: vi.fn(), run: vi.fn(),
}));
vi.mock('../settings.js', () => ({ readSettingsStrict: mocks.read }));
vi.mock('../jev.js', () => ({ decide: mocks.decide, getJevStatus: mocks.jevStatus }));
vi.mock('../layaMlx.js', () => ({ scoreLayaQuestions: mocks.laya, getLayaStatus: mocks.layaStatus }));
vi.mock('../instanceFeatures.js', () => ({ isInstanceFeatureEnabled: mocks.feature }));
vi.mock('../provider/providers.js', () => ({ getActiveProvider: mocks.provider, getProviderById: mocks.provider }));
vi.mock('../promptRunner.js', () => ({ runPromptThroughProvider: mocks.run }));
const { makeProxy, tempRoot, cleanup } = mockPathsDataRoot({ prefix: 'portos-post-item-validity-' });
vi.mock('../../lib/fileUtils.js', async () => makeProxy(await vi.importActual('../../lib/fileUtils.js')));

import { JEV_DECISIONS } from '../../lib/jevDecisions.js';
// Dynamic: a static import is hoisted above `makeProxy`'s initializer.
const { scoreLlmDrill } = await import('./meatspacePostLlm.js');
const { POST_ITEM_PREFER_LIMIT, POST_ITEM_SHADOW_SAMPLE, isCategoryLabelAnswer } = await import('./meatspacePostItemValidity.js');
const { resetJevShadowCache } = await import('../jevRouter.js');
const { resetDecisionEngineStates } = await import('../decisionEngines.js');

const DECISION = 'post-item-validity';
const [VALID, INVALID] = JEV_DECISIONS[DECISION].options.map((option) => option.hypothesis);
const shadowFile = join(tempRoot, 'local-llm', 'jev-shadow.json');
const counters = async () => JSON.parse(await readFile(shadowFile, 'utf8')).decisions[DECISION];

const withMode = (mode) => mocks.read.mockResolvedValue({ corrupt: false, settings: mode ? { decisionClassifiers: { modes: { [DECISION]: mode } } } : {} });
const enginesReady = ({ jev, laya }) => {
  mocks.jevStatus.mockResolvedValue({ ready: jev, setupState: jev ? 'ready' : 'not-installed' });
  mocks.layaStatus.mockResolvedValue({ supported: true, ready: laya, installing: false, installError: null });
  resetDecisionEngineStates();
};

/** Jev's verdict per synthetic answer: valid, invalid, or an abstention for anything else. */
const JEV_READS = { otter: VALID, heron: VALID, carrot: INVALID, flimbot: INVALID };
const jevReads = () => mocks.decide.mockImplementation(async ({ premise }) => {
  const answer = premise.match(/the player answered "(.*)"\.$/)[1];
  const choice = JEV_READS[answer];
  return choice
    ? { ok: true, abstained: false, confidence: 0.9, margin: 0.7, choice }
    : { ok: true, abstained: true, confidence: 0.5, margin: 0.05, choice: VALID };
});

/** The chat model answers for exactly the candidates in its prompt, valid when the answer is in `valid`. */
const chatAnswers = (valid) => mocks.run.mockImplementation(async ({ prompt }) => {
  const asked = JSON.parse(prompt.split('Candidates:\n')[1].split('\n\nReturn ONLY')[0]);
  return {
    text: JSON.stringify({ verdicts: asked.map(({ responseIndex, itemIndex, item }) => ({ responseIndex, itemIndex, valid: valid.includes(item) })) }),
    model: 'chat-model',
  };
});
const askedOfChat = () => mocks.run.mock.calls.map(([{ prompt }]) => JSON.parse(prompt.split('Candidates:\n')[1].split('\n\nReturn ONLY')[0]).map((candidate) => candidate.item));

const animals = (items) => scoreLlmDrill(
  'verbal-fluency',
  { categories: [{ category: 'Animals', minExpected: 4, examples: ['dog'] }] },
  [{ items, responseMs: 10000 }],
  60000,
);

let logged;
beforeEach(async () => {
  vi.clearAllMocks();
  await rm(join(tempRoot, 'local-llm'), { recursive: true, force: true });
  resetJevShadowCache();
  mocks.feature.mockResolvedValue(true);
  mocks.provider.mockResolvedValue({ id: 'chat', enabled: true, type: 'api', defaultModel: 'chat-model' });
  withMode(null);
  enginesReady({ jev: true, laya: false });
  jevReads();
  logged = [];
  for (const method of ['log', 'warn', 'error']) {
    vi.spyOn(console, method).mockImplementation((...args) => { logged.push(args.join(' ')); });
  }
});
afterEach(() => {
  // The answers are the operator's own: no log line names one.
  for (const word of ['otter', 'heron', 'carrot', 'flimbot', 'quokka']) {
    expect(logged.filter((line) => line.includes(word))).toEqual([]);
  }
});
afterAll(cleanup);

describe('POST drill word scoring with the decision classifier', () => {
  it('scores exactly as before with the feature off: one chat call for every item, and no engine asked', async () => {
    mocks.feature.mockResolvedValue(false);
    withMode('prefer');
    chatAnswers(['otter']);
    const result = await animals(['dog', 'otter', 'carrot']);
    expect(askedOfChat()).toEqual([['otter', 'carrot']]);
    expect(result.evaluation.scores[0]).toMatchObject({ validItems: ['dog', 'otter'], invalidItems: ['carrot'] });
    expect(mocks.decide).not.toHaveBeenCalled();
    expect(mocks.jevStatus).not.toHaveBeenCalled();
  });

  it('in shadow keeps the chat verdicts, and measures a bounded sample after the score without the answers', async () => {
    // The chat model and Jev disagree on carrot; the chat model's verdict stands.
    chatAnswers(['otter', 'carrot']);
    const items = ['otter', 'carrot', ...Array.from({ length: 18 }, (_, index) => `quokka${index}`)];
    const result = await animals(items);
    expect(askedOfChat()).toEqual([items]);
    expect(result.evaluation.scores[0].validItems).toEqual(['otter', 'carrot']);
    expect(result.evaluation.provenance.scorer).toMatchObject({ providerId: 'chat', model: 'chat-model' });

    await vi.waitFor(async () => expect((await counters())?.jev?.observed).toBe(POST_ITEM_SHADOW_SAMPLE));
    expect(mocks.decide).toHaveBeenCalledTimes(POST_ITEM_SHADOW_SAMPLE);
    // Compared on the two Jev decided: otter agrees, carrot does not.
    expect((await counters()).jev).toMatchObject({ decided: 2, abstained: POST_ITEM_SHADOW_SAMPLE - 2, compared: 2, agreed: 1 });
    const stored = await readFile(shadowFile, 'utf8');
    for (const word of ['otter', 'carrot', 'quokka', 'Animals']) expect(stored).not.toContain(word);
  });

  it('in prefer sends only the undecided items to one chat call and keeps submission order', async () => {
    withMode('prefer');
    chatAnswers(['quokka']);
    const result = await animals(['heron', 'quokka', 'carrot', 'dog', 'otter', 'flimbot']);
    // Jev decided heron, carrot, otter and flimbot; quokka is left to the chat model.
    expect(askedOfChat()).toEqual([['quokka']]);
    expect(mocks.decide).toHaveBeenCalledTimes(5);
    expect(result.evaluation.scores[0]).toMatchObject({
      validItems: ['dog', 'heron', 'quokka', 'otter'],
      invalidItems: ['carrot', 'flimbot'],
    });
    await vi.waitFor(async () => expect((await counters())?.jev).toMatchObject({ observed: 5, decided: 4, abstained: 1, compared: 0 }));
  });

  it('in prefer makes no provider call when every item is decided', async () => {
    withMode('prefer');
    const result = await animals(['otter', 'carrot']);
    expect(mocks.run).not.toHaveBeenCalled();
    expect(mocks.provider).not.toHaveBeenCalled();
    expect(result.evaluation.scores[0]).toMatchObject({ validItems: ['otter'], invalidItems: ['carrot'] });
    expect(result.evaluation.provenance.scorer).toMatchObject({ kind: 'hybrid', providerId: 'local', model: 'jev' });
    // Counted, not compared: the chat model never answered.
    await vi.waitFor(async () => expect((await counters())?.jev).toMatchObject({ observed: 2, decided: 2, compared: 0 }));
  });

  it('in prefer asks the classifier about a bounded number of items and sends the rest to the chat model', async () => {
    withMode('prefer');
    chatAnswers([]);
    const items = Array.from({ length: POST_ITEM_PREFER_LIMIT + 3 }, (_, index) => `quokka${index}`);
    items[POST_ITEM_PREFER_LIMIT + 1] = 'otter';
    await animals(items);
    expect(mocks.decide).toHaveBeenCalledTimes(POST_ITEM_PREFER_LIMIT);
    // Past the limit even an item Jev would decide goes to the chat model.
    expect(askedOfChat()[0]).toEqual(items);
    await vi.waitFor(async () => expect((await counters())?.jev?.observed).toBe(POST_ITEM_PREFER_LIMIT));
  });

  it('in prefer stops asking at the first engine fault and sends every undecided item to the chat model', async () => {
    withMode('prefer');
    chatAnswers(['otter']);
    mocks.decide.mockResolvedValueOnce({ ok: false, code: 'jev-timeout' });
    const result = await animals(['quokka', 'otter', 'carrot']);
    expect(mocks.decide).toHaveBeenCalledTimes(1);
    expect(askedOfChat()).toEqual([['quokka', 'otter', 'carrot']]);
    expect(result.evaluation.scores[0].validItems).toEqual(['otter']);
    await vi.waitFor(async () => expect((await counters())?.jev).toMatchObject({ observed: 1, unavailable: 1 }));
  });

  it('never asks the classifier about an answer that is the category\'s own name, in prefer or in shadow', async () => {
    withMode('prefer');
    chatAnswers([]);
    const result = await animals([' ANIMAL ', 'otter']);
    // Jev is asked about otter only; the label goes to the chat call, which rejects it.
    expect(mocks.decide.mock.calls.map(([request]) => request.premise)).toEqual([
      'Asked for an example of the category "Animals", the player answered "otter".',
    ]);
    expect(askedOfChat()).toEqual([[' ANIMAL ']]);
    expect(result.evaluation.scores[0]).toMatchObject({ validItems: ['otter'], invalidItems: [' ANIMAL '] });
    await vi.waitFor(async () => expect((await counters())?.jev?.observed).toBe(1));

    // In shadow the label is left out of the sample, so it never counts against the engine.
    withMode(null);
    mocks.decide.mockClear();
    mocks.run.mockClear();
    await animals(['Animals', 'carrot']);
    expect(askedOfChat()).toEqual([['Animals', 'carrot']]);
    await vi.waitFor(async () => expect((await counters())?.jev?.observed).toBe(2));
    expect(mocks.decide).toHaveBeenCalledTimes(1);
  });

  it('never takes a verdict from Laya-MLX: with only it ready, prefer scores with the chat model', async () => {
    enginesReady({ jev: false, laya: true });
    // Laya-MLX reads every answer as confidently invalid.
    const { options } = JEV_DECISIONS[DECISION];
    mocks.laya.mockResolvedValue({ ok: true, elapsedMs: 4, answers: { decision: {
      ok: true, classifier: 'laya-mlx', choice: options[1].choice, abstained: false, margin: 0.9, entropyConfidence: 0.4,
      scores: [{ option: options[0].choice, probability: 0.05 }, { option: options[1].choice, probability: 0.95 }],
    } } });
    withMode('prefer');
    chatAnswers(['otter']);
    const result = await animals(['otter', 'carrot']);
    expect(askedOfChat()).toEqual([['otter', 'carrot']]);
    expect(result.evaluation.scores[0].validItems).toEqual(['otter']);
    expect(mocks.decide).not.toHaveBeenCalled();
    // It is measured beside the chat model: one agreement (carrot), one disagreement (otter).
    await vi.waitFor(async () => expect((await counters())?.['laya-mlx']).toMatchObject({ observed: 2, decided: 2, compared: 2, agreed: 1 }));
  });

  it('compares compound items with the root in the premise and keeps the existing chat fallback', async () => {
    withMode('prefer');
    chatAnswers(['fly']);
    const result = await scoreLlmDrill(
      'compound-chain',
      { challenges: [{ rootWord: 'fire', position: 'prefix', minExpected: 2, examples: [] }] },
      [{ items: ['fly', 'fireplace'], responseMs: 10000 }],
      60000,
    );
    expect(mocks.decide.mock.calls.map(([request]) => request.premise)).toEqual([
      'Asked for a compound word or common phrase that starts with "fire", the player answered "fire fly".',
      'Asked for a compound word or common phrase that starts with "fire", the player answered "fireplace".',
    ]);
    expect(askedOfChat()).toEqual([['fly', 'fireplace']]);
    expect(result.evaluation.scores[0].validItems).toEqual(['fly']);
    await vi.waitFor(async () => expect((await counters())?.jev?.observed).toBe(2));
  });
});

describe('isCategoryLabelAnswer', () => {
  // Every casing, padding and plural form of a label matches the label in every other form.
  const spellings = (word) => {
    const forms = [word, word.toUpperCase(), word[0].toUpperCase() + word.slice(1)];
    return forms.flatMap((form) => [form, ` ${form} `, `\t${form}\n`, form.replace(/ /g, '   ')]);
  };
  it.each([
    ['animal', 'animals'], ['box', 'boxes'], ['shoe', 'shoes'], ['car brand', 'car brands'], ['fish', 'fish'],
  ])('matches %s and %s in any casing, spacing and number', (singular, plural) => {
    for (const category of [...spellings(singular), ...spellings(plural)]) {
      for (const item of [...spellings(singular), ...spellings(plural)]) {
        expect(isCategoryLabelAnswer(item, category), `${JSON.stringify(item)} / ${JSON.stringify(category)}`).toBe(true);
      }
    }
  });

  it('leaves a member of the category, a different word and a compound drill alone', () => {
    for (const [item, category] of [
      ['otter', 'Animals'], ['animal crackers', 'Animals'], ['ox', 'Boxes'], ['car', 'Car brands'], ['animals', ''], ['fire', undefined],
    ]) expect(isCategoryLabelAnswer(item, category), `${item} / ${category}`).toBe(false);
  });
});
