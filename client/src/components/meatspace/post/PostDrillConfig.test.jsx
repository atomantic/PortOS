import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from '../../../lib/router/index.js';

vi.mock('../../../services/apiMeatspace.js', () => ({
  updatePostConfig: vi.fn(),
  getPostAdaptivePreview: vi.fn(),
  getPostMathProgress: vi.fn(),
  getPostCognitiveProgress: vi.fn(),
  getMemoryItems: vi.fn(),
}));
vi.mock('../../../services/apiProviders.js', () => ({
  getProviders: vi.fn(),
}));
vi.mock('../../ui/Toast');

import PostDrillConfig from './PostDrillConfig';
import { describeAdaptive, DRILL_META, MATH_TYPES } from './PostDrillConfigMeta';
import {
  updatePostConfig,
  getPostAdaptivePreview,
  getPostMathProgress,
  getPostCognitiveProgress,
  getMemoryItems,
} from '../../../services/apiMeatspace.js';
import { getProviders } from '../../../services/apiProviders.js';
import { LLM_DRILL_TYPES, DRILL_LABELS, COGNITIVE_DRILL_TYPES, COGNITIVE_LADDER_TYPES } from './constants';

const ALL_LLM_TYPES = LLM_DRILL_TYPES;
const LEGACY_ENABLED_TYPES = ['pun-wordplay', 'word-association', 'story-recall', 'verbal-fluency', 'wit-comeback'];
const NEWLY_EXPOSED_TYPES = ALL_LLM_TYPES.filter(t => !LEGACY_ENABLED_TYPES.includes(t));

const config = {
  mentalMath: { drillTypes: { 'multiplication': { enabled: true, count: 10 } } },
  memory: {
    enabled: true,
    drillTypes: { 'memory-sequence': { enabled: true, count: 4 } },
    items: {},
  },
  llmDrills: {
    enabled: true,
    providerId: null,
    model: null,
    drillTypes: {
      'word-association': { enabled: true, count: 5, timeLimitSec: 120 },
      'story-recall': { enabled: true, count: 3, timeLimitSec: 180 },
      'verbal-fluency': { enabled: true, count: 3, timeLimitSec: 60 },
      'wit-comeback': { enabled: true, count: 5, timeLimitSec: 120 },
      'pun-wordplay': { enabled: true, count: 5, timeLimitSec: 120 },
    },
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  getProviders.mockResolvedValue({ providers: [] });
  updatePostConfig.mockResolvedValue(config);
  getPostAdaptivePreview.mockResolvedValue({ enabled: false, drills: {} });
  getPostMathProgress.mockResolvedValue({
    multiplication: {
      level: 0,
      label: '1×1-digit',
      atHardest: false,
      currentMastered: false,
      sampleUnit: 'questions',
      levels: [
        { level: 0, label: '1×1-digit', samples: 5, accuracy: 0.8, mastered: false },
        { level: 1, label: '1×2-digit', mastered: false },
      ],
      thresholds: { minSamples: 12, targetAccuracy: 0.9 },
      windowDays: 30,
    },
    powers: {
      level: 0,
      label: 'Powers of 2 — recall table',
      atHardest: false,
      currentMastered: false,
      sampleUnit: 'questions',
      levels: [
        { level: 0, label: 'Powers of 2 — recall table', samples: 4, accuracy: 0.75, mastered: false },
        { level: 1, label: 'Small squares & cubes', mastered: false },
      ],
      thresholds: { minSamples: 12, targetAccuracy: 0.9 },
      windowDays: 30,
    },
    'doubling-chain': {
      type: 'doubling-chain',
      level: 2,
      label: '8 steps',
      atHardest: false,
      currentMastered: false,
      sampleUnit: 'runs',
      levels: [
        { level: 0, label: '4 steps', mastered: true },
        { level: 1, label: '6 steps', mastered: true },
        { level: 2, label: '8 steps', samples: 1, accuracy: 0.9, completion: 1, mastered: false },
      ],
      thresholds: { minSamples: 3, targetAccuracy: 0.9, minCompletion: 0.75 },
      windowDays: 30,
    },
    'serial-subtraction': {
      type: 'serial-subtraction',
      level: 0,
      label: '5 steps (-3)',
      atHardest: false,
      currentMastered: false,
      sampleUnit: 'runs',
      levels: [
        { level: 0, label: '5 steps (-3)', samples: 1, accuracy: 0.85, completion: 1, mastered: false },
        { level: 1, label: '7 steps (-4)', mastered: false },
      ],
      thresholds: { minSamples: 3, targetAccuracy: 0.9, minCompletion: 0.75 },
      windowDays: 30,
    },
    estimation: {
      type: 'estimation',
      level: 0,
      label: '±20% tolerance',
      atHardest: false,
      currentMastered: false,
      sampleUnit: 'runs',
      levels: [
        { level: 0, label: '±20% tolerance', samples: 2, accuracy: 0.8, completion: 0.95, mastered: false },
        { level: 1, label: '±17% tolerance', mastered: false },
      ],
      thresholds: { minSamples: 3, targetAccuracy: 0.9, minCompletion: 0.75 },
      windowDays: 30,
    },
    'applied-numeracy': {
      type: 'applied-numeracy',
      level: 0,
      difficulty: 1,
      label: 'Level 1',
      atHardest: false,
      currentMastered: false,
      sampleUnit: 'runs',
      levels: [
        { level: 0, difficulty: 1, label: 'Level 1', samples: 1, accuracy: 0.8, completion: 1, mastered: false },
        { level: 1, difficulty: 2, label: 'Level 2', mastered: false },
        { level: 2, difficulty: 3, label: 'Level 3', mastered: false },
      ],
      thresholds: { minSamples: 3, targetAccuracy: 0.8, minCompletion: 0.75 },
    },
  });
  getPostCognitiveProgress.mockResolvedValue({
    'n-back': {
      type: 'n-back', level: 1, label: '2-back @ 2500ms', atHardest: false, currentMastered: false,
      levels: [
        { level: 0, label: '1-back @ 2500ms', mastered: true },
        { level: 1, label: '2-back @ 2500ms', mastered: false, samples: 2, accuracy: 0.8, completion: 0.9, incompleteSamples: 1 },
        { level: 2, label: '3-back @ 2500ms', mastered: false },
      ],
      thresholds: { minSamples: 3, targetAccuracy: 0.85, minCompletion: 0.75 }, windowDays: 30,
    },
  });
  getMemoryItems.mockResolvedValue([{
    id: 'example-memory',
    content: { lines: [{ text: 'First' }, { text: 'Second' }] },
  }]);
});

async function renderConfig(ui, { initialEntry = '/post/config' } = {}) {
  const router = createMemoryRouter([
    { path: '/post/config', element: ui },
    { path: '/away', element: <div>away page</div> },
  ], { initialEntries: [initialEntry] });
  const result = render(<RouterProvider router={router} />);
  await act(async () => {});
  return { ...result, router };
}

function openTab(namePattern) {
  fireEvent.click(screen.getByRole('tab', { name: namePattern }));
}

async function saveConfig() {
  await act(async () => { fireEvent.click(screen.getByText('Save')); });
}

describe('PostDrillConfig', () => {
  it('renders four tabs with enabled drill counts and a search input without stacking all 29 drill cards', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);

    const generalTab = screen.getByRole('tab', { name: /^General$/ });
    const mathTab = screen.getByRole('tab', { name: /Mental Math/ });
    const cogTab = screen.getByRole('tab', { name: /Cognitive/ });
    const aiTab = screen.getByRole('tab', { name: /AI Drills/ });

    expect(generalTab.getAttribute('aria-selected')).toBe('true');
    expect(mathTab.textContent).toContain('6');
    expect(cogTab.textContent).toContain('6');
    expect(aiTab.textContent).toContain('5');
    expect(screen.getByRole('searchbox', { name: 'Search drills' })).toBeTruthy();

    // General tab shows global panels, not the 29 drill cards.
    expect(screen.getByText('Presets')).toBeTruthy();
    expect(screen.getByText('Daily Reminder')).toBeTruthy();
    expect(screen.getByText('Goals')).toBeTruthy();
    expect(screen.getByText('Session Composition')).toBeTruthy();
    expect(screen.queryByRole('switch', { name: 'Multiplication' })).toBeNull();
    expect(screen.queryByRole('switch', { name: 'N-Back' })).toBeNull();
    expect(screen.queryByRole('switch', { name: 'What If?' })).toBeNull();
  });

  it('filters drills across all three groups via search, preserves unsaved edits, and clears back to the active tab', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);

    const searchInput = screen.getByRole('searchbox', { name: 'Search drills' });
    fireEvent.change(searchInput, { target: { value: 'What If' } });
    expect(screen.getByRole('switch', { name: 'What If?' })).toBeTruthy();
    expect(screen.queryByRole('switch', { name: 'Multiplication' })).toBeNull();

    // Toggle a drill directly from search results.
    fireEvent.click(screen.getByRole('switch', { name: 'What If?' }));
    expect(screen.getByText('Unsaved changes')).toBeTruthy();

    // Search by description keyword that matches Mental Math / Cognitive.
    fireEvent.change(searchInput, { target: { value: 'Stroop' } });
    expect(screen.getByRole('switch', { name: 'Stroop' })).toBeTruthy();

    // Clear search returns to General tab without losing the unsaved edit.
    fireEvent.click(screen.getByRole('button', { name: 'Clear drill search' }));
    expect(searchInput.value).toBe('');
    expect(screen.getByText('Presets')).toBeTruthy();
    expect(screen.getByText('Unsaved changes')).toBeTruthy();

    await saveConfig();
    expect(updatePostConfig.mock.calls[0][0].llmDrills.drillTypes['what-if'].enabled).toBe(true);
  });

  it('switching tabs never marks the form dirty or drops unsaved edits', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
    expect(screen.queryByText('Unsaved changes')).toBeNull();

    openTab(/Mental Math/);
    openTab(/Cognitive/);
    openTab(/AI Drills/);
    openTab(/^General$/);
    expect(screen.queryByText('Unsaved changes')).toBeNull();

    // Make an edit on Mental Math, switch to General, and save.
    openTab(/Mental Math/);
    fireEvent.click(screen.getByRole('switch', { name: 'Progressive difficulty — Applied Numeracy' }));
    fireEvent.change(screen.getByLabelText('Complexity Level'), { target: { value: '3' } });
    openTab(/^General$/);
    expect(screen.getByText('Unsaved changes')).toBeTruthy();
    await saveConfig();
    expect(updatePostConfig.mock.calls[0][0].mentalMath.drillTypes['applied-numeracy'].difficulty).toBe(3);
  });

  it('persists Applied Numeracy complexity and scenario family settings', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
    openTab(/Mental Math/);
    fireEvent.click(screen.getByRole('switch', { name: 'Progressive difficulty — Applied Numeracy' }));
    fireEvent.change(screen.getByLabelText('Complexity Level'), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText('Scenario Family'), { target: { value: 'unit' } });

    await saveConfig();

    expect(updatePostConfig.mock.calls[0][0].mentalMath.drillTypes['applied-numeracy']).toMatchObject({
      progressive: false,
      difficulty: 3,
      family: 'unit',
    });
  });

  it('renders a card for every one of the 14 LLM drill types', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
    openTab(/AI Drills/);
    for (const type of ALL_LLM_TYPES) {
      expect(screen.getByText(DRILL_LABELS[type])).toBeTruthy();
    }
  });

  it('groups LLM drills under Wordplay / Verbal Agility / Imagination headers', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
    openTab(/AI Drills/);
    expect(screen.getByText('Wordplay')).toBeTruthy();
    expect(screen.getByText('Verbal Agility')).toBeTruthy();
    expect(screen.getByText('Imagination')).toBeTruthy();
  });

  it('persists all 14 LLM drill types on save, with the 9 newly-exposed drills defaulting off', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
    await saveConfig();
    expect(updatePostConfig).toHaveBeenCalled();

    const payload = updatePostConfig.mock.calls[0][0];
    const saved = payload.llmDrills.drillTypes;
    expect(Object.keys(saved).sort()).toEqual([...ALL_LLM_TYPES].sort());
    for (const t of LEGACY_ENABLED_TYPES) {
      expect(saved[t].enabled).toBe(true);
    }
    for (const t of NEWLY_EXPOSED_TYPES) {
      expect(saved[t].enabled).toBe(false);
    }
  });

  it('saves goals and sessionModules (issue #2100)', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(/Streak/i), { target: { value: '10' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Wit & Memory (AI)' }));
    await saveConfig();
    expect(updatePostConfig).toHaveBeenCalled();
    const payload = updatePostConfig.mock.calls[0][0];
    expect(payload.goals).toEqual({ streakTarget: 10 });
    expect(payload.sessionModules).toContain('llm-drills');
    expect(payload.sessionModules).toContain('mental-math');
  });

  it('offers Memory for composed sessions when an enabled item exists', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
    const memory = await screen.findByRole('checkbox', { name: 'Memory' });
    expect(memory.disabled).toBe(false);
    fireEvent.click(memory);
    await saveConfig();
    expect(updatePostConfig).toHaveBeenCalled();
    expect(updatePostConfig.mock.calls[0][0].sessionModules).toContain('memory');
  });

  it('disables Memory composition and explains why when no enabled item exists', async () => {
    getMemoryItems.mockResolvedValue([]);
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
    const memory = await screen.findByRole('checkbox', { name: 'Memory' });
    expect(memory.disabled).toBe(true);
    expect(screen.getByText('Enable Memory, a runnable drill, and an item in Practice Plan first.')).toBeTruthy();
  });

  it('disables Memory composition when its topic or every runnable drill is off', async () => {
    const topicOff = {
      ...config,
      topics: { memory: { enabled: false } },
    };
    const { unmount } = await renderConfig(
      <PostDrillConfig config={topicOff} onSaved={vi.fn()} onBack={vi.fn()} />,
    );
    expect((await screen.findByRole('checkbox', { name: 'Memory' })).disabled).toBe(true);
    unmount();

    const drillsOff = {
      ...config,
      memory: { ...config.memory, drillTypes: { 'memory-sequence': { enabled: false } } },
    };
    await renderConfig(<PostDrillConfig config={drillsOff} onSaved={vi.fn()} onBack={vi.fn()} />);
    expect((await screen.findByRole('checkbox', { name: 'Memory' })).disabled).toBe(true);
  });

  it('clears a previously-set goal to an empty goals patch on save', async () => {
    await renderConfig(<PostDrillConfig config={{ ...config, goals: { streakTarget: 5 } }} onSaved={vi.fn()} onBack={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(/Streak/i), { target: { value: '' } });
    await saveConfig();
    expect(updatePostConfig).toHaveBeenCalled();
    expect(updatePostConfig.mock.calls[0][0].goals).toEqual({});
  });

  it('enabling a newly-exposed drill persists it as enabled', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
    openTab(/AI Drills/);
    fireEvent.click(screen.getByRole('switch', { name: 'What If?' }));
    await saveConfig();
    expect(updatePostConfig).toHaveBeenCalled();

    const saved = updatePostConfig.mock.calls[0][0].llmDrills.drillTypes;
    expect(saved['what-if'].enabled).toBe(true);
    expect(saved['reframe'].enabled).toBe(false);
  });

  it('preserves a saved new-type entry that is active by presence (no enabled field)', async () => {
    const withPresentNewType = {
      ...config,
      llmDrills: {
        ...config.llmDrills,
        drillTypes: { ...config.llmDrills.drillTypes, 'what-if': { count: 3 } },
      },
    };
    await renderConfig(<PostDrillConfig config={withPresentNewType} onSaved={vi.fn()} onBack={vi.fn()} />);
    openTab(/AI Drills/);
    expect(screen.getByRole('switch', { name: 'What If?' }).getAttribute('aria-checked')).toBe('true');
    await saveConfig();
    expect(updatePostConfig).toHaveBeenCalled();
    expect(updatePostConfig.mock.calls[0][0].llmDrills.drillTypes['what-if'].enabled).toBe(true);
  });

  it('exposes toggles as accessible switches reflecting on/off state', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
    openTab(/AI Drills/);
    expect(screen.getByRole('switch', { name: 'Pun & Wordplay' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('switch', { name: 'Reframe' }).getAttribute('aria-checked')).toBe('false');
  });

  it('defaults the Adaptive difficulty toggle to off and persists it on save', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
    openTab(/Mental Math/);
    const toggle = screen.getByRole('switch', { name: 'Adaptive difficulty' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    await saveConfig();
    expect(updatePostConfig).toHaveBeenCalled();
    expect(updatePostConfig.mock.calls[0][0].adaptive).toEqual({ enabled: false });
  });

  it('reflects a saved adaptive.enabled=true, fetches the preview, and shows effective difficulty', async () => {
    getPostAdaptivePreview.mockResolvedValue({
      enabled: true,
      drills: {
        multiplication: { type: 'multiplication', field: 'maxDigits', from: 2, to: 3, applied: true, score: 94, samples: 5, reason: 'harder' },
      },
    });
    const withAdaptive = {
      ...config,
      mentalMath: { drillTypes: { multiplication: { enabled: true, count: 10, progressive: false } } },
      adaptive: { enabled: true },
    };
    await renderConfig(<PostDrillConfig config={withAdaptive} onSaved={vi.fn()} onBack={vi.fn()} />);
    openTab(/Mental Math/);
    expect(screen.getByRole('switch', { name: 'Adaptive difficulty' }).getAttribute('aria-checked')).toBe('true');
    await waitFor(() => expect(getPostAdaptivePreview).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByText(/max digits 2 → 3 \(harder\)/)).toBeTruthy());
  });

  it('labels the estimation hardest boundary by difficulty, not numeric max', async () => {
    getPostAdaptivePreview.mockResolvedValue({
      enabled: true,
      drills: {
        estimation: { type: 'estimation', field: 'tolerancePct', from: 3, to: 3, applied: false, score: 96, samples: 6, reason: 'at-hardest' },
      },
    });
    const withAdaptive = {
      ...config,
      mentalMath: { drillTypes: { ...config.mentalMath.drillTypes, estimation: { enabled: true, tolerancePct: 3, progressive: false } } },
      adaptive: { enabled: true },
    };
    await renderConfig(<PostDrillConfig config={withAdaptive} onSaved={vi.fn()} onBack={vi.fn()} />);
    openTab(/Mental Math/);
    await waitFor(() => expect(getPostAdaptivePreview).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByText(/hardest tolerance % 3/)).toBeTruthy());
    expect(screen.queryByText(/at max tolerance/)).toBeNull();
  });

  it('multiplication defaults to Progressive difficulty on, hiding Max Digits and showing answered questions', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
    openTab(/Mental Math/);
    const toggle = screen.getByRole('switch', { name: 'Progressive difficulty — Multiplication' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByText('Max Digits')).toBeNull();
    await waitFor(() => expect(getPostMathProgress).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByText(/Level 1 of 2 · 1×1-digit/)).toBeTruthy());
    expect(screen.getByText(/5\/12 answered questions/)).toBeTruthy();
  });

  it('toggling Progressive off reveals Max Digits and persists progressive=false', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
    openTab(/Mental Math/);
    fireEvent.click(screen.getByRole('switch', { name: 'Progressive difficulty — Multiplication' }));
    expect(screen.getByText('Max Digits')).toBeTruthy();
    await saveConfig();
    expect(updatePostConfig).toHaveBeenCalled();
    expect(updatePostConfig.mock.calls[0][0].mentalMath.drillTypes.multiplication.progressive).toBe(false);
  });

  it('powers defaults to its technique ladder with answered questions and can switch back to manual max exponent', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
    openTab(/Mental Math/);
    const toggle = screen.getByRole('switch', { name: 'Progressive difficulty — Powers' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByText('Max Exponent')).toBeNull();
    await waitFor(() => expect(getPostMathProgress).toHaveBeenCalledTimes(1));
    expect(screen.getByText(/Powers of 2 — recall table/)).toBeTruthy();
    expect(screen.getByText(/4\/12 answered questions/)).toBeTruthy();

    fireEvent.click(toggle);
    expect(screen.getByText('Max Exponent')).toBeTruthy();
    await saveConfig();
    expect(updatePostConfig).toHaveBeenCalled();
    expect(updatePostConfig.mock.calls[0][0].mentalMath.drillTypes.powers.progressive).toBe(false);
  });

  it('exposes Progressive toggles, rung badges with qualifying runs, and hidden managed knobs for all six math drills', async () => {
    for (const type of MATH_TYPES) {
      expect(DRILL_META[type].progressive).toBe(true);
      expect(Array.isArray(DRILL_META[type].managedFieldKeys)).toBe(true);
      expect(DRILL_META[type].managedFieldKeys.length).toBeGreaterThan(0);
      expect(typeof DRILL_META[type].managedLabel).toBe('string');
      expect(typeof DRILL_META[type].speedGated).toBe('boolean');
    }

    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
    openTab(/Mental Math/);
    await waitFor(() => expect(getPostMathProgress).toHaveBeenCalledTimes(1));

    for (const type of MATH_TYPES) {
      const toggle = screen.getByRole('switch', { name: `Progressive difficulty — ${DRILL_LABELS[type]}` });
      expect(toggle.getAttribute('aria-checked')).toBe('true');
    }

    // All ladder-managed knobs are hidden while progressive is on.
    expect(DRILL_META['serial-subtraction'].managedFieldKeys).toEqual(['steps', 'subtrahend']);
    expect(DRILL_META['serial-subtraction'].managedLabel).toBe('Steps and Subtract By');
    expect(screen.queryByLabelText('Steps')).toBeNull();
    expect(screen.queryByLabelText('Subtract By')).toBeNull();
    expect(screen.queryByLabelText('Max Digits')).toBeNull();
    expect(screen.queryByLabelText('Max Exponent')).toBeNull();
    expect(screen.queryByLabelText('Tolerance %')).toBeNull();
    expect(screen.queryByLabelText('Complexity Level')).toBeNull();

    // Run-counted ladders render qualifying runs and their current rungs.
    expect(screen.getByText(/Level 3 of 3 · 8 steps/)).toBeTruthy();
    expect(screen.getByText(/Level 1 of 2 · 5 steps \(-3\)/)).toBeTruthy();
    expect(screen.getByText(/Steps and Subtract By are ignored while progressive is on\./)).toBeTruthy();
    expect(screen.getByText(/Level 1 of 2 · ±20% tolerance/)).toBeTruthy();
    expect(screen.getByText(/Level 1 of 3 · Level 1/)).toBeTruthy();
    expect(screen.getByText(/2\/3 qualifying runs/)).toBeTruthy();
  });

  it('toggling Progressive off on doubling-chain, serial-subtraction, estimation, and applied-numeracy reveals manual knobs and persists progressive=false', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
    openTab(/Mental Math/);

    fireEvent.click(screen.getByRole('switch', { name: 'Progressive difficulty — Doubling Chain' }));
    fireEvent.click(screen.getByRole('switch', { name: 'Progressive difficulty — Serial Subtraction' }));
    fireEvent.click(screen.getByRole('switch', { name: 'Progressive difficulty — Estimation' }));
    fireEvent.click(screen.getByRole('switch', { name: 'Progressive difficulty — Applied Numeracy' }));

    expect(screen.getAllByLabelText('Steps')).toHaveLength(2);
    expect(screen.getByLabelText('Subtract By')).toBeTruthy();
    expect(screen.getByLabelText('Tolerance %')).toBeTruthy();
    expect(screen.getByLabelText('Complexity Level')).toBeTruthy();

    await saveConfig();
    const saved = updatePostConfig.mock.calls[0][0].mentalMath.drillTypes;
    expect(saved['doubling-chain'].progressive).toBe(false);
    expect(saved['serial-subtraction'].progressive).toBe(false);
    expect(saved.estimation.progressive).toBe(false);
    expect(saved['applied-numeracy'].progressive).toBe(false);
  });

  it('describeAdaptive returns null for unsupported reason or null field/from values', () => {
    expect(describeAdaptive({ reason: 'unsupported', field: null, from: null, to: null, score: 50 })).toBeNull();
    expect(describeAdaptive({ reason: 'hold', field: null, from: 2, score: 50 })).toBeNull();
    expect(describeAdaptive({ reason: 'hold', field: 'steps', from: null, score: 50 })).toBeNull();
    expect(describeAdaptive({ reason: 'hold', field: 'steps', from: 8, score: 75 })).toEqual({
      text: 'Adaptive: holding steps 8 · 75% recent',
      tone: 'hold',
    });
  });

  it('renders no adaptive badge for manual Applied Numeracy when global adaptive mode is enabled', async () => {
    const manualNumeracyConfig = {
      ...config,
      adaptive: { enabled: true },
      mentalMath: {
        drillTypes: {
          ...config.mentalMath.drillTypes,
          'applied-numeracy': { enabled: true, progressive: false, count: 5, difficulty: 2, timeLimitSec: 150 },
        },
      },
    };

    // Current server contract: null preview for manual applied-numeracy.
    getPostAdaptivePreview.mockResolvedValueOnce({
      enabled: true,
      drills: {
        'applied-numeracy': null,
      },
    });
    const first = await renderConfig(<PostDrillConfig config={manualNumeracyConfig} onSaved={vi.fn()} onBack={vi.fn()} />);
    openTab(/Mental Math/);
    expect(screen.getByLabelText('Complexity Level')).toBeTruthy();
    expect(screen.queryByText(/Adaptive: holding null null/i)).toBeNull();
    expect(screen.queryByText(/Adaptive:/i)).toBeNull();
    first.unmount();

    // Legacy server fallback: unsupported payload with null field/from must also hide the badge.
    getPostAdaptivePreview.mockResolvedValueOnce({
      enabled: true,
      drills: {
        'applied-numeracy': {
          type: 'applied-numeracy',
          field: null,
          from: null,
          to: null,
          applied: false,
          score: 50,
          reason: 'unsupported',
        },
      },
    });
    await renderConfig(<PostDrillConfig config={manualNumeracyConfig} onSaved={vi.fn()} onBack={vi.fn()} />);
    openTab(/Mental Math/);
    expect(screen.getByLabelText('Complexity Level')).toBeTruthy();
    expect(screen.queryByText(/Adaptive: holding null null/i)).toBeNull();
    expect(screen.queryByText(/Adaptive:/i)).toBeNull();
  });

  it('hides serial-subtraction Steps and Subtract By while progressive is on and restores saved manual values when toggled off', async () => {
    const withSerialSubtraction = {
      ...config,
      mentalMath: {
        drillTypes: {
          ...config.mentalMath.drillTypes,
          'serial-subtraction': {
            enabled: true,
            progressive: true,
            steps: 12,
            subtrahend: 7,
            timeLimitSec: 90,
          },
        },
      },
    };
    await renderConfig(<PostDrillConfig config={withSerialSubtraction} onSaved={vi.fn()} onBack={vi.fn()} />);
    await waitFor(() => expect(getPostMathProgress).toHaveBeenCalledTimes(1));

    const searchInput = screen.getByRole('searchbox', { name: 'Search drills' });
    fireEvent.change(searchInput, { target: { value: 'Serial Subtraction' } });

    const toggle = screen.getByRole('switch', { name: 'Progressive difficulty — Serial Subtraction' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByLabelText('Steps')).toBeNull();
    expect(screen.queryByLabelText('Subtract By')).toBeNull();
    expect(screen.getByLabelText('Time Limit (sec)').value).toBe('90');
    expect(screen.getByText(/Steps and Subtract By are ignored while progressive is on\./)).toBeTruthy();

    // Toggling Progressive off restores both saved manual fields for editing.
    fireEvent.click(toggle);
    const stepsInput = screen.getByLabelText('Steps');
    const subtrahendInput = screen.getByLabelText('Subtract By');
    expect(stepsInput.value).toBe('12');
    expect(subtrahendInput.value).toBe('7');

    fireEvent.change(stepsInput, { target: { value: '14' } });
    fireEvent.change(subtrahendInput, { target: { value: '9' } });
    await saveConfig();

    expect(updatePostConfig.mock.calls[0][0].mentalMath.drillTypes['serial-subtraction']).toMatchObject({
      enabled: true,
      progressive: false,
      steps: 14,
      subtrahend: 9,
      timeLimitSec: 90,
    });
  });

  it('renders identical progressive toggle, badge, and hidden-knob behavior for math drills in search results', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
    await waitFor(() => expect(getPostMathProgress).toHaveBeenCalledTimes(1));

    const searchInput = screen.getByRole('searchbox', { name: 'Search drills' });
    fireEvent.change(searchInput, { target: { value: 'Doubling Chain' } });

    const toggle = screen.getByRole('switch', { name: 'Progressive difficulty — Doubling Chain' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByLabelText('Steps')).toBeNull();
    expect(screen.getByText(/Level 3 of 3 · 8 steps/)).toBeTruthy();
    expect(screen.getByText(/1\/3 qualifying runs/)).toBeTruthy();

    fireEvent.click(toggle);
    expect(screen.getByLabelText('Steps')).toBeTruthy();
  });

  it('shows a distinct loading status while math ladder progress is pending and clears it on success', async () => {
    let resolveProgress;
    getPostMathProgress.mockReturnValueOnce(new Promise(resolve => { resolveProgress = resolve; }));

    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
    openTab(/Mental Math/);

    expect(screen.getByRole('status').textContent).toContain('Loading math ladder progress');
    expect(screen.queryByRole('alert')).toBeNull();

    await act(async () => {
      resolveProgress({
        multiplication: {
          level: 0,
          label: '1×1-digit',
          atHardest: false,
          currentMastered: false,
          sampleUnit: 'questions',
          levels: [{ level: 0, label: '1×1-digit', samples: 3, accuracy: 0.9, mastered: false }],
          thresholds: { minSamples: 12, targetAccuracy: 0.9 },
        },
      });
    });

    expect(screen.queryByText(/Loading math ladder progress/)).toBeNull();
    expect(screen.getByText(/Level 1 of 1 · 1×1-digit/)).toBeTruthy();
  });

  it('renders a retryable error near Mental Math controls on math-progress failure instead of empty-equivalent data', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const resolvedPayload = await getPostMathProgress();
    getPostMathProgress.mockReset();
    getPostMathProgress
      .mockRejectedValueOnce(new Error('Database unavailable'))
      .mockResolvedValueOnce(resolvedPayload);

    try {
      await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
      openTab(/Mental Math/);

      const alert = await screen.findByRole('alert');
      expect(alert.textContent).toContain('Could not load math ladder progress');
      expect(alert.textContent).toContain('Database unavailable');
      expect(screen.queryByText(/Level 1 of 2 · 1×1-digit/)).toBeNull();

      const retryButton = screen.getByRole('button', { name: 'Retry' });
      await act(async () => { fireEvent.click(retryButton); });

      expect(getPostMathProgress).toHaveBeenCalledTimes(2);
      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
      expect(screen.getByText(/Level 1 of 2 · 1×1-digit/)).toBeTruthy();
      expect(screen.getByText(/Level 3 of 3 · 8 steps/)).toBeTruthy();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('renders the retryable math ladder error in search results and recovers on retry', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const resolvedPayload = await getPostMathProgress();
    getPostMathProgress.mockReset();
    getPostMathProgress
      .mockRejectedValueOnce(new Error('Peer offline'))
      .mockResolvedValueOnce(resolvedPayload);

    try {
      await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
      fireEvent.change(screen.getByRole('searchbox', { name: 'Search drills' }), { target: { value: 'Doubling Chain' } });

      const alert = await screen.findByRole('alert');
      expect(alert.textContent).toContain('Could not load math ladder progress');
      expect(alert.textContent).toContain('Peer offline');

      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });

      expect(getPostMathProgress).toHaveBeenCalledTimes(2);
      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
      expect(screen.getByText(/Level 3 of 3 · 8 steps/)).toBeTruthy();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('treats an empty {} math-progress response as an error rather than silent ready state', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    getPostMathProgress.mockResolvedValueOnce({});

    try {
      await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
      openTab(/Mental Math/);

      const alert = await screen.findByRole('alert');
      expect(alert.textContent).toContain('Could not load math ladder progress');
      expect(alert.textContent).toContain('empty');
      expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('handles actual HTTP 404 fallback by recovering adaptive-preview ladders, normalizing applied-numeracy rungs, and marking unavailable active non-legacy ladders', async () => {
    const actualApi = await vi.importActual('../../../services/apiMeatspace.js');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const target = String(url);
      const jsonResponse = (body, status = 200) => ({
        ok: status >= 200 && status < 300,
        status,
        headers: { get: () => 'application/json' },
        json: async () => body,
      });
      if (target.endsWith('/meatspace/post/math-progress')) {
        return jsonResponse({ error: 'Not found' }, 404);
      }
      if (target.endsWith('/meatspace/post/multiplication-progress')) {
        return jsonResponse({
          level: 0,
          label: '1×1-digit',
          atHardest: false,
          currentMastered: false,
          levels: [{ level: 0, label: '1×1-digit', samples: 5, accuracy: 0.8, mastered: false }],
          thresholds: { minSamples: 12, targetAccuracy: 0.9 },
        });
      }
      if (target.endsWith('/meatspace/post/powers-progress')) {
        return jsonResponse({
          level: 0,
          label: 'Powers of 2 — recall table',
          atHardest: false,
          currentMastered: false,
          levels: [{ level: 0, label: 'Powers of 2 — recall table', samples: 4, accuracy: 0.75, mastered: false }],
          thresholds: { minSamples: 12, targetAccuracy: 0.9 },
        });
      }
      if (target.endsWith('/meatspace/post/adaptive-preview')) {
        return jsonResponse({
          enabled: false,
          drills: {
            'doubling-chain': {
              ladder: true,
              type: 'doubling-chain',
              level: 1,
              label: '6 steps',
              atHardest: false,
              currentMastered: false,
              levels: [
                { level: 0, label: '4 steps', mastered: true },
                { level: 1, label: '6 steps', samples: 2, accuracy: 0.9, completion: 1, mastered: false },
              ],
              thresholds: { minSamples: 3, targetAccuracy: 0.9, minCompletion: 0.75 },
            },
            'applied-numeracy': {
              ladder: true,
              type: 'applied-numeracy',
              level: 1,
              difficulty: 2,
              label: 'Level 2',
              atHardest: false,
              currentMastered: false,
              // Legacy 1-based rung IDs from getAppliedNumeracyProgress
              levels: [
                { level: 1, samples: 3, accuracy: 0.9, completion: 1, mastered: true },
                { level: 2, samples: 2, accuracy: 0.85, completion: 1, mastered: false },
                { level: 3, samples: 0, accuracy: 0, completion: 0, mastered: false },
              ],
              thresholds: { minSamples: 3, targetAccuracy: 0.8, minCompletion: 0.75 },
            },
            // Non-ladder adaptive entry (e.g. legacy server had progressive off or lacked ladder)
            estimation: {
              applied: false,
              field: 'tolerancePct',
              from: 20,
              to: 20,
              reason: 'insufficient-samples',
            },
          },
        });
      }
      throw new Error(`Unexpected fetch URL: ${target}`);
    });
    getPostMathProgress.mockImplementation((opts) => actualApi.getPostMathProgress(opts));

    try {
      await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
      openTab(/Mental Math/);

      // Legacy multiplication + powers ladders render with answered questions.
      expect(await screen.findByText(/Level 1 of 1 · 1×1-digit/)).toBeTruthy();
      expect(screen.getByText(/5\/12 answered questions/)).toBeTruthy();
      expect(screen.getByText(/4\/12 answered questions/)).toBeTruthy();

      // Non-legacy ladders recovered from /post/adaptive-preview render with qualifying runs
      // and normalized 0-based applied-numeracy rung stats.
      expect(screen.getByText(/Level 2 of 2 · 6 steps/)).toBeTruthy();
      expect(screen.getByText(/Level 2 of 3 · Level 2/)).toBeTruthy();
      expect(screen.getByText(/2\/3 qualifying runs · 85%\/80% accuracy/)).toBeTruthy();

      // Active non-legacy ladders missing from the fallback (estimation, serial-subtraction)
      // display explicit unavailable notices instead of silently hiding managed knobs.
      expect(screen.getByText(/Some math ladder progress is unavailable from this server/)).toBeTruthy();
      expect(screen.getByText(/Ladder progress unavailable from this server\. Tolerance % is managed automatically/)).toBeTruthy();
      expect(screen.getByText(/Ladder progress unavailable from this server\. Steps and Subtract By are managed automatically/)).toBeTruthy();
      expect(screen.queryByLabelText('Tolerance %')).toBeNull();
      expect(screen.queryByLabelText('Subtract By')).toBeNull();

      // Search results show the same explicit unavailable notice for the missing active ladder.
      fireEvent.change(screen.getByRole('searchbox', { name: 'Search drills' }), { target: { value: 'Estimation' } });
      expect(screen.getByText(/Some math ladder progress is unavailable from this server/)).toBeTruthy();
      expect(screen.getByText(/Ladder progress unavailable from this server\. Tolerance % is managed automatically/)).toBeTruthy();

      // Turning Progressive off reveals the manual field and clears the unavailable notice for Estimation.
      fireEvent.click(screen.getByRole('switch', { name: 'Progressive difficulty — Estimation' }));
      expect(screen.getByLabelText('Tolerance %')).toBeTruthy();
      expect(screen.queryByText(/Ladder progress unavailable from this server\. Tolerance %/)).toBeNull();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('cognitive drills default to Progressive on — n-back hides its knobs and shows its rung', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
    openTab(/Cognitive/);
    const toggle = screen.getByRole('switch', { name: 'Progressive difficulty — N-Back' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByText('Stimulus (ms)')).toBeNull();
    await waitFor(() => expect(getPostCognitiveProgress).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByText(/Level 2 of 3 · 2-back @ 2500ms/)).toBeTruthy());
    expect(screen.getByText(/2\/3 qualifying runs/)).toBeTruthy();
    expect(screen.getByText(/1 incomplete excluded/)).toBeTruthy();
    expect(screen.getByText('Sequence Length')).toBeTruthy();
  });

  it('turning n-back Progressive off exposes the Stimulus (ms) knob and persists progressive=false', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
    openTab(/Cognitive/);
    fireEvent.click(screen.getByRole('switch', { name: 'Progressive difficulty — N-Back' }));
    expect(screen.getByText('Stimulus (ms)')).toBeTruthy();
    await saveConfig();
    expect(updatePostConfig).toHaveBeenCalled();
    expect(updatePostConfig.mock.calls[0][0].cognitive.drillTypes['n-back'].progressive).toBe(false);
  });

  it('manual Stroop and mental-rotation modes expose meaningful difficulty knobs', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
    openTab(/Cognitive/);
    fireEvent.click(screen.getByRole('switch', { name: 'Progressive difficulty — Stroop' }));
    fireEvent.click(screen.getByRole('switch', { name: 'Progressive difficulty — Mental Rotation' }));
    expect(screen.getByText('Conflicting Trials (%)')).toBeTruthy();
    expect(screen.getByText('Rotation Range')).toBeTruthy();
    expect(screen.getByText('Answer Options')).toBeTruthy();

    await saveConfig();
    expect(updatePostConfig).toHaveBeenCalled();
    const cognitive = updatePostConfig.mock.calls[0][0].cognitive.drillTypes;
    expect(cognitive.stroop).toMatchObject({ progressive: false, incongruentPct: 75 });
    expect(cognitive['mental-rotation']).toMatchObject({ progressive: false, rotationComplexity: 3, optionCount: 4 });
  });

  describe('cognitive "How it works" preview', () => {
    it('offers the preview for every cognitive drill type, enabled or not', async () => {
      const noCognitive = { ...config, cognitive: { enabled: true, drillTypes: { 'n-back': { enabled: false } } } };
      await renderConfig(<PostDrillConfig config={noCognitive} onSaved={vi.fn()} onBack={vi.fn()} />);
      openTab(/Cognitive/);
      expect(screen.getByRole('switch', { name: 'N-Back' }).getAttribute('aria-checked')).toBe('false');
      for (const type of COGNITIVE_DRILL_TYPES) {
        expect(screen.getByRole('button', { name: `How ${DRILL_LABELS[type]} works` })).toBeTruthy();
      }
    });

    it('COGNITIVE_LADDER_TYPES matches exactly the drills that expose a Progressive toggle', async () => {
      const allOn = {
        ...config,
        cognitive: {
          enabled: true,
          drillTypes: Object.fromEntries(COGNITIVE_DRILL_TYPES.map(t => [t, { enabled: true }])),
        },
      };
      await renderConfig(<PostDrillConfig config={allOn} onSaved={vi.fn()} onBack={vi.fn()} />);
      openTab(/Cognitive/);
      const laddered = COGNITIVE_DRILL_TYPES.filter(type =>
        screen.queryByRole('switch', { name: `Progressive difficulty — ${DRILL_LABELS[type]}` }) != null);
      expect(laddered.sort()).toEqual([...COGNITIVE_LADDER_TYPES].sort());
    });

    it('teaches the progressive ladder rung, not the stored knobs', async () => {
      getPostCognitiveProgress.mockResolvedValue({
        'n-back': { type: 'n-back', level: 2, label: '3-back @ 2500ms', levels: [], config: { n: 3, stimulusMs: 2500 } },
      });
      const laggedConfig = { ...config, cognitive: { enabled: true, drillTypes: { 'n-back': { enabled: true, n: 1 } } } };
      await renderConfig(<PostDrillConfig config={laggedConfig} onSaved={vi.fn()} onBack={vi.fn()} />);
      openTab(/Cognitive/);
      await waitFor(() => expect(getPostCognitiveProgress).toHaveBeenCalled());

      fireEvent.click(screen.getByRole('button', { name: 'How N-Back works' }));
      expect(screen.getByText(/catch when one repeats from 3 steps earlier/i)).toBeTruthy();
      expect(screen.queryByText(/repeats from 1 step earlier/i)).toBeNull();
    });

    it('opens the how-to card with the drill\'s CURRENT draft config once progressive is off, and closes again', async () => {
      await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
      openTab(/Cognitive/);
      fireEvent.click(screen.getByRole('switch', { name: 'Progressive difficulty — N-Back' }));
      fireEvent.change(screen.getByLabelText('N (steps back)'), { target: { value: '4' } });

      fireEvent.click(screen.getByRole('button', { name: 'How N-Back works' }));
      expect(screen.getByText(/catch when one repeats from 4 steps earlier/i)).toBeTruthy();
      expect(screen.queryByRole('button', { name: /start drill/i })).toBeNull();

      fireEvent.click(screen.getByRole('button', { name: /got it/i }));
      expect(screen.queryByText(/catch when one repeats from 4 steps earlier/i)).toBeNull();
    });
  });

  it('toggling Adaptive on persists enabled=true', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
    openTab(/Mental Math/);
    fireEvent.click(screen.getByRole('switch', { name: 'Adaptive difficulty' }));
    await saveConfig();
    expect(updatePostConfig).toHaveBeenCalled();
    expect(updatePostConfig.mock.calls[0][0].adaptive).toEqual({ enabled: true });
  });

  it('defaults the Daily Reminder toggle to off, hides the time picker, and persists off on save', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
    const toggle = screen.getByRole('switch', { name: 'Daily reminder' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByLabelText('Remind me at')).toBeNull();
    await saveConfig();
    expect(updatePostConfig).toHaveBeenCalled();
    expect(updatePostConfig.mock.calls[0][0].reminder).toEqual({ enabled: false, time: '09:00' });
  });

  it('enabling the Daily Reminder reveals the time picker and persists the chosen time', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
    fireEvent.click(screen.getByRole('switch', { name: 'Daily reminder' }));
    const timeInput = screen.getByLabelText('Remind me at');
    fireEvent.change(timeInput, { target: { value: '18:30' } });
    await saveConfig();
    expect(updatePostConfig).toHaveBeenCalled();
    expect(updatePostConfig.mock.calls[0][0].reminder).toEqual({ enabled: true, time: '18:30' });
  });

  it('reflects a saved reminder.enabled=true with its stored time', async () => {
    const withReminder = { ...config, reminder: { enabled: true, time: '20:15' } };
    await renderConfig(<PostDrillConfig config={withReminder} onSaved={vi.fn()} onBack={vi.fn()} />);
    expect(screen.getByRole('switch', { name: 'Daily reminder' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByLabelText('Remind me at').value).toBe('20:15');
  });

  describe('presets', () => {
    it('"Balanced daily" enables 2 math + 2 cognitive drills, turns cognitive on, and turns LLM off', async () => {
      await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
      fireEvent.click(screen.getByText('Balanced daily'));

      openTab(/Mental Math/);
      expect(screen.getByRole('switch', { name: 'Multiplication' }).getAttribute('aria-checked')).toBe('true');
      expect(screen.getByRole('switch', { name: 'Estimation' }).getAttribute('aria-checked')).toBe('true');
      expect(screen.getByRole('switch', { name: 'Doubling Chain' }).getAttribute('aria-checked')).toBe('false');

      openTab(/Cognitive/);
      expect(screen.getByRole('switch', { name: 'N-Back' }).getAttribute('aria-checked')).toBe('true');
      expect(screen.getByRole('switch', { name: 'Stroop' }).getAttribute('aria-checked')).toBe('true');
      expect(screen.getByRole('switch', { name: 'Digit Span' }).getAttribute('aria-checked')).toBe('false');
      expect(screen.getByRole('switch', { name: 'Cognitive drills' }).getAttribute('aria-checked')).toBe('true');

      openTab(/AI Drills/);
      expect(screen.getByRole('switch', { name: 'Wit & Memory (LLM) drills' }).getAttribute('aria-checked')).toBe('false');
      expect(screen.queryByText('AI Provider')).toBeNull();

      await saveConfig();
      expect(updatePostConfig).toHaveBeenCalled();
      const payload = updatePostConfig.mock.calls[0][0];
      expect(payload.mentalMath.drillTypes.multiplication.enabled).toBe(true);
      expect(payload.mentalMath.drillTypes.estimation.enabled).toBe(true);
      expect(payload.mentalMath.drillTypes['doubling-chain'].enabled).toBe(false);
      expect(payload.cognitive.enabled).toBe(true);
      expect(payload.cognitive.drillTypes['n-back'].enabled).toBe(true);
      expect(payload.cognitive.drillTypes['stroop'].enabled).toBe(true);
      expect(payload.cognitive.drillTypes['digit-span'].enabled).toBe(false);
      expect(payload.llmDrills.enabled).toBe(false);
    });

    it('"Math focus" enables every math drill and turns cognitive + LLM off', async () => {
      await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
      fireEvent.click(screen.getByText('Math focus'));

      openTab(/Mental Math/);
      for (const label of ['Doubling Chain', 'Serial Subtraction', 'Multiplication', 'Powers', 'Estimation']) {
        expect(screen.getByRole('switch', { name: label }).getAttribute('aria-checked')).toBe('true');
      }
      openTab(/Cognitive/);
      expect(screen.getByRole('switch', { name: 'Cognitive drills' }).getAttribute('aria-checked')).toBe('false');
      openTab(/AI Drills/);
      expect(screen.getByRole('switch', { name: 'Wit & Memory (LLM) drills' }).getAttribute('aria-checked')).toBe('false');
    });

    it('"Cognitive focus" disables all math drills and enables every cognitive drill', async () => {
      await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
      fireEvent.click(screen.getByText('Cognitive focus'));

      openTab(/Mental Math/);
      expect(screen.getByRole('switch', { name: 'Multiplication' }).getAttribute('aria-checked')).toBe('false');
      openTab(/Cognitive/);
      expect(screen.getByRole('switch', { name: 'Cognitive drills' }).getAttribute('aria-checked')).toBe('true');
      for (const label of ['N-Back', 'Digit Span', 'Stroop', 'Schulte Table', 'Mental Rotation', 'Reaction Time']) {
        expect(screen.getByRole('switch', { name: label }).getAttribute('aria-checked')).toBe('true');
      }
      openTab(/AI Drills/);
      expect(screen.getByRole('switch', { name: 'Wit & Memory (LLM) drills' }).getAttribute('aria-checked')).toBe('false');
    });

    it('"Everything (local-only)" enables every math + cognitive drill but never LLM', async () => {
      await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
      fireEvent.click(screen.getByText('Everything (local-only)'));

      openTab(/Mental Math/);
      expect(screen.getByRole('switch', { name: 'Powers' }).getAttribute('aria-checked')).toBe('true');
      openTab(/Cognitive/);
      expect(screen.getByRole('switch', { name: 'Mental Rotation' }).getAttribute('aria-checked')).toBe('true');
      expect(screen.getByRole('switch', { name: 'Cognitive drills' }).getAttribute('aria-checked')).toBe('true');
      openTab(/AI Drills/);
      expect(screen.getByRole('switch', { name: 'Wit & Memory (LLM) drills' }).getAttribute('aria-checked')).toBe('false');
    });
  });

  describe('per-group enable/disable-all', () => {
    it('Mental Math "Enable all" / "Disable all" toggle every math drill', async () => {
      await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
      openTab(/Mental Math/);
      fireEvent.click(screen.getByLabelText('Enable all Mental Math drills'));
      for (const label of ['Doubling Chain', 'Serial Subtraction', 'Multiplication', 'Powers', 'Estimation']) {
        expect(screen.getByRole('switch', { name: label }).getAttribute('aria-checked')).toBe('true');
      }
      fireEvent.click(screen.getByLabelText('Disable all Mental Math drills'));
      for (const label of ['Doubling Chain', 'Serial Subtraction', 'Multiplication', 'Powers', 'Estimation']) {
        expect(screen.getByRole('switch', { name: label }).getAttribute('aria-checked')).toBe('false');
      }
    });

    it('Cognitive "Enable all" / "Disable all" toggle every cognitive drill', async () => {
      await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
      openTab(/Cognitive/);
      fireEvent.click(screen.getByLabelText('Enable all Cognitive drills'));
      expect(screen.getByRole('switch', { name: 'Digit Span' }).getAttribute('aria-checked')).toBe('true');
      fireEvent.click(screen.getByLabelText('Disable all Cognitive drills'));
      expect(screen.getByRole('switch', { name: 'Digit Span' }).getAttribute('aria-checked')).toBe('false');
    });

    it('Cognitive "Enable all" also turns the domain toggle on when a preset had turned it off', async () => {
      await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
      fireEvent.click(screen.getByText('Math focus'));
      openTab(/Cognitive/);
      expect(screen.getByRole('switch', { name: 'Cognitive drills' }).getAttribute('aria-checked')).toBe('false');
      fireEvent.click(screen.getByLabelText('Enable all Cognitive drills'));
      expect(screen.getByRole('switch', { name: 'Cognitive drills' }).getAttribute('aria-checked')).toBe('true');
      expect(screen.getByRole('switch', { name: 'Digit Span' }).getAttribute('aria-checked')).toBe('true');
      await saveConfig();
      expect(updatePostConfig).toHaveBeenCalled();
      const payload = updatePostConfig.mock.calls[0][0];
      expect(payload.cognitive.enabled).toBe(true);
      expect(payload.cognitive.drillTypes['digit-span'].enabled).toBe(true);
    });

    it('Cognitive "Disable all" leaves the domain toggle alone', async () => {
      await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
      openTab(/Cognitive/);
      expect(screen.getByRole('switch', { name: 'Cognitive drills' }).getAttribute('aria-checked')).toBe('true');
      fireEvent.click(screen.getByLabelText('Disable all Cognitive drills'));
      expect(screen.getByRole('switch', { name: 'Cognitive drills' }).getAttribute('aria-checked')).toBe('true');
    });

    it('LLM "Enable all" is blocked without a chosen provider — no toggles flip, an error toast fires', async () => {
      const toastModule = await import('../../ui/Toast');
      await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
      openTab(/AI Drills/);
      fireEvent.click(screen.getByLabelText('Enable all LLM drills'));
      expect(screen.getByRole('switch', { name: 'Reframe' }).getAttribute('aria-checked')).toBe('false');
      expect(toastModule.default.error).toHaveBeenCalled();
    });

    it('a blocked LLM "Enable all" reveals the collapsed LLM section so the provider picker is visible', async () => {
      await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
      fireEvent.click(screen.getByText('Balanced daily'));
      openTab(/AI Drills/);
      expect(screen.queryByText('AI Provider')).toBeNull();
      fireEvent.click(screen.getByLabelText('Enable all LLM drills'));
      expect(screen.getByRole('tab', { name: /AI Drills/ }).getAttribute('aria-selected')).toBe('true');
      expect(screen.getByText('AI Provider')).toBeTruthy();
      expect(screen.getByRole('switch', { name: 'Reframe' }).getAttribute('aria-checked')).toBe('false');
    });

    it('LLM "Enable all" enables every LLM drill once a provider is chosen', async () => {
      getProviders.mockResolvedValue({
        providers: [{ id: 'prov-1', name: 'Test Provider', type: 'api', enabled: true, models: [] }],
      });
      await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
      openTab(/AI Drills/);
      await waitFor(() => expect(getProviders).toHaveBeenCalled());
      const providerSelect = screen.getByLabelText('Provider');
      await waitFor(() => expect(providerSelect.querySelectorAll('option')).toHaveLength(3));
      fireEvent.change(providerSelect, { target: { value: 'prov-1' } });
      fireEvent.click(screen.getByLabelText('Enable all LLM drills'));
      expect(screen.getByRole('switch', { name: 'Reframe' }).getAttribute('aria-checked')).toBe('true');
      fireEvent.click(screen.getByLabelText('Disable all LLM drills'));
      expect(screen.getByRole('switch', { name: 'Reframe' }).getAttribute('aria-checked')).toBe('false');
    });

    it('LLM "Enable all" also turns the LLM domain toggle back on when it was off', async () => {
      getProviders.mockResolvedValue({
        providers: [{ id: 'prov-1', name: 'Test Provider', type: 'api', enabled: true, models: [] }],
      });
      await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
      openTab(/AI Drills/);
      await waitFor(() => expect(getProviders).toHaveBeenCalled());
      const providerSelect = screen.getByLabelText('Provider');
      await waitFor(() => expect(providerSelect.querySelectorAll('option')).toHaveLength(3));
      fireEvent.change(providerSelect, { target: { value: 'prov-1' } });
      fireEvent.click(screen.getByRole('switch', { name: 'Wit & Memory (LLM) drills' }));
      expect(screen.getByRole('switch', { name: 'Wit & Memory (LLM) drills' }).getAttribute('aria-checked')).toBe('false');
      fireEvent.click(screen.getByLabelText('Enable all LLM drills'));
      expect(screen.getByRole('switch', { name: 'Wit & Memory (LLM) drills' }).getAttribute('aria-checked')).toBe('true');
      expect(screen.getByRole('switch', { name: 'Reframe' }).getAttribute('aria-checked')).toBe('true');
    });
  });
});

describe('PostDrillConfig cognitive pair constraints (#9460)', () => {
  const invalidConfig = {
    ...config,
    cognitive: {
      enabled: true,
      drillTypes: { 'reaction-time': { enabled: true, mode: 'simple', count: 15, minDelayMs: 5000, maxDelayMs: 300, choices: 3 } },
    },
  };

  it('switches to the Cognitive tab and shows the inline alert when Save fails on a hidden tab', async () => {
    await renderConfig(<PostDrillConfig config={invalidConfig} onSaved={vi.fn()} onBack={vi.fn()} />);
    // Starts on General tab — alert is on the hidden Cognitive tab.
    expect(screen.getByRole('tab', { name: /^General$/ }).getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByRole('alert')).toBeNull();

    await saveConfig();

    expect(updatePostConfig).not.toHaveBeenCalled();
    expect(screen.getByRole('tab', { name: /Cognitive/ }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('alert').textContent).toBe('Max Delay (ms) must be at least Min Delay (ms) (5000)');
  });

  it('raises the dependent field minimum to the paired value and allows Save once valid', async () => {
    await renderConfig(<PostDrillConfig config={invalidConfig} onSaved={vi.fn()} onBack={vi.fn()} />);
    openTab(/Cognitive/);
    const maxInput = screen.getByLabelText('Max Delay (ms)');
    expect(maxInput.getAttribute('min')).toBe('5000');
    fireEvent.change(maxInput, { target: { value: '6000' } });
    expect(screen.queryByRole('alert')).toBeNull();
    await saveConfig();
    expect(updatePostConfig).toHaveBeenCalledTimes(1);
  });

  describe('unsaved-changes guard', () => {
    const navigateAway = (router) => act(async () => { await router.navigate('/away'); });

    it('leaves immediately when nothing changed', async () => {
      const onBack = vi.fn();
      const { router } = await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={onBack} />);
      expect(screen.queryByText('Unsaved changes')).toBeNull();
      fireEvent.click(screen.getByLabelText('Back'));
      expect(onBack).toHaveBeenCalledTimes(1);
      await navigateAway(router);
      expect(await screen.findByText('away page')).toBeTruthy();
    });

    it('confirms before Back discards an edit', async () => {
      const onBack = vi.fn();
      await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={onBack} />);
      fireEvent.click(screen.getByRole('switch', { name: 'Daily reminder' }));
      expect(screen.getByText('Unsaved changes')).toBeTruthy();
      fireEvent.click(screen.getByLabelText('Back'));
      expect(onBack).not.toHaveBeenCalled();
      fireEvent.click(screen.getByText('Keep editing'));
      expect(onBack).not.toHaveBeenCalled();
      fireEvent.click(screen.getByLabelText('Back'));
      fireEvent.click(screen.getByText('Discard'));
      expect(onBack).toHaveBeenCalledTimes(1);
    });

    it('parks router navigation while dirty and lets it through on discard', async () => {
      const { router } = await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
      fireEvent.click(screen.getByRole('switch', { name: 'Daily reminder' }));
      await navigateAway(router);
      expect(screen.queryByText('away page')).toBeNull();
      fireEvent.click(await screen.findByText('Discard'));
      expect(await screen.findByText('away page')).toBeTruthy();
    });

    it('is clean again after a successful save', async () => {
      updatePostConfig.mockResolvedValue(config);
      const onBack = vi.fn();
      await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={onBack} />);
      fireEvent.click(screen.getByRole('switch', { name: 'Daily reminder' }));
      await saveConfig();
      expect(screen.queryByText('Unsaved changes')).toBeNull();
      fireEvent.click(screen.getByLabelText('Back'));
      expect(onBack).toHaveBeenCalledTimes(1);
    });
  });

  it('keeps executive-control drills opt-in by default and toggles the pack together', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
    openTab(/Cognitive/);
    const packToggle = screen.getByRole('switch', { name: 'Executive-control pack' });
    expect(packToggle.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(packToggle);
    expect(packToggle.getAttribute('aria-checked')).toBe('true');
    await saveConfig();

    const saved = updatePostConfig.mock.calls[0][0].cognitive.drillTypes;
    expect(saved['task-switching'].enabled).toBe(true);
    expect(saved['go-no-go'].enabled).toBe(true);
    expect(saved.flanker.enabled).toBe(true);

    fireEvent.click(packToggle);
    expect(packToggle.getAttribute('aria-checked')).toBe('false');
    await saveConfig();

    const savedOff = updatePostConfig.mock.calls[1][0].cognitive.drillTypes;
    expect(savedOff['task-switching'].enabled).toBe(false);
    expect(savedOff['go-no-go'].enabled).toBe(false);
    expect(savedOff.flanker.enabled).toBe(false);
  });

  describe('tab query parameter', () => {
    it('opens the Cognitive tab when loaded with /post/config?tab=cognitive', async () => {
      await renderConfig(
        <PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />,
        { initialEntry: '/post/config?tab=cognitive' },
      );

      expect(screen.getByRole('tab', { name: /Cognitive/ }).getAttribute('aria-selected')).toBe('true');
      expect(screen.getByRole('tab', { name: /^General$/ }).getAttribute('aria-selected')).toBe('false');
      expect(screen.getByRole('switch', { name: 'Executive-control pack' })).toBeTruthy();
    });

    it('falls back to General when tab query parameter is invalid or empty', async () => {
      for (const initialEntry of ['/post/config?tab=unknown', '/post/config?tab=']) {
        const { unmount } = await renderConfig(
          <PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />,
          { initialEntry },
        );

        expect(screen.getByRole('tab', { name: /^General$/ }).getAttribute('aria-selected')).toBe('true');
        expect(screen.getByText('Session Composition')).toBeTruthy();
        unmount();
      }
    });

    it('defaults to General on bare /post/config and syncs when searchParams changes', async () => {
      const { router } = await renderConfig(
        <PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />,
      );

      expect(screen.getByRole('tab', { name: /^General$/ }).getAttribute('aria-selected')).toBe('true');

      await act(async () => { await router.navigate('/post/config?tab=cognitive'); });
      expect(screen.getByRole('tab', { name: /Cognitive/ }).getAttribute('aria-selected')).toBe('true');
      expect(screen.getByRole('switch', { name: 'Executive-control pack' })).toBeTruthy();

      await act(async () => { await router.navigate('/post/config'); });
      expect(screen.getByRole('tab', { name: /^General$/ }).getAttribute('aria-selected')).toBe('true');
    });

    it('does not trigger unsaved-changes guard when manually switching tabs with dirty state', async () => {
      await renderConfig(
        <PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />,
        { initialEntry: '/post/config?tab=cognitive' },
      );

      fireEvent.click(screen.getByRole('switch', { name: 'Executive-control pack' }));
      expect(screen.getByText('Unsaved changes')).toBeTruthy();

      openTab(/^General$/);
      expect(screen.getByRole('tab', { name: /^General$/ }).getAttribute('aria-selected')).toBe('true');
      expect(screen.queryByText('Discard your unsaved drill configuration changes?')).toBeNull();
    });
  });
});
