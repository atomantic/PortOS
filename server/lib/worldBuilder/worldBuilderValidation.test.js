import { describe, expect, it } from 'vitest';
import { patchWorldProjectSchema, worldProjectSchema } from './worldBuilderValidation.js';

const project = (extra = {}) => ({
  id: 'world-1', schemaVersion: 1, name: 'Reading room', description: '', depthProvider: 'gemini',
  style: { universeId: null, moodBoardId: null, styleSnapshot: null },
  concepts: [], assets: [], scenes: [], roles: {}, runs: [], shots: [], ...extra,
});
const concept = (depth) => ({
  id: 'c1', name: 'Reader', kind: 'actor', status: 'approved', views: [{ view: 'three_quarter', imageFilename: 'reader.png', depth }],
});
const asset = {
  id: 'a1', name: 'Bookshelf', kind: 'prop', conceptId: 'c1', blenderModelId: 'bmodel-1', sizeMeters: { x: 1, y: 0.4, z: 2 }, triangleBudget: 5000,
};
const accepts = (extra) => worldProjectSchema.safeParse(project(extra)).success;

describe('World Project record', () => {
  it('accepts a record with every later stage filled, including fields it does not know', () => {
    expect(accepts({
      concepts: [concept({ filename: 'reader-depth.png', provider: 'local' })],
      assets: [{ ...asset, rig: { source: 'agent' } }],
      scenes: [{ id: 's1', name: 'Room', anchors: [{ id: 'desk_chair', position: [0, 1, 0], rotation: [0, 0, 90] }] }],
      roles: { modeler: { providerId: 'example', model: 'example-model', effort: 'high' } },
      runs: [{ id: 'r1', kind: 'build', status: 'failed', agent: null, startedAt: '2026-01-01T00:00:00.000Z', finishedAt: null, error: 'stopped' }],
      shots: [{ id: 'shot1', label: 'Opens the book', action: 'Sits and reads', durationSeconds: 4 }],
    })).toBe(true);
  });

  it.each([
    ['a depth map from a provider outside the two choices', { concepts: [concept({ filename: 'd.png', provider: 'fal' })] }],
    ['a depth map that does not name its provider', { concepts: [concept({ filename: 'd.png' })] }],
    ['an unknown asset kind', { assets: [{ ...asset, kind: 'vehicle' }] }],
    ['an asset with no real size on one axis', { assets: [{ ...asset, sizeMeters: { x: 1, y: 0, z: 2 } }] }],
    ['an unknown role', { roles: { producer: { providerId: 'example', model: null, effort: null } } }],
    ['an unknown depth provider', { depthProvider: 'google' }],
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
    ['a paid cloud depth provider', { depthProvider: 'fal' }],
    ['a blank name', { name: '  ' }],
  ])('refuses %s', (_label, patch) => {
    expect(patchWorldProjectSchema.safeParse(patch).success).toBe(false);
  });
});
