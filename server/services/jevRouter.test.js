/**
 * The classifier rung's own contract: how a registry decision maps onto the
 * scoring seam, where the per-option floors apply, and what the counters file
 * holds per engine. The ladder around it is covered in untrustedContent.jev.test.js.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { mockPathsDataRoot } from '../lib/mockPathsDataRoot.js';

const mocks = vi.hoisted(() => ({ score: vi.fn(), head: vi.fn(), embeddingHead: vi.fn(), availability: vi.fn(), feature: vi.fn() }));
vi.mock('./decisionEngines.js', () => ({ scoreClosedSet: mocks.score, getDecisionClassifierAvailability: mocks.availability }));
vi.mock('./instanceFeatures.js', () => ({ isInstanceFeatureEnabled: mocks.feature }));
vi.mock('./jevHeads.js', () => ({ getAdoptedJevHeadSlug: mocks.head }));
vi.mock('./embeddingHeads.js', () => ({ getAdoptedEmbeddingHead: mocks.embeddingHead }));
const { makeProxy, tempRoot, cleanup } = mockPathsDataRoot({ prefix: 'portos-jev-router-' });
vi.mock('../lib/fileUtils.js', async () => makeProxy(await vi.importActual('../lib/fileUtils.js')));

import { JEV_DECISIONS, jevHypotheses } from '../lib/jevDecisions.js';
// Dynamic: a static import is hoisted above `makeProxy`'s initializer.
const {
  isJevFeatureEnabled, readJevDecisionStats, recordJevSkip, recordJevObservations, resetJevShadowCache, resolveJevMode, runJevDecision, runJevTemplateDecision,
} = await import('./jevRouter.js');

const shadowFile = join(tempRoot, 'local-llm', 'jev-shadow.json');
const readShadow = async () => JSON.parse(await readFile(shadowFile, 'utf8'));
const writeShadow = async (value) => {
  await mkdir(dirname(shadowFile), { recursive: true });
  await writeFile(shadowFile, JSON.stringify(value));
  resetJevShadowCache();
};
const optionIndex = (decisionId, value) => JEV_DECISIONS[decisionId].options.findIndex((option) => option.value === value);
/** Stored margin bins. `counts` maps a bin to its `[compared, agreed]` counts. */
const bins = (counts = {}) => Array.from({ length: 10 }, (_, bin) => ({ compared: counts[bin]?.[0] ?? 0, agreed: counts[bin]?.[1] ?? 0 }));
const tally = ({ bins: counts, ...row } = {}) => ({ observed: 0, decided: 0, abstained: 0, unavailable: 0, compared: 0, agreed: 0, ...row, bins: bins(counts) });
const decided = (decisionId, value, margin, engine = 'jev') => ({ ok: true, kind: 'decided', index: optionIndex(decisionId, value), margin, confidence: 0.9, engine });

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.head.mockResolvedValue(null);
  mocks.embeddingHead.mockResolvedValue(null);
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
      // No adopted embedding head: that engine is skipped.
      embedding: { head: null },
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

  it.each(['jev', 'laya-mlx', 'embedding-head'])('holds a destructive option to its own floor when %s answers', async (engine) => {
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

  it('names the leader of an abstention only to a measuring run, for fixed and template decisions', async () => {
    // Under the decision floor: the seam names the leader of a measuring run only.
    mocks.score.mockResolvedValue({ ok: true, kind: 'abstained', margin: 0.1, engine: 'jev', leading: optionIndex('message-triage', 'archive') });
    expect(await runJevDecision({ decisionId: 'message-triage', premise: 'p', measureOnly: true }))
      .toEqual({ ok: true, kind: 'abstained', abstained: true, margin: 0.1, engine: 'jev', leading: 'archive' });
    // Even a seam that named one is not passed through to a run that can act.
    expect(await runJevDecision({ decisionId: 'message-triage', premise: 'p' }))
      .toEqual({ ok: true, kind: 'abstained', abstained: true, margin: 0.1, engine: 'jev' });
    // Over the decision floor and under the option's own: the verdict is the leader of a measuring run only.
    mocks.score.mockResolvedValue(decided('message-triage', 'delete', 0.55));
    expect(await runJevDecision({ decisionId: 'message-triage', premise: 'p', measureOnly: true }))
      .toEqual({ ok: true, kind: 'abstained', abstained: true, margin: 0.55, engine: 'jev', leading: 'delete' });
    expect(await runJevDecision({ decisionId: 'message-triage', premise: 'p' })).not.toHaveProperty('leading');

    const options = [{ id: 'yes', text: 'Send the schedule' }, { id: 'no', text: 'Cancel the meeting' }];
    const template = (extra) => runJevTemplateDecision({ templateId: 'reply-option-choice', options, premise: 'p', ...extra });
    mocks.score.mockResolvedValue({ ok: true, kind: 'abstained', margin: 0.1, engine: 'jev', leading: 2 });
    expect(await template({ measureOnly: true })).toMatchObject({ kind: 'abstained', leading: 'none' });
    expect(await template()).not.toHaveProperty('leading');
    mocks.score.mockResolvedValue({ ok: true, kind: 'decided', index: 1, margin: 0.3, confidence: 0.8, engine: 'jev' });
    expect(await template({ measureOnly: true, policyMinMargin: 0.5 })).toMatchObject({ kind: 'abstained', leading: 'no' });
    expect(await template({ policyMinMargin: 0.5 })).not.toHaveProperty('leading');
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
      { decisionId: 'message-triage', kind: 'decided', engine: 'jev', agreed: true, bin: 7 },
      { decisionId: 'message-triage', kind: 'decided', engine: 'laya-mlx', agreed: false, bin: 9 },
      { decisionId: 'message-triage', kind: 'abstained', engine: 'laya-mlx' },
      { decisionId: 'message-triage', kind: 'decided', engine: 'embedding-head', agreed: true, bin: 8 },
      { decisionId: 'message-triage', kind: 'unavailable' },
      { decisionId: 'message-triage', kind: 'decided', engine: 'not-an-engine' },
      { decisionId: 'no-such-decision', kind: 'decided', engine: 'jev' },
    ]);
    const stored = await readShadow();
    expect(stored).toMatchObject({ schemaVersion: 3, updatedAt: expect.any(String) });
    expect(stored.decisions).toEqual({
      'message-triage': {
        jev: tally({ observed: 3, decided: 2, unavailable: 1, compared: 1, agreed: 1, bins: { 7: [1, 1] } }),
        'laya-mlx': tally({ observed: 2, decided: 1, abstained: 1, compared: 1, agreed: 0, bins: { 9: [1, 0] } }),
        'embedding-head': tally({ observed: 1, decided: 1, compared: 1, agreed: 1, bins: { 8: [1, 1] } }),
      },
    });
    // The read gives the head its own row, its bins and the decision's shipped floor.
    const [row] = (await readJevDecisionStats()).decisions;
    expect(row.engines['embedding-head']).toMatchObject({ observed: 1, agreementRate: 1, minMargin: row.engines.jev.minMargin });
    expect(row.engines['embedding-head'].bins[8]).toEqual({ compared: 1, agreed: 1, agreementRate: 1 });
  });

  it('bins every comparison but counts only a verdict in the agreement totals', async () => {
    await recordJevObservations([
      // A measured abstention whose leader matched the chat answer: below the floor, so not a verdict.
      { decisionId: 'message-triage', kind: 'abstained', engine: 'jev', agreed: true, bin: 1 },
      { decisionId: 'message-triage', kind: 'abstained', engine: 'jev', agreed: false, bin: 1 },
      { decisionId: 'message-triage', kind: 'decided', engine: 'jev', agreed: true, bin: 4 },
      // A comparison with no bin, or a bin out of range, still counts as a verdict and fills no bin.
      { decisionId: 'message-triage', kind: 'decided', engine: 'jev', agreed: true },
      { decisionId: 'message-triage', kind: 'decided', engine: 'jev', agreed: false, bin: 10 },
    ]);
    expect((await readShadow()).decisions['message-triage'].jev)
      .toEqual(tally({ observed: 5, decided: 3, abstained: 2, compared: 3, agreed: 2, bins: { 1: [2, 1], 4: [1, 1] } }));
  });

  it('holds only decision ids, engine ids and non-negative integers, however a row is shaped', async () => {
    await recordJevObservations([
      { decisionId: 'message-triage', kind: 'decided', engine: 'jev', agreed: true, bin: 3, margin: 0.37, premise: 'Synthetic premise text.', value: 'archive' },
      { decisionId: 'message-triage', kind: 'abstained', engine: 'laya-mlx', agreed: false, bin: 0.5, leading: 'delete' },
    ]);
    const stored = await readShadow();
    const leaves = [];
    const walk = (node) => (node && typeof node === 'object' ? Object.values(node).forEach(walk) : leaves.push(node));
    walk(stored.decisions);
    expect(leaves.length).toBeGreaterThan(40);
    expect(leaves.every((leaf) => Number.isInteger(leaf) && leaf >= 0)).toBe(true);
    // `decisions` only: `updatedAt` is a timestamp that can contain any digits.
    const serialized = JSON.stringify(stored.decisions);
    for (const text of ['Synthetic premise', 'archive', 'delete', '0.37']) expect(serialized).not.toContain(text);
  });

  it('keeps concurrent skips and observations separate across cache reloads', async () => {
    const id = 'issue-comment-reply';
    await Promise.all([
      recordJevSkip([id, id], 'integration-off'),
      recordJevObservations({ decisionId: id, kind: 'abstained' }),
      recordJevSkip(id, 'feature-off'),
      recordJevSkip(id, 'unknown reason'),
      recordJevSkip('unknown decision', 'feature-off'),
    ]);
    resetJevShadowCache();
    const { decisions } = await readJevDecisionStats();
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({ observed: 1, abstained: 1, lastAskedAt: expect.any(String),
      notAsked: { 'integration-off': 2, 'feature-off': 1 } });
    await recordJevSkip(id, 'input-over-limit');
    expect((await readJevDecisionStats()).decisions[0].lastAskedAt).toBe(decisions[0].lastAskedAt);
    expect(await readFile(shadowFile, 'utf8')).not.toContain('unknown');
  });

  it('reports per-decision totals for the current client and the same figures per engine, with bins and floors per engine', async () => {
    await recordJevObservations([
      { decisionId: 'message-triage', kind: 'decided', engine: 'jev', agreed: true, bin: 6 },
      { decisionId: 'message-triage', kind: 'decided', engine: 'laya-mlx', agreed: false, bin: 8 },
      { decisionId: 'message-triage', kind: 'abstained', engine: 'laya-mlx' },
      { decisionId: 'scope-adherence', kind: 'abstained', engine: 'jev' },
    ]);
    const stats = await readJevDecisionStats();
    expect(stats.registry).toBe(JEV_DECISIONS);
    const ratedBins = (counts = {}) => bins(counts).map((bin) => ({ ...bin, agreementRate: bin.compared ? bin.agreed / bin.compared : null }));
    expect(stats.decisions).toEqual([
      {
        lastAskedAt: stats.updatedAt, notAsked: {},
        decisionId: 'message-triage', label: 'Message triage action', profile: 'accurate',
        observed: 3, decided: 2, abstained: 1, unavailable: 0, compared: 2, agreed: 1,
        agreementRate: 0.5, abstentionRate: 1 / 3,
        engines: {
          jev: {
            observed: 1, decided: 1, abstained: 0, unavailable: 0, compared: 1, agreed: 1, agreementRate: 1, abstentionRate: 0,
            bins: ratedBins({ 6: [1, 1] }), minMargin: 0.25, suggestedMinMargin: null,
          },
          // Laya-MLX holds every decision to at least one half.
          'laya-mlx': {
            observed: 2, decided: 1, abstained: 1, unavailable: 0, compared: 1, agreed: 0, agreementRate: 0, abstentionRate: 0.5,
            bins: ratedBins({ 8: [1, 0] }), minMargin: 0.5, suggestedMinMargin: null,
          },
        },
      },
      {
        lastAskedAt: stats.updatedAt, notAsked: {},
        decisionId: 'scope-adherence', label: 'Product scope adherence', profile: 'accurate',
        observed: 1, decided: 0, abstained: 1, unavailable: 0, compared: 0, agreed: 0,
        // No comparison yet is no evidence, not 0% agreement.
        agreementRate: null, abstentionRate: 1,
        engines: {
          jev: {
            observed: 1, decided: 0, abstained: 1, unavailable: 0, compared: 0, agreed: 0, agreementRate: null, abstentionRate: 1,
            bins: ratedBins(), minMargin: JEV_DECISIONS['scope-adherence'].minMargin, suggestedMinMargin: null,
          },
        },
      },
    ]);
  });

  it('suggests a floor from enough binned agreement, never below the floor the engine ships with', async () => {
    const rows = (count, bin, agreed) => Array.from({ length: count }, (_, index) => ({
      decisionId: 'message-triage', kind: 'decided', engine: 'jev', agreed: index < agreed, bin,
    }));
    // 49 comparisons at 0.4 and above: not enough evidence yet.
    await recordJevObservations([...rows(40, 4, 40), ...rows(9, 7, 9), ...rows(30, 1, 15)]);
    expect((await readJevDecisionStats()).decisions[0].engines.jev.suggestedMinMargin).toBeNull();
    // The 50th: 0.4 qualifies, 0.1 does not (64 of 79).
    await recordJevObservations(rows(1, 9, 1));
    expect((await readJevDecisionStats()).decisions[0].engines.jev.suggestedMinMargin).toBe(0.4);

    // Agreement that would support 0.1 still suggests no less than the shipped 0.25.
    await writeShadow({ schemaVersion: 3, decisions: {} });
    await recordJevObservations(rows(60, 1, 60));
    expect((await readJevDecisionStats()).decisions[0].engines.jev).toMatchObject({ minMargin: 0.25, suggestedMinMargin: 0.25 });
  });

  it('reads a schema 1 file as Jev\'s counters with empty bins and rewrites it as schema 3 on the next record', async () => {
    const v1 = { observed: 12, decided: 7, abstained: 4, unavailable: 1, compared: 6, agreed: 5 };
    await writeShadow({ schemaVersion: 1, updatedAt: '2026-01-01T00:00:00.000Z', decisions: { 'issue-comment-reply': v1 } });
    const before = await readJevDecisionStats();
    expect(before.updatedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(before.decisions).toEqual([expect.objectContaining({
      decisionId: 'issue-comment-reply', ...v1, agreementRate: 5 / 6, abstentionRate: 4 / 12,
      engines: { jev: expect.objectContaining({ ...v1, bins: expect.any(Array), suggestedMinMargin: null }) },
    })]);
    expect(before.decisions[0].engines.jev.bins.every((bin) => bin.compared === 0)).toBe(true);
    // Reading alone leaves the file as it was.
    expect((await readShadow()).schemaVersion).toBe(1);

    await recordJevObservations({ decisionId: 'issue-comment-reply', kind: 'decided', engine: 'laya-mlx' });
    const after = await readShadow();
    expect(after.schemaVersion).toBe(3);
    expect(after.decisions['issue-comment-reply']).toEqual({ jev: tally(v1), 'laya-mlx': tally({ observed: 1, decided: 1 }) });
  });

  it('reads a schema 2 file with empty bins and keeps its counters when the next record rewrites it', async () => {
    const v2 = { observed: 9, decided: 6, abstained: 3, unavailable: 0, compared: 5, agreed: 4 };
    await writeShadow({ schemaVersion: 2, updatedAt: '2026-01-01T00:00:00.000Z', decisions: { 'issue-comment-reply': { jev: v2, 'laya-mlx': v2 } } });
    const [row] = (await readJevDecisionStats()).decisions;
    expect(row).toMatchObject({ observed: 18, compared: 10 });
    expect(row.engines.jev).toMatchObject({ ...v2, suggestedMinMargin: null });
    expect(row.engines.jev.bins).toHaveLength(10);
    expect(row.engines.jev.bins.every((bin) => bin.compared === 0 && bin.agreementRate === null)).toBe(true);

    await recordJevObservations({ decisionId: 'issue-comment-reply', kind: 'decided', engine: 'jev', agreed: true, bin: 2 });
    const after = await readShadow();
    expect(after.schemaVersion).toBe(3);
    expect(after.decisions['issue-comment-reply']).toEqual({
      jev: tally({ ...v2, observed: 10, decided: 7, compared: 6, agreed: 5, bins: { 2: [1, 1] } }),
      'laya-mlx': tally(v2),
    });
  });

  it('restarts the counters from an unreadable or newer file instead of trusting its shape', async () => {
    for (const stored of [
      { schemaVersion: 4, decisions: { 'scope-adherence': { jev: { observed: 99 } } } },
      { schemaVersion: 3, decisions: 'broken' },
      { schemaVersion: 3, decisions: { 'scope-adherence': { jev: { observed: 'many', decided: -3, bins: 'broken' }, gpt: { observed: 5 } } } },
    ]) {
      await writeShadow(stored);
      await recordJevObservations({ decisionId: 'scope-adherence', kind: 'abstained' });
      expect((await readShadow()).decisions['scope-adherence'], JSON.stringify(stored))
        .toEqual({ jev: tally({ observed: 1, abstained: 1 }) });
    }
    // Malformed bins read as empty, and a bin never reports more agreement than comparisons.
    await writeShadow({ schemaVersion: 3, decisions: { 'scope-adherence': { jev: { observed: 2, bins: [...bins().slice(0, 9), { compared: 2, agreed: 7 }] } } } });
    expect((await readJevDecisionStats()).decisions[0].engines.jev.bins[9]).toEqual({ compared: 2, agreed: 2, agreementRate: 1 });
    await writeShadow({ schemaVersion: 3, decisions: { 'scope-adherence': { jev: { observed: 2, bins: [{ compared: 2, agreed: 1 }] } } } });
    expect((await readJevDecisionStats()).decisions[0].engines.jev.bins.every((bin) => bin.compared === 0)).toBe(true);
  });
});
