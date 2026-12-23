import { describe, expect, it } from 'vitest';
import { patchWorldProjectSchema, startWorldRunSchema, upgradeWorldProject, worldProjectSchema } from './worldBuilderValidation.js';
import { rigFindings } from './worldBuilderRuns.js';

const project = (extra = {}) => ({
  id: 'world-1', schemaVersion: 2, name: 'Reading room', description: '', depthProvider: 'gemini',
  style: { universeId: null, moodBoardId: null, styleSnapshot: null },
  concepts: [], assets: [], scenes: [], roles: {}, runs: [], shots: [], ...extra,
});
const concept = (extra = {}) => ({ catalogId: 'cast-1', type: 'character', approved: true, modelBuildId: null, ...extra });
const asset = { id: 'a1', name: 'Bookshelf', kind: 'prop', catalogId: 'obj-1', blenderModelId: 'bmodel-1', triangleBudget: 5000 };
const accepts = (extra) => worldProjectSchema.safeParse(project(extra)).success;

describe('World Project record', () => {
  it('accepts a record with every later stage filled, including fields it does not know', () => {
    expect(accepts({
      concepts: [concept(), concept({ catalogId: 'room-1', type: 'place', approved: false, modelBuildId: 'r1' })],
      assets: [{ ...asset, rig: { source: 'agent' } }],
      scenes: [{ id: 's1', name: 'Room', anchors: [{ id: 'desk_chair', position: [0, 1, 0], rotation: [0, 0, 90] }] }],
      roles: { modeler: { providerId: 'example', model: 'example-model', effort: 'high' } },
      runs: [{ id: 'r1', kind: 'build', status: 'failed', agent: null, startedAt: '2026-01-01T00:00:00.000Z', finishedAt: null, error: 'stopped' }],
      shots: [{ id: 'shot1', label: 'Opens the book', action: 'Sits and reads', durationSeconds: 4 }],
    })).toBe(true);
  });

  it.each([
    ['a concept that is not a cast, object or environment item', { concepts: [concept({ type: 'idea' })] }],
    ['a concept without its catalog id', { concepts: [{ type: 'character', approved: false, modelBuildId: null }] }],
    ['the same catalog item twice', { concepts: [concept(), concept({ approved: false })] }],
    ['an unknown asset kind', { assets: [{ ...asset, kind: 'vehicle' }] }],
    ['an unknown role', { roles: { producer: { providerId: 'example', model: null, effort: null } } }],
    ['an unknown depth provider', { depthProvider: 'depth-api' }],
  ])('refuses %s', (_label, extra) => {
    expect(accepts(extra)).toBe(false);
  });
});

describe('World Project patch', () => {
  it.each([
    ['nothing', {}],
    ['a client-made style copy', { style: { universeId: 'u1', moodBoardId: null, styleSnapshot: { universe: null } } }],
    ['half of the style links', { style: { universeId: 'u1' } }],
    ['a stage with no route yet', { concepts: [] }],
    ['an unknown map source', { depthProvider: 'depth-api' }],
    ['a blank name', { name: '  ' }],
  ])('refuses %s', (_label, patch) => {
    expect(patchWorldProjectSchema.safeParse(patch).success).toBe(false);
  });
});

describe('World Project upgrade', () => {
  it('turns a v1 record into catalog references, keeping what it can and reading `local` as local depth', () => {
    const v1 = project({ schemaVersion: 1, depthProvider: 'local',
      concepts: [{ id: 'c1', name: 'Reader', kind: 'actor', status: 'draft', views: [] }],
      assets: [{ id: 'a1', name: 'Shelf', kind: 'prop', conceptId: 'c1', blenderModelId: null, sizeMeters: { x: 1, y: 1, z: 1 }, triangleBudget: null }] });
    const upgraded = upgradeWorldProject(v1);
    expect(upgraded).toMatchObject({ schemaVersion: 2, depthProvider: 'local-depth', concepts: [],
      assets: [{ id: 'a1', name: 'Shelf', kind: 'prop', catalogId: null, blenderModelId: null, triangleBudget: null }] });
    expect(upgraded.assets[0]).not.toHaveProperty('sizeMeters');
    expect(worldProjectSchema.safeParse(upgraded).success).toBe(true);
    expect(upgradeWorldProject(project({ depthProvider: 'gemini' })).depthProvider).toBe('gemini');
    expect(upgradeWorldProject(null)).toBeNull();
  });

  it('accepts any image mode or local depth as the map source', () => {
    for (const depthProvider of ['codex', 'gemini', 'local', 'local-depth']) {
      expect(patchWorldProjectSchema.safeParse({ depthProvider }).success, depthProvider).toBe(true);
    }
  });
});

describe('rig runs (#25622)', () => {
  const report = (actions, { controls = ['lid'], size = { x: 0.3, y: 0.2, z: 0.1 } } = {}) => ({
    describe: { sizeMeters: size, parts: [{ id: 'box' }, { id: 'lid' }] },
    checks: { motion: controls.length ? { controls: controls.map((id) => ({ id })), actions } : null },
  });
  const codes = (findings) => findings.map((f) => f.code);

  it('starts on a linked concept like a build', () => {
    expect(startWorldRunSchema.safeParse({ kind: 'rig', target: { type: 'concept', catalogId: 'box' } }).success).toBe(true);
    expect(startWorldRunSchema.safeParse({ kind: 'rig' }).success).toBe(false);
  });

  it('needs an object to move something with an action that evaluated, at the size it was built', () => {
    const size = { x: 0.3, y: 0.2, z: 0.1 };
    expect(rigFindings({ type: 'object', report: report([{ id: 'open', error: null }]), size })).toEqual([]);
    expect(codes(rigFindings({ type: 'object', report: report([{ id: 'open', error: 'pose() raised' }]), size }))).toEqual(['rig-actions-missing']);
    expect(codes(rigFindings({ type: 'object', report: report([], { controls: [] }), size }))).toEqual(['rig-no-controls', 'rig-actions-missing']);
    // Within 2% is the same size; past it the rig changed the model.
    expect(rigFindings({ type: 'object', report: report([{ id: 'open', error: null }], { size: { ...size, x: 0.305 } }), size })).toEqual([]);
    expect(codes(rigFindings({ type: 'object', report: report([{ id: 'open', error: null }], { size: { ...size, x: 0.31 } }), size }))).toEqual(['rig-size-changed']);
  });
});
