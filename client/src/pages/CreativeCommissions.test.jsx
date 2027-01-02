import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, within, waitFor } from '@testing-library/react';

const socketHandlers = vi.hoisted(() => ({}));
vi.mock('../hooks/useSocketEvent', async importOriginal => ({
  ...await importOriginal(),
  useSocketEvent: vi.fn((event, handler) => { socketHandlers[event] = handler; }),
}));
import { MemoryRouter, useLocation } from '../lib/router/index.js';

vi.mock('../services/apiCreativeCommission.js', async (importOriginal) => ({
  ...(await importOriginal()),
  listCommissions: vi.fn(),
  createCommission: vi.fn(),
  updateCommission: vi.fn(),
  deleteCommission: vi.fn(),
  runCommissionNow: vi.fn(),
  getSketchWriter: async () => ({ provider: 'Example Local', model: 'small' }),
}));
// Keep the real form and stub only the catalog reads it needs.
vi.mock('../services/apiProviders.js', () => ({ getProviders: async () => ({ providers: [] }) }));
vi.mock('../services/apiSystem.js', () => ({ getSettings: async () => ({}) }));
vi.mock('../services/apiLocalLlm.js', () => ({ getToolUseModels: async () => ({ models: [] }) }));
vi.mock('../services/apiImageVideo.js', () => ({
  listImageModels: async () => [], listVideoModels: async () => [], getVideoGenModelContext: async () => ({ usableBackends: ['local'] }),
}));
vi.mock('../services/apiUniverseBuilder.js', () => ({ listUniverseNames: async () => [], listUniverseStyles: async () => [] }));
vi.mock('../services/apiMoodBoard.js', () => ({ listMoodBoardNames: async () => [] }));
vi.mock('../services/apiCreativeSketches.js', () => ({ listSketches: async () => [] }));
vi.mock('../components/ui/Toast');

import CreativeCommissions from './CreativeCommissions';
import { useSocketEvent } from '../hooks/useSocketEvent';
import { createCommission, listCommissions, runCommissionNow } from '../services/apiCreativeCommission.js';

let where;
const Where = () => { where = useLocation(); return null; };
const renderPage = async (path = '/creative-commission') => {
  const result = render(
    <MemoryRouter initialEntries={[path]}>
      <Where /><CreativeCommissions />
    </MemoryRouter>
  );
  await act(async () => {});
  return result;
};

describe('CreativeCommissions index empty state', () => {
  beforeEach(() => vi.clearAllMocks());

  it('routes the empty state to the create drawer via a named link', async () => {
    listCommissions.mockResolvedValue([]);
    await renderPage();
    expect(await screen.findByText('No commissions yet')).toBeInTheDocument();
    // The only actionTo conversion — assert the Link branch in situ so a
    // dropped actionTo/actionLabel leaves a detectable dead end.
    const cta = screen.getByRole('link', { name: 'Create your first commission' });
    expect(cta.getAttribute('href')).toBe('/creative-commission/new');
  });

  it('renders the commission list instead of the empty state once one exists', async () => {
    listCommissions.mockResolvedValue([
      {
        id: 'commission-1', name: 'Example Commission', enabled: true, targetAbility: 'video',
        sketchSet: false, schedule: { kind: 'DAILY', atLocalTime: '02:00' },
        assignment: { providerId: 'openai', model: 'gpt-5' }, lastOutcome: null, runs: [],
      },
    ]);
    await renderPage();
    expect(listCommissions).toHaveBeenCalledWith({ silent: true }, { view: 'summary' });
    expect(await screen.findByText('Example Commission')).toBeInTheDocument();
    expect(screen.getByText('video')).toBeInTheDocument();
    expect(screen.getByText('Daily at 02:00')).toBeInTheDocument();
    expect(screen.getByText('openai · gpt-5')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Create your first commission' })).toBeNull();
  });

  it('merges only the latest run summary and lastOutcome after Run Now and refreshes on matching project update', async () => {
    const at = '2026-12-12T00:00:00.000Z';
    listCommissions
      .mockResolvedValueOnce([{
        id: 'commission-1', name: 'Example Commission', enabled: true, targetAbility: 'video',
        sketchSet: false, schedule: { kind: 'DAILY', atLocalTime: '02:00' },
        assignment: { providerId: null, model: null }, lastOutcome: null, runs: [],
      }])
      .mockResolvedValueOnce([{
        id: 'commission-1', name: 'Example Commission', enabled: true, targetAbility: 'video',
        sketchSet: false, schedule: { kind: 'DAILY', atLocalTime: '02:00' },
        assignment: { providerId: null, model: null },
        runs: [{ ranAt: at, status: 'started', projectId: 'cd-new' }],
        lastOutcome: { state: 'complete', reason: null, at },
      }]);
    runCommissionNow.mockResolvedValueOnce({
      status: 'started',
      projectId: 'cd-new',
      commission: {
        id: 'commission-1',
        runs: [
          { id: 'run-old', ranAt: '2026-12-11T00:00:00.000Z', status: 'completed', promptUsed: 'x'.repeat(2000) },
          { id: 'run-new', ranAt: at, status: 'started', projectId: 'cd-new', promptUsed: 'y'.repeat(2000) },
        ],
        feedback: [{ id: 'fb-1', rating: 'up' }],
      },
    });
    await renderPage();
    expect(await screen.findByText('Example Commission')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Run commission Example Commission now' }));
    expect(await screen.findByText('Planning')).toBeInTheDocument();
    await act(async () => { socketHandlers['creative-director:project:changed']({ id: 'cd-new' }); });
    expect(await screen.findByText('Complete')).toBeInTheDocument();
    expect(listCommissions).toHaveBeenCalledTimes(2);
    expect(listCommissions).toHaveBeenLastCalledWith({ silent: true }, { view: 'summary' });
  });
});

describe('CreativeCommissions run outcome', () => {
  it('states what the newest run came to and why, without opening the commission', async () => {
    listCommissions.mockResolvedValue([{
      id: 'commission-1', name: 'Example Commission', enabled: true, schedule: {},
      runs: [{ ranAt: '2026-12-12T00:00:00.000Z', status: 'skipped' }],
      lastOutcome: { state: 'skipped', reason: 'Set it to Execute in Chief of Staff → Config.', at: '2026-12-12T00:00:00.000Z' },
    }]);
    await renderPage();
    expect(await screen.findByText('Skipped')).toBeInTheDocument();
    expect(screen.getByText(/Set it to Execute in/)).toHaveTextContent('Set it to Execute in Chief of Staff → Config.');
    expect(screen.getByRole('link', { name: 'Chief of Staff → Config' })).toHaveAttribute('href', '/cos/config');
  });

  it('warns before the slot that an enabled commission will be skipped, and not for a paused one', async () => {
    const row = (id, enabled) => ({
      id, name: id, enabled, schedule: {}, runs: [], lastOutcome: null,
      nextRunProblem: `${id} cannot write without tools. Turn it on in AI Assignments.`,
    });
    listCommissions.mockResolvedValue([row('Active example', true), row('Paused example', false)]);
    await renderPage();
    expect(await screen.findAllByText(/The next run will be skipped:/)).toHaveLength(1);
    expect(screen.getByText(/The next run will be skipped:/)).toHaveTextContent('Active example cannot write without tools.');
  });
});

describe('CreativeCommissions live updates', () => {
  it('refreshes the list when a commission changes', async () => {
    listCommissions
      .mockResolvedValueOnce([{ id: 'commission-example', name: 'Example commission', enabled: false, schedule: {}, createdAt: '2026-01-01T00:00:00.000Z' }])
      .mockResolvedValueOnce([{ id: 'commission-example', name: 'Example commission', enabled: true, schedule: {}, createdAt: '2026-01-01T00:00:00.000Z', runs: [{ ranAt: '2026-12-12T00:00:00.000Z' }] }]);
    await renderPage();
    expect(await screen.findByText('Paused')).toBeInTheDocument();
    await act(async () => { socketHandlers['commission:changed']({ id: 'commission-example' }); });
    expect(await screen.findByText('Active')).toBeInTheDocument();
    expect(listCommissions).toHaveBeenCalledTimes(2);
  });
});

describe('CreativeCommissions project updates', () => {
  beforeEach(() => vi.clearAllMocks());

  it('updates the outcome in place when the project of the newest run settles', async () => {
    const at = '2026-12-12T00:00:00.000Z';
    const row = (state, reason = null) => [{
      id: 'commission-1', name: 'Example Commission', enabled: true, schedule: {},
      runs: [{ ranAt: at, status: 'started', projectId: 'cd-1' }], lastOutcome: { state, reason, at },
    }];
    let finish;
    listCommissions.mockResolvedValueOnce(row('rendering')).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    await renderPage();
    expect(await screen.findByText('Rendering')).toBeInTheDocument();
    await act(async () => { socketHandlers['creative-director:project:changed']({ id: 'cd-other' }); });
    expect(listCommissions).toHaveBeenCalledTimes(1);
    await act(async () => { socketHandlers['creative-director:project:changed']({ id: 'cd-1' }); });
    expect(screen.getByText('Rendering')).toBeInTheDocument();
    await act(async () => { finish(row('complete', 'Its music could not be added.')); });
    expect(screen.getByText('Complete')).toBeInTheDocument();
    expect(screen.getByText(/Its music could not be added/)).toBeInTheDocument();
  });
});

describe('CreativeCommissions sketch set updates', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows a set that is still being made as Rendering and reads it again when an idea settles', async () => {
    const at = '2026-12-12T00:00:00.000Z';
    const row = (lastOutcome) => [{ id: 'commission-1', name: 'Example Commission', enabled: true, schedule: {}, runs: lastOutcome ? [{ ranAt: at, status: 'completed' }] : [], lastOutcome }];
    listCommissions.mockResolvedValueOnce(row(null)).mockResolvedValue(row({ state: 'failed', reason: 'The tune did not parse.', at }));
    runCommissionNow.mockResolvedValueOnce({ status: 'completed', rendering: true, commission: { id: 'commission-1', runs: [{ ranAt: at, status: 'completed' }] } });
    await renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Run commission Example Commission now' }));
    expect(await screen.findByText('Rendering')).toBeInTheDocument();
    // The Ideas feed above the list listens to the same event, so every listener gets it.
    const listeners = vi.mocked(useSocketEvent).mock.calls.filter(([event]) => event === 'creative-sketch:changed');
    await act(async () => { listeners.forEach(([, handler]) => handler({ ids: ['sketch-1'] })); });
    expect(await screen.findByText('Failed')).toBeInTheDocument();
    expect(screen.getByText(/The tune did not parse/)).toBeInTheDocument();
  });
});

describe('CreativeCommissions failed list read', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows a Retry instead of the empty state, and recovers on Retry', async () => {
    listCommissions.mockRejectedValueOnce(new Error('503 down')).mockResolvedValue([
      { id: 'commission-1', name: 'Example Commission', enabled: true, schedule: {}, createdAt: '2026-01-01T00:00:00.000Z' },
    ]);
    await renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load commissions');
    expect(screen.queryByText('No commissions yet')).not.toBeInTheDocument();
    await act(async () => { screen.getByRole('button', { name: 'Retry' }).click(); });
    expect(await screen.findByText('Example Commission')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('CreativeCommissions on a device without host control (#26473)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows why the read was refused, not an empty list', async () => {
    listCommissions.mockRejectedValue(new Error('Use the PortOS computer or sign in'));
    await renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('Use the PortOS computer or sign in');
    expect(screen.queryByText('No commissions yet')).not.toBeInTheDocument();
  });
});

describe('New Commission preset flow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listCommissions.mockResolvedValue([]);
  });

  it('opens the chooser from New Commission, saves a daily sketch set paused, and goes to it', async () => {
    createCommission.mockImplementation(async (payload) => ({ ...payload, id: 'new-sketches' }));
    await renderPage();

    fireEvent.click(screen.getByRole('link', { name: 'New Commission' }));
    const drawer = within(screen.getByRole('dialog', { name: 'New Commission' }));
    expect(drawer.queryByRole('button', { name: 'Create' })).not.toBeInTheDocument();
    const starter = drawer.getByRole('link', { name: 'Daily sketch set' });
    expect(starter).toHaveAccessibleDescription(/starts paused/i);
    fireEvent.click(starter);

    expect(drawer.getByLabelText('Name')).toHaveValue('Morning sketches');
    expect(drawer.getByLabelText('Run on schedule')).not.toBeChecked();
    expect(createCommission).not.toHaveBeenCalled();
    fireEvent.click(drawer.getByRole('button', { name: 'Create' }));

    await waitFor(() => expect(where.pathname).toBe('/creative-commission/new-sketches'));
    expect(createCommission).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Morning sketches',
      enabled: false,
      sketchSet: expect.objectContaining({ counts: { image: 3, clip: 0, synth: 0, text: 1 } }),
      schedule: expect.objectContaining({ kind: 'DAILY', atLocalTime: '06:30' }),
    }), { silent: true });
    expect(runCommissionNow).not.toHaveBeenCalled();
  });

  it('opens the chooser from the empty state and preserves the blank commission form', async () => {
    await renderPage();
    fireEvent.click(screen.getByRole('link', { name: 'Create your first commission' }));
    fireEvent.click(screen.getByRole('link', { name: 'Start from scratch' }));
    expect(await screen.findByLabelText('Name')).toHaveValue('');
    expect(screen.getByLabelText('Intent')).toHaveValue('');
    expect(screen.getByLabelText('Creative output')).toHaveValue('video');
    expect(createCommission).not.toHaveBeenCalled();
  });

  it('saves a custom film with render and catalog choices from the builder without starting it', async () => {
    createCommission.mockImplementation(async payload => ({ ...payload, id: 'film-commission' }));
    await renderPage('/creative-commission/new');
    fireEvent.click(screen.getByRole('link', { name: 'Start from scratch' }));
    const change = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
    change('Name', 'Harbor');
    change('Intent', 'A rider boards the ferry.');
    change('Creative output', 'film');
    change('Video length', '8');
    fireEvent.click(screen.getByRole('button', { name: 'Add cast member' }));
    fireEvent.click(screen.getByRole('button', { name: 'Invent cast member' }));
    change('Save cast member 1', 'new');
    fireEvent.click(screen.getByLabelText('Render a sheet for each'));
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(where.pathname).toBe('/creative-commission/film-commission'));
    expect(createCommission.mock.calls[0][0]).toMatchObject({
      name: 'Harbor', targetAbility: 'video', generation: { durationMode: 'manual', targetDurationSeconds: 8 },
      brief: { production: { destination: 'film', openingFrame: true, subjects: [{ source: 'new', type: 'character', sheet: true }] } },
    });
    expect(runCommissionNow).not.toHaveBeenCalled();
  });

  it('falls back to choosing a preset when the URL names an unknown one', async () => {
    await renderPage('/creative-commission/new?preset=unknown');
    expect(screen.getByRole('link', { name: 'Start from scratch' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create' })).not.toBeInTheDocument();
  });
});
