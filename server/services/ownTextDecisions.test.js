import { beforeEach, describe, expect, it, vi } from 'vitest';

const router = vi.hoisted(() => ({
  isJevFeatureEnabled: vi.fn(),
  resolveJevMode: vi.fn(),
  recordJevSkip: vi.fn(),
  runJevDecision: vi.fn(),
  recordJevObservations: vi.fn(),
}));
const settings = vi.hoisted(() => ({ readSettingsStrict: vi.fn() }));

vi.mock('./jevRouter.js', () => router);
vi.mock('./settings.js', () => settings);

import { askOwnTextDecision, measureOwnTextDecision, measureOwnTextDecisions, resolveOwnTextMode } from './ownTextDecisions.js';

const DECISION = 'importer-content-type';
const PREMISE = 'Synthetic premise that must never be counted.';
const storedMode = (mode) => settings.readSettingsStrict.mockResolvedValue({
  corrupt: false, settings: { decisionClassifiers: { modes: { [DECISION]: mode } } },
});

beforeEach(() => {
  vi.clearAllMocks();
  router.isJevFeatureEnabled.mockResolvedValue(true);
  // The real rule: a feature that is on turns stored `off` into shadow and keeps `prefer`.
  router.resolveJevMode.mockImplementation(async (policy) => (policy?.jevMode === 'off' ? 'shadow' : policy.jevMode));
  router.recordJevObservations.mockResolvedValue(null);
  settings.readSettingsStrict.mockResolvedValue({ corrupt: false, settings: {} });
});

describe('resolveOwnTextMode', () => {
  it('is disabled with the feature off, without reading settings or asking the router for a mode', async () => {
    router.isJevFeatureEnabled.mockResolvedValue(false);
    expect(await resolveOwnTextMode(DECISION)).toBe('disabled');
    expect(settings.readSettingsStrict).not.toHaveBeenCalled();
    expect(router.resolveJevMode).not.toHaveBeenCalled();
  });

  it('defaults to shadow, and follows the stored mode of a decision that has one', async () => {
    expect(await resolveOwnTextMode(DECISION)).toBe('shadow');
    expect(await resolveOwnTextMode('brain-destination')).toBe('shadow');
    storedMode('prefer');
    expect(await resolveOwnTextMode(DECISION)).toBe('prefer');
    expect(router.resolveJevMode).toHaveBeenLastCalledWith({ jevMode: 'prefer' }, DECISION);
    storedMode('disabled');
    expect(await resolveOwnTextMode(DECISION)).toBe('disabled');
  });

  it('never lets a stored mode reach a decision that has none', async () => {
    settings.readSettingsStrict.mockResolvedValue({
      corrupt: false, settings: { decisionClassifiers: { modes: { 'scope-adherence': 'prefer' } } },
    });
    expect(await resolveOwnTextMode('scope-adherence')).toBe('shadow');
  });

  it('honours the router when it closes the rung, and reads every failure as disabled', async () => {
    storedMode('prefer');
    router.resolveJevMode.mockResolvedValue('disabled');
    expect(await resolveOwnTextMode(DECISION)).toBe('disabled');
    // `only` has no meaning for a decision with a chat fallback.
    router.resolveJevMode.mockResolvedValue('only');
    expect(await resolveOwnTextMode(DECISION)).toBe('disabled');
    settings.readSettingsStrict.mockResolvedValue({ corrupt: true, settings: {} });
    expect(await resolveOwnTextMode(DECISION)).toBe('disabled');
    settings.readSettingsStrict.mockRejectedValue(new Error('disk'));
    expect(await resolveOwnTextMode(DECISION)).toBe('disabled');
    router.isJevFeatureEnabled.mockRejectedValue(new Error('features'));
    expect(await resolveOwnTextMode(DECISION)).toBe('disabled');
  });
});

describe('askOwnTextDecision', () => {
  it('asks an acting run by default and passes a measuring run through', async () => {
    const decided = { ok: true, kind: 'decided', value: 'novel', margin: 0.6, confidence: 0.7, engine: 'jev' };
    router.runJevDecision.mockResolvedValue(decided);
    expect(await askOwnTextDecision({ decisionId: DECISION, premise: PREMISE })).toBe(decided);
    expect(router.runJevDecision).toHaveBeenLastCalledWith({ decisionId: DECISION, premise: PREMISE, measureOnly: false });
    await askOwnTextDecision({ decisionId: DECISION, premise: PREMISE, measureOnly: true });
    expect(router.runJevDecision).toHaveBeenLastCalledWith({ decisionId: DECISION, premise: PREMISE, measureOnly: true });
  });

  it('turns a thrown scorer into no answer instead of rejecting', async () => {
    router.runJevDecision.mockRejectedValue(new Error(PREMISE));
    const result = await askOwnTextDecision({ decisionId: DECISION, premise: PREMISE });
    expect(result).toEqual({ ok: false, kind: 'unavailable', code: 'jev-unavailable' });
  });
});

describe('measureOwnTextDecision', () => {
  const recorded = () => router.recordJevObservations.mock.calls.map(([rows]) => rows);

  it('counts an acting verdict as it is, compared with the chat answer, without a second scoring call', async () => {
    const acting = { ok: true, kind: 'decided', value: 'novel', margin: 0.6, confidence: 0.7, engine: 'jev' };
    // It resolves to what it counted, so a caller can report on the verdict.
    await expect(measureOwnTextDecision({ decisionId: DECISION, premise: PREMISE, acting, chatValue: 'novel' })).resolves.toBe(acting);
    await measureOwnTextDecision({ decisionId: DECISION, premise: PREMISE, acting, chatValue: 'screenplay' });
    // No chat answer (a classifier-first verdict): counted, not compared.
    await measureOwnTextDecision({ decisionId: DECISION, premise: PREMISE, acting });
    expect(router.runJevDecision).not.toHaveBeenCalled();
    expect(recorded()).toEqual([
      [{ decisionId: DECISION, kind: 'decided', engine: 'jev', agreed: true, bin: 6 }],
      [{ decisionId: DECISION, kind: 'decided', engine: 'jev', agreed: false, bin: 6 }],
      [{ decisionId: DECISION, kind: 'decided', engine: 'jev' }],
    ]);
  });

  it('compares the leader of a measured abstention in its margin bin, and never hands that leader back', async () => {
    router.runJevDecision.mockResolvedValue({ ok: true, kind: 'abstained', abstained: true, margin: 0.12, engine: 'jev', leading: 'screenplay' });
    const counted = await measureOwnTextDecision({ decisionId: DECISION, premise: PREMISE, chatValue: 'screenplay' });
    expect(counted).toEqual({ ok: true, kind: 'abstained', abstained: true, margin: 0.12, engine: 'jev' });
    expect(recorded()).toEqual([[{ decisionId: DECISION, kind: 'abstained', engine: 'jev', agreed: true, bin: 1 }]]);
  });

  it('never compares an acting abstention or a fault with the chat answer', async () => {
    await measureOwnTextDecision({
      decisionId: DECISION, premise: PREMISE, chatValue: 'novel',
      acting: { ok: true, kind: 'abstained', abstained: true, margin: 0.1, engine: 'jev' },
    });
    await measureOwnTextDecision({
      decisionId: DECISION, premise: PREMISE, chatValue: 'novel',
      acting: { ok: false, kind: 'unavailable', code: 'jev-timeout' },
    });
    expect(router.runJevDecision).not.toHaveBeenCalled();
    expect(recorded()).toEqual([
      [{ decisionId: DECISION, kind: 'abstained', engine: 'jev' }],
      [{ decisionId: DECISION, kind: 'unavailable' }],
    ]);
  });

  it('scores once as a measurement in shadow, and again when the acting run held an engine back', async () => {
    const measured = { ok: true, kind: 'decided', value: 'screenplay', margin: 0.9, confidence: 0.95, engine: 'laya-mlx' };
    router.runJevDecision.mockResolvedValue(measured);
    await measureOwnTextDecision({ decisionId: DECISION, premise: PREMISE, chatValue: 'screenplay' });
    await measureOwnTextDecision({
      decisionId: DECISION, premise: PREMISE, chatValue: 'novel',
      acting: { ok: false, kind: 'unavailable', code: 'jev-not-installed', measurable: true },
    });
    expect(router.runJevDecision.mock.calls).toEqual([
      [{ decisionId: DECISION, premise: PREMISE, measureOnly: true }],
      [{ decisionId: DECISION, premise: PREMISE, measureOnly: true }],
    ]);
    expect(recorded()).toEqual([
      [{ decisionId: DECISION, kind: 'decided', engine: 'laya-mlx', agreed: true, bin: 9 }],
      [{ decisionId: DECISION, kind: 'decided', engine: 'laya-mlx', agreed: false, bin: 9 }],
    ]);
  });

  it('records ids, an engine, a flag and a bin index only: never the premise, the value or the margin', async () => {
    router.runJevDecision.mockResolvedValue({ ok: true, kind: 'decided', value: 'novel', margin: 0.61, confidence: 0.7, engine: 'jev' });
    await measureOwnTextDecision({ decisionId: DECISION, premise: PREMISE, chatValue: 'novel' });
    const [row] = recorded()[0];
    expect(Object.keys(row).sort()).toEqual(['agreed', 'bin', 'decisionId', 'engine', 'kind']);
    expect(row.bin).toBe(6);
    expect(JSON.stringify(recorded())).not.toContain(PREMISE);
  });

  it('measures a batch in entry order and counts it in one write', async () => {
    const measured = { ok: true, kind: 'decided', value: 'novel', margin: 0.6, confidence: 0.7, engine: 'jev' };
    const acting = { ok: true, kind: 'abstained', abstained: true, margin: 0.1, engine: 'jev' };
    router.runJevDecision.mockResolvedValue(measured);
    const outcomes = await measureOwnTextDecisions({ decisionId: DECISION, entries: [
      { premise: PREMISE, chatValue: 'novel' }, { premise: PREMISE, acting, chatValue: 'novel' }, { premise: PREMISE, chatValue: 'screenplay' },
    ] });
    expect(outcomes).toEqual([measured, acting, measured]);
    expect(router.runJevDecision).toHaveBeenCalledTimes(2);
    expect(recorded()).toEqual([[
      { decisionId: DECISION, kind: 'decided', engine: 'jev', agreed: true, bin: 6 },
      { decisionId: DECISION, kind: 'abstained', engine: 'jev' },
      { decisionId: DECISION, kind: 'decided', engine: 'jev', agreed: false, bin: 6 },
    ]]);
    // An empty batch writes nothing.
    await expect(measureOwnTextDecisions({ decisionId: DECISION, entries: [] })).resolves.toEqual([]);
    expect(router.recordJevObservations).toHaveBeenCalledTimes(1);
  });
});
