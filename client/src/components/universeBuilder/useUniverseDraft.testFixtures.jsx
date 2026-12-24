import { vi } from 'vitest';
import { renderHook } from '@testing-library/react';

// Shared mocks and stand-ins for the useUniverseDraft.{entryIds,lifecycle,mutations} suites.
// Importing this module registers the module mocks, so each suite imports it first,
// before any mocked module. The let-state and beforeEach hooks stay in each suite.

// These constant stand-ins mirror the REAL values exported from
// services/apiUniverseBuilder.js (WORLD_CATEGORIES, WORLD_LOCKABLE_FIELDS,
// WORLD_CATEGORY_KEY_MAX). Because the suite mocks the whole api module, a
// convenience list here that drifts from the shipped one would let a body the
// server's `.strict()` Zod schemas reject pass green — the exact failure mode
// this suite's wire-shape assertions exist to catch.
const apiMocks = vi.hoisted(() => ({
  addUniverseStyleReference: vi.fn(),
  createUniverse: vi.fn(),
  deleteUniverse: vi.fn(),
  generateCategoryVariations: vi.fn(),
  getProviders: vi.fn(),
  getSettings: vi.fn(),
  getUniverse: vi.fn(),
  listImageModels: vi.fn(),
  listLorasFull: vi.fn(),
  listUniverseSummaries: vi.fn(),
  listWorldRuns: vi.fn(),
  removeUniverseStyleReference: vi.fn(),
  updateUniverse: vi.fn(),
  WORLD_CATEGORY_KEY_MAX: 64,
  WORLD_CATEGORIES: ['landscapes', 'environments', 'structures', 'vehicles'],
  WORLD_LOCKABLE_FIELDS: [
    'starterPrompt', 'logline', 'premise', 'styleNotes', 'influencesEmbrace', 'influencesAvoid',
  ],
  ensureInfluences: (value) => ({
    embrace: Array.isArray(value?.embrace) ? value.embrace : [],
    avoid: Array.isArray(value?.avoid) ? value.avoid : [],
  }),
}));

const toastMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));

vi.mock('../../services/apiUniverseBuilder.js', () => ({
  addUniverseStyleReference: apiMocks.addUniverseStyleReference,
  createUniverse: apiMocks.createUniverse,
  deleteUniverse: apiMocks.deleteUniverse,
  generateCategoryVariations: apiMocks.generateCategoryVariations,
  getUniverse: apiMocks.getUniverse,
  listUniverseSummaries: apiMocks.listUniverseSummaries,
  listWorldRuns: apiMocks.listWorldRuns,
  removeUniverseStyleReference: apiMocks.removeUniverseStyleReference,
  updateUniverse: apiMocks.updateUniverse,
  WORLD_CATEGORY_KEY_MAX: apiMocks.WORLD_CATEGORY_KEY_MAX,
  WORLD_CATEGORIES: apiMocks.WORLD_CATEGORIES,
  WORLD_LOCKABLE_FIELDS: apiMocks.WORLD_LOCKABLE_FIELDS,
  ensureInfluences: apiMocks.ensureInfluences,
}));

vi.mock('../../services/apiProviders.js', () => ({ getProviders: apiMocks.getProviders }));

vi.mock('../../services/apiSystem.js', () => ({ getSettings: apiMocks.getSettings }));

vi.mock('../../services/apiImageVideo.js', () => ({
  listImageModels: apiMocks.listImageModels,
  listLorasFull: apiMocks.listLorasFull,
}));

vi.mock('../ui/Toast', () => ({ default: toastMock }));

import useUniverseDraft from './useUniverseDraft.js';

const request = vi.hoisted(() => vi.fn());

vi.mock('../../services/apiCore.js', async (importOriginal) => ({
  ...(await importOriginal()),
  request,
}));

const universe = {
  id: 'u1',
  name: 'Example Universe',
  starterPrompt: 'A test world',
  logline: 'Original logline',
  premise: 'Original premise',
  styleNotes: '',
  categories: { heroes: { kind: 'characters', variations: [] } },
  compositeSheets: [],
  influences: { embrace: ['ink'], avoid: [] },
  styleReferences: [],
  locked: {},
  llm: { provider: null, model: null },
  characters: [{ name: 'Stale Draft Character' }],
  places: [],
  objects: [],
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const renderDraft = (options) => {
  const goToWorld = vi.fn();
  const hook = renderHook(() => useUniverseDraft({ selectedId: 'u1', goToWorld }), options);
  return { ...hook, goToWorld };
};

// A second universe to navigate to, for the tests that exercise a selection
// switch. Overridden per-test where the switch target needs its own references.
const universeTwo = { ...universe, id: 'u2', name: 'Second Universe', styleReferences: [] };

// Same as renderDraft, but with `selectedId` driven by rerender props so a test
// can switch universes mid-flight.
const renderSelectable = () => {
  const goToWorld = vi.fn();
  const hook = renderHook(
    ({ selectedId }) => useUniverseDraft({ selectedId, goToWorld }),
    { initialProps: { selectedId: 'u1' } },
  );
  return { ...hook, goToWorld };
};

export {
  apiMocks,
  toastMock,
  request,
  universe,
  renderDraft,
  universeTwo,
  renderSelectable,
  useUniverseDraft,
};
