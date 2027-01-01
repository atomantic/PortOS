import { describe, expect, it } from 'vitest';
import { syntheticFaceGlb } from '../../test/helpers/syntheticFaceGlb.js';
import { compareFaceSurface } from '../humanoidAvatars/faceSurfaceQuality.js';
import { castQualityReport, castSurfaceSummary, settleSurface } from './catalogMetaHumanQuality.js';

const base = syntheticFaceGlb();
const clean = compareFaceSurface(base, base);
const damaged = compareFaceSurface(base, syntheticFaceGlb({ move: (x, y, [px, py, pz], column, row) => [px, py, pz + (Math.hypot(x, y + 0.045) < 0.012 ? ((column + row) % 2 ? 1 : -1) * 0.0005 : 0)] }));
const passed = { result: 'passed', note: 'Front, side and face renders.' };
const input = { baseline: { role: 'selected-base' }, surface: clean, maps: { normal: 'kept', roughness: 'none' }, likeness: { status: 'reported-met', reason: 'Goals met.' },
  checks: { startedFrom: 'selected', reliefRenders: passed, texture: passed, blink: passed, lipContact: passed, facialAnimation: passed } };
const gate = (report, id) => report.gates.find(row => row.id === id);

describe('Cast MetaHuman quality report', () => {
  it('accepts only when every measured and reported gate passed, and labels who answered', () => {
    const report = castQualityReport(input);
    expect(report).toMatchObject({ status: 'accepted', blockedBy: [], startedFrom: 'selected' });
    expect(report.gates.filter(row => row.source === 'portos-measured').map(row => row.id)).toEqual(['surface', 'texture-maps', 'animation-controls']);
  });

  it('keeps a better likeness apart from a damaged surface and names the gate and region', () => {
    const report = castQualityReport({ ...input, surface: damaged });
    expect(report.status).toBe('not-accepted');
    expect(report.blockedBy).toEqual(['surface', 'animation-controls'].filter(id => gate(report, id).status !== 'passed'));
    expect(report.blockedBy).toContain('surface');
    expect(gate(report, 'likeness').status).toBe('passed');
    expect(gate(report, 'surface').reason).toMatch(/lip rim: folds turned [\d.]+ degrees \(limit 30\)/);
    expect(castSurfaceSummary(report)).toEqual({ tone: 'error', text: 'Surface check failed: lip rim.' });
  });

  it('never fills in a missing measurement or check from the other side', () => {
    const unmeasured = castQualityReport({ ...input, surface: { status: 'not-evaluated', reason: 'changed-topology', detail: 'The topology changed.' } });
    expect(unmeasured).toMatchObject({ status: 'incomplete', blockedBy: ['surface', 'animation-controls'] });
    expect(castSurfaceSummary(unmeasured)).toEqual({ tone: 'warning', text: 'Surface not checked. The topology changed.' });
    const silent = castQualityReport({ ...input, checks: { blink: { result: 'not-run' }, texture: { result: 'failed', note: 'Skin turned waxy.' } } });
    expect(silent).toMatchObject({ status: 'not-accepted', blockedBy: ['relief-renders', 'texture', 'blink', 'lip-contact', 'facial-animation'] });
    expect([gate(silent, 'blink').status, gate(silent, 'lip-contact').status]).toEqual(['not-evaluated', 'not-evaluated']);
  });

  it.each([['plateau', 'failed'], ['not-met', 'failed'], ['unverified', 'not-evaluated'], ['unverifiable', 'not-evaluated']])('reports likeness %s as %s, whatever the surface', (status, expected) => {
    const report = castQualityReport({ ...input, likeness: { status, reason: 'Example reason.' } });
    expect(gate(report, 'likeness')).toMatchObject({ status: expected, reason: 'Example reason.' });
    expect(gate(report, 'surface').status).toBe('passed');
    expect(report.blockedBy).toEqual(['likeness']);
  });

  it('reports removed maps as a failure and changed maps as open', () => {
    expect(gate(castQualityReport({ ...input, maps: { normal: 'removed', roughness: 'kept' } }), 'texture-maps')).toMatchObject({ status: 'failed', reason: 'Removed from the model: normal map.' });
    expect(gate(castQualityReport({ ...input, maps: { normal: 'changed', roughness: 'kept' } }), 'texture-maps').status).toBe('not-evaluated');
  });

  it('does not pass a clean result against a previous model whose own damage is unknown', () => {
    expect(settleSurface(clean, 'clean-original')).toBe(clean);
    expect(settleSurface(clean, 'previous-model')).toMatchObject({ status: 'not-evaluated', reason: 'missing-baseline' });
    expect(settleSurface(damaged, 'previous-model').status).toBe('rejected');
  });

  it('shows a model saved before this check as not checked', () => {
    expect(castSurfaceSummary(undefined)).toMatchObject({ tone: 'warning', text: expect.stringMatching(/^Surface not checked/) });
  });
});
