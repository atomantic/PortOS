import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';

const socketHandlers = vi.hoisted(() => ({}));
vi.mock('../hooks/useSocketEvent', () => ({ useSocketEvent: vi.fn((event, handler) => { socketHandlers[event] = handler; }) }));
import { MemoryRouter } from '../lib/router/index.js';

vi.mock('../services/apiCreativeCommission.js', async (importOriginal) => ({
  ...(await importOriginal()),
  listCommissions: vi.fn(),
  createCommission: vi.fn(),
  updateCommission: vi.fn(),
  deleteCommission: vi.fn(),
  runCommissionNow: vi.fn(),
}));
// Keep the real form and stub only the catalog reads it needs.
vi.mock('../services/apiProviders.js', () => ({ getProviders: async () => ({ providers: [] }) }));
vi.mock('../services/apiSystem.js', () => ({ getSettings: async () => ({}) }));
vi.mock('../services/apiLocalLlm.js', () => ({ getToolUseModels: async () => ({ models: [] }) }));
vi.mock('../services/apiImageVideo.js', () => ({ listImageModels: async () => [], listVideoModels: async () => [] }));
vi.mock('../services/apiUniverseBuilder.js', () => ({ listUniverseNames: async () => [], listUniverseStyles: async () => [] }));
vi.mock('../services/apiMoodBoard.js', () => ({ listMoodBoardNames: async () => [] }));
vi.mock('../components/ui/Toast');

import CreativeCommissions from './CreativeCommissions';
import { createCommission, listCommissions, runCommissionNow } from '../services/apiCreativeCommission.js';

const renderPage = async (path = '/creative-commission') => {
  const result = render(
    <MemoryRouter initialEntries={[path]}>
      <CreativeCommissions />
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
      { id: 'commission-1', name: 'Example Commission', enabled: true, schedule: {}, createdAt: '2026-01-01T00:00:00.000Z' },
    ]);
    await renderPage();
    expect(await screen.findByText('Example Commission')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Create your first commission' })).toBeNull();
  });
});

describe('CreativeCommissions run outcome', () => {
  it('states what the newest run came to and why, without opening the commission', async () => {
    listCommissions.mockResolvedValue([{
      id: 'commission-1', name: 'Example Commission', enabled: true, schedule: {},
      runs: [{ ranAt: '2026-12-12T00:00:00.000Z', status: 'skipped' }],
      lastOutcome: { state: 'skipped', reason: 'Add a listening note', at: '2026-12-12T00:00:00.000Z' },
    }]);
    await renderPage();
    expect(await screen.findByText('Skipped')).toBeInTheDocument();
    expect(screen.getByText(/Add a listening note/)).toBeInTheDocument();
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
    const row = (state) => [{
      id: 'commission-1', name: 'Example Commission', enabled: true, schedule: {},
      runs: [{ ranAt: at, status: 'started', projectId: 'cd-1' }], lastOutcome: { state, reason: null, at },
    }];
    let finish;
    listCommissions.mockResolvedValueOnce(row('rendering')).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    await renderPage();
    expect(await screen.findByText('Rendering')).toBeInTheDocument();
    await act(async () => { socketHandlers['creative-director:project:changed']({ id: 'cd-other' }); });
    expect(listCommissions).toHaveBeenCalledTimes(1);
    await act(async () => { socketHandlers['creative-director:project:changed']({ id: 'cd-1' }); });
    expect(screen.getByText('Rendering')).toBeInTheDocument();
    await act(async () => { finish(row('complete')); });
    expect(screen.getByText('Complete')).toBeInTheDocument();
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

describe('New Commission preset flow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listCommissions.mockResolvedValue([]);
  });

  it('opens the chooser from New Commission and saves a Daily Synth Sketch paused', async () => {
    createCommission.mockImplementation(async (payload) => ({ ...payload, id: 'new-sketch' }));
    await renderPage();

    fireEvent.click(screen.getByRole('link', { name: 'New Commission' }));
    const drawer = within(screen.getByRole('dialog', { name: 'New Commission' }));
    expect(drawer.queryByRole('button', { name: 'Create' })).not.toBeInTheDocument();
    const dailySynth = drawer.getByRole('link', { name: 'Daily Synth Sketch' });
    expect(dailySynth).toHaveAccessibleDescription(/starts paused/i);
    fireEvent.click(dailySynth);

    expect(drawer.getByLabelText('Name')).toHaveValue('Daily Synth Sketch');
    expect(drawer.getByLabelText('Creative output')).toHaveValue('music');
    expect(drawer.getByLabelText(/enabled/iu)).not.toBeChecked();
    expect(createCommission).not.toHaveBeenCalled();

    const notes = drawer.getByLabelText(/listening notes/i);
    expect(notes.value.split('\n')).toEqual([
      expect.stringContaining('four-on-the-floor'),
      expect.stringContaining('tape wobble'),
      expect.stringContaining('walking out of a tunnel'),
    ]);
    fireEvent.change(notes, { target: { value: 'Tape hiss and a soft synth pulse' } });
    fireEvent.click(drawer.getByRole('button', { name: 'Create' }));

    expect(await screen.findByRole('button', { name: /Daily Synth Sketch.*Paused/i })).toBeInTheDocument();
    expect(createCommission).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Daily Synth Sketch',
      enabled: false,
      targetAbility: 'music',
      dailySynth: { styleNotes: ['Tape hiss and a soft synth pulse'] },
      schedule: expect.objectContaining({ kind: 'DAILY', atLocalTime: '09:00' }),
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
    expect(screen.queryByLabelText(/listening notes/i)).not.toBeInTheDocument();
    expect(createCommission).not.toHaveBeenCalled();
  });

  it('still opens Daily Synth Sketch directly from its original URL', async () => {
    await renderPage('/creative-commission/new?preset=daily-synth');
    expect(screen.getByLabelText('Name')).toHaveValue('Daily Synth Sketch');
    expect(screen.getByLabelText(/listening notes/i)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Start from scratch' })).not.toBeInTheDocument();
  });

  it('falls back to choosing a preset when the URL names an unknown one', async () => {
    await renderPage('/creative-commission/new?preset=unknown');
    expect(screen.getByRole('link', { name: 'Start from scratch' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create' })).not.toBeInTheDocument();
  });
});
