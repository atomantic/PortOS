import { describe, expect, it } from 'vitest';
import { assessCastLikeness, castLikenessTarget } from './catalogMetaHumanLikeness.js';

const builtFrom = { front: 'front.png', side: 'side.png' };
const target = castLikenessTarget('high', builtFrom);
const iteration = { stop: 'target-met', iterationCount: 5, visualChecksPassed: true, reason: 'Synthetic result' };
const metric = (key, kind, split = 'fit', after = 0.01, before = 0.03) => ({
  sourceMediaKey: key, metric: kind, split, before, after, sampleCount: 12,
  regionScope: key === 'face.png' ? 'face' : 'body', normalizer: key === 'face.png' ? 'face-width' : 'body-height',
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
    expect(assessCastLikeness(null, measured, iteration)).toBeNull();
    expect(assessCastLikeness(target, measured)).toMatchObject({ status: 'unverified' });
  });
  it('checks reported region/view targets and holdout non-regression without asserting independent validation', () => {
    expect(assessCastLikeness(target, measured, iteration)).toMatchObject({ status: 'reported-met', target, iteration });
    expect(assessCastLikeness(target, { ...measured, metrics: [...metrics, metric('front.png', 'landmark-mean', 'fit', 0.03)] }, iteration).status).toBe('not-met');
    expect(assessCastLikeness(target, { ...measured, metrics: [...metrics.slice(0, 2), metric('side.png', 'landmark-mean', 'holdout', 0.018, 0.01), metrics[3]] }, iteration).status).toBe('not-met');
  });
  it('does not accept incomplete measurements, missing visual checks or zero iterations', () => {
    expect(assessCastLikeness(target, { ...measured, metrics: metrics.slice(0, 2) }, iteration).status).toBe('unverified');
    expect(assessCastLikeness(target, { ...measured, status: 'limited' }, iteration).status).toBe('unverified');
    expect(assessCastLikeness(target, measured, { ...iteration, visualChecksPassed: false }).status).toBe('unverified');
    expect(assessCastLikeness(target, measured, { ...iteration, iterationCount: 0 }).status).toBe('unverified');
  });
  it('requires the first canonical portrait in addition to all body views and reports known breaches first', () => {
    const portraitTarget = castLikenessTarget('high', builtFrom, [{ kind: 'portrait', mediaKey: 'face.png' }, { kind: 'portrait', mediaKey: 'alternate.png' }]);
    expect(portraitTarget.requiredSourceMediaKeys).toEqual(['front.png', 'side.png', 'face.png']);
    expect(assessCastLikeness(portraitTarget, measured, iteration).status).toBe('unverified');
    expect(assessCastLikeness(portraitTarget, { ...measured, metrics: [...metrics, metric('face.png', 'landmark-mean', 'fit', 0.03)] }, iteration).status).toBe('not-met');
    expect(assessCastLikeness(portraitTarget, { ...measured, metrics: [...metrics, metric('face.png', 'landmark-mean'), metric('face.png', 'contour-mean-absolute')] }, iteration).status).toBe('reported-met');
  });

  it('rejects canvas-based face normalization, evaluates face-width breaches, and leaves old targets unverified', () => {
    const portraitTarget = castLikenessTarget('production', builtFrom, [{ kind: 'portrait', mediaKey: 'face.png' }]);
    expect(portraitTarget.requiredNormalizers).toEqual({ 'front.png': 'body-height', 'side.png': 'body-height', 'face.png': 'face-width' });
    const face = metric('face.png', 'landmark-mean', 'fit', 12 / 1200);
    const contour = metric('face.png', 'contour-mean-absolute');
    const compare = rows => assessCastLikeness(portraitTarget, { ...measured, metrics: [...metrics, ...rows] }, iteration).status;
    expect(compare([{ ...face, normalizer: 'image-height' }, contour])).toBe('unverified');
    expect(compare([{ ...face, after: 12 / 240 }, contour])).toBe('not-met');
    expect(compare([face, contour])).toBe('reported-met');
    expect(compare([face, contour, { ...face, sourceMediaKey: 'front.png', after: 0.05 }])).toBe('not-met');
    expect(compare([face, contour, { ...face, sourceMediaKey: 'front.png', normalizer: 'body-height' }])).toBe('unverified');
    const oldTarget = { ...portraitTarget };
    delete oldTarget.requiredNormalizers;
    expect(assessCastLikeness(oldTarget, measured, iteration).status).toBe('unverified');
  });

  it('retains honest plateau/unverifiable/resource stops without claiming a target was reached', () => {
    for (const stop of ['plateau', 'unverifiable', 'resource-limit']) {
      expect(assessCastLikeness(target, measured, { ...iteration, stop })).toMatchObject({ status: stop });
    }
  });
});
