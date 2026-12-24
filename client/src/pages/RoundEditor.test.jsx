import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useNavigate } from '../lib/router/index.js';

// Mock the api barrel — the editor only needs these few calls, and we control
// getRound timing to exercise the round→round navigation load window.
const api = vi.hoisted(() => ({
  getRound: vi.fn(),
  listRounds: vi.fn(),
  updateRound: vi.fn(),
  refreshRoundTemplate: vi.fn(),
  generateRoundFor: vi.fn(),
  evaluateRound: vi.fn(),
  getUploadUrl: (f) => `/api/uploads/${f}`,
  resolveB: null,
}));
vi.mock('../services/apiRounds.js', () => ({
  getRound: api.getRound,
  listRounds: api.listRounds,
  updateRound: api.updateRound,
  refreshRoundTemplate: api.refreshRoundTemplate,
  generateRoundFor: api.generateRoundFor,
  evaluateRound: api.evaluateRound,
}));
vi.mock('../services/apiMedia.js', () => ({ getUploadUrl: api.getUploadUrl }));
// Stub the heavy child panels — this suite is about the load/navigation window.
vi.mock('../components/songs/SongScoreEditor', () => ({ default: () => null }));
vi.mock('../components/songs/SongRecordings', () => ({
  default: ({ recordings, onChange }) => (
    <button type="button" onClick={() => onChange([...recordings, { id: 'rec-new-0', filename: 'take.wav' }])}>record take {recordings.length}</button>
  ),
}));
vi.mock('../components/songs/SongScoreParts', () => ({ default: () => null }));
vi.mock('../components/ui/Toast');
// Records when the analysis module is first evaluated so the test can prove it loads on demand.
const analysisLoad = vi.hoisted(() => ({ loaded: false }));
vi.mock('../components/songs/ReferenceAnalysis', () => {
  analysisLoad.loaded = true;
  return { default: () => <div>analysis-workbench</div> };
});

import RoundEditor from './RoundEditor.jsx';

const song = (id, title) => ({
  id, title, artist: '', key: '', tempo: null, rhythmShapeId: '', notation: '', score: '',
  notes: '', learned: false, sections: [], layers: [], recordings: [], references: [],
  partnerRoundIds: [], builtIn: false, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
});

function Harness() {
  const navigate = useNavigate();
  return (
    <>
      <button type="button" onClick={() => navigate('/rounds/b')}>go-b</button>
      <Routes><Route path="/rounds/:id" element={<RoundEditor />} /></Routes>
    </>
  );
}

describe('RoundEditor round→round navigation', () => {
  beforeEach(() => {
    api.getRound.mockReset();
    api.listRounds.mockReset().mockResolvedValue({ rounds: [song('a', 'Song A'), song('b', 'Song B')] });
    api.getRound.mockImplementation((id) => {
      if (id === 'a') return Promise.resolve({ round: song('a', 'Song A') });
      return new Promise((res) => { api.resolveB = () => res({ round: song('b', 'Song B') }); }); // deferred
    });
  });

  it('clears the previous draft while the next song loads (no stale-save window)', async () => {
    render(<MemoryRouter initialEntries={['/rounds/a']}><Harness /></MemoryRouter>);
    await waitFor(() => expect(screen.getByText('Song A')).toBeTruthy());

    // Navigate to the partner song; its fetch is still pending.
    fireEvent.click(screen.getByText('go-b'));

    // The old draft must be gone (so a Save can't write Song A into Song B) and
    // the loading state shown until the new song arrives. That state is the
    // shared PageSkeleton, which announces itself by aria-label, not by text.
    await waitFor(() => expect(screen.getByRole('status', { name: 'Loading round' })).toBeTruthy());
    expect(screen.queryByText('Song A')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Save$/ })).toBeNull();

    api.resolveB();
    await waitFor(() => expect(screen.getByText('Song B')).toBeTruthy());
  });
});

describe('RoundEditor header', () => {
  it('uses the wrapping shared PageHeader so the title and Save stay reachable on phones (#11895)', async () => {
    api.getRound.mockReset().mockResolvedValue({ round: song('a', 'Song A') });
    api.listRounds.mockReset().mockResolvedValue({ rounds: [song('a', 'Song A')] });
    render(<MemoryRouter initialEntries={['/rounds/a']}><Harness /></MemoryRouter>);
    const title = await screen.findByRole('heading', { level: 1, name: 'Song A' });
    const row = title.closest('.flex-wrap');
    expect(row).toBeTruthy();
    expect(row.contains(screen.getByRole('button', { name: /^Save$/ }))).toBe(true);
    expect(row.contains(screen.getByRole('link', { name: /Guide/ }))).toBe(true);
  });
});

describe('RoundEditor edits made during a request', () => {
  const VERSE = { id: 'sec-1', label: 'Verse 1', lyrics: 'First words' };
  const open = async () => {
    api.getRound.mockReset().mockResolvedValue({ round: { ...song('a', 'Song A'), sections: [VERSE] } });
    api.listRounds.mockReset().mockResolvedValue({ rounds: [] });
    render(<MemoryRouter initialEntries={['/rounds/a?mode=edit']}><Harness /></MemoryRouter>);
    await screen.findByLabelText('Section lyrics');
  };
  const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

  it('saves only the edited fields, keeps lyrics typed during the save and shows notes written elsewhere', async () => {
    await open();
    let finish;
    api.updateRound.mockReset().mockImplementation((id, patch) => new Promise((resolve) => {
      finish = () => resolve({ round: { ...song(id, 'Song A'), sections: [VERSE], notes: 'From the other tab', ...patch } });
    }));
    type('Title', 'Song A2');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    type('Section lyrics', 'Typed during the save');
    await act(async () => { finish(); });
    expect(api.updateRound).toHaveBeenCalledWith('a', { title: 'Song A2' }, { silent: true });
    expect(screen.getByLabelText('Section lyrics')).toHaveValue('Typed during the save');
    expect(screen.getByLabelText('Arrangement & learning notes')).toHaveValue('From the other tab');
  });

  it('keeps lyrics typed while the AI answers, and applies the rest of its draft', async () => {
    await open();
    let answer;
    api.generateRoundFor.mockReset().mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: /Expand current/ }));
    type('Section lyrics', 'Typed during the run');
    await act(async () => {
      answer({ song: { title: 'Song A', notes: 'Sing it slowly', sections: [{ id: 'x', label: 'Verse 1', lyrics: 'AI words' }] } });
    });
    expect(screen.getByLabelText('Section lyrics')).toHaveValue('Typed during the run');
    expect(screen.getByLabelText('Arrangement & learning notes')).toHaveValue('Sing it slowly');
    // Expand reads the saved round, so it waits for a save.
    expect(screen.getByRole('button', { name: /Expand current/ })).toBeDisabled();
  });
});

describe('RoundEditor template refresh', () => {
  it('keeps a take that is not saved yet, as the banner promises', async () => {
    const builtIn = { ...song('a', 'Song A'), builtIn: true };
    api.getRound.mockReset().mockResolvedValue({ round: builtIn });
    api.listRounds.mockReset().mockResolvedValue({ rounds: [] });
    api.refreshRoundTemplate.mockReset().mockResolvedValue({ round: { ...builtIn, notes: 'Shipped notes' } });
    render(<MemoryRouter initialEntries={['/rounds/a?mode=edit']}><Harness /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'record take 0' }));
    fireEvent.click(screen.getByRole('button', { name: /Refresh from template/ }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh' })); });
    expect(screen.getByLabelText('Arrangement & learning notes')).toHaveValue('Shipped notes');
    expect(screen.getByRole('button', { name: 'record take 1' })).toBeTruthy();
  });
});

describe('RoundEditor failed read', () => {
  it('offers Retry for a failed read instead of saying the round was not found', async () => {
    api.getRound.mockReset()
      .mockRejectedValueOnce(Object.assign(new Error('Server unavailable'), { status: 503 }))
      .mockResolvedValueOnce({ round: song('a', 'Song A') });
    api.listRounds.mockReset().mockResolvedValue({ rounds: [song('a', 'Song A')] });
    render(<MemoryRouter initialEntries={['/rounds/a']}><Harness /></MemoryRouter>);
    expect(await screen.findByText('Couldn’t load this round')).toBeTruthy();
    expect(screen.queryByText('Round not found.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Song A' })).toBeTruthy();
  });
});

describe('RoundEditor unsaved-changes guard', () => {
  const open = async (entry = '/rounds/a?mode=edit') => {
    api.getRound.mockReset().mockImplementation((id) => Promise.resolve({ round: song(id, `Song ${id.toUpperCase()}`) }));
    api.updateRound.mockReset().mockImplementation((id, patch) => Promise.resolve({ round: { ...song(id, patch.title), updatedAt: '2026-02-01T00:00:00.000Z' } }));
    api.listRounds.mockReset().mockResolvedValue({ rounds: [song('a', 'Song A'), song('b', 'Song B')] });
    render(<MemoryRouter initialEntries={[entry]}><Harness /></MemoryRouter>);
    await screen.findByRole('heading', { level: 1, name: 'Song A' });
  };
  const edit = () => fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Song A2' } });

  it('never asks when nothing changed', async () => {
    await open();
    fireEvent.click(screen.getByText('go-b'));
    expect(await screen.findByRole('heading', { level: 1, name: 'Song B' })).toBeTruthy();
    expect(screen.queryByText(/unsaved changes/i)).toBeNull();
  });

  it('parks a partner-round link until the user chooses, and Stay keeps the draft', async () => {
    await open();
    edit();
    fireEvent.click(screen.getByText('go-b'));
    expect(await screen.findByText(/Save your unsaved changes/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Stay' }));
    expect(screen.queryByText(/Save your unsaved changes/)).toBeNull();
    expect(screen.getByLabelText('Title').value).toBe('Song A2');
  });

  it('Discard leaves without saving', async () => {
    await open();
    edit();
    fireEvent.click(screen.getByText('go-b'));
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Song B' })).toBeTruthy();
    expect(api.updateRound).not.toHaveBeenCalled();
  });

  it('Save persists the draft, clears the dirty state and then leaves', async () => {
    await open();
    edit();
    fireEvent.click(screen.getByText('go-b'));
    const bar = await screen.findByRole('group', { name: /Unsaved changes/ });
    fireEvent.click(bar.querySelector('button.port-studio-btn-primary'));
    expect(await screen.findByRole('heading', { level: 1, name: 'Song B' })).toBeTruthy();
    expect(api.updateRound).toHaveBeenCalledTimes(1);
  });

  it('stays clean after a plain Save (no prompt on the next exit)', async () => {
    await open();
    edit();
    fireEvent.click(screen.getByRole('button', { name: /^Save$/ }));
    await waitFor(() => expect(api.updateRound).toHaveBeenCalled());
    fireEvent.click(screen.getByText('go-b'));
    expect(await screen.findByRole('heading', { level: 1, name: 'Song B' })).toBeTruthy();
  });

  it('loads the analysis workbench only when ?analyze= opens', async () => {
    await open('/rounds/a');
    expect(analysisLoad.loaded).toBe(false);
  });

  it('renders the analysis workbench after it loads when ?analyze= is set', async () => {
    api.getRound.mockReset().mockResolvedValue({ round: song('a', 'Song A') });
    api.listRounds.mockReset().mockResolvedValue({ rounds: [song('a', 'Song A')] });
    render(<MemoryRouter initialEntries={['/rounds/a?analyze=ref-1']}><Harness /></MemoryRouter>);
    expect(await screen.findByText('analysis-workbench')).toBeTruthy();
  });
});

describe('RoundEditor lazy partner loading', () => {
  const summary = (id, title) => ({
    id, title, artist: '', key: 'D minor', tempo: 76, rhythmShapeId: '',
    learned: false, builtIn: false, layerCount: 2,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  });

  const fullWithPartner = (id, title, { lyrics = '', score = '', partnerRoundIds = [] } = {}) => ({
    ...song(id, title),
    key: 'D minor',
    score,
    sections: lyrics ? [{ id: `sec-${id}`, label: 'Verse', lyrics }] : [],
    partnerRoundIds,
  });

  it('resolves partner chips from summaries without fetching full partner rounds when stack is closed', async () => {
    api.getRound.mockReset().mockImplementation((id) => Promise.resolve({
      round: fullWithPartner(id, 'Song A', { lyrics: 'Primary lyrics', partnerRoundIds: ['b'] }),
    }));
    api.listRounds.mockReset().mockResolvedValue({
      rounds: [summary('a', 'Song A'), summary('b', 'Partner B')],
    });

    render(<MemoryRouter initialEntries={['/rounds/a']}><Harness /></MemoryRouter>);
    expect(await screen.findByRole('link', { name: 'Partner B' })).toBeTruthy();
    expect(api.getRound).toHaveBeenCalledTimes(1);
    expect(api.getRound).toHaveBeenCalledWith('a', { silent: true });
  });

  it('lazily loads full partner details via getRound when ?stack=1 is opened and degrades gracefully on failure', async () => {
    api.getRound.mockReset().mockImplementation((id) => {
      if (id === 'a') {
        return Promise.resolve({
          round: fullWithPartner('a', 'Song A', { lyrics: 'Primary lyrics', partnerRoundIds: ['b', 'c'] }),
        });
      }
      if (id === 'b') {
        return Promise.resolve({
          round: fullWithPartner('b', 'Partner B', { lyrics: 'Partner B full lyrics' }),
        });
      }
      return Promise.reject(new Error('Partner C unavailable'));
    });
    api.listRounds.mockReset().mockResolvedValue({
      rounds: [summary('a', 'Song A'), summary('b', 'Partner B'), summary('c', 'Partner C')],
    });

    render(<MemoryRouter initialEntries={['/rounds/a?stack=1']}><Harness /></MemoryRouter>);

    // Partner B's full lyrics appear once getRound('b') resolves.
    expect(await screen.findByText('Partner B full lyrics')).toBeTruthy();
    // Partner C failed to fetch, but still renders its summary card/link gracefully.
    expect(screen.getAllByRole('link', { name: 'Partner C' }).length).toBeGreaterThanOrEqual(1);
    // Primary + both partners were fetched.
    expect(api.getRound).toHaveBeenCalledWith('a', { silent: true });
    expect(api.getRound).toHaveBeenCalledWith('b', { silent: true });
    expect(api.getRound).toHaveBeenCalledWith('c', { silent: true });
  });

  it('clears stale full partner records when reopening the stack and a deferred refresh fails', async () => {
    let bCalls = 0;
    let cCalls = 0;
    let resolveSecondB;
    let rejectSecondC;

    api.getRound.mockReset().mockImplementation((id) => {
      if (id === 'a') {
        return Promise.resolve({
          round: fullWithPartner('a', 'Song A', { lyrics: 'Primary lyrics', partnerRoundIds: ['b', 'c'] }),
        });
      }
      if (id === 'b') {
        bCalls += 1;
        if (bCalls === 1) {
          return Promise.resolve({
            round: fullWithPartner('b', 'Partner B', { lyrics: 'Initial Partner B lyrics' }),
          });
        }
        return new Promise((resolve) => {
          resolveSecondB = () => resolve({
            round: fullWithPartner('b', 'Partner B', { lyrics: 'Updated Partner B lyrics' }),
          });
        });
      }
      cCalls += 1;
      if (cCalls === 1) {
        return Promise.resolve({
          round: fullWithPartner('c', 'Partner C', { lyrics: 'Stale Partner C lyrics' }),
        });
      }
      return new Promise((_, reject) => {
        rejectSecondC = () => reject(new Error('Partner C refresh failed'));
      });
    });
    api.listRounds.mockReset().mockResolvedValue({
      rounds: [summary('a', 'Song A'), summary('b', 'Partner B'), summary('c', 'Partner C')],
    });

    render(<MemoryRouter initialEntries={['/rounds/a?stack=1']}><Harness /></MemoryRouter>);

    // First open loads full records for both partners.
    expect(await screen.findByText('Initial Partner B lyrics')).toBeTruthy();
    expect(screen.getByText('Stale Partner C lyrics')).toBeTruthy();

    // Close the stack, then reopen it on the same round while the refresh is still pending.
    fireEvent.click(screen.getByRole('button', { name: /Hide stack/i }));
    await waitFor(() => expect(screen.queryByText('Initial Partner B lyrics')).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: /Stack parts/i }));
    await waitFor(() => expect(bCalls).toBe(2));
    expect(cCalls).toBe(2);

    // While the deferred refresh is in flight, neither stale full record is rendered.
    expect(screen.queryByText('Initial Partner B lyrics')).toBeNull();
    expect(screen.queryByText('Stale Partner C lyrics')).toBeNull();
    expect(screen.getAllByRole('link', { name: 'Partner C' }).length).toBeGreaterThanOrEqual(1);

    // Partner B succeeds with fresh data; Partner C rejects and must stay on summary fallback.
    resolveSecondB();
    rejectSecondC();

    expect(await screen.findByText('Updated Partner B lyrics')).toBeTruthy();
    expect(screen.queryByText('Initial Partner B lyrics')).toBeNull();
    expect(screen.queryByText('Stale Partner C lyrics')).toBeNull();
    expect(screen.getAllByRole('link', { name: 'Partner C' }).length).toBeGreaterThanOrEqual(1);
  });
});
