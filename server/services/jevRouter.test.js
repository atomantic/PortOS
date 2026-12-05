/**
 * The classifier rung's own contract: how a registry decision maps onto the
 * scoring seam, where the per-option floors apply, and what the counters file
 * holds per engine. The ladder around it is covered in untrustedContent.jev.test.js.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, readFile, rm, writeFile } from 'fs/promises';
import { dirname, join } from 'path';
import { mockPathsDataRoot } from '../lib/mockPathsDataRoot.js';

const mocks = vi.hoisted(() => ({ score: vi.fn(), head: vi.fn(), availability: vi.fn(), feature: vi.fn() }));
vi.mock('./decisionEngines.js', () => ({ scoreClosedSet: mocks.score, getDecisionClassifierAvailability: mocks.availability }));
vi.mock('./instanceFeatures.js', () => ({ isInstanceFeatureEnabled: mocks.feature }));
vi.mock('./jevHeads.js', () => ({ getAdoptedJevHeadSlug: mocks.head }));
const { makeProxy, tempRoot, cleanup } = mockPathsDataRoot({ prefix: 'portos-jev-router-' });
vi.mock('../lib/fileUtils.js', async () => makeProxy(await vi.importActual('../lib/fileUtils.js')));

import { JEV_DECISIONS, jevHypotheses } from '../lib/jevDecisions.js';
// Dynamic: a static import is hoisted above `makeProxy`'s initializer.
const {
  isJevFeatureEnabled, readJevDecisionStats, recordJevObservations, resetJevShadowCache, resolveJevMode, runJevDecision, runJevTemplateDecision,
} = await import('./jevRouter.js');

const shadowFile = join(tempRoot, 'local-llm', 'jev-shadow.json');
const readShadow = async () => JSON.parse(await readFile(shadowFile, 'utf8'));
const writeShadow = async (value) => {
  await mkdir(dirname(shadowFile), { recursive: true });
  await writeFile(shadowFile, JSON.stringify(value));
  resetJevShadowCache();
};
const optionIndex = (decisionId, value) => JEV_DECISIONS[decisionId].options.findIndex((option) => option.value === value);
const decided = (decisionId, value, margin, engine = 'jev') => ({ ok: true, kind: 'decided', index: optionIndex(decisionId, value), margin, confidence: 0.9, engine });

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.head.mockResolvedValue(null);
  mocks.feature.mockResolvedValue(true);
  mocks.availability.mockResolvedValue({ active: true });
  await rm(shadowFile, { force: true });
  resetJevShadowCache();
});
afterAll(() => cleanup());

describe('resolveJevMode', () => {
  const modes = async () => Object.fromEntries(await Promise.all(
    [undefined, 'off', 'prefer', 'only', 'disabled'].map(async (jevMode) => [String(jevMode), await resolveJevMode({ jevMode })]),
  ));

  it('opens each source mode when the feature is on and an engine is ready', async () => {
    expect(await modes()).toEqual({ undefined: 'shadow', off: 'shadow', prefer: 'prefer', only: 'only', disabled: 'disabled' });
    expect(mocks.feature).toHaveBeenCalledWith('decision-classifiers');
  });

  it('is disabled with the feature on and no ready engine, except for a source that forbids provider calls', async () => {
    mocks.availability.mockResolvedValue({ active: false });
    // `only` keeps skipping: an engine that went away must not hand a zero-quota source to the chat model.
    expect(await modes()).toEqual({ undefined: 'disabled', off: 'disabled', prefer: 'disabled', only: 'only', disabled: 'disabled' });
  });

  it('is disabled for every mode when the feature is off, and reads no engine status to say so', async () => {
    mocks.feature.mockResolvedValue(false);
    expect(await modes()).toEqual({ undefined: 'disabled', off: 'disabled', prefer: 'disabled', only: 'disabled', disabled: 'disabled' });
    mocks.feature.mockRejectedValue(new Error('settings unreadable'));
    expect(await isJevFeatureEnabled()).toBe(false);
    expect(await resolveJevMode({ jevMode: 'prefer' })).toBe('disabled');
    expect(mocks.availability).not.toHaveBeenCalled();
  });

  it('asks nothing of the feature or the engines for a source set to disabled', async () => {
    expect(await resolveJevMode({ jevMode: 'disabled' })).toBe('disabled');
    expect(mocks.feature).not.toHaveBeenCalled();
    expect(mocks.availability).not.toHaveBeenCalled();
  });
});

describe('runJevDecision', () => {
  it('maps the registry descriptor onto the scoring seam with both wordings, the profile and the adopted head', async () => {
    mocks.head.mockResolvedValue('scope-adherence');
    mocks.score.mockResolvedValue(decided('scope-adherence', 'aligned', 0.7));
    expect(await runJevDecision({ decisionId: 'scope-adherence', premise: 'Synthetic premise.', policyMinMargin: 0.4 }))
      .toEqual({ ok: true, kind: 'decided', value: 'aligned', margin: 0.7, confidence: 0.9, engine: 'jev' });
    const decision = JEV_DECISIONS['scope-adherence'];
    expect(mocks.score).toHaveBeenCalledExactlyOnceWith({
      decisionKey: 'scope-adherence',
      profile: 'accurate',
      premise: 'Synthetic premise.',
      jev: { hypotheses: jevHypotheses('scope-adherence'), head: 'scope-adherence' },
      laya: { question: decision.question, choices: decision.options.map((option) => option.choice) },
      // The operator setting can only raise the decision floor.
      minMargin: 0.4,
      // A caller that does not say otherwise acts on the verdict.
      measureOnly: false,
    });
  });

  it('reports which engine answered, for a decision and for an abstention', async () => {
    mocks.score.mockResolvedValue(decided('message-priority', 'low', 0.8, 'laya-mlx'));
    expect(await runJevDecision({ decisionId: 'message-priority', premise: 'p' })).toMatchObject({ kind: 'decided', value: 'low', engine: 'laya-mlx' });
    mocks.score.mockResolvedValue({ ok: true, kind: 'abstained', margin: 0.3, engine: 'laya-mlx' });
    expect(await runJevDecision({ decisionId: 'message-priority', premise: 'p' }))
      .toEqual({ ok: true, kind: 'abstained', abstained: true, margin: 0.3, engine: 'laya-mlx' });
  });

  it.each(['jev', 'laya-mlx'])('holds a destructive option to its own floor when %s answers', async (engine) => {
    // 0.55 clears the decision floor and Laya's one half, but not `delete`'s 0.6.
    mocks.score.mockResolvedValue(decided('message-triage', 'delete', 0.55, engine));
    expect(await runJevDecision({ decisionId: 'message-triage', premise: 'p' }))
      .toEqual({ ok: true, kind: 'abstained', abstained: true, margin: 0.55, engine });
    mocks.score.mockResolvedValue(decided('message-triage', 'archive', 0.55, engine));
    expect(await runJevDecision({ decisionId: 'message-triage', premise: 'p' })).toMatchObject({ kind: 'decided', value: 'archive', engine });
    mocks.score.mockResolvedValue(decided('forge-maintenance-disposition', 'inspect-trusted-change', 0.59, engine));
    expect(await runJevDecision({ decisionId: 'forge-maintenance-disposition', premise: 'p' })).toMatchObject({ kind: 'abstained', engine });
    // `allowed` needs a margin of 1.0, which no softmax over three options reaches short of certainty.
    mocks.score.mockResolvedValue(decided('stacker-news-classification', 'allowed', 0.99, engine));
    expect(await runJevDecision({ decisionId: 'stacker-news-classification', premise: 'p' })).toMatchObject({ kind: 'abstained', engine });
  });

  it('tells the seam whether the verdict acts or is only measured, for fixed and template decisions', async () => {
    mocks.score.mockResolvedValue({ ok: true, kind: 'abstained', margin: 0.1, engine: 'jev' });
    const options = [{ id: 'yes', text: 'Send the schedule' }, { id: 'no', text: 'Cancel the meeting' }];
    await runJevDecision({ decisionId: 'message-triage', premise: 'p' });
    await runJevDecision({ decisionId: 'message-triage', premise: 'p', measureOnly: true });
    await runJevTemplateDecision({ templateId: 'reply-option-choice', options, premise: 'p' });
    await runJevTemplateDecision({ templateId: 'reply-option-choice', options, premise: 'p', measureOnly: true });
    expect(mocks.score.mock.calls.map(([request]) => [request.decisionKey, request.profile, request.measureOnly])).toEqual([
      ['message-triage', 'accurate', false], ['message-triage', 'accurate', true],
      ['reply-option-choice', 'accurate', false], ['reply-option-choice', 'accurate', true],
    ]);
  });

  it('carries the seam\'s measurable mark on an unavailable result, and adds none of its own', async () => {
    mocks.score.mockResolvedValue({ ok: false, kind: 'unavailable', code: 'jev-not-installed', measurable: true });
    expect(await runJevDecision({ decisionId: 'message-triage', premise: 'p' }))
      .toEqual({ ok: false, kind: 'unavailable', code: 'jev-not-installed', measurable: true });
    mocks.score.mockResolvedValue({ ok: false, kind: 'unavailable', code: 'jev-timeout' });
    expect(await runJevDecision({ decisionId: 'message-triage', premise: 'p' })).toEqual({ ok: false, kind: 'unavailable', code: 'jev-timeout' });
  });

  it('passes an unavailable result through as a code with no engine, and refuses bad input before scoring', async () => {
    mocks.score.mockResolvedValue({ ok: false, kind: 'unavailable', code: 'laya-not-ready' });
    expect(await runJevDecision({ decisionId: 'scope-adherence', premise: 'p' })).toEqual({ ok: false, kind: 'unavailable', code: 'laya-not-ready' });
    mocks.score.mockClear();
    expect(await runJevDecision({ decisionId: 'no-such-decision', premise: 'p' })).toEqual({ ok: false, kind: 'unavailable', code: 'jev-request-invalid' });
    expect(await runJevDecision({ decisionId: 'scope-adherence', premise: '  ' })).toEqual({ ok: false, kind: 'unavailable', code: 'jev-request-invalid' });
    expect(mocks.score).not.toHaveBeenCalled();
    mocks.score.mockResolvedValue({ ok: true, kind: 'decided', index: 9, margin: 0.9, confidence: 0.9, engine: 'jev' });
    expect(await runJevDecision({ decisionId: 'scope-adherence', premise: 'p' })).toEqual({ ok: false, kind: 'unavailable', code: 'jev-response-invalid' });
  });
});

describe('per-engine agreement counters', () => {
  it('keeps one counter set per decision and engine, and counts a row with no engine under Jev', async () => {
    await recordJevObservations([
      { decisionId: 'message-triage', kind: 'decided', engine: 'jev', agreed: true },
      { decisionId: 'message-triage', kind: 'decided', engine: 'laya-mlx', agreed: false },
      { decisionId: 'message-triage', kind: 'abstained', engine: 'laya-mlx' },
      { decisionId: 'message-triage', kind: 'unavailable' },
      { decisionId: 'message-triage', kind: 'decided', engine: 'not-an-engine' },
      { decisionId: 'no-such-decision', kind: 'decided', engine: 'jev' },
    ]);
    const stored = await readShadow();
    expect(stored).toMatchObject({ schemaVersion: 2, updatedAt: expect.any(String) });
    expect(stored.decisions).toEqual({
      'message-triage': {
        jev: { observed: 3, decided: 2, abstained: 0, unavailable: 1, compared: 1, agreed: 1 },
        'laya-mlx': { observed: 2, decided: 1, abstained: 1, unavailable: 0, compared: 1, agreed: 0 },
      },
    });
  });

  it('reports per-decision totals for the current client and the same figures per engine', async () => {
    await recordJevObservations([
      { decisionId: 'message-triage', kind: 'decided', engine: 'jev', agreed: true },
      { decisionId: 'message-triage', kind: 'decided', engine: 'laya-mlx', agreed: false },
      { decisionId: 'message-triage', kind: 'abstained', engine: 'laya-mlx' },
      { decisionId: 'scope-adherence', kind: 'abstained', engine: 'jev' },
    ]);
    const stats = await readJevDecisionStats();
    expect(stats.registry).toBe(JEV_DECISIONS);
    expect(stats.decisions).toEqual([
      {
        decisionId: 'message-triage', label: 'Message triage action', profile: 'accurate',
        observed: 3, decided: 2, abstained: 1, unavailable: 0, compared: 2, agreed: 1,
        agreementRate: 0.5, abstentionRate: 1 / 3,
        engines: {
          jev: { observed: 1, decided: 1, abstained: 0, unavailable: 0, compared: 1, agreed: 1, agreementRate: 1, abstentionRate: 0 },
          'laya-mlx': { observed: 2, decided: 1, abstained: 1, unavailable: 0, compared: 1, agreed: 0, agreementRate: 0, abstentionRate: 0.5 },
        },
      },
      {
        decisionId: 'scope-adherence', label: 'Product scope adherence', profile: 'accurate',
        observed: 1, decided: 0, abstained: 1, unavailable: 0, compared: 0, agreed: 0,
        // No comparison yet is no evidence, not 0% agreement.
        agreementRate: null, abstentionRate: 1,
        engines: { jev: { observed: 1, decided: 0, abstained: 1, unavailable: 0, compared: 0, agreed: 0, agreementRate: null, abstentionRate: 1 } },
      },
    ]);
  });

  it('reads a schema 1 file as Jev\'s counters and rewrites it as schema 2 on the next record', async () => {
    const v1 = { observed: 12, decided: 7, abstained: 4, unavailable: 1, compared: 6, agreed: 5 };
    await writeShadow({ schemaVersion: 1, updatedAt: '2026-01-01T00:00:00.000Z', decisions: { 'issue-comment-reply': v1 } });
    const before = await readJevDecisionStats();
    expect(before.updatedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(before.decisions).toEqual([expect.objectContaining({
      decisionId: 'issue-comment-reply', ...v1, agreementRate: 5 / 6, abstentionRate: 4 / 12,
      engines: { jev: expect.objectContaining(v1) },
    })]);
    // Reading alone leaves the file as it was.
    expect((await readShadow()).schemaVersion).toBe(1);

    await recordJevObservations({ decisionId: 'issue-comment-reply', kind: 'decided', engine: 'laya-mlx' });
    const after = await readShadow();
    expect(after.schemaVersion).toBe(2);
    expect(after.decisions['issue-comment-reply']).toEqual({
      jev: v1,
      'laya-mlx': { observed: 1, decided: 1, abstained: 0, unavailable: 0, compared: 0, agreed: 0 },
    });
  });

  it('restarts the counters from an unreadable or newer file instead of trusting its shape', async () => {
    for (const stored of [{ schemaVersion: 3, decisions: { 'scope-adherence': { jev: { observed: 99 } } } }, { schemaVersion: 2, decisions: 'broken' }, { schemaVersion: 2, decisions: { 'scope-adherence': { jev: { observed: 'many', decided: -3 }, gpt: { observed: 5 } } } }]) {
      await writeShadow(stored);
      await recordJevObservations({ decisionId: 'scope-adherence', kind: 'abstained' });
      expect((await readShadow()).decisions['scope-adherence'], JSON.stringify(stored))
        .toEqual({ jev: { observed: 1, decided: 0, abstained: 1, unavailable: 0, compared: 0, agreed: 0 } });
    }
  });
});
