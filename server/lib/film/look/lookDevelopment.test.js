import { describe, expect, it } from 'vitest';
import { applyLookChanges, buildLookPlan, paletteStats } from './lookDevelopment.js';
import { filmLookPreset, normalizeFilmLook } from '../filmLook.js';
import { COOL_EXTERIOR_PALETTE, COOL_EXTERIOR_VISION, WARM_INTERIOR_PALETTE } from './fixtures/lookDevelopmentFixture.js';

const reference = { kind: 'image', label: 'Exterior', palette: COOL_EXTERIOR_PALETTE };
const source = { kind: 'image', label: 'Interior take', palette: WARM_INTERIOR_PALETTE };
const shot = { kind: 'shot', sceneId: 'shot-3' };
const planText = (plan) => JSON.stringify([plan.guidance, plan.relight, plan.suggestions, plan.captureBrief]);

describe('paletteStats', () => {
  it('reads the cool exterior as cool and the warm interior as warm, null when nothing was measured', () => {
    expect(paletteStats(COOL_EXTERIOR_PALETTE).warmth).toBeLessThan(0);
    expect(paletteStats(WARM_INTERIOR_PALETTE).warmth).toBeGreaterThan(0);
    expect(paletteStats([])).toBeNull();
  });
});

describe('buildLookPlan with a cool exterior reference and a warm interior take', () => {
  const plan = buildLookPlan({ mode: 'vision', reference, source, vision: COOL_EXTERIOR_VISION, scope: shot });

  it('anchors suggestions to surfaces the take shows and sets scenery aside', () => {
    expect(plan.suggestions.map((s) => s.element).sort()).toEqual(['table lamp', 'window']);
    expect(planText(plan)).not.toMatch(/neon sign|add snow/i);
    expect(plan.limitations.join(' ')).toMatch(/Not in the take: neon sign/);
    expect(plan.limitations.join(' ')).toMatch(/Not in the take: snow/);
    expect(plan.limitations.join(' ')).toMatch(/open sky, snow on the street/);
  });

  it('separates light changes from the grade and names what Film Look cannot do', () => {
    expect(plan.unsupported.map((u) => u.id).sort()).toEqual(['atmosphere', 'light-direction', 'set-dressing', 'time-of-day']);
    expect(plan.relight.text).toMatch(/^Relight shot shot-3 only\./);
    expect(plan.relight.text).toMatch(/night to overcast afternoon/);
    const warmth = plan.filmLook.changes.find((c) => c.id === 'warmth');
    expect(warmth.after).toBeLessThan(0);
    expect(warmth.kind).toBe('light');
  });

  it('keeps reference identity, props and framing out unless asked', () => {
    expect(planText(plan)).not.toMatch(/violinist|music stand|two-shot/i);
    const carried = buildLookPlan({ mode: 'vision', reference, source, vision: COOL_EXTERIOR_VISION, scope: shot, carry: { framing: true, props: true } });
    expect(carried.guidance.capture.join(' ')).toMatch(/Framing \(requested\): wide low-angle two-shot/);
    expect(carried.guidance.capture.join(' ')).toMatch(/Props \(requested\): brass music stand/);
    expect(planText(carried)).not.toMatch(/violinist/);
  });

  it('distinguishes measured colors from inferred direction', () => {
    const basis = Object.fromEntries(plan.breakdown.map((row) => [row.id, row.basis]));
    expect(basis).toMatchObject({ palette: 'measured', shadowColor: 'measured', lightDirection: 'inferred', atmosphere: 'inferred' });
  });

  it('adds texture to Film Look once and asks capture to stay clean', () => {
    expect(plan.filmLook.changes.filter((c) => c.group === 'texture').map((c) => c.id).sort()).toEqual(['diffusion', 'grain']);
    expect(plan.guidance.capture.join(' ')).toMatch(/Capture clean/);
    expect(plan.guidance.capture.join(' ')).not.toMatch(/fine grain/);
    const inherited = buildLookPlan({ reference, source, vision: COOL_EXTERIOR_VISION, scope: shot, current: { inheritedLook: { grain: 0.2 } } });
    expect(inherited.filmLook.changes.some((c) => c.id === 'grain')).toBe(false);
    expect(inherited.filmLook.held.find((h) => h.id === 'grain').reason).toMatch(/not applied twice/);
  });

  it('holds a time-of-day lighting change out of a film-wide scope, locks and shot overrides', () => {
    const film = buildLookPlan({ reference, source, vision: COOL_EXTERIOR_VISION, locked: ['saturation'], overriddenShots: ['shot-7'] });
    expect(film.filmLook.changes.some((c) => c.kind === 'light')).toBe(false);
    expect(film.filmLook.held.find((h) => h.id === 'warmth').reason).toMatch(/belongs to one shot/);
    expect(film.filmLook.held.find((h) => h.id === 'saturation').reason).toMatch(/Locked/);
    expect(film.limitations.join(' ')).toMatch(/shot-7 keep their own look override/);
  });
});

describe('buildLookPlan without a source', () => {
  it('claims no observation of a take and offers a capture brief', () => {
    const plan = buildLookPlan({ mode: 'vision', reference, vision: COOL_EXTERIOR_VISION });
    expect(plan.source).toBeNull();
    expect(plan.suggestions).toEqual([]);
    expect(plan.relight).toBeNull();
    expect(plan.breakdown.every((row) => row.source === null)).toBe(true);
    expect(plan.captureBrief.map((c) => c.id)).toEqual(['exposure', 'light', 'composition', 'subject', 'texture']);
    expect(planText(plan)).not.toMatch(/table lamp|take shows|now low/i);
    expect(plan.filmLook.changes.some((c) => c.id === 'exposure' || c.id === 'contrast')).toBe(false);
  });

  it('works from typed notes alone and lists the unanswered questions', () => {
    const plan = buildLookPlan({ manual: { reference: { lightDirection: 'from a window camera-left' } } });
    expect(plan.breakdown.find((row) => row.id === 'lightDirection')).toMatchObject({ basis: 'manual', reference: 'from a window camera-left' });
    expect(plan.questions.some((q) => q.startsWith('Atmosphere:'))).toBe(true);
    expect(plan.captureBrief.find((c) => c.id === 'light').check).toBe('Place the key from a window camera-left.');
  });
});

describe('applyLookChanges', () => {
  it('changes only the chosen controls of the base look', () => {
    const base = filmLookPreset('natural-35mm');
    const next = applyLookChanges(base, [{ id: 'warmth', after: -0.4 }]);
    expect(next.warmth).toBe(-0.4);
    expect({ ...next, warmth: base.warmth, preset: base.preset }).toEqual(normalizeFilmLook(base));
  });
});
