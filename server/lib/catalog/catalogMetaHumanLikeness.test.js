import { describe, expect, it } from 'vitest';
import { assessCastLikeness, castLikenessTarget } from './catalogMetaHumanLikeness.js';

const target = castLikenessTarget('high');
const builtFrom = { front: 'front.png', side: 'side.png' };
const iteration = { stop: 'target-met', iterationCount: 5, visualChecksPassed: true, reason: 'Synthetic result' };
const metric = (key, kind, split = 'fit', after = 0.01, before = 0.03) => ({
  sourceMediaKey: key, metric: kind, split, before, after, sampleCount: 12,
});
const metrics = [
  metric('front.png', 'landmark-rmse'), metric('front.png', 'contour-mean-absolute'),
  metric('side.png', 'landmark-rmse', 'holdout'), metric('side.png', 'contour-mean-absolute'),
];
const measured = { status: 'measured', metrics };
describe('Cast likeness goals', () => {
  it('uses stricter tolerances for higher precision and preserves legacy delivery', () => {
    expect(castLikenessTarget('production').landmarkTolerance).toBeLessThan(target.landmarkTolerance);
    expect(target.contourTolerance).toBeLessThan(castLikenessTarget('standard').contourTolerance);
    expect(castLikenessTarget('toString')).toBeNull();
    expect(assessCastLikeness(null, builtFrom, measured, iteration)).toBeNull();
    expect(assessCastLikeness(target, builtFrom, measured)).toMatchObject({ status: 'unverified' });
  });
  it('checks reported region/view targets and holdout non-regression without asserting independent validation', () => {
    expect(assessCastLikeness(target, builtFrom, measured, iteration)).toMatchObject({ status: 'reported-met', target, iteration });
    expect(assessCastLikeness(target, builtFrom, { ...measured, metrics: [...metrics, metric('front.png', 'landmark-mean', 'fit', 0.03)] }, iteration).status).toBe('not-met');
    expect(assessCastLikeness(target, builtFrom, { ...measured, metrics: [...metrics.slice(0, 2), metric('side.png', 'landmark-mean', 'holdout', 0.018, 0.01), metrics[3]] }, iteration).status).toBe('not-met');
  });
  it('does not accept incomplete measurements, missing visual checks or zero iterations', () => {
    expect(assessCastLikeness(target, builtFrom, { ...measured, metrics: metrics.slice(0, 2) }, iteration).status).toBe('unverified');
    expect(assessCastLikeness(target, builtFrom, { ...measured, status: 'limited' }, iteration).status).toBe('unverified');
    expect(assessCastLikeness(target, builtFrom, measured, { ...iteration, visualChecksPassed: false }).status).toBe('unverified');
    expect(assessCastLikeness(target, builtFrom, measured, { ...iteration, iterationCount: 0 }).status).toBe('unverified');
  });
  it('retains honest plateau/unverifiable/resource stops without claiming a target was reached', () => {
    for (const stop of ['plateau', 'unverifiable', 'resource-limit']) {
      expect(assessCastLikeness(target, builtFrom, measured, { ...iteration, stop })).toMatchObject({ status: stop });
    }
  });
});
