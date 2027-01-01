import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import DawSunoDrawer, { tempoMatchRate } from './DawSunoDrawer';
import { bounceDawSession } from '../../../services/apiDaw.js';
import { prepareDawIngredient, submitDawSuno } from '../../../services/apiDawSuno.js';
import { analyzeTrack, cancelTrackImport, importTrackFromSuno, listTrackSummaries, separateTrackStems } from '../../../services/apiTracks.js';

vi.mock('../../../services/apiDaw.js', () => ({
  bounceDawSession: vi.fn(), dawBounceEventsUrl: (jobId) => `/bounce/${jobId}`,
}));
vi.mock('../../../services/apiDawSuno.js', () => ({
  prepareDawIngredient: vi.fn(), submitDawSuno: vi.fn(), listDawSunoSources: vi.fn(async () => ({ songs: [] })),
}));
vi.mock('../../../services/apiTracks.js', () => ({
  analyzeTrack: vi.fn(), cancelTrackImport: vi.fn(async () => {}), importTrackFromSuno: vi.fn(), separateTrackStems: vi.fn(),
  // Pending unless a test supplies songs, so the tests that do not care see no late state update.
  listTrackSummaries: vi.fn(() => new Promise(() => {})),
  trackAudioUrl: (name) => `/data/music/${name}`, trackImportEventsUrl: (jobId) => `/import/${jobId}`,
  trackStemEventsUrl: (jobId) => `/stems/${jobId}`,
}));
// Each awaited job stream answers with the terminal frame registered for its URL.
const frames = vi.hoisted(() => new Map());
vi.mock('./useJobTerminalFrame', () => ({
  default: () => ({ waitFor: async (url) => frames.get(url) ?? { type: 'error', error: `no frame for ${url}` }, progress: null }),
}));

const SONG = '22222222-2222-4222-8222-222222222222';
const strip = { pan: 0, eq: { lowDb: 0, midDb: 0, highDb: 0 }, muted: false, solo: false, gainDb: 0 };
const baseSession = (fields = {}) => ({
  id: 'daw-11111111-2222-4333-8444-555555555555', title: 'Loop sketch', bpm: 96, key: 'A minor', timeSignature: [4, 4],
  loopRange: { startSec: 4, endSec: 12 }, lanes: [
    { ...strip, id: 'drums', name: 'Drums', kind: 'audio', clips: [] },
    { ...strip, id: 'bass', name: 'Bass', kind: 'synth', clips: [], synthSource: 'export default song({ bpm: 96, bars: 4 }, { bass: note("a1") });' },
  ], groups: [], ingredients: [], ...fields,
});
const ingredient = (fields = {}) => ({
  id: 'ingredient-1', audioFilename: 'daw-a.wav', range: { startSec: 4, endSec: 12 }, laneIds: ['drums'],
  target: 'suno', createdAt: '2026-12-01T00:00:00.000Z', ...fields,
});

function Harness({ initial, live = {}, onImportTake = vi.fn(), flush = vi.fn(async () => {}), readSession = null, ...drawer }) {
  const [session, setSession] = useState(initial);
  const edit = (change) => setSession((current) => change(current));
  const syncSession = async () => { if (readSession) setSession(await readSession()); };
  const importTake = async (take) => {
    const next = await onImportTake(take, session);
    setSession(next);
    return next;
  };
  return (
    <>
      <DawSunoDrawer open onClose={() => {}} session={session} live={live} flush={flush} onSyncSession={syncSession} onEdit={edit} onImportTake={importTake} {...drawer} />
      <p data-testid="clip-rates">{session.lanes.flatMap((lane) => lane.clips.map((clip) => `${clip.id}@${clip.playbackRate}`)).join(' ')}</p>
    </>
  );
}

beforeEach(() => frames.clear());
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('tempoMatchRate', () => {
  it('matches tempos within 15% only', () => {
    expect(tempoMatchRate(96, 100)).toBe(0.96);
    expect(tempoMatchRate(120, 100)).toBeNull();
    expect(tempoMatchRate(120, null)).toBeNull();
  });
});

describe('DawSunoDrawer', () => {
  it('bounces the loop range of the chosen lanes and records the ingredient', async () => {
    const flush = vi.fn(async () => {});
    bounceDawSession.mockResolvedValue({ jobId: 'job-1' });
    frames.set('/bounce/job-1', { type: 'complete', result: { audioFilename: 'daw-a.wav' } });
    const saved = ingredient();
    const readSession = vi.fn(async () => baseSession({ ingredients: [saved] }));
    prepareDawIngredient.mockResolvedValue(saved);
    render(<Harness initial={baseSession()} flush={flush} readSession={readSession} />);
    fireEvent.click(screen.getByLabelText('Bass'));
    fireEvent.click(screen.getByRole('button', { name: /Bounce ingredient/ }));
    await screen.findByText(/Ingredient ready/);
    expect(flush).toHaveBeenCalled();
    expect(readSession).toHaveBeenCalledTimes(1);
    expect(bounceDawSession).toHaveBeenCalledWith(expect.any(String), { range: { startSec: 4, endSec: 12 }, laneIds: ['drums'], format: 'wav' }, { silent: true });
    expect(prepareDawIngredient).toHaveBeenCalledWith(expect.any(String), { audioFilename: 'daw-a.wav', range: { startSec: 4, endSec: 12 }, laneIds: ['drums'] }, { silent: true });
    expect(screen.getByRole('link', { name: /Download/ })).toHaveAttribute('href', '/data/music/daw-a.wav');
  });

  it('sends the compiled score of an included Synth lane and waits for one still compiling', async () => {
    const session = baseSession();
    const raw = { format: 'portos-song-synth', version: 1 };
    bounceDawSession.mockResolvedValue({ jobId: 'job-2' });
    frames.set('/bounce/job-2', { type: 'error', error: 'stop here' });
    const { unmount } = render(<Harness initial={session} live={{ bass: { status: 'compiling' } }} />);
    fireEvent.click(screen.getByRole('button', { name: /Bounce ingredient/ }));
    expect(await screen.findByText(/Synth lane “Bass” is still compiling/)).toBeInTheDocument();
    expect(bounceDawSession).not.toHaveBeenCalled();
    unmount();

    render(<Harness initial={session} live={{ bass: { status: 'live', raw, source: session.lanes[1].synthSource } }} />);
    fireEvent.click(screen.getByRole('button', { name: /Bounce ingredient/ }));
    await screen.findByText(/stop here/);
    expect(bounceDawSession).toHaveBeenCalledWith(expect.any(String), {
      range: { startSec: 4, endSec: 12 }, laneIds: ['drums', 'bass'], format: 'wav', synthScores: { bass: raw },
    }, { silent: true });
  });

  it('names a loop outside the upload window and keeps the bounce blocked', () => {
    render(<Harness initial={baseSession({ loopRange: { startSec: 0, endSec: 3 } })} />);
    expect(screen.getByText(/Suno takes 6 to 120 s/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Bounce ingredient/ })).toBeDisabled();
  });

  it('shows the exact style sent, uploads it and reuses the submission key on a retry', async () => {
    const saved = ingredient({ songIds: [SONG] });
    const readSession = vi.fn(async () => baseSession({ ingredients: [saved] }));
    render(<Harness initial={baseSession({ ingredients: [ingredient()] })} readSession={readSession} />);
    fireEvent.change(screen.getByLabelText('Style prompt'), { target: { value: 'dusty boom bap' } });
    fireEvent.click(screen.getByRole('button', { name: /Meter · 4\/4 time/ }));
    expect(screen.getByRole('status', { name: 'Style sent to Suno' })).toHaveTextContent('dusty boom bap, 96 BPM, key of A minor, built from Drums');

    submitDawSuno.mockRejectedValueOnce(new Error('Suno is showing a CAPTCHA'));
    fireEvent.click(screen.getByRole('button', { name: /Send to Suno/ }));
    await screen.findByText(/CAPTCHA/);
    submitDawSuno.mockResolvedValueOnce({ songs: [{ id: SONG, songUrl: `https://suno.com/song/${SONG}` }], style: 'x', ingredient: saved });
    fireEvent.click(screen.getByRole('button', { name: /Send to Suno/ }));
    await screen.findByText(/Suno made 1 private draft/);

    const [[, first], [, second]] = submitDawSuno.mock.calls;
    expect(first).toMatchObject({ mode: 'browser-upload', ingredientId: 'ingredient-1', stylePrompt: 'dusty boom bap', chipIds: ['tempo', 'key', 'lanes'], title: 'Loop sketch' });
    expect(second.submissionId).toBe(first.submissionId);
    expect(readSession).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('link', { name: `https://suno.com/song/${SONG}` })).toBeInTheDocument();
  });

  it('promises an instrumental for blank lyrics except when extending', async () => {
    render(<Harness initial={baseSession()} />);
    expect(screen.getByLabelText('Lyrics (blank for instrumental)')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Send as'), { target: { value: 'mcp-extend' } });
    expect(screen.getByLabelText('Lyrics (blank continues the song’s own)')).toBeInTheDocument();
    expect(screen.queryByLabelText('Lyrics (blank for instrumental)')).toBeNull();
    expect(await screen.findByText(/No lane in this session came from a Suno song/)).toBeInTheDocument();
  });

  it('refuses to send an over-limit style', () => {
    render(<Harness initial={baseSession({ ingredients: [ingredient()] })} />);
    fireEvent.change(screen.getByLabelText('Style prompt'), { target: { value: 'x'.repeat(995) } });
    expect(screen.getByRole('button', { name: /Send to Suno/ })).toBeDisabled();
  });

  it('lets a running import be cancelled, which the busy drawer cannot be closed out of', async () => {
    importTrackFromSuno.mockResolvedValue({ jobId: 'import-2' });
    let end;
    frames.set('/import/import-2', new Promise((resolve) => { end = resolve; }));
    const onImportTake = vi.fn();
    render(<Harness initial={baseSession({ ingredients: [ingredient({ songIds: [SONG] })] })} onImportTake={onImportTake} />);
    fireEvent.click(screen.getAllByRole('button', { name: /^Import to lane/ })[0]);
    const cancel = await screen.findByRole('button', { name: 'Cancel import' });
    fireEvent.click(screen.getByRole('button', { name: 'Close Suno' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Suno is still working. Wait for it to finish, or cancel the import.');
    fireEvent.click(cancel);
    expect(cancelTrackImport).toHaveBeenCalledWith('import-2');
    end({ type: 'canceled' });
    expect(await screen.findByText('Import cancelled.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(onImportTake).not.toHaveBeenCalled();
  });

  it('takes the keyboard from an import button to "Cancel import" and back, or to the emptied link field', async () => {
    const user = userEvent.setup();
    let end;
    importTrackFromSuno.mockResolvedValue({ jobId: 'import-3' });
    const start = async (name) => {
      frames.set('/import/import-3', new Promise((resolve) => { end = resolve; }));
      screen.getByRole('button', { name }).focus();
      await user.keyboard('{Enter}');
      await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel import' })).toHaveFocus());
    };
    analyzeTrack.mockResolvedValue(null);
    render(<Harness initial={baseSession({ ingredients: [ingredient({ songIds: [SONG] })] })} onImportTake={vi.fn(async (_take, session) => session)} />);
    const link = screen.getByLabelText('Any Suno song link');
    await user.type(link, `https://suno.com/song/${SONG}`);

    await start('Import to lane');
    await act(async () => end({ type: 'canceled' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Import to lane' })).toHaveFocus());

    await start('Import to lane');
    await act(async () => end({ type: 'complete', trackId: 'track-s', track: { id: 'track-s', title: 'Suno take' } }));
    await waitFor(() => expect(link).toHaveFocus());
    expect(link).toHaveValue('');

    await start(/^Import to lane, /);
    await act(async () => end({ type: 'complete', trackId: 'track-s', track: { id: 'track-s', title: 'Suno take' } }));
    await waitFor(() => expect(screen.getByRole('button', { name: /^Import to lane, / })).toHaveFocus());
  });

  it('imports a Suno result as a tempo-matched lane, then splits its vocals', async () => {
    importTrackFromSuno.mockResolvedValue({ jobId: 'import-1' });
    frames.set('/import/import-1', { type: 'complete', trackId: 'track-s', track: { id: 'track-s', title: 'Suno take' } });
    analyzeTrack.mockResolvedValue({ audioAnalysis: { bpm: 100 } });
    separateTrackStems.mockResolvedValue({ jobId: 'stems-1', cached: true, stems: { vocals: 'v.wav', instrumental: 'i.wav' } });
    const onImportTake = vi.fn(async (take, current) => ({
      ...current,
      lanes: [...current.lanes, { ...strip, id: `lane-${current.lanes.length}`, name: 'Suno take', kind: 'audio',
        clips: [{ id: 'clip-s', label: 'Suno take', audioFilename: 's.wav', sourceTrackId: take.trackId, startSec: 0, inSec: 0, outSec: 10, durationSec: 10, playbackRate: 1, fadeInSec: 0, fadeOutSec: 0, loop: false }] }],
    }));
    render(<Harness initial={baseSession({ ingredients: [ingredient({ songIds: [SONG] })] })} onImportTake={onImportTake} />);
    fireEvent.click(screen.getAllByRole('button', { name: /^Import to lane/ })[0]);
    await screen.findByText(/Matched 100 BPM to 96 BPM/);
    expect(importTrackFromSuno).toHaveBeenCalledWith(`https://suno.com/song/${SONG}`, { silent: true });
    expect(onImportTake).toHaveBeenCalledWith({ trackId: 'track-s' }, expect.anything());
    expect(screen.getByTestId('clip-rates')).toHaveTextContent('clip-s@0.96');

    fireEvent.click(screen.getByRole('button', { name: /Split vocals of “Suno take”/ }));
    await screen.findByText(/Added vocal and instrumental lanes/);
    expect(separateTrackStems).toHaveBeenCalledWith('track-s', { mode: 'vocals-2' }, { silent: true });
    expect(onImportTake).toHaveBeenLastCalledWith({ trackId: 'track-s', stems: [
      { audioFilename: 'v.wav', stemRole: 'vocals' }, { audioFilename: 'i.wav', stemRole: 'instrumental' },
    ] }, expect.anything());
  });

  it('preselects a new take of the open track and lays that take on a lane', async () => {
    listTrackSummaries.mockResolvedValue([{ id: 'track-open', title: 'Tides' }]);
    importTrackFromSuno.mockResolvedValue({ jobId: 'job-take' });
    frames.set('/import/job-take', { type: 'complete', trackId: 'track-open', renderId: 'render-new', track: { id: 'track-open', title: 'Tides' } });
    analyzeTrack.mockResolvedValue(null);
    const onImportTake = vi.fn(async (_take, session) => session);
    render(<Harness initial={baseSession()} openTrackId="track-open" onImportTake={onImportTake} />);
    await screen.findByRole('option', { name: /^New take of “Tides · / });
    expect(screen.getByLabelText('Import as')).toHaveValue('track-open');

    fireEvent.change(screen.getByLabelText('Any Suno song link'), { target: { value: `https://suno.com/song/${SONG}` } });
    fireEvent.click(screen.getByRole('button', { name: 'Import to lane' }));
    await screen.findByText(/Added a new take of “Tides”/);
    expect(importTrackFromSuno).toHaveBeenCalledWith(`https://suno.com/song/${SONG}`, { trackId: 'track-open', silent: true });
    expect(onImportTake.mock.calls[0][0]).toEqual({ trackId: 'track-open', renderId: 'render-new' });
  });

  it('offers to move a new song into the track it looks like, once, and merges only on request', async () => {
    importTrackFromSuno.mockResolvedValue({ jobId: 'job-new' });
    frames.set('/import/job-new', {
      type: 'complete', trackId: 'track-new', renderId: 'render-new', track: { id: 'track-new', title: 'Tides 2' },
      takeCandidate: { id: 'track-open', title: 'Tides' },
    });
    analyzeTrack.mockResolvedValue(null);
    const onMergeTrack = vi.fn(async () => ({ renderIds: {} }));
    render(<Harness initial={baseSession()} openTrackId="track-open" onImportTake={vi.fn(async (_take, session) => session)} onMergeTrack={onMergeTrack} />);

    // "New song" overrides the preselected open track.
    fireEvent.change(screen.getByLabelText('Import as'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('Any Suno song link'), { target: { value: `https://suno.com/song/${SONG}` } });
    fireEvent.click(screen.getByRole('button', { name: 'Import to lane' }));
    const offer = await screen.findByRole('button', { name: 'Add as a take of “Tides”' });
    expect(importTrackFromSuno).toHaveBeenCalledWith(`https://suno.com/song/${SONG}`, { silent: true });
    expect(onMergeTrack).not.toHaveBeenCalled();

    offer.focus();
    fireEvent.click(offer);
    await screen.findByText('Moved it into “Tides” as a take.');
    await waitFor(() => expect(screen.getByRole('button', { name: /^Split vocals/ })).toHaveFocus());
    expect(onMergeTrack).toHaveBeenCalledWith('track-new', 'track-open');
    expect(screen.queryByRole('button', { name: /Add as a take of/ })).toBeNull();
  });
});
