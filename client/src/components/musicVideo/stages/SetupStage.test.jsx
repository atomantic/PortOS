// @vitest-environment happy-dom
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
vi.mock('../../../lib/router/index.js', async (orig) => {
  const React = await import('react');
  return { ...(await orig()), Link: ({ to, children, ...rest }) => React.createElement('a', { href: to, ...rest }, children) };
});
import SetupStage from './SetupStage.jsx';

// The linked track's provenance read is out of scope here: leave it pending.
vi.mock('../../../services/apiTracks.js', async (importOriginal) => ({ ...(await importOriginal()), getTrack: vi.fn(() => new Promise(() => {})) }));
vi.mock('../../songs/MidiVisualization.jsx', () => ({ default: () => null }));
vi.mock('../CompositionPreviewPlayer.jsx', () => ({ default: ({ lyrics, seekRequest }) => <div data-testid="playthrough" data-seek={JSON.stringify(seekRequest)}>{lyrics ? 'lyrics' : 'document'}</div> }));

const review = (over = {}) => ({ readiness: null, current: true, busy: false, error: null, save: vi.fn(async () => ({})), reverifyAlignment: vi.fn(async () => ({})), ...over });
const board = (project, extra = {}) => ({
  project, tracks: [], trackName: () => 'Song', tempo: { bpm: '', setBpm: vi.fn() }, audioFilename: 'a.wav', audioUrl: '/data/music/a.wav', locked: false,
  youtube: { editJob: {}, editUrl: '', setEditUrl: vi.fn(), startEdit: vi.fn() },
  midi: { model: 'base', active: false }, busy: {},
  onAnalyze: vi.fn(), onAlignLyrics: vi.fn(), ...extra,
});

describe('Song step', () => {
  it('lays out four open numbered parts with done states and nothing else', () => {
    const project = {
      id: 'p', trackId: 't', audioAnalysis: { durationSec: 10 },
      lyricCues: [{ id: 'c', text: 'hi', words: [{ w: 'hi', startSec: 0, endSec: 1 }] }],
      productionReview: { draft: { lyricsMode: 'vocal', timingStatus: 'verified' } },
    };
    render(<SetupStage board={board(project, { productionReview: review() })} />);
    const steps = screen.getAllByRole('region', { name: /^Step \d/ });
    expect(steps.map((s) => s.getAttribute('aria-label'))).toEqual([
      'Step 1: Track', 'Step 2: Analyze', 'Step 3: Lyrics', 'Step 4: Time and verify',
    ]);
    steps.forEach((s) => expect(within(s).getByText('Done')).toBeTruthy());
    // Advanced audio and project options moved to Project settings; no folds here.
    expect(document.getElementById('mv-setup-advanced-audio')).toBeNull();
    expect(document.querySelector('details#mv-setup-song')).toBeNull();
    expect(within(steps[3]).getByText('Word timing verified against the current master.')).toBeTruthy();
    expect(document.querySelectorAll('#mv-lyric-timing')).toHaveLength(1);
    expect(within(document.getElementById('mv-lyric-timing')).getByRole('checkbox', { name: 'Show automatic lyric overlays' })).toBeTruthy();
  });

  it('marks every part to do for an empty project', () => {
    render(<SetupStage board={board({ id: 'p' })} />);
    expect(screen.getAllByText('To do')).toHaveLength(4);
  });

  it('verifies the timing on the step itself, keeping an unsaved planning draft in step', async () => {
    const save = vi.fn(async () => ({}));
    const setPlanning = vi.fn();
    const project = { id: 'p', trackId: 't', audioAnalysis: {}, lyricCues: [{ id: 'c', text: 'hi', startSec: 1, endSec: 2, words: [{ w: 'hi' }] }],
      productionReview: { draft: { cast: 'kept', lyricsMode: 'vocal', timingStatus: 'provisional', timingNotes: '' } } };
    render(<SetupStage board={board(project, { productionReview: review({ save }), planningDraft: [{ cast: 'edited', lyricsMode: 'vocal' }, setPlanning] })} />);
    fireEvent.change(screen.getByLabelText('Notes (optional)'), { target: { value: 'Listened through twice' } });
    // The timing is judged on the lyric playthrough shown beside the button.
    expect(screen.getByTestId('playthrough').textContent).toBe('lyrics');
    await fireEvent.click(screen.getByRole('button', { name: 'Timing looks right' }));
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ cast: 'kept', lyricsMode: 'vocal', timingStatus: 'verified', timingNotes: 'Listened through twice' }));
    await vi.waitFor(() => expect(setPlanning).toHaveBeenCalledWith({ cast: 'edited', lyricsMode: 'vocal', timingStatus: 'verified', timingNotes: 'Listened through twice' }));
  });

  it('lists suspect lyric text and timecodes and jumps the playthrough to that line on every click', () => {
    const project = { id: 'p', trackId: 't', audioAnalysis: {}, productionReview: { draft: { lyricsMode: 'vocal', timingStatus: 'verified' } }, lyricCues: [
      { id: 'c', text: 'under blue skies', startSec: 60, endSec: 65, suspect: true,
        words: [{ w: 'under', startSec: 61.2, endSec: 61.3 }] },
      { id: 'd', text: 'walking home', startSec: 70, endSec: 72 },
    ] };
    render(<SetupStage board={board(project, { productionReview: review() })} />);
    const jump = screen.getByRole('button', { name: '1:01.20 — under blue skies' });
    expect(screen.queryByRole('button', { name: /walking home/ })).toBeNull();
    fireEvent.click(jump);
    expect(JSON.parse(screen.getByTestId('playthrough').dataset.seek)).toEqual({ t: 61.2, n: 1, play: true });
    fireEvent.click(jump);
    expect(JSON.parse(screen.getByTestId('playthrough').dataset.seek)).toEqual({ t: 61.2, n: 2, play: true });
  });

  it('flags words aligned to vocal silence with a one-tap line re-align, without blocking the confirmation', () => {
    const onAlignLyrics = vi.fn(async () => {});
    const project = { id: 'p', trackId: 't', audioAnalysis: {}, productionReview: { draft: { lyricsMode: 'vocal', timingStatus: 'provisional' } }, lyricCues: [
      { id: 'c', text: 'under neon', startSec: 3, endSec: 4, silentWords: [1],
        words: [{ w: 'under', startSec: 3, endSec: 3.5, conf: 'matched' }, { w: 'neon', startSec: 3.5, endSec: 4, conf: 'matched' }] },
    ] };
    render(<SetupStage board={board(project, { productionReview: review(), onAlignLyrics })} />);
    const jump = screen.getByRole('button', { name: '0:03.00 — under neon' });
    expect(within(jump).getByText('neon').className).toContain('underline');
    expect(within(jump).getByText('under').className).not.toContain('underline');
    fireEvent.click(screen.getByRole('button', { name: 'Re-align line' }));
    expect(onAlignLyrics).toHaveBeenCalledWith('c');
    expect(screen.getByRole('button', { name: 'Timing looks right' })).toBeEnabled();
  });

  describe('lines the sheet check could not confirm', () => {
    const unheard = (id, text, startSec) => ({ id, text, startSec, endSec: startSec + 2, unconfirmed: true, words: [{ w: text, startSec, endSec: startSec + 2, conf: 'matched' }] });
    const makeProject = () => ({ id: 'p', trackId: 't', audioAnalysis: {}, productionReview: { draft: { lyricsMode: 'vocal', timingStatus: 'provisional' } },
      lyricCues: [unheard('a', 'first', 100), unheard('b', 'second', 110), { id: 'c', text: 'third', startSec: 120, endSec: 122 }] });

    it('lists them after a reload with Play and Re-align, and Sounds right clears only that mark', async () => {
      const project = makeProject();
      const onSave = vi.fn(async () => ({}));
      const onEditLocal = vi.fn();
      const onAlignLyrics = vi.fn(async () => {});
      render(<SetupStage board={board(project, { productionReview: review(), saveProjectFields: onSave, editProjectLocal: onEditLocal, onAlignLyrics })} />);
      expect(screen.getByRole('button', { name: '1:40.00 — first' })).toBeTruthy();
      expect(screen.getByRole('button', { name: '1:50.00 — second' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: /third/ })).toBeNull();
      expect(screen.getAllByText('Could not be confirmed by the check')).toHaveLength(2);
      expect(screen.getAllByRole('button', { name: 'Re-align line' })).toHaveLength(2);
      fireEvent.click(screen.getAllByRole('button', { name: 'Sounds right' })[0]);
      await vi.waitFor(() => expect(onSave).toHaveBeenCalledOnce());
      const [{ lyricCues }] = onSave.mock.calls[0];
      expect(lyricCues).toHaveLength(3);
      expect(lyricCues[0]).toEqual({ ...project.lyricCues[0], unconfirmed: undefined });
      expect('unconfirmed' in lyricCues[0]).toBe(false);
      expect(lyricCues[1]).toBe(project.lyricCues[1]);
    });

    it('names the count in an inline confirm before marking the timing verified', () => {
      const save = vi.fn(async () => ({}));
      render(<SetupStage board={board(makeProject(), { productionReview: review({ save }) })} />);
      fireEvent.click(screen.getByRole('button', { name: 'Timing looks right' }));
      expect(save).not.toHaveBeenCalled();
      expect(screen.getByText(/2 lines are still unconfirmed by the check/)).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Keep listening' }));
      expect(screen.getByRole('button', { name: 'Timing looks right' })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Timing looks right' }));
      fireEvent.click(screen.getByRole('button', { name: 'Verify anyway' }));
      expect(save).toHaveBeenCalledWith(expect.objectContaining({ timingStatus: 'verified' }));
    });

    it('verifies straight away when no line is unconfirmed', () => {
      const save = vi.fn(async () => ({}));
      const project = makeProject();
      project.lyricCues = project.lyricCues.map(({ unconfirmed: _u, ...cue }) => cue);
      render(<SetupStage board={board(project, { productionReview: review({ save }) })} />);
      fireEvent.click(screen.getByRole('button', { name: 'Timing looks right' }));
      expect(save).toHaveBeenCalledOnce();
    });
  });

  it('holds the timing check until the aligned words can be played through', () => {
    const project = { id: 'p', trackId: 't', audioAnalysis: {}, lyricCues: [{ id: 'c', text: 'hi', startSec: 1, endSec: 2 }],
      productionReview: { draft: { lyricsMode: 'vocal', timingStatus: 'provisional' } } };
    render(<SetupStage board={board(project, { productionReview: review(), aligningLyrics: true })} />);
    expect(screen.queryByTestId('playthrough')).toBeNull();
    expect(screen.getByText(/Aligning the words to the vocal/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Timing looks right' })).toBeDisabled();
  });

  it('re-verifies a stale timing through the alignment route without requiring a note', () => {
    const reverifyAlignment = vi.fn(async () => ({}));
    const project = { id: 'p', trackId: 't', audioAnalysis: {}, lyricCues: [{ id: 'c', text: 'hi', startSec: 1, endSec: 2 }], productionReview: { draft: { lyricsMode: 'vocal', timingStatus: 'verified' } } };
    render(<SetupStage board={board(project, { productionReview: review({ reverifyAlignment, readiness: { alignment: { status: 'stale' } } }) })} />);
    const button = screen.getByRole('button', { name: 'Timing still looks right' });
    expect(button).toBeEnabled();
    fireEvent.change(screen.getByLabelText('Notes (optional)'), { target: { value: 'New master checked' } });
    fireEvent.click(button);
    expect(reverifyAlignment).toHaveBeenCalledWith('New master checked');
  });

  it('keeps an unsaved planning draft in step after a re-verify', async () => {
    const setPlanning = vi.fn();
    const project = { id: 'p', trackId: 't', audioAnalysis: {}, lyricCues: [{ id: 'c', text: 'hi', startSec: 1, endSec: 2 }], productionReview: { draft: { lyricsMode: 'vocal', timingStatus: 'verified', timingNotes: 'old' } } };
    render(<SetupStage board={board(project, {
      productionReview: review({ readiness: { alignment: { status: 'stale' } } }),
      planningDraft: [{ cast: 'edited', timingStatus: 'verified', timingNotes: 'old' }, setPlanning],
    })} />);
    fireEvent.change(screen.getByLabelText('Notes (optional)'), { target: { value: 'New master checked' } });
    fireEvent.click(screen.getByRole('button', { name: 'Timing still looks right' }));
    await vi.waitFor(() => expect(setPlanning).toHaveBeenCalledWith({ cast: 'edited', timingStatus: 'verified', timingNotes: 'New master checked' }));
  });

  it('confirms an instrumental straight away; a note is optional', () => {
    const save = vi.fn(async () => ({}));
    const project = { id: 'p', trackId: 't', audioAnalysis: {}, productionReview: { draft: {} } };
    render(<SetupStage board={board(project, { productionReview: review({ save }) })} />);
    fireEvent.click(screen.getByRole('radio', { name: 'Instrumental' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm instrumental' }));
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ lyricsMode: 'instrumental', timingNotes: '' }));
  });

  it('saves a song with no lyrics as instrumental from the Lyrics step, keeping an unsaved planning draft in step', async () => {
    const save = vi.fn(async () => ({}));
    const setPlanning = vi.fn();
    const project = { id: 'p', trackId: 't', audioAnalysis: {}, productionReview: { draft: { cast: 'kept', lyricsMode: 'vocal', timingStatus: 'provisional' } } };
    render(<SetupStage board={board(project, { productionReview: review({ save }), planningDraft: [{ cast: 'edited' }, setPlanning] })} />);
    const lyricsStep = screen.getByRole('region', { name: 'Step 3: Lyrics' });
    expect(within(lyricsStep).getByText('To do')).toBeTruthy();
    fireEvent.click(within(lyricsStep).getByRole('button', { name: 'No lyrics (instrumental)' }));
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ cast: 'kept', lyricsMode: 'instrumental' }));
    await vi.waitFor(() => expect(setPlanning).toHaveBeenCalledWith({ cast: 'edited', lyricsMode: 'instrumental' }));
  });

  it('shows a saved instrumental as done on the Lyrics and timing steps, with a way back', () => {
    const save = vi.fn(async () => ({}));
    const project = { id: 'p', trackId: 't', audioAnalysis: {}, productionReview: { draft: { lyricsMode: 'instrumental' } } };
    render(<SetupStage board={board(project, { productionReview: review({ save }) })} />);
    const lyricsStep = screen.getByRole('region', { name: 'Step 3: Lyrics' });
    expect(within(lyricsStep).getByText('Done')).toBeTruthy();
    expect(within(screen.getByRole('region', { name: 'Step 4: Time and verify' })).getByText('Done')).toBeTruthy();
    expect(within(lyricsStep).getByText(/saved as an instrumental/)).toBeTruthy();
    // The timing check below agrees instead of still offering the vocal check.
    expect(screen.getByRole('radio', { name: 'Instrumental' })).toBeChecked();
    fireEvent.click(within(lyricsStep).getByRole('button', { name: 'This song has lyrics' }));
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ lyricsMode: 'vocal' }));
  });

  it('offers no instrumental shortcut once the song has lyric lines', () => {
    const project = { id: 'p', trackId: 't', audioAnalysis: {}, lyricCues: [{ id: 'c', text: 'hi', startSec: 1, endSec: 2 }], productionReview: { draft: { lyricsMode: 'vocal' } } };
    render(<SetupStage board={board(project, { productionReview: review() })} />);
    expect(screen.queryByRole('button', { name: 'No lyrics (instrumental)' })).toBeNull();
  });
});
