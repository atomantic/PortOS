import { describe, expect, it } from 'vitest';
import {
  AGREEMENT_BIN_COUNT, AGREEMENT_BIN_EDGES, agreementBinIndex, decisionObservation, emptyAgreementBins, readAgreementBins, suggestMinMargin,
} from './decisionAgreement.js';

/** Deterministic PRNG (mulberry32), so a failing case can be replayed from its seed. */
function rng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const randomBins = (random) => AGREEMENT_BIN_EDGES.map(() => {
  // Many bins stay empty, and most agree, so both the null and the qualifying paths are exercised.
  const compared = random() < 0.4 ? 0 : Math.floor(random() * 40);
  const agreed = compared - Math.floor(random() * random() * random() * (compared + 1));
  return { compared, agreed };
});
const binsFrom = (counts) => AGREEMENT_BIN_EDGES.map((_, bin) => ({ compared: counts[bin]?.[0] ?? 0, agreed: counts[bin]?.[1] ?? 0 }));
const cumulative = (bins, from) => bins.slice(from).reduce((sum, bin) => ({ compared: sum.compared + bin.compared, agreed: sum.agreed + bin.agreed }), { compared: 0, agreed: 0 });
const qualifies = ({ compared, agreed }) => compared >= 50 && agreed * 20 >= compared * 19;
const FLOORS = [0, 0.15, 0.25, 0.3, 0.5, 0.6, 1];
const CASES = 2000;

describe('agreementBinIndex', () => {
  it('bins a margin by the same comparison a floor uses, with 1 in the top bin', () => {
    expect(AGREEMENT_BIN_EDGES).toEqual([0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9]);
    expect([0, 0.0999, 0.1, 0.29999999999999993, 0.3, 0.30000000000000004, 0.7, 0.95, 1].map(agreementBinIndex)).toEqual([0, 0, 1, 2, 3, 3, 7, 9, 9]);
    // A margin under a floor never lands in that floor's bin or above it.
    for (const floor of AGREEMENT_BIN_EDGES.slice(1)) expect(agreementBinIndex(floor - Number.EPSILON)).toBeLessThan(agreementBinIndex(floor));
  });

  it('bins nothing that is not a margin', () => {
    for (const value of [-0.01, 1.01, Number.NaN, Number.POSITIVE_INFINITY, null, undefined, '0.5', {}]) expect(agreementBinIndex(value)).toBeNull();
  });
});

describe('readAgreementBins', () => {
  it('reads ten non-negative integer pairs, and anything else as empty bins', () => {
    expect(readAgreementBins(undefined)).toEqual(emptyAgreementBins());
    expect(readAgreementBins(binsFrom({}).slice(1))).toEqual(emptyAgreementBins());
    expect(readAgreementBins('broken')).toEqual(emptyAgreementBins());
    const raw = binsFrom({ 2: [4, 3] });
    raw[5] = { compared: 1.5, agreed: -1, extra: 'text' };
    raw[7] = { compared: 2, agreed: 9 };
    expect(readAgreementBins(raw)).toEqual(binsFrom({ 2: [4, 3], 7: [2, 2] }));
  });
});

describe('suggestMinMargin', () => {
  it('is null with empty bins or too few comparisons', () => {
    expect(suggestMinMargin(emptyAgreementBins())).toBeNull();
    expect(suggestMinMargin(binsFrom({ 9: [49, 49] }))).toBeNull();
    expect(suggestMinMargin([])).toBeNull();
  });

  it('holds the thresholds exactly: 50 comparisons and 95% agreement', () => {
    expect(suggestMinMargin(binsFrom({ 5: [50, 48] }))).toBe(0.5);
    expect(suggestMinMargin(binsFrom({ 5: [50, 47] }))).toBeNull();
    expect(suggestMinMargin(binsFrom({ 5: [100, 95] }))).toBe(0.5);
    expect(suggestMinMargin(binsFrom({ 5: [100, 94] }))).toBeNull();
    // Cumulative from an edge: 0.5 holds 19 + 38 of 60; 0.6 alone has too few comparisons.
    expect(suggestMinMargin(binsFrom({ 5: [20, 19], 6: [40, 38] }))).toBe(0.5);
    expect(suggestMinMargin(binsFrom({ 5: [20, 18], 6: [40, 38] }))).toBeNull();
    expect(suggestMinMargin(binsFrom({ 5: [20, 14], 6: [60, 58] }))).toBe(0.6);
  });

  it('suggests only the edge of a bin with comparisons of its own', () => {
    expect(suggestMinMargin(binsFrom({ 7: [60, 60] }))).toBe(0.7);
    expect(suggestMinMargin(binsFrom({ 2: [3, 3], 7: [60, 60] }))).toBe(0.2);
  });

  it('never suggests less than the shipped floor', () => {
    expect(suggestMinMargin(binsFrom({ 1: [60, 60] }), 0.25)).toBe(0.25);
    expect(suggestMinMargin(binsFrom({ 3: [60, 60] }), 0.25)).toBe(0.3);
    expect(suggestMinMargin(binsFrom({ 1: [60, 10] }), 0.25)).toBeNull();
  });

  it('is the lowest qualifying edge, raised to the floor, for any counts (property)', () => {
    const random = rng(21703);
    for (let run = 0; run < CASES; run += 1) {
      const bins = randomBins(random);
      const floor = FLOORS[run % FLOORS.length];
      const suggested = suggestMinMargin(bins, floor);
      const edges = AGREEMENT_BIN_EDGES.map((edge, index) => ({ edge, index }))
        .filter(({ index }) => bins[index].compared > 0 && qualifies(cumulative(bins, index)));
      const context = JSON.stringify({ run, floor, bins });
      if (!edges.length) {
        expect(suggested, context).toBeNull();
        continue;
      }
      expect(suggested, context).toBe(Math.max(edges[0].edge, floor));
      expect(suggested, context).toBeGreaterThanOrEqual(floor);
    }
  });

  it('never rises when agreeing comparisons are added at or above the suggestion (property)', () => {
    const random = rng(4242);
    for (let run = 0; run < CASES; run += 1) {
      const bins = randomBins(random);
      const floor = FLOORS[run % FLOORS.length];
      const before = suggestMinMargin(bins, floor);
      if (before === null) continue;
      const from = AGREEMENT_BIN_EDGES.indexOf(before) === -1 ? agreementBinIndex(before) : AGREEMENT_BIN_EDGES.indexOf(before);
      const target = from + Math.floor(random() * (AGREEMENT_BIN_COUNT - from));
      const more = 1 + Math.floor(random() * 20);
      const added = bins.map((bin, index) => (index === target ? { compared: bin.compared + more, agreed: bin.agreed + more } : bin));
      const after = suggestMinMargin(added, floor);
      expect(after, JSON.stringify({ run, floor, bins, target, more })).not.toBeNull();
      expect(after, JSON.stringify({ run, floor, bins, target, more })).toBeLessThanOrEqual(before);
    }
  });
});

describe('decisionObservation', () => {
  it('compares a verdict, or a measured leader, with the chat answer and names the margin bin', () => {
    expect(decisionObservation('d', { ok: true, kind: 'decided', value: 'a', margin: 0.42, engine: 'jev' }, 'a'))
      .toEqual({ decisionId: 'd', kind: 'decided', engine: 'jev', agreed: true, bin: 4 });
    expect(decisionObservation('d', { ok: true, kind: 'abstained', abstained: true, margin: 0.08, engine: 'laya-mlx', leading: 'b' }, 'a'))
      .toEqual({ decisionId: 'd', kind: 'abstained', engine: 'laya-mlx', agreed: false, bin: 0 });
  });

  it('compares nothing without both answers, and never carries a margin, value or leader', () => {
    expect(decisionObservation('d', { ok: true, kind: 'decided', value: 'a', margin: 0.4, engine: 'jev' })).toEqual({ decisionId: 'd', kind: 'decided', engine: 'jev' });
    expect(decisionObservation('d', { ok: true, kind: 'abstained', abstained: true, margin: 0.1, engine: 'jev' }, 'a')).toEqual({ decisionId: 'd', kind: 'abstained', engine: 'jev' });
    expect(decisionObservation('d', { ok: false, kind: 'unavailable', code: 'jev-timeout' }, 'a')).toEqual({ decisionId: 'd', kind: 'unavailable' });
  });
});
