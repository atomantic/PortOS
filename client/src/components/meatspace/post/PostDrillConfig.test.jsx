import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from '../../../lib/router/index.js';

vi.mock('../../../services/apiMeatspace.js', () => ({
  updatePostConfig: vi.fn(),
  getPostAdaptivePreview: vi.fn(),
  getPostMultiplicationProgress: vi.fn(),
  getPostPowersProgress: vi.fn(),
  getPostCognitiveProgress: vi.fn(),
  getMemoryItems: vi.fn(),
}));
vi.mock('../../../services/apiProviders.js', () => ({
  getProviders: vi.fn(),
}));
vi.mock('../../ui/Toast');

import PostDrillConfig from './PostDrillConfig';
import {
  updatePostConfig,
  getPostAdaptivePreview,
  getPostMultiplicationProgress,
  getPostPowersProgress,
  getPostCognitiveProgress,
  getMemoryItems,
} from '../../../services/apiMeatspace.js';
import { getProviders } from '../../../services/apiProviders.js';
import { LLM_DRILL_TYPES, DRILL_LABELS, COGNITIVE_DRILL_TYPES, COGNITIVE_LADDER_TYPES } from './constants';

// The generatable LLM drill types + labels, imported from the client constant
// (itself a re-export of the server's LLM_DRILL_TYPES in
// server/lib/post/postDrillTypes.js) — NOT a hardcoded parallel copy, so this test
// can't stay green against a stale list if a drill type is ever
// added/removed/relabeled.
const ALL_LLM_TYPES = LLM_DRILL_TYPES;
// The 5 legacy drills that ship enabled by default (server DEFAULT_CONFIG);
// everything else in ALL_LLM_TYPES is newly-exposed and defaults to opt-in.
const LEGACY_ENABLED_TYPES = ['pun-wordplay', 'word-association', 'story-recall', 'verbal-fluency', 'wit-comeback'];
const NEWLY_EXPOSED_TYPES = ALL_LLM_TYPES.filter(t => !LEGACY_ENABLED_TYPES.includes(t));

// Mirrors the server DEFAULT_CONFIG: only the 5 legacy LLM drills ship enabled.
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
  getPostMultiplicationProgress.mockResolvedValue({
    level: 0,
    label: '1×1-digit',
    atHardest: false,
    currentMastered: false,
    levels: [
      { level: 0, label: '1×1-digit', mastered: false },
      { level: 1, label: '1×2-digit', mastered: false },
    ],
    thresholds: { minSamples: 12, targetAccuracy: 0.9 },
    windowDays: 30,
  });
  getPostPowersProgress.mockResolvedValue({
    level: 0,
    label: 'Powers of 2 — recall table',
    atHardest: false,
    currentMastered: false,
    levels: [
      { level: 0, label: 'Powers of 2 — recall table', mastered: false },
      { level: 1, label: 'Small squares & cubes', mastered: false },
    ],
    thresholds: { minSamples: 12, targetAccuracy: 0.9 },
    windowDays: 30,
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

// Render + settle the mount-effect fetches (providers, adaptive preview,
// multiplication + cognitive progress) inside act — the mocks are pre-resolved
// promises, so one microtask flush drains every pending .then before the
// test's own interactions begin.
async function renderConfig(ui) {
  // The unsaved-changes guard needs a data router (useBlocker).
  const router = createMemoryRouter([
    { path: '/post/config', element: ui },
    { path: '/away', element: <div>away page</div> },
  ], { initialEntries: ['/post/config'] });
  const result = render(<RouterProvider router={router} />);
  await act(async () => {});
  return { ...result, router };
}

async function saveConfig() {
  await act(async () => { fireEvent.click(screen.getByText('Save')); });
}

describe('PostDrillConfig', () => {
  it('persists Applied Numeracy complexity and scenario family settings', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Complexity Level'), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText('Scenario Family'), { target: { value: 'unit' } });

    await saveConfig();

    expect(updatePostConfig.mock.calls[0][0].mentalMath.drillTypes['applied-numeracy']).toMatchObject({
      difficulty: 3,
      family: 'unit',
    });
  });

  it('renders a card for every one of the 14 LLM drill types', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
    for (const type of ALL_LLM_TYPES) {
      expect(screen.getByText(DRILL_LABELS[type])).toBeTruthy();
    }
  });

  it('groups LLM drills under Wordplay / Verbal Agility / Imagination headers', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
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
    // Every type is persisted so the config never silently omits a card the user saw.
    expect(Object.keys(saved).sort()).toEqual([...ALL_LLM_TYPES].sort());
    // The 5 legacy drills stay enabled...
    for (const t of LEGACY_ENABLED_TYPES) {
      expect(saved[t].enabled).toBe(true);
    }
    // ...and the newly-exposed drills default to disabled (opt-in).
    for (const t of NEWLY_EXPOSED_TYPES) {
      expect(saved[t].enabled).toBe(false);
    }
  });

  it('saves goals and sessionModules (issue #2100)', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
    // Set a streak-target goal, then include AI drills in composed sessions.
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
    // Toggle the "What If?" card (a previously-inaccessible imagination drill) on.
    fireEvent.click(screen.getByRole('switch', { name: 'What If?' }));
    await saveConfig();
    expect(updatePostConfig).toHaveBeenCalled();

    const saved = updatePostConfig.mock.calls[0][0].llmDrills.drillTypes;
    expect(saved['what-if'].enabled).toBe(true);
    // A sibling imagination drill left untouched stays disabled.
    expect(saved['reframe'].enabled).toBe(false);
  });

  it('preserves a saved new-type entry that is active by presence (no enabled field)', async () => {
    // A config where a newly-exposed drill is present but omits `enabled` —
    // the launcher treats this as active (enabled !== false). Seeding must not
    // silently disable it via the opt-in default.
    const withPresentNewType = {
      ...config,
      llmDrills: {
        ...config.llmDrills,
        drillTypes: { ...config.llmDrills.drillTypes, 'what-if': { count: 3 } },
      },
    };
    await renderConfig(<PostDrillConfig config={withPresentNewType} onSaved={vi.fn()} onBack={vi.fn()} />);
    expect(screen.getByRole('switch', { name: 'What If?' }).getAttribute('aria-checked')).toBe('true');
    await saveConfig();
    expect(updatePostConfig).toHaveBeenCalled();
    expect(updatePostConfig.mock.calls[0][0].llmDrills.drillTypes['what-if'].enabled).toBe(true);
  });

  it('exposes toggles as accessible switches reflecting on/off state', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
    // Legacy enabled drill → switch checked; newly-exposed drill → unchecked.
    expect(screen.getByRole('switch', { name: 'Pun & Wordplay' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('switch', { name: 'Reframe' }).getAttribute('aria-checked')).toBe('false');
  });

  it('defaults the Adaptive difficulty toggle to off and persists it on save', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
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
    // Multiplication defaults to the progressive ladder (which supersedes the
    // adaptive badge on that card); turn it off here so the adaptive preview is
    // what renders for this test.
    const withAdaptive = {
      ...config,
      mentalMath: { drillTypes: { multiplication: { enabled: true, count: 10, progressive: false } } },
      adaptive: { enabled: true },
    };
    await renderConfig(<PostDrillConfig config={withAdaptive} onSaved={vi.fn()} onBack={vi.fn()} />);
    expect(screen.getByRole('switch', { name: 'Adaptive difficulty' }).getAttribute('aria-checked')).toBe('true');
    await waitFor(() => expect(getPostAdaptivePreview).toHaveBeenCalled());
    // The enabled multiplication card surfaces the effective (adapted) difficulty.
    await waitFor(() => expect(screen.getByText(/max digits 2 → 3 \(harder\)/)).toBeTruthy());
  });

  it('labels the estimation hardest boundary by difficulty, not numeric max', async () => {
    // For estimation, lower tolerance is harder — so the hardest boundary carries
    // the MINIMUM tolerance value. The badge must read "hardest", never "at max".
    getPostAdaptivePreview.mockResolvedValue({
      enabled: true,
      drills: {
        estimation: { type: 'estimation', field: 'tolerancePct', from: 3, to: 3, applied: false, score: 96, samples: 6, reason: 'at-hardest' },
      },
    });
    const withAdaptive = {
      ...config,
      mentalMath: { drillTypes: { ...config.mentalMath.drillTypes, estimation: { enabled: true, tolerancePct: 3 } } },
      adaptive: { enabled: true },
    };
    await renderConfig(<PostDrillConfig config={withAdaptive} onSaved={vi.fn()} onBack={vi.fn()} />);
    await waitFor(() => expect(getPostAdaptivePreview).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByText(/hardest tolerance % 3/)).toBeTruthy());
    expect(screen.queryByText(/at max tolerance/)).toBeNull();
  });

  it('multiplication defaults to Progressive difficulty on, hiding Max Digits and showing the ladder', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
    const toggle = screen.getByRole('switch', { name: 'Progressive difficulty — Multiplication' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    // Max Digits is ignored while progressive is on, so its field is hidden.
    expect(screen.queryByText('Max Digits')).toBeNull();
    // The fetched ladder status renders.
    await waitFor(() => expect(getPostMultiplicationProgress).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByText(/Level 1 of 2 · 1×1-digit/)).toBeTruthy());
  });

  it('toggling Progressive off reveals Max Digits and persists progressive=false', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
    fireEvent.click(screen.getByRole('switch', { name: 'Progressive difficulty — Multiplication' }));
    expect(screen.getByText('Max Digits')).toBeTruthy();
    await saveConfig();
    expect(updatePostConfig).toHaveBeenCalled();
    expect(updatePostConfig.mock.calls[0][0].mentalMath.drillTypes.multiplication.progressive).toBe(false);
  });

  it('powers defaults to its technique ladder and can switch back to manual max exponent', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
    const toggle = screen.getByRole('switch', { name: 'Progressive difficulty — Powers' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByText('Max Exponent')).toBeNull();
    await waitFor(() => expect(getPostPowersProgress).toHaveBeenCalled());
    expect(screen.getByText(/Powers of 2 — recall table/)).toBeTruthy();

    fireEvent.click(toggle);
    expect(screen.getByText('Max Exponent')).toBeTruthy();
    await saveConfig();
    expect(updatePostConfig).toHaveBeenCalled();
    expect(updatePostConfig.mock.calls[0][0].mentalMath.drillTypes.powers.progressive).toBe(false);
  });

  it('cognitive drills default to Progressive on — n-back hides its knobs and shows its rung', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
    const toggle = screen.getByRole('switch', { name: 'Progressive difficulty — N-Back' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    // Progressive on → the ladder-managed knobs (incl. Stimulus) are hidden.
    expect(screen.queryByText('Stimulus (ms)')).toBeNull();
    await waitFor(() => expect(getPostCognitiveProgress).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByText(/Level 2 of 3 · 2-back @ 2500ms/)).toBeTruthy());
    expect(screen.getByText(/2\/3 qualifying runs/)).toBeTruthy();
    expect(screen.getByText(/1 incomplete excluded/)).toBeTruthy();
    // `length` is NOT ladder-managed, so it stays visible + editable even under
    // progressive (only n/stimulusMs are hidden) — the knob is honestly forwarded.
    expect(screen.getByText('Sequence Length')).toBeTruthy();
  });

  it('turning n-back Progressive off exposes the Stimulus (ms) knob and persists progressive=false', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
    fireEvent.click(screen.getByRole('switch', { name: 'Progressive difficulty — N-Back' }));
    expect(screen.getByText('Stimulus (ms)')).toBeTruthy();
    await saveConfig();
    expect(updatePostConfig).toHaveBeenCalled();
    expect(updatePostConfig.mock.calls[0][0].cognitive.drillTypes['n-back'].progressive).toBe(false);
  });

  it('manual Stroop and mental-rotation modes expose meaningful difficulty knobs', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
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

  // Issue #4732 — the first-run how-to card is one-shot per drill type, so the
  // config grid is the durable way back to it (and the only surface that offers
  // one for a drill that is currently switched OFF).
  describe('cognitive "How it works" preview', () => {
    it('offers the preview for every cognitive drill type, enabled or not', async () => {
      const noCognitive = { ...config, cognitive: { enabled: true, drillTypes: { 'n-back': { enabled: false } } } };
      await renderConfig(<PostDrillConfig config={noCognitive} onSaved={vi.fn()} onBack={vi.fn()} />);
      expect(screen.getByRole('switch', { name: 'N-Back' }).getAttribute('aria-checked')).toBe('false');
      // Type list from the canonical constant, not a hardcoded copy — a new
      // cognitive drill must not be able to ship without a way to read its rules.
      for (const type of COGNITIVE_DRILL_TYPES) {
        expect(screen.getByRole('button', { name: `How ${DRILL_LABELS[type]} works` })).toBeTruthy();
      }
    });

    // Drift guard for the COGNITIVE_LADDER_TYPES mirror in constants.js: the
    // launcher's fetch gate and `cognitiveRungPending` both key on it, so if it
    // and this file's per-drill `progressive` flags ever disagree, the how-to
    // card silently goes back to describing the stored knobs.
    it('COGNITIVE_LADDER_TYPES matches exactly the drills that expose a Progressive toggle', async () => {
      // Every cognitive drill switched ON — the three executive-control drills
      // ship disabled, and the Progressive toggle only renders on an enabled card.
      const allOn = {
        ...config,
        cognitive: {
          enabled: true,
          drillTypes: Object.fromEntries(COGNITIVE_DRILL_TYPES.map(t => [t, { enabled: true }])),
        },
      };
      await renderConfig(<PostDrillConfig config={allOn} onSaved={vi.fn()} onBack={vi.fn()} />);
      const laddered = COGNITIVE_DRILL_TYPES.filter(type =>
        screen.queryByRole('switch', { name: `Progressive difficulty — ${DRILL_LABELS[type]}` }) != null);
      expect(laddered.sort()).toEqual([...COGNITIVE_LADDER_TYPES].sort());
    });

    // The DEFAULT configuration: progressive is on, so the server runs the
    // ladder rung's config and IGNORES the stored knobs. The card has to teach
    // the rung, or it explains a different drill than the one about to run.
    it('teaches the progressive ladder rung, not the stored knobs', async () => {
      getPostCognitiveProgress.mockResolvedValue({
        'n-back': { type: 'n-back', level: 2, label: '3-back @ 2500ms', levels: [], config: { n: 3, stimulusMs: 2500 } },
      });
      // Stored `n` is 1; the rung says 3. The card must say 3.
      const laggedConfig = { ...config, cognitive: { enabled: true, drillTypes: { 'n-back': { enabled: true, n: 1 } } } };
      await renderConfig(<PostDrillConfig config={laggedConfig} onSaved={vi.fn()} onBack={vi.fn()} />);
      await waitFor(() => expect(getPostCognitiveProgress).toHaveBeenCalled());

      fireEvent.click(screen.getByRole('button', { name: 'How N-Back works' }));
      expect(screen.getByText(/catch when one repeats from 3 steps earlier/i)).toBeTruthy();
      expect(screen.queryByText(/repeats from 1 step earlier/i)).toBeNull();
    });

    it('opens the how-to card with the drill\'s CURRENT draft config once progressive is off, and closes again', async () => {
      await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
      // Progressive off → the ladder no longer applies and the manual lag knob wins.
      fireEvent.click(screen.getByRole('switch', { name: 'Progressive difficulty — N-Back' }));
      fireEvent.change(screen.getByLabelText('N (steps back)'), { target: { value: '4' } });

      fireEvent.click(screen.getByRole('button', { name: 'How N-Back works' }));
      expect(screen.getByText(/catch when one repeats from 4 steps earlier/i)).toBeTruthy();
      // Preview only: the card is open but no drill runner exists behind it.
      expect(screen.queryByRole('button', { name: /start drill/i })).toBeNull();

      fireEvent.click(screen.getByRole('button', { name: /got it/i }));
      expect(screen.queryByText(/catch when one repeats from 4 steps earlier/i)).toBeNull();
    });
  });

  it('toggling Adaptive on persists enabled=true', async () => {
    await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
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
      expect(screen.getByRole('switch', { name: 'Multiplication' }).getAttribute('aria-checked')).toBe('true');
      expect(screen.getByRole('switch', { name: 'Estimation' }).getAttribute('aria-checked')).toBe('true');
      expect(screen.getByRole('switch', { name: 'Doubling Chain' }).getAttribute('aria-checked')).toBe('false');
      expect(screen.getByRole('switch', { name: 'N-Back' }).getAttribute('aria-checked')).toBe('true');
      expect(screen.getByRole('switch', { name: 'Stroop' }).getAttribute('aria-checked')).toBe('true');
      expect(screen.getByRole('switch', { name: 'Digit Span' }).getAttribute('aria-checked')).toBe('false');
      expect(screen.getByRole('switch', { name: 'Cognitive drills' }).getAttribute('aria-checked')).toBe('true');
      // LLM section collapses once its domain toggle is switched off by the preset.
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
      for (const label of ['Doubling Chain', 'Serial Subtraction', 'Multiplication', 'Powers', 'Estimation']) {
        expect(screen.getByRole('switch', { name: label }).getAttribute('aria-checked')).toBe('true');
      }
      expect(screen.getByRole('switch', { name: 'Cognitive drills' }).getAttribute('aria-checked')).toBe('false');
      expect(screen.getByRole('switch', { name: 'Wit & Memory (LLM) drills' }).getAttribute('aria-checked')).toBe('false');
    });

    it('"Cognitive focus" disables all math drills and enables every cognitive drill', async () => {
      await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
      fireEvent.click(screen.getByText('Cognitive focus'));
      expect(screen.getByRole('switch', { name: 'Multiplication' }).getAttribute('aria-checked')).toBe('false');
      expect(screen.getByRole('switch', { name: 'Cognitive drills' }).getAttribute('aria-checked')).toBe('true');
      for (const label of ['N-Back', 'Digit Span', 'Stroop', 'Schulte Table', 'Mental Rotation', 'Reaction Time']) {
        expect(screen.getByRole('switch', { name: label }).getAttribute('aria-checked')).toBe('true');
      }
      expect(screen.getByRole('switch', { name: 'Wit & Memory (LLM) drills' }).getAttribute('aria-checked')).toBe('false');
    });

    it('"Everything (local-only)" enables every math + cognitive drill but never LLM', async () => {
      await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
      fireEvent.click(screen.getByText('Everything (local-only)'));
      expect(screen.getByRole('switch', { name: 'Powers' }).getAttribute('aria-checked')).toBe('true');
      expect(screen.getByRole('switch', { name: 'Mental Rotation' }).getAttribute('aria-checked')).toBe('true');
      expect(screen.getByRole('switch', { name: 'Cognitive drills' }).getAttribute('aria-checked')).toBe('true');
      expect(screen.getByRole('switch', { name: 'Wit & Memory (LLM) drills' }).getAttribute('aria-checked')).toBe('false');
    });
  });

  describe('per-group enable/disable-all', () => {
    it('Mental Math "Enable all" / "Disable all" toggle every math drill', async () => {
      await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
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
      fireEvent.click(screen.getByLabelText('Enable all Cognitive drills'));
      expect(screen.getByRole('switch', { name: 'Digit Span' }).getAttribute('aria-checked')).toBe('true');
      fireEvent.click(screen.getByLabelText('Disable all Cognitive drills'));
      expect(screen.getByRole('switch', { name: 'Digit Span' }).getAttribute('aria-checked')).toBe('false');
    });

    it('Cognitive "Enable all" also turns the domain toggle on when a preset had turned it off', async () => {
      // Regression: bulk-enabling drills in a collapsed/off domain used to
      // flip only the hidden per-drill flags — Save would persist
      // cognitive.enabled=false and the launcher would never run them.
      await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
      fireEvent.click(screen.getByText('Math focus')); // sets cognitiveEnabled=false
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
      expect(screen.getByRole('switch', { name: 'Cognitive drills' }).getAttribute('aria-checked')).toBe('true');
      fireEvent.click(screen.getByLabelText('Disable all Cognitive drills'));
      expect(screen.getByRole('switch', { name: 'Cognitive drills' }).getAttribute('aria-checked')).toBe('true');
    });

    it('LLM "Enable all" is blocked without a chosen provider — no toggles flip, an error toast fires', async () => {
      const toastModule = await import('../../ui/Toast');
      await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
      fireEvent.click(screen.getByLabelText('Enable all LLM drills'));
      // Untouched drills stay at their config-seeded (opt-in-disabled) state.
      expect(screen.getByRole('switch', { name: 'Reframe' }).getAttribute('aria-checked')).toBe('false');
      expect(toastModule.default.error).toHaveBeenCalled();
    });

    it('a blocked LLM "Enable all" reveals the collapsed LLM section so the provider picker is visible', async () => {
      await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
      // Every preset collapses the LLM section; the bulk button stays visible.
      fireEvent.click(screen.getByText('Balanced daily'));
      expect(screen.queryByText('AI Provider')).toBeNull();
      fireEvent.click(screen.getByLabelText('Enable all LLM drills'));
      // The gate blocks the bulk enable (no provider chosen) but opens the
      // section so the "pick a provider above" toast points at a real control.
      expect(screen.getByText('AI Provider')).toBeTruthy();
      expect(screen.getByRole('switch', { name: 'Reframe' }).getAttribute('aria-checked')).toBe('false');
    });

    it('LLM "Enable all" enables every LLM drill once a provider is chosen', async () => {
      getProviders.mockResolvedValue({
        providers: [{ id: 'prov-1', name: 'Test Provider', type: 'api', enabled: true, models: [] }],
      });
      await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
      await waitFor(() => expect(getProviders).toHaveBeenCalled());
      const providerSelect = screen.getByLabelText('Provider');
      // System Default, the provider, and the preset-first selector's "Custom combination…" entry (#7566).
      await waitFor(() => expect(providerSelect.querySelectorAll('option')).toHaveLength(3));
      fireEvent.change(providerSelect, { target: { value: 'prov-1' } });
      fireEvent.click(screen.getByLabelText('Enable all LLM drills'));
      expect(screen.getByRole('switch', { name: 'Reframe' }).getAttribute('aria-checked')).toBe('true');
      fireEvent.click(screen.getByLabelText('Disable all LLM drills'));
      expect(screen.getByRole('switch', { name: 'Reframe' }).getAttribute('aria-checked')).toBe('false');
    });

    it('LLM "Enable all" also turns the LLM domain toggle back on when it was off', async () => {
      // Same domain-on rule as cognitive: bulk-enable must not leave
      // llmDrills.enabled=false or the launcher ignores the enabled drills.
      getProviders.mockResolvedValue({
        providers: [{ id: 'prov-1', name: 'Test Provider', type: 'api', enabled: true, models: [] }],
      });
      await renderConfig(<PostDrillConfig config={config} onSaved={vi.fn()} onBack={vi.fn()} />);
      await waitFor(() => expect(getProviders).toHaveBeenCalled());
      const providerSelect = screen.getByLabelText('Provider');
      // System Default, the provider, and the preset-first selector's "Custom combination…" entry (#7566).
      await waitFor(() => expect(providerSelect.querySelectorAll('option')).toHaveLength(3));
      fireEvent.change(providerSelect, { target: { value: 'prov-1' } });
      // Turn the LLM section off (provider selection survives in state).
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

  it('shows a named field error and blocks Save for an inverted pair', async () => {
    await renderConfig(<PostDrillConfig config={invalidConfig} onSaved={vi.fn()} onBack={vi.fn()} />);
    expect(screen.getByRole('alert').textContent).toBe('Max Delay (ms) must be at least Min Delay (ms) (5000)');
    await saveConfig();
    expect(updatePostConfig).not.toHaveBeenCalled();
  });

  it('raises the dependent field minimum to the paired value and allows Save once valid', async () => {
    await renderConfig(<PostDrillConfig config={invalidConfig} onSaved={vi.fn()} onBack={vi.fn()} />);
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
});
