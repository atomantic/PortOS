import { describe, expect, it } from 'vitest';
import {
  buildShotTestSpec, currentShotTestResult, deriveRequirements, evaluateShotTest, planShotTestRoute, shotTestBasis, shotTestEvidenceFor, staleShotTests, suggestShotTest,
} from './shotTest.js';

const REQS = [{ id: 'approach', kind: 'motion' }, { id: 'handoff', kind: 'motion' }, { id: 'reaction', kind: 'reaction' }];
const met = (...ids) => ids.map((requirementId) => ({ requirementId, result: 'met' }));

describe('shot test evaluation', () => {
  it('leaves approach, handoff and reaction unresolved when only the final pose was seen', () => {
    const out = evaluateShotTest({ requirements: REQS, observations: met('approach', 'handoff', 'reaction'), coverage: 'final-pose' });
    expect(out.outcome).toBe('inconclusive');
    expect(out.findings.every((f) => f.cause === 'needs-motion')).toBe(true);
  });

  it('lets a still settle starting positions without proving motion', () => {
    const reqs = [{ id: 'start', kind: 'start-position' }, { id: 'walk', kind: 'motion' }];
    const out = evaluateShotTest({ requirements: reqs, observations: met('start', 'walk'), coverage: 'still' });
    expect(out.findings.map((f) => f.status)).toEqual(['met', 'unseen']);
    expect(out.outcome).toBe('inconclusive');
  });

  it('passes only when every requirement was seen on a watched clip', () => {
    expect(evaluateShotTest({ requirements: REQS, observations: met('approach', 'handoff', 'reaction'), coverage: 'clip' }).outcome).toBe('pass');
    expect(evaluateShotTest({ requirements: [], coverage: 'clip' }).outcome).toBe('inconclusive');
  });

  it('keeps an obscured detail inconclusive and flags angle apart from prop side', () => {
    const reqs = [{ id: 'angle', kind: 'angle' }, { id: 'side', kind: 'prop-side' }];
    const obscured = evaluateShotTest({ requirements: reqs, observations: [{ requirementId: 'angle', result: 'met' }, { requirementId: 'side', result: 'unseen' }], coverage: 'still' });
    expect(obscured.outcome).toBe('inconclusive');
    const wrongAngle = evaluateShotTest({ requirements: reqs, observations: [{ requirementId: 'angle', result: 'violated' }, { requirementId: 'side', result: 'met' }], coverage: 'still' });
    expect(wrongAngle.findings.map((f) => f.cause)).toEqual(['unsupported-angle', null]);
    const wrongSide = evaluateShotTest({ requirements: reqs, observations: [{ requirementId: 'angle', result: 'met' }, { requirementId: 'side', result: 'violated' }], coverage: 'still' });
    expect(wrongSide.findings.map((f) => f.cause)).toEqual([null, 'wrong-side']);
    expect(wrongAngle.remedy).not.toBe(wrongSide.remedy);
  });

  it('tracks a provider refusal separately from inconclusive', () => {
    expect(evaluateShotTest({ requirements: REQS, refused: true }).outcome).toBe('refused');
  });
});

describe('shot test planning', () => {
  it('derives requirements and the cheapest route', () => {
    expect(deriveRequirements('She approaches, hands over the bag and he reacts.').map((r) => r.id)).toEqual(['approach', 'handoff', 'reaction']);
    expect(planShotTestRoute([{ kind: 'angle' }, { kind: 'prop-side' }]).route).toBe('still');
    expect(planShotTestRoute([{ kind: 'angle' }, { kind: 'reaction' }]).route).toBe('clip');
  });

  it('validates the one sentence, window and constraints', () => {
    expect(buildShotTestSpec({ condition: '  ' }).problem).toMatch(/one sentence/);
    expect(buildShotTestSpec({ condition: 'x', window: { startSec: 3, endSec: 9 } }, { shotSeconds: 5 }).problem).toMatch(/fit inside/);
    expect(buildShotTestSpec({ condition: 'Bag on the left shoulder', constraints: ['no cutaway'] }).spec.requirements[0].id).toBe('prop-side');
  });

  it('marks a different model a rehearsal', () => {
    expect(shotTestEvidenceFor({ model: 'a', productionModel: 'b' })).toBe('rehearsal');
    expect(shotTestEvidenceFor({ model: 'a', productionModel: null })).toBe('production-model');
  });

  it('suggests the riskiest shot with its alternatives and nothing for a quiet batch', () => {
    const out = suggestShotTest([{ shotId: 'A', text: 'Wide on the lamp' }, { shotId: 'B', text: 'A reacts' }, { shotId: 'C', text: 'She hands the bag over from behind, her body behind his' }]);
    expect(out.shotId).toBe('C');
    expect(out.alternatives.map((a) => a.shotId)).toEqual(['B']);
    expect(suggestShotTest([{ shotId: 'A', text: 'Wide on the lamp' }])).toBeNull();
  });
});

describe('shot test reuse', () => {
  const base = { camera: 'low', references: ['b.png', 'a.png'], motion: 'walk', model: 'm', lane: 'local', seconds: 4 };
  it('invalidates on camera, reference, motion, model or timing, never on unrelated edits', () => {
    const basis = shotTestBasis(base);
    expect(shotTestBasis({ ...base, references: ['a.png', 'b.png'], soundtrack: 'new' })).toBe(basis);
    for (const change of [{ camera: 'high' }, { references: ['a.png'] }, { motion: 'run' }, { model: 'n' }, { seconds: 5 }]) {
      expect(shotTestBasis({ ...base, ...change })).not.toBe(basis);
    }
  });

  it('reuses the newest settled current result and lists stale ones', () => {
    const tests = [
      { id: 'old', shotId: 'A', outcome: 'pass', basis: 'x', recordedAt: '2026-01-01' },
      { id: 'new', shotId: 'A', outcome: 'fail', basis: 'x', recordedAt: '2026-02-01' },
      { id: 'q', shotId: 'A', outcome: null, basis: 'x' },
    ];
    expect(currentShotTestResult(tests, 'A', 'x').id).toBe('new');
    expect(currentShotTestResult(tests, 'A', 'y')).toBeNull();
    expect(staleShotTests(tests, { A: 'y' }).map((s) => s.testId)).toEqual(['old', 'new']);
  });
});

describe('handoff cue', () => {
  const handoff = (text) => deriveRequirements(text).some((req) => req.id === 'handoff');

  it('reads "hand" as a transfer only when it is not a body part', () => {
    for (const text of ['The courier hands the parcel to the clerk.', 'She handed him the box.', 'Time to hand over the folder.']) {
      expect(handoff(text), text).toBe(true);
    }
    for (const text of ["The courier's right hand rests on the parcel.", 'Her hands are folded on the box.', 'A folder in the hand of the clerk, beside a cup.']) {
      expect(handoff(text), text).toBe(false);
    }
  });
});
