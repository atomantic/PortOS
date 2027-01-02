import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from '../../../lib/router/index.js';
import { encodeMidiFile } from '../../../../../server/lib/midiFile.js';
import { readStudio } from '../../../../../server/lib/songSynth/songSynthStudio.js';
import {
  analyzeTrack, checkTrackMix, getTrack, getTrackIntel, getTrackLyricCues, listTrackStems, saveTrackLyricLine, separateTrackStems, startTrackLyricAlign,
} from '../../../services/apiTracks.js';
import { useSocketEvent } from '../../../hooks/useSocketEvent';
import { fetchTrackMidiBytes, getTrackMidi, transcribeTrackMidi } from '../../../services/apiTrackMidi.js';
import { createMusicVideoFromTrack } from '../../../services/apiMusicVideoProjects.js';
import { intelTargetOf } from './dawIntel.js';
import DawIntelPanel from './DawIntelPanel';
import DawIntelProvider from './DawIntelProvider';
import DawIntelTimeline from './DawIntelTimeline';

vi.mock('../../../services/apiTracks.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getTrack: vi.fn(), getTrackIntel: vi.fn(), listTrackStems: vi.fn(), getTrackLyricCues: vi.fn(), saveTrackLyricLine: vi.fn(),
  analyzeTrack: vi.fn(), checkTrackMix: vi.fn(), separateTrackStems: vi.fn(), startTrackLyricAlign: vi.fn(),
}));
vi.mock('../../../hooks/useSocketEvent', async (importOriginal) => ({ ...(await importOriginal()), useSocketEvent: vi.fn() }));
vi.mock('../../../services/apiTrackMidi.js', async (importOriginal) => ({
  ...(await importOriginal()), getTrackMidi: vi.fn(), fetchTrackMidiBytes: vi.fn(), transcribeTrackMidi: vi.fn(),
}));
vi.mock('../../../services/apiMusicVideoProjects.js', () => ({ createMusicVideoFromTrack: vi.fn() }));
// Frames the test pushes for a job's event URL; everything else stays idle.
const frames = vi.hoisted(() => ({}));
vi.mock('../../../hooks/useSseProgress', () => ({
  useSseProgress: vi.fn((url) => (url && frames[url]
    ? { latest: frames[url], latestUrl: url, closed: frames[url].type !== 'progress', isOpen: frames[url].type === 'progress' }
    : { latest: null, closed: false, isOpen: false })),
  isTerminalSseFrame: (frame) => ['complete', 'error', 'canceled'].includes(frame?.type),
}));

const strip = { pan: 0, eq: { lowDb: 0, midDb: 0, highDb: 0 }, muted: false, solo: false, gainDb: 0, duckAmount: 0 };
const clip = { id: 'clip-1', label: 'Neon Walk', audioFilename: 'neon.wav', sourceTrackId: 'track-1', sourceRenderId: 'take-1', startSec: 2, durationSec: 20, inSec: 0, outSec: 20, fadeInSec: 0, fadeOutSec: 0, gainDb: 0, playbackRate: 1, loop: false };
const baseSession = () => ({ id: 'daw-1', bpm: 100, timeSignature: [4, 4], key: null, bars: 8, sections: [], groups: [], lanes: [{ id: 'lane-mix', name: 'Neon Walk', kind: 'audio', ...strip, clips: [clip] }] });
const analysis = { bpm: 128, key: { key: 'A', mode: 'minor' }, durationSec: 20, chords: [{ startSec: 0, endSec: 4, label: 'Am' }], sections: [{ label: 'Verse', startSec: 0, endSec: 8 }] };
const cues = [{ id: 'l1', text: 'Walking home', startSec: 1, endSec: 3 }, { id: 'l2', text: 'under neon', startSec: 4, endSec: 6 }];

function Where() {
  const location = useLocation();
  return <p data-testid="where">{location.pathname}</p>;
}

const mockTrack = ({ withCache = true } = {}) => {
  getTrack.mockResolvedValue({ id: 'track-1', title: 'Neon Walk', lyrics: '[Verse]\nWalking home\nunder neon' });
  getTrackIntel.mockResolvedValue(withCache ? { audioFilename: 'neon.wav', audioAnalysis: analysis, waveformPeaks: null } : null);
  listTrackStems.mockResolvedValue({ renderId: 'take-1', modes: withCache ? { '4-stem': { vocals: 'v.wav', drums: 'd.wav' } } : {}, active: [] });
  getTrackMidi.mockResolvedValue({ midiTranscription: withCache ? { filename: 'neon.mid', model: 'large', bpm: 120 } : null, jobId: null });
  getTrackLyricCues.mockResolvedValue({ lyricCues: withCache ? { cues, alignmentSource: 'mms-fa' } : null });
};

function Harness({ session = baseSession(), edit = vi.fn(), importTake = vi.fn(), sources = { 'neon.wav': { status: 'ready', seconds: 40, peaks: new Float32Array(4) } }, engine = { position: () => 3 }, onSeek = vi.fn(), selection = null }) {
  const target = intelTargetOf(session, selection);
  return (
    <MemoryRouter initialEntries={['/music/daw/daw-1']}>
      <Routes>
        <Route path="*" element={<>
          <Where />
          <DawIntelProvider target={target} session={session} edit={edit} importTake={importTake} sources={sources}>
            <DawIntelTimeline session={session} seconds={30} sources={sources} engine={engine} playing={false} positionRevision={0} pxPerSec={40} snap="beat"
              selection={selection} onSelect={vi.fn()} onEdit={edit} onSeek={onSeek} />
            <DawIntelPanel />
          </DawIntelProvider>
        </>} />
      </Routes>
    </MemoryRouter>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const key of Object.keys(frames)) delete frames[key];
  mockTrack();
});
afterEach(cleanup);

const applied = (edit, session = baseSession()) => edit.mock.calls.reduce((current, [change]) => (typeof change === 'function' ? change(current) : { ...current, ...change }), session);

describe('DawIntelPanel', () => {
  it('shows what the services already hold as cached and reuses it', async () => {
    render(<Harness />);
    expect(await screen.findByText(/128 BPM · A minor/)).toBeInTheDocument();
    expect(screen.getAllByText(/cached/i).length).toBeGreaterThanOrEqual(3);
    expect(screen.getByText('2 lines aligned')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reanalyze' })).toBeInTheDocument();
    expect(analyzeTrack).not.toHaveBeenCalled();
    expect(separateTrackStems).not.toHaveBeenCalled();
  });

  it('says what to do when no library clip is selected', async () => {
    const session = baseSession();
    session.lanes[0].clips = [{ ...clip, sourceTrackId: undefined }];
    render(<Harness session={session} />);
    expect(await screen.findByText(/Select a clip from a library track/)).toBeInTheDocument();
    expect(getTrackIntel).not.toHaveBeenCalled();
  });

  it('analyzes and syncs the session tempo, key and sections as one edit', async () => {
    const edit = vi.fn();
    mockTrack({ withCache: false });
    analyzeTrack.mockResolvedValue({ audioFilename: 'neon.wav', audioAnalysis: analysis });
    render(<Harness edit={edit} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Analyze' }));
    await screen.findByText(/128 BPM/);
    expect(analyzeTrack).toHaveBeenCalledWith('track-1', 'take-1', { refresh: false }, { silent: true });
    fireEvent.click(screen.getByRole('button', { name: 'Sync Session BPM & Sections' }));
    expect(edit).toHaveBeenCalledTimes(1);
    expect(applied(edit)).toMatchObject({ bpm: 128, key: 'A minor', sections: [{ label: 'Verse', startSec: 2, endSec: 10 }] });
  });

  it('checks the mix with the session tempo and shows the readings and notes', async () => {
    checkTrackMix.mockResolvedValue({
      integratedLufs: -15.3, loudnessRange: 6.4, truePeakDb: -1.2, peakToLoudnessDb: 14.1, tiltDbPerOctave: -5.2, correlation: 0.83, lowCorrelation: 0.99,
      bands: { sub: { shareDb: -6.7 }, mids: { shareDb: -8.2 } }, sections: [{ fromBar: 0, toBar: 8, lufs: -21.2 }, { fromBar: 8, toBar: 16, lufs: -15.5 }],
      findings: [{ level: 'warn', text: 'True peak -0.4 dBTP is above −1 dBTP.' }],
    });
    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: 'Check Mix' }));
    expect(await screen.findByText('-15.3 LUFS')).toBeInTheDocument();
    expect(checkTrackMix).toHaveBeenCalledWith('track-1', 'take-1', { bpm: 100, beats: 4 }, { silent: true });
    expect(screen.getByText(/-21.2 → -15.5 LUFS/)).toBeInTheDocument();
    expect(screen.getByText('True peak -0.4 dBTP is above −1 dBTP.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check again' })).toBeInTheDocument();
  });

  it('splits into stems, then lays them over the clip and mutes the full mix', async () => {
    mockTrack({ withCache: false });
    const edit = vi.fn();
    const stemClip = (id) => ({ ...clip, id, startSec: 0, durationSec: 40, outSec: 40, stemRole: id });
    const importTake = vi.fn(async () => ({
      ...baseSession(), lanes: [...baseSession().lanes, { id: 'lane-v', name: 'Vocals', kind: 'audio', ...strip, clips: [stemClip('vocals')] }],
    }));
    separateTrackStems.mockResolvedValue({ jobId: 'job-s' });
    const view = render(<Harness edit={edit} importTake={importTake} />);
    fireEvent.change(await screen.findByLabelText('Split mode'), { target: { value: '4-stem' } });
    fireEvent.click(screen.getByRole('button', { name: 'Split into Stems' }));
    await waitFor(() => expect(separateTrackStems).toHaveBeenCalledWith('track-1', { mode: '4-stem', renderId: 'take-1' }, { silent: true }));
    expect(await screen.findByRole('button', { name: 'Cancel stem separation' })).toBeInTheDocument();

    frames['/api/tracks/stems/separate/job-s/events'] = { type: 'complete', mode: '4-stem', stems: { vocals: 'v.wav' } };
    view.rerender(<Harness edit={edit} importTake={importTake} />);
    await waitFor(() => expect(importTake).toHaveBeenCalledWith({ trackId: 'track-1', stems: [{ audioFilename: 'v.wav', stemRole: 'vocals', sourceRenderId: 'take-1' }] }));
    await waitFor(() => expect(edit).toHaveBeenCalled());
    const next = applied(edit, await importTake());
    expect(next.lanes[0].muted).toBe(true);
    expect(next.lanes[1].clips[0]).toMatchObject({ startSec: 2, durationSec: 20, outSec: 20 });
  });

  it.each([
    ['Split into Stems', 'Cancel stem separation', '/api/tracks/stems/separate/job-1/events'],
    ['Transcribe to MIDI', 'Cancel midi transcription', '/api/tracks/transcribe-midi/job-1/events'],
    ['Align Lyrics', 'Cancel lyric alignment', '/api/tracks/lyrics/align/job-1/events'],
  ])('keeps the keyboard on %s, its Cancel and back, and takes no focus from anywhere else (#25938)', async (start, cancel, events) => {
    const user = userEvent.setup();
    mockTrack({ withCache: false });
    for (const begin of [separateTrackStems, transcribeTrackMidi, startTrackLyricAlign]) begin.mockResolvedValue({ jobId: 'job-1' });
    const view = render(<Harness />);
    const startButton = () => screen.findByRole('button', { name: start });
    const cancelButton = () => screen.findByRole('button', { name: cancel });
    const end = async () => {
      frames[events] = { type: 'error', error: 'Stopped' };
      view.rerender(<Harness />);
      await startButton();
      delete frames[events];
    };

    (await startButton()).focus();
    await user.keyboard('{Enter}');
    expect(await cancelButton()).toHaveFocus();
    await end();
    expect(await startButton()).toHaveFocus();

    await user.keyboard('{Enter}');
    await cancelButton();
    screen.getByRole('button', { name: 'Create Music Video' }).focus();
    const elsewhere = document.activeElement;
    await end();
    expect(elsewhere).toHaveFocus();

    await user.click(await startButton());
    await cancelButton();
    expect(document.body).toHaveFocus();
    await end();
    expect(document.body).toHaveFocus();
  });

  it('announces each stage of a job once while its percent moves on a named bar (#25936)', async () => {
    mockTrack({ withCache: false });
    startTrackLyricAlign.mockResolvedValue({ jobId: 'job-a' });
    const view = render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: 'Align Lyrics' }));
    await screen.findByRole('button', { name: 'Cancel lyric alignment' });
    const push = (stage, percent) => {
      frames['/api/tracks/lyrics/align/job-a/events'] = { type: 'progress', stage, percent };
      view.rerender(<Harness />);
    };
    push('separating', 1);
    const region = screen.getByRole('status');
    let changes = 0;
    const observer = new MutationObserver((records) => { changes += records.length; });
    observer.observe(region, { childList: true, characterData: true, subtree: true, attributes: true });
    for (let percent = 2; percent <= 40; percent += 1) push('separating', percent);
    changes += observer.takeRecords().length;
    expect(changes).toBe(0);
    expect(region).toHaveTextContent(/^Separating$/);
    expect(region.querySelector('button')).toBeNull();
    expect(screen.getByText('40%')).toBeVisible();
    expect(screen.getByRole('progressbar', { name: 'Lyric alignment progress' })).toHaveAttribute('aria-valuenow', '40');

    push('transcribing', 41);
    expect(observer.takeRecords()).toHaveLength(1);
    expect(region).toHaveTextContent(/^Transcribing$/);
    observer.disconnect();
  });

  it('re-adds a cached split without separating again', async () => {
    const importTake = vi.fn(async () => baseSession());
    render(<Harness importTake={importTake} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add as lanes' }));
    await waitFor(() => expect(importTake).toHaveBeenCalledTimes(1));
    expect(importTake.mock.calls[0][0].stems.map((stem) => stem.stemRole)).toEqual(['vocals', 'drums']);
    expect(separateTrackStems).not.toHaveBeenCalled();
  });

  it('routes the selected clip to a Synth sampler lane with a library sample', async () => {
    const edit = vi.fn();
    render(<Harness edit={edit} />);
    fireEvent.click(await screen.findByRole('button', { name: /Route .* to Synth Sampler/ }));
    const lane = applied(edit).lanes.at(-1);
    expect(lane).toMatchObject({ kind: 'synth', name: 'Sampler · Sample' });
    expect(readStudio(lane.synthSource).patches[0].sample).toMatchObject({ origin: 'library', filename: 'neon.wav', start: 0, end: 0.5 });
    fireEvent.click(screen.getByRole('button', { name: 'Route to Vocoder' }));
    expect(applied(edit).lanes.at(-1).synthSource).toContain('.vocode("voice")');
  });

  it('turns a cached MIDI transcription into editable Synth lanes', async () => {
    const edit = vi.fn();
    fetchTrackMidiBytes.mockResolvedValue(encodeMidiFile({
      tempos: [{ timeSec: 0, bpm: 120 }], tracks: [{ index: 0, name: 'Bass', program: 33 }],
      notes: [{ track: 0, midi: 40, startSec: 0, durationSec: 0.5, velocity: 0.8 }],
    }));
    render(<Harness edit={edit} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add as Editable Synth Lanes' }));
    await waitFor(() => expect(edit).toHaveBeenCalled());
    expect(applied(edit).lanes.at(-1)).toMatchObject({ kind: 'synth', name: 'Bass' });
    expect(fetchTrackMidiBytes).toHaveBeenCalledWith(expect.objectContaining({ filename: 'neon.mid' }));
  });

  it('aligns lyrics and shows the new lines on completion', async () => {
    mockTrack({ withCache: false });
    startTrackLyricAlign.mockResolvedValue({ jobId: 'job-a' });
    const view = render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: 'Align Lyrics' }));
    await waitFor(() => expect(startTrackLyricAlign).toHaveBeenCalledWith('track-1', { renderId: 'take-1' }, { silent: true }));
    frames['/api/tracks/lyrics/align/job-a/events'] = { type: 'complete', lyricCues: { cues, alignmentSource: 'whisper' } };
    view.rerender(<Harness />);
    expect(await screen.findByText('2 lines aligned')).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Walking home' })).toBeInTheDocument();
  });

  it('starts a Music Video from the track and opens its setup', async () => {
    createMusicVideoFromTrack.mockResolvedValue({ project: { id: 'mv-9' }, seeded: { analysis: true, lyricsAligned: true, vocalStem: true, midi: false } });
    render(<Harness />);
    fireEvent.click(await screen.findByRole('button', { name: 'Create Music Video' }));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/music-video/mv-9/setup'));
    expect(createMusicVideoFromTrack).toHaveBeenCalledWith({ trackId: 'track-1' }, { silent: true });
  });

  // A bounce, to a new or an existing track, moves `session.trackId`; the clips keep their source.
  it('starts the Music Video on the project song a bounce moved to, and names it (#28353)', async () => {
    createMusicVideoFromTrack.mockResolvedValue({ project: { id: 'mv-9' }, seeded: {} });
    const clipTrack = await getTrack();
    getTrack.mockImplementation(async (id) => (id === 'track-2' ? { id, title: 'Neon Walk (bounce)' } : clipTrack));
    const view = render(<Harness session={{ ...baseSession(), trackId: 'track-1' }} />);
    expect(await screen.findByText('Uses Neon Walk')).toBeInTheDocument();

    view.rerender(<Harness session={{ ...baseSession(), trackId: 'track-2' }} />);
    expect(await screen.findByText('Uses Neon Walk (bounce)')).toBeInTheDocument();
    // Analysis and stems still work on the selected clip's take.
    expect(getTrackIntel).not.toHaveBeenCalledWith('track-2', expect.anything(), expect.anything());
    fireEvent.click(screen.getByRole('button', { name: 'Create Music Video' }));
    await waitFor(() => expect(createMusicVideoFromTrack).toHaveBeenCalledWith({ trackId: 'track-2' }, { silent: true }));
  });
});

describe('DawLyricsLane', () => {
  const lane = () => screen.getByRole('group', { name: 'Lyrics and chords' });

  it('places sections, chords and lines on the timeline and follows the playhead', async () => {
    render(<Harness engine={{ position: () => 5 }} />);
    const line = await screen.findByRole('button', { name: 'Walking home' });
    // The clip starts at 2 s, so the take's 1 s line sits at 3 s: 3 * 40 px.
    expect(line.parentElement).toHaveStyle({ left: '120px' });
    expect(within(lane()).getByText('Verse')).toHaveStyle({ left: '80px' });
    expect(within(lane()).getByText('Am')).toBeInTheDocument();
    // Playhead 5 s on the timeline is 3 s into the take: between the two lines, so neither is current.
    expect(screen.getByRole('button', { name: 'under neon' })).not.toHaveAttribute('aria-current');
    expect(line).not.toHaveAttribute('aria-current');
  });

  it('marks the line being sung', async () => {
    render(<Harness engine={{ position: () => 7 }} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'under neon' })).toHaveAttribute('aria-current', 'true'));
  });

  it('seeks to a line, offers every export format and edits a line', async () => {
    const onSeek = vi.fn();
    saveTrackLyricLine.mockResolvedValue({ lyricCues: { cues, alignmentSource: 'manual' } });
    render(<Harness onSeek={onSeek} />);
    fireEvent.click(await screen.findByRole('button', { name: 'under neon' }));
    expect(onSeek).toHaveBeenCalledWith(6);
    for (const label of ['LRC', 'SRT', 'VTT']) {
      expect(screen.getByRole('link', { name: `Export ${label}` }).getAttribute('href')).toContain('/api/tracks/track-1/lyrics/export');
    }
    fireEvent.click(screen.getByRole('button', { name: 'Edit line 1' }));
    expect(screen.getByLabelText('Lyric line')).toHaveFocus();
    fireEvent.change(screen.getByLabelText('Lyric line'), { target: { value: 'Walking back home' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveTrackLyricLine).toHaveBeenCalledWith('track-1', 'take-1', { id: 'l1', text: 'Walking back home' }, { silent: true }));
    await waitFor(() => expect(screen.getByRole('group', { name: 'Line 1' })).toHaveFocus());
  });

  it('shows a line that lost its start and gives it one from the playhead', async () => {
    getTrackLyricCues.mockResolvedValue({ lyricCues: { cues: [cues[0], { ...cues[1], startSec: null, endSec: null }], alignmentSource: 'mms-fa' } });
    saveTrackLyricLine.mockResolvedValue({ lyricCues: { cues, alignmentSource: 'manual' } });
    render(<Harness engine={{ position: () => 4.5 }} />);
    fireEvent.click(await screen.findByRole('button', { name: /Needs a start:\s*under neon/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Start at playhead' }));
    await waitFor(() => expect(saveTrackLyricLine).toHaveBeenCalledWith('track-1', 'take-1', { id: 'l2', startSec: 2.5 }, { silent: true }));
    await waitFor(() => expect(screen.queryByRole('button', { name: /Needs a start/ })).toBeNull());
  });

  it('moves a line start to the playhead in the take\'s own seconds', async () => {
    saveTrackLyricLine.mockResolvedValue({ lyricCues: { cues, alignmentSource: 'manual' } });
    render(<Harness engine={{ position: () => 4.5 }} />);
    await screen.findByRole('button', { name: 'Walking home' });
    fireEvent.click(screen.getByRole('button', { name: 'Edit line 2' }));
    fireEvent.click(screen.getByRole('button', { name: 'Start at playhead' }));
    await waitFor(() => expect(saveTrackLyricLine).toHaveBeenCalledWith('track-1', 'take-1', { id: 'l2', startSec: 2.5 }, { silent: true }));
  });

  const linesBecome = async (next) => {
    getTrackLyricCues.mockResolvedValue({ lyricCues: { cues: next, alignmentSource: 'mms-fa' } });
    const [, changed] = useSocketEvent.mock.calls.findLast(([event]) => event === 'track:changed');
    await act(async () => { changed({ id: 'track-1' }); });
  };

  it('saves the line the editor opened on after a new alignment moved it', async () => {
    saveTrackLyricLine.mockResolvedValue({ lyricCues: { cues, alignmentSource: 'mms-fa' } });
    render(<Harness />);
    await screen.findByRole('button', { name: 'under neon' });
    fireEvent.click(screen.getByRole('button', { name: 'Edit line 2' }));
    fireEvent.change(screen.getByLabelText('Lyric line'), { target: { value: 'under neon lights' } });
    await linesBecome([{ id: 'l0', text: 'a new first line', startSec: 0, endSec: 0.5 }, ...cues]);
    expect(screen.getByRole('button', { name: 'a new first line' })).toBeInTheDocument();
    expect(screen.getByLabelText('Lyric line')).toHaveValue('under neon lights');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveTrackLyricLine).toHaveBeenCalledWith('track-1', 'take-1', { id: 'l2', text: 'under neon lights' }, { silent: true }));
    await waitFor(() => expect(screen.queryByLabelText('Lyric line')).toBeNull());
  });

  it('keeps the typed text when the line was replaced, and sends nothing for text left alone', async () => {
    saveTrackLyricLine.mockRejectedValue(new Error('replaced'));
    render(<Harness />);
    await screen.findByRole('button', { name: 'under neon' });
    fireEvent.click(screen.getByRole('button', { name: 'Edit line 2' }));
    await linesBecome([cues[0], { ...cues[1], id: 'l9' }]);
    fireEvent.change(screen.getByLabelText('Lyric line'), { target: { value: 'under neon lights' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saveTrackLyricLine).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled());
    expect(screen.getByLabelText('Lyric line')).toHaveValue('under neon lights');
    fireEvent.change(screen.getByLabelText('Lyric line'), { target: { value: 'under neon' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByLabelText('Lyric line')).toBeNull());
    expect(saveTrackLyricLine).toHaveBeenCalledTimes(1);
  });
});
