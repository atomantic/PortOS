import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from '../lib/router/index.js';

// Mock the api barrel (RoundEditor.test.jsx harness style).
const api = vi.hoisted(() => ({
  getSong: vi.fn(),
  updateSong: vi.fn(),
  deleteSong: vi.fn(),
  listSongAttachments: vi.fn(),
  uploadSongAttachment: vi.fn(),
  deleteSongAttachment: vi.fn(),
  practiceSong: vi.fn(),
  songAttachmentUrl: (id, filename) => `/api/brain/songbook/${id}/attachments/${filename}`,
  // Cross-link picker options (#4103) — the editor loads both lists on mount.
  listRounds: vi.fn(),
  listTrackSummaries: vi.fn(),
}));
vi.mock('../services/apiSongbook.js', () => ({
  getSong: api.getSong,
  updateSong: api.updateSong,
  deleteSong: api.deleteSong,
  listSongAttachments: api.listSongAttachments,
  uploadSongAttachment: api.uploadSongAttachment,
  deleteSongAttachment: api.deleteSongAttachment,
  practiceSong: api.practiceSong,
  songAttachmentUrl: api.songAttachmentUrl,
}));
vi.mock('../services/apiRounds.js', () => ({ listRounds: api.listRounds }));
vi.mock('../services/apiTracks.js', () => ({ listTrackSummaries: api.listTrackSummaries }));
vi.mock('../components/ui/Toast');

import toast from '../components/ui/Toast';
import SongBookViewer from './SongBookViewer.jsx';

// Invented fixture data only (privacy convention) — nonsense sheet content.
const SHEET = `[Chorus]
C  G  Am  F
Nonsense words here`;

const song = (extra = {}) => ({
  id: 'abc',
  title: 'Example Song',
  artist: 'The Placeholders',
  instrument: 'guitar',
  stage: 'new',
  tags: [],
  key: 'C',
  capo: 2,
  tuning: '',
  sourceUrl: '',
  content: { format: 'tab', text: SHEET },
  notes: '',
  attachments: [],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...extra,
});

// A router object, mounted the way main.jsx mounts the app, so a test can
// navigate from outside the tree and SongBookViewer's unsaved-draft guard
// (`useBlocker`) sees it (#3958). The index route stands in for anywhere else
// the user might navigate (sidebar link, ⌘K, Back).
// router.navigate renders its update in a transition — settle it inside act()
// or the suite's strict act-warning guard fails the test (src/test/setup.js).
const navigate = (router, to) => act(async () => { await router.navigate(to); });

const renderPage = (path = '/songbook/abc', { history = [] } = {}) => {
  const router = createMemoryRouter([
    { path: '/songbook', element: <div>All songs index</div> },
    { path: '/songbook/:id', element: <SongBookViewer /> },
  ], { initialEntries: [...history, path], initialIndex: history.length });
  return { ...render(<RouterProvider router={router} />), router };
};

// SongLinksEditor starts its picker loads when edit mode mounts. Wait for the
// edit form, then drain those mount promises inside act so a late picker commit
// cannot spill into the current or following test (#5517).
const settleSongLinksEditor = () => act(async () => {});
const waitForEditMode = async () => {
  await screen.findByLabelText('Content');
  await settleSongLinksEditor();
};
// The play-mode Audio card ships COLLAPSED (its body is `hidden`, so nothing
// inside is in the accessibility tree) — a test that drives the transport opens
// it the way a user would.
const openAudioCard = () => fireEvent.click(screen.getByRole('button', { name: /^Audio/ }));

const renderEditPage = async (path = '/songbook/abc?mode=edit', options) => {
  const page = renderPage(path, options);
  await waitForEditMode();
  return page;
};

describe('SongBookViewer', () => {
  beforeEach(() => {
    api.getSong.mockReset().mockResolvedValue(song());
    api.listSongAttachments.mockReset().mockResolvedValue([]);
    api.updateSong.mockReset();
    api.deleteSong.mockReset();
    api.practiceSong.mockReset();
    api.listRounds.mockReset().mockResolvedValue({ rounds: [{ id: 'r1', title: 'Example Round' }] });
    api.listTrackSummaries.mockReset().mockResolvedValue([{ id: 't1', title: 'Example Track' }]);
    globalThis.localStorage?.clear?.();
  });

  describe('edit-mode picker settling (#5517)', () => {
    it('drains delayed Round and Track picker updates before returning control', async () => {
      api.listRounds.mockImplementation(() => Promise.resolve().then(() => ({
        rounds: [{ id: 'r1', title: 'Example Round' }],
      })));
      api.listTrackSummaries.mockImplementation(() => Promise.resolve().then(() => [
        { id: 't1', title: 'Example Track' },
      ]));

      renderPage('/songbook/abc?mode=edit');
      await settleSongLinksEditor();
      const type = screen.getByLabelText('Link type');
      const target = screen.getByLabelText('Record to link');
      expect(target).toBeEnabled();
      expect(within(target).getByRole('option', { name: 'Example Round' })).toBeTruthy();

      fireEvent.change(type, { target: { value: 'track' } });
      expect(within(screen.getByLabelText('Record to link')).getByRole('option', { name: /^Example Track · / })).toBeTruthy();
    });
  });

  it('renders the parsed sheet in play mode', async () => {
    renderPage();
    expect(await screen.findByText('Example Song')).toBeTruthy();
    // Section header + lyric line from parseTabSheet.
    expect(await screen.findByText('Chorus')).toBeTruthy();
    expect([...screen.getByText('Nonsense').closest('[data-chord-lyric-pair]').children]
      .map((chunk) => chunk.lastChild.textContent).join('')).toBe('Nonsense words here');
    // Meta badges
    expect(screen.getByText('Key C')).toBeTruthy();
    expect(screen.getByText('Capo 2')).toBeTruthy();
    // Attachments settle to the empty message (no act warnings left pending).
    expect(await screen.findByText(/No attachments/)).toBeTruthy();
  });

  it('shows the not-found fallback for a stale id', async () => {
    api.getSong.mockRejectedValue(Object.assign(new Error('Song not found'), { status: 404 }));
    api.listSongAttachments.mockRejectedValue(new Error('Song not found'));
    renderPage();
    expect(await screen.findByText('Song not found')).toBeTruthy();
    expect(screen.getByText('Back to SongBook')).toBeTruthy();
  });

  it('shows a retryable load-error state (not "not found") for a non-404 failure', async () => {
    api.getSong.mockRejectedValueOnce(Object.assign(new Error('boom'), { status: 500 }));
    api.listSongAttachments.mockRejectedValue(new Error('boom'));
    renderPage();
    expect(await screen.findByText("Couldn't load this song")).toBeTruthy();
    expect(screen.queryByText('Song not found')).toBeNull();

    // Retry re-runs the load; the next attempt succeeds and renders the song.
    api.getSong.mockResolvedValue(song());
    api.listSongAttachments.mockResolvedValue([]);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Example Song')).toBeTruthy();
  });

  it('flips the stage via a partial updateSong and merges the server record', async () => {
    api.updateSong.mockResolvedValue(song({ stage: 'learned' }));
    renderPage();
    const select = await screen.findByLabelText('Learning stage');
    fireEvent.change(select, { target: { value: 'learned' } });
    expect(api.updateSong).toHaveBeenCalledWith('abc', { stage: 'learned' });
    await waitFor(() => expect(screen.getByLabelText('Learning stage').value).toBe('learned'));
  });

  // A logged practice run moves the stage server-side (#4102), so the chip and
  // the edit draft must both follow the returned record — not just `practice`.
  it('merges a logged practice run, advancing the stage chip', async () => {
    api.practiceSong.mockResolvedValue(song({
      stage: 'learning',
      practice: { ease: 2.5, intervalDays: 1, nextReview: '2099-01-01T00:00:00.000Z', lastReviewed: '2026-03-01T00:00:00.000Z', sessions: 1 },
    }));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Solid' }));
    expect(api.practiceSong).toHaveBeenCalledWith('abc', 4, { silent: true });
    await waitFor(() => expect(screen.getByLabelText('Learning stage').value).toBe('learning'));
    // The stage select stays available as a manual override.
    expect(screen.getByLabelText('Learning stage').disabled).toBe(false);
  });

  it('marks synced-but-absent attachments as not on this machine', async () => {
    api.listSongAttachments.mockResolvedValue([
      { filename: 'aaaa1111-sheet.pdf', label: 'Sheet music', mime: 'application/pdf', size: 1024, sha256: 'x', present: false },
      { filename: 'bbbb2222-local.pdf', label: 'Local copy', mime: 'application/pdf', size: 2048, sha256: 'y', present: true },
    ]);
    renderPage();
    expect(await screen.findByText('not on this machine')).toBeTruthy();
    // The present attachment is a link to the serve URL; the absent one is not.
    const link = screen.getByRole('link', { name: 'Local copy' });
    expect(link.getAttribute('href')).toBe('/api/brain/songbook/abc/attachments/bbbb2222-local.pdf');
    expect(screen.queryByRole('link', { name: /Sheet music/ })).toBeNull();
  });

  describe('attachment mutations after a failed presence lookup (#3900)', () => {
    const SYNCED = [
      { filename: 'aaaa1111-sheet.pdf', label: 'Sheet music', mime: 'application/pdf', size: 1024, sha256: 'x' },
      { filename: 'bbbb2222-chart.pdf', label: 'Drum chart', mime: 'application/pdf', size: 2048, sha256: 'y' },
    ];

    beforeEach(() => {
      api.getSong.mockResolvedValue(song({ attachments: SYNCED }));
      api.listSongAttachments.mockRejectedValue(new Error('presence lookup failed'));
      api.deleteSongAttachment.mockReset();
      api.uploadSongAttachment.mockReset();
    });

    it('deletes without throwing on the "failed" sentinel and keeps presence unknown', async () => {
      api.deleteSongAttachment.mockResolvedValue({ attachments: [SYNCED[1]] });
      renderPage();
      // Both synced entries render as links (presence unknown → no absent pill).
      expect(await screen.findByRole('link', { name: 'Sheet music' })).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: 'Delete attachment Sheet music' }));
      const confirmGroup = screen.getByRole('group', { name: 'Confirm delete Sheet music' });
      fireEvent.click(within(confirmGroup).getByRole('button', { name: 'Delete' }));

      await waitFor(() => expect(screen.queryByText('Sheet music')).toBeNull());
      // Survivor still renders, still as a link — no false "not on this machine".
      expect(screen.getByRole('link', { name: 'Drum chart' })).toBeTruthy();
      expect(screen.queryByText('not on this machine')).toBeNull();
    });

    it('appends an upload to the synced list instead of spreading the sentinel string', async () => {
      api.uploadSongAttachment.mockResolvedValue({
        attachment: { filename: 'cccc3333-new.pdf', label: 'New sheet', mime: 'application/pdf', size: 512, sha256: 'z' },
      });
      renderPage();
      expect(await screen.findByRole('link', { name: 'Sheet music' })).toBeTruthy();

      const input = document.querySelector('input[type="file"]');
      const file = new File(['x'], 'new.pdf', { type: 'application/pdf' });
      fireEvent.change(input, { target: { files: [file] } });

      expect(await screen.findByRole('link', { name: 'New sheet' })).toBeTruthy();
      // The pre-existing synced entries survive; no 'f','a','i','l','e','d' rows.
      expect(screen.getByRole('link', { name: 'Sheet music' })).toBeTruthy();
      expect(screen.getByRole('link', { name: 'Drum chart' })).toBeTruthy();
      expect(screen.getAllByRole('listitem').length).toBe(3);
    });

    it('keeps presence unknown for synced entries when a delete follows an upload', async () => {
      api.uploadSongAttachment.mockResolvedValue({
        attachment: { filename: 'cccc3333-new.pdf', label: 'New sheet', mime: 'application/pdf', size: 512, sha256: 'z' },
      });
      api.deleteSongAttachment.mockResolvedValue({ attachments: [SYNCED[0], SYNCED[1]] });
      renderPage();
      expect(await screen.findByRole('link', { name: 'Sheet music' })).toBeTruthy();

      // Upload first — that replaces the sentinel with an array whose synced
      // entries still have no resolved presence.
      const input = document.querySelector('input[type="file"]');
      fireEvent.change(input, { target: { files: [new File(['x'], 'new.pdf', { type: 'application/pdf' })] } });
      expect(await screen.findByRole('link', { name: 'New sheet' })).toBeTruthy();

      // Then delete the uploaded file: the survivors must not be stamped absent.
      fireEvent.click(screen.getByRole('button', { name: 'Delete attachment New sheet' }));
      const group = screen.getByRole('group', { name: 'Confirm delete New sheet' });
      fireEvent.click(within(group).getByRole('button', { name: 'Delete' }));

      await waitFor(() => expect(screen.queryByText('New sheet')).toBeNull());
      expect(screen.getByRole('link', { name: 'Sheet music' })).toBeTruthy();
      expect(screen.getByRole('link', { name: 'Drum chart' })).toBeTruthy();
      expect(screen.queryByText('not on this machine')).toBeNull();
    });
  });

  describe('multi-file upload failure isolation (#3901)', () => {
    beforeEach(() => {
      api.uploadSongAttachment.mockReset();
      toast.error.mockClear();
    });

    it('keeps uploading the rest of the batch after one file fails', async () => {
      api.uploadSongAttachment.mockImplementation(async (_id, { filename }) => {
        if (filename === 'b.pdf') throw new Error('Server exploded');
        return { attachment: { filename: `x-${filename}`, label: filename, mime: 'application/pdf', size: 10, sha256: 'h' } };
      });
      renderPage();
      expect(await screen.findByText(/No attachments/)).toBeTruthy();

      const input = document.querySelector('input[type="file"]');
      fireEvent.change(input, {
        target: {
          files: [
            new File(['a'], 'a.pdf', { type: 'application/pdf' }),
            new File(['b'], 'b.pdf', { type: 'application/pdf' }),
            new File(['c'], 'c.pdf', { type: 'application/pdf' }),
          ],
        },
      });

      // Every file is attempted — the failure does not break the loop.
      await waitFor(() => expect(api.uploadSongAttachment).toHaveBeenCalledTimes(3));
      // The two successes land in local state.
      expect(await screen.findByRole('link', { name: 'a.pdf' })).toBeTruthy();
      expect(await screen.findByRole('link', { name: 'c.pdf' })).toBeTruthy();
      expect(screen.queryByRole('link', { name: 'b.pdf' })).toBeNull();
    });

    it('toasts an error naming the failed file', async () => {
      api.uploadSongAttachment.mockRejectedValue(new Error('Server exploded'));
      renderPage();
      expect(await screen.findByText(/No attachments/)).toBeTruthy();

      const input = document.querySelector('input[type="file"]');
      fireEvent.change(input, { target: { files: [new File(['b'], 'b.pdf', { type: 'application/pdf' })] } });

      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to upload "b.pdf": Server exploded'));
    });
  });

  describe('instrument-view toggle (#2656)', () => {
    // The view picker is a TabPills bar (icon-only on a phone), so the selected
    // view is the tab carrying aria-selected, not a select's value.
    const activeInstrumentView = () => within(screen.getByRole('tablist', { name: 'Instrument view' }))
      .getAllByRole('tab').find((tab) => tab.getAttribute('aria-selected') === 'true')?.textContent;

    // Sheet with a tab staff so the non-guitar collapse note is observable.
    // Six staff lines: identifiably GUITAR tab, so non-guitar views collapse
    // it under the guitar-specific label (a ≤4-line staff would stay visible
    // in ukulele view — pinned in TabSheetView.test.jsx).
    const TAB_SHEET = `[Chorus]
C  G  Am  F
Nonsense words here
e|--3--2--|
B|--0-----|
G|--0-----|
D|--0-----|
A|--2-----|
E|--3-----|`;

    it('defaults to the song instrument (guitar) and shows the chords-used strip', async () => {
      renderPage();
      expect(await screen.findByText('Chorus')).toBeTruthy();
      expect(activeInstrumentView()).toBe('Guitar');
      expect(screen.getByRole('button', { name: /Chords used/ })).toBeTruthy();
    });

    it('defaults to the song instrument for piano songs and collapses guitar tab', async () => {
      api.getSong.mockResolvedValue(song({ instrument: 'piano', content: { format: 'tab', text: TAB_SHEET } }));
      renderPage();
      expect(await screen.findByText('Chorus')).toBeTruthy();
      expect(activeInstrumentView()).toBe('Piano');
      expect(screen.getByText(/guitar tab — switch to Guitar view/)).toBeTruthy();
      expect(screen.queryByText('e|--3--2--|')).toBeNull();
    });

    it('maps non-diagram instruments (bass/voice/other) to the guitar view', async () => {
      api.getSong.mockResolvedValue(song({ instrument: 'bass' }));
      renderPage();
      expect(await screen.findByText('Chorus')).toBeTruthy();
      expect(activeInstrumentView()).toBe('Guitar');
    });

    it('honors a ?view= deep link over the song instrument', async () => {
      api.getSong.mockResolvedValue(song({ content: { format: 'tab', text: TAB_SHEET } }));
      renderPage('/songbook/abc?view=ukulele');
      expect(await screen.findByText('Chorus')).toBeTruthy();
      expect(activeInstrumentView()).toBe('Ukulele');
      expect(screen.getByText(/guitar tab — switch to Guitar view/)).toBeTruthy();
    });

    it('switching the view swaps the diagrams without any record write', async () => {
      api.getSong.mockResolvedValue(song({ content: { format: 'tab', text: TAB_SHEET } }));
      renderPage();
      expect(await screen.findByText('Chorus')).toBeTruthy();
      expect(screen.getByText('e|--3--2--|')).toBeTruthy();
      fireEvent.click(screen.getByRole('tab', { name: 'Piano' }));
      // Tab staff collapses; a chord popover now shows piano chips.
      expect(screen.getByText(/guitar tab — switch to Guitar view/)).toBeTruthy();
      fireEvent.click(screen.getAllByRole('button', { name: 'Am' })[0]);
      const dialog = screen.getByRole('dialog', { name: 'Am chord voicing' });
      expect(dialog.querySelector('svg')).toBeNull(); // piano chips, not a fretbox
      expect(api.updateSong).not.toHaveBeenCalled();
    });

    it('diagrams follow transposed chord names', async () => {
      api.getSong.mockResolvedValue(song());
      renderPage();
      expect(await screen.findByText('Chorus')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: /Transpose up \(currently 0/ }));
      fireEvent.click(screen.getByRole('button', { name: /Transpose up \(currently \+1/ }));
      // C G Am F +2 → D A Bm G; the popover opens for the transposed name.
      fireEvent.click(screen.getAllByRole('button', { name: 'Bm' })[0]);
      expect(screen.getByRole('dialog', { name: 'Bm chord voicing' })).toBeTruthy();
    });

    it('announces transpose and font-size changes with current values', async () => {
      renderPage();
      expect(await screen.findByText('Chorus')).toBeTruthy();
      const statuses = screen.getAllByRole('status');
      expect(statuses.some((status) => status.textContent === 'Transpose 0 semitones')).toBe(true);
      expect(screen.getByRole('button', { name: /Transpose up \(currently 0 semitones\)/ })).toBeTruthy();
      // Visible offset stays numeric-only so the control keeps its compact width (#5999).
      const transposeStatus = statuses.find((status) => status.textContent === 'Transpose 0 semitones');
      expect(transposeStatus.querySelector('span:not(.sr-only)').textContent).toBe('0');

      fireEvent.click(screen.getByRole('button', { name: /Transpose up \(currently 0/ }));
      expect(screen.getAllByRole('status').some((status) => status.textContent === 'Transpose +1 semitones')).toBe(true);
      expect(screen.getByRole('button', { name: /Transpose down \(currently \+1 semitones\)/ })).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: /Larger text/ }));
      expect(screen.getAllByRole('status').some((status) => status.textContent === 'Font size 1.000 rem')).toBe(true);
      expect(screen.getByRole('button', { name: /Smaller text \(currently 1.000 rem\)/ })).toBeTruthy();
    });
  });

  describe('play-mode header cards', () => {
    it('ships the Audio card collapsed, and opening it reveals the transport', async () => {
      renderPage();
      const audio = await screen.findByRole('button', { name: /^Audio/ });
      expect(audio.getAttribute('aria-expanded')).toBe('false');
      // Collapsed means OUT of the accessibility tree, not merely unpainted —
      // otherwise the transport keeps answering role queries and taps.
      expect(document.getElementById('song-audio-controls').hidden).toBe(true);
      expect(screen.queryByRole('button', { name: 'Play along' })).toBeNull();
      fireEvent.click(audio);
      expect(document.getElementById('song-audio-controls').hidden).toBe(false);
      expect(screen.getByRole('button', { name: 'Play along' })).toBeTruthy();
    });

    it('remembers each card between mounts', async () => {
      const first = renderPage();
      fireEvent.click(await screen.findByRole('button', { name: /^Audio/ }));
      fireEvent.click(screen.getByRole('button', { name: /^Sheet controls/ }));
      first.unmount();

      renderPage();
      expect((await screen.findByRole('button', { name: /^Audio/ })).getAttribute('aria-expanded')).toBe('true');
      expect(screen.getByRole('button', { name: /^Sheet controls/ }).getAttribute('aria-expanded')).toBe('false');
    });

    it('pins Chords used above the sheet scroller, so it survives scrolling', async () => {
      const { container } = renderPage();
      expect(await screen.findByText('Chorus')).toBeTruthy();
      const card = document.getElementById('song-chords-used');
      const scroller = container.querySelector('.flex-1.overflow-y-auto');
      expect(scroller).toBeTruthy();
      expect(scroller.contains(card)).toBe(false);
    });

    it('keeps the chord diagrams following the transposed names', async () => {
      renderPage();
      expect(await screen.findByRole('button', { name: /Chords used/ })).toBeTruthy();
      const card = document.getElementById('song-chords-used');
      expect(card.textContent).toContain('C');
      fireEvent.click(screen.getByRole('button', { name: /Transpose up \(currently 0/ }));
      expect(document.getElementById('song-chords-used').textContent).toContain('C#');
    });

    it('shows no Chords used card for a sheet with no chords', async () => {
      api.getSong.mockResolvedValue(song({ content: { format: 'tab', text: 'Just a lyric line' } }));
      renderPage();
      expect(await screen.findByText('Just a lyric line')).toBeTruthy();
      expect(screen.queryByRole('button', { name: /Chords used/ })).toBeNull();
    });
  });

  describe('drum charts (#3115)', () => {
    // Invented groove (privacy convention).
    const DRUM_CHART = `time: 4/4
tempo: 96
subdivision: 2

# Groove x2
HH: x x x x x x x x
S:  - - - - o - - -
K:  o - - - - - o -`;

    const drumSong = (extra = {}) => song({
      instrument: 'drums',
      content: { format: 'drum', text: DRUM_CHART },
      ...extra,
    });

    it('renders the kit sheet and the drum transport instead of the tab sheet', async () => {
      api.getSong.mockResolvedValue(drumSong());
      renderPage();
      expect(await screen.findByText('Example Song')).toBeTruthy();
      // The kit sheet drew — one continuous lane for the whole song.
      expect(screen.getByLabelText(/^Drum chart —/)).toBeTruthy();
      // The frozen label column names every kit row the chart uses.
      expect(screen.getAllByText('Hi-Hat').length).toBeGreaterThan(0);
      // Transport controls are present.
      expect(screen.getByLabelText('Play along')).toBeTruthy();
      expect(screen.getByLabelText('Practice tempo (BPM)')).toBeTruthy();
      expect(screen.getByLabelText('Enable loop')).toBeTruthy();
      // The metronome defaults ON for a play-along, so the button offers to
      // turn it off.
      expect(screen.getByLabelText('Turn the metronome off')).toBeTruthy();
    });

    it('hides transpose, chord voicings AND the rival autoscroll transport for a drum chart', async () => {
      api.getSong.mockResolvedValue(drumSong());
      renderPage();
      expect(await screen.findByLabelText('Play along')).toBeTruthy();
      expect(screen.queryByLabelText('Transpose up')).toBeNull();
      expect(screen.queryByLabelText('Transpose down')).toBeNull();
      expect(screen.queryByRole('tablist', { name: 'Instrument view' })).toBeNull();
      // The kit strip scrolls horizontally under its own playhead — a vertical
      // autoscroll play button beside it would be a second, conflicting "play".
      expect(screen.queryByLabelText('Autoscroll speed')).toBeNull();
      expect(screen.queryByLabelText('Play autoscroll')).toBeNull();
    });

    it('seeds BPM from the chart tempo and persists an edit per song (never the record)', async () => {
      api.getSong.mockResolvedValue(drumSong());
      renderPage();
      await screen.findByLabelText('Practice tempo (BPM)');
      await waitFor(() => expect(screen.getByLabelText('Practice tempo (BPM)').value).toBe('96'));
      fireEvent.change(screen.getByLabelText('Practice tempo (BPM)'), { target: { value: '72' } });
      await waitFor(() => expect(screen.getByLabelText('Practice tempo (BPM)').value).toBe('72'));
      expect(globalThis.localStorage.getItem('songbook:drumBpm:abc')).toBe('72');
      // A practice tempo is a per-machine preference — never a record write.
      expect(api.updateSong).not.toHaveBeenCalled();
    });

    it('restores the stored BPM on reload instead of the written tempo', async () => {
      globalThis.localStorage.setItem('songbook:drumBpm:abc', '60');
      api.getSong.mockResolvedValue(drumSong());
      renderPage();
      await screen.findByLabelText('Practice tempo (BPM)');
      await waitFor(() => expect(screen.getByLabelText('Practice tempo (BPM)').value).toBe('60'));
    });

    it('recomputes BPM from a percent-of-written button', async () => {
      api.getSong.mockResolvedValue(drumSong());
      renderPage();
      await screen.findByRole('button', { name: /^Audio/ });
      openAudioCard();
      expect(screen.getByLabelText('Practice tempo (BPM)')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: '50%' }));
      await waitFor(() => expect(screen.getByLabelText('Practice tempo (BPM)').value).toBe('48'));
      fireEvent.click(screen.getByRole('button', { name: '100%' }));
      await waitFor(() => expect(screen.getByLabelText('Practice tempo (BPM)').value).toBe('96'));
    });

    it('clamps a BPM outside the metronome band', async () => {
      api.getSong.mockResolvedValue(drumSong());
      renderPage();
      const bpm = await screen.findByLabelText('Practice tempo (BPM)');
      fireEvent.change(bpm, { target: { value: '9999' } });
      await waitFor(() => expect(screen.getByLabelText('Practice tempo (BPM)').value).toBe('320'));
      fireEvent.change(screen.getByLabelText('Practice tempo (BPM)'), { target: { value: '1' } });
      await waitFor(() => expect(screen.getByLabelText('Practice tempo (BPM)').value).toBe('20'));
    });

    it('disables Play for an all-rest chart, and space cannot route around it', async () => {
      api.getSong.mockResolvedValue(drumSong({ content: { format: 'drum', text: 'HH: ----\nK: ----' } }));
      renderPage();
      const play = await screen.findByLabelText('Play along');
      expect(play.disabled).toBe(true);
      // The keyboard binding shares the button's gate — no AudioContext is
      // touched (jsdom has none, so a start attempt would throw).
      fireEvent.keyDown(window, { key: ' ' });
      expect(screen.getByLabelText('Play along').disabled).toBe(true);
    });

    it('defaults the metronome ON and remembers it being turned off', async () => {
      api.getSong.mockResolvedValue(drumSong());
      const { unmount } = renderPage();
      // A play-along without a pulse is the unusual case, so the click starts on
      // — and "never chosen" (no stored value) must not read as "chosen off".
      fireEvent.click(await screen.findByLabelText('Turn the metronome off'));
      expect(globalThis.localStorage.getItem('songbook:drumClick')).toBe('0');
      unmount();

      renderPage();
      expect(await screen.findByLabelText('Turn the metronome on')).toBeTruthy();
    });

    it('mutes the metronome from the m shortcut as well as the button', async () => {
      api.getSong.mockResolvedValue(drumSong());
      renderPage();
      await screen.findByLabelText('Turn the metronome off');
      // The `m` binding lives on a window listener attached in an effect, while
      // `findByLabelText` resolves on the transport bar's DOM mutation — which
      // can commit first. Retry the keystroke until it lands, or a loaded runner
      // drops it into a page that has no handler yet. (The click-based tests
      // aren't exposed to this: those are React prop handlers.)
      await waitFor(() => {
        fireEvent.keyDown(window, { key: 'm' });
        expect(screen.getByLabelText('Turn the metronome on')).toBeTruthy();
      });
      fireEvent.keyDown(window, { key: 'm' });
      expect(await screen.findByLabelText('Turn the metronome off')).toBeTruthy();
    });

    it('defaults the metronome to full and persists a level per machine', async () => {
      api.getSong.mockResolvedValue(drumSong());
      const { unmount } = renderPage();
      const volume = await screen.findByLabelText('Metronome volume');
      // No stored level is "never chosen" → full, NOT silent.
      expect(volume.value).toBe('100');
      fireEvent.change(volume, { target: { value: '30' } });
      await waitFor(() => expect(screen.getByLabelText('Metronome volume').value).toBe('30'));
      expect(globalThis.localStorage.getItem('songbook:drumClickVolume')).toBe('0.3');
      // The click is a reference pulse, not song content — no record write, and
      // the level is global rather than keyed by song.
      expect(api.updateSong).not.toHaveBeenCalled();
      unmount();

      renderPage();
      await waitFor(() => expect(screen.getByLabelText('Metronome volume').value).toBe('30'));
    });

    it('raising the level off silence unmutes, so the slider is never a dead control', async () => {
      globalThis.localStorage.setItem('songbook:drumClick', '0');
      api.getSong.mockResolvedValue(drumSong());
      renderPage();
      const volume = await screen.findByLabelText('Metronome volume');
      expect(screen.getByLabelText('Turn the metronome on')).toBeTruthy(); // muted
      fireEvent.change(volume, { target: { value: '60' } });
      // Reaching for the level is an intent to HEAR it.
      expect(await screen.findByLabelText('Turn the metronome off')).toBeTruthy();

      // The reverse is deliberately not wired: dragging to zero leaves the
      // toggle alone, so unmuting later can't come back silent.
      fireEvent.change(screen.getByLabelText('Metronome volume'), { target: { value: '0' } });
      await waitFor(() => expect(screen.getByLabelText('Metronome volume').value).toBe('0'));
      expect(screen.getByLabelText('Turn the metronome off')).toBeTruthy();
    });

    it('reveals the loop bar range only when looping is on', async () => {
      api.getSong.mockResolvedValue(drumSong());
      renderPage();
      expect(await screen.findByLabelText('Enable loop')).toBeTruthy();
      expect(screen.queryByLabelText('Loop from bar')).toBeNull();
      fireEvent.click(screen.getByLabelText('Enable loop'));
      const from = await screen.findByLabelText('Loop from bar');
      // The repeated block expands to two real bars, so both are selectable.
      expect(from.querySelectorAll('option')).toHaveLength(2);
      expect(screen.getByLabelText('Loop to bar').value).toBe('2');
    });

    it('previews the kit sheet in edit mode and defaults Drums to the drum format', async () => {
      api.getSong.mockResolvedValue(drumSong());
      await renderEditPage();
      expect(await screen.findByLabelText('Title')).toBeTruthy();
      expect(screen.getByLabelText('Format').value).toBe('drum');
      expect(screen.getByLabelText(/^Drum chart —/)).toBeTruthy();
      expect(screen.getByLabelText('Play along')).toBeTruthy();
    });

    it('keeps the idle edit preview synchronized before Play', async () => {
      api.getSong.mockResolvedValue(drumSong());
      await renderEditPage();
      const editor = await screen.findByLabelText('Content');
      fireEvent.change(editor, { target: { value: `${DRUM_CHART}\nC: x - x -` } });

      expect(screen.queryByText('Chart changed — press Play to reload.')).toBeNull();
      expect(screen.getByLabelText('Play along')).toBeTruthy();
    });

    it('keeps edit-preview practice settings when returning to play mode', async () => {
      api.getSong.mockResolvedValue(drumSong());
      await renderEditPage();
      const bpm = await screen.findByLabelText('Practice tempo (BPM)');
      fireEvent.change(bpm, { target: { value: '72' } });
      fireEvent.click(screen.getByRole('button', { name: 'View' }));

      await waitFor(() => expect(screen.getByLabelText('Practice tempo (BPM)').value).toBe('72'));
    });

    it('inherits play-mode count-in and loop settings when entering edit mode', async () => {
      api.getSong.mockResolvedValue(drumSong());
      renderPage();
      await screen.findByLabelText('Count-in');
      fireEvent.change(screen.getByLabelText('Count-in'), { target: { value: '2' } });
      fireEvent.click(screen.getByLabelText('Enable loop'));
      fireEvent.change(screen.getByLabelText('Loop from bar'), { target: { value: '2' } });
      fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
      await waitForEditMode();

      await waitFor(() => expect(screen.getByLabelText('Count-in').value).toBe('2'));
      expect(screen.getByLabelText('Disable loop')).toBeTruthy();
      expect(screen.getByLabelText('Loop from bar').value).toBe('2');
    });

    it('keeps an unknown stored instrument/format selectable and leaves it out of a save', async () => {
      // A song synced from a NEWER peer carrying values this client doesn't list.
      api.getSong.mockResolvedValue(song({
        instrument: 'hurdy-gurdy',
        content: { format: 'futureformat', text: 'anything' },
      }));
      api.updateSong.mockImplementation((_sid, patch) => Promise.resolve(song({ ...patch })));
      await renderEditPage();
      const instrument = await screen.findByLabelText('Instrument');
      expect(instrument.value).toBe('hurdy-gurdy');
      expect(screen.getByLabelText('Format').value).toBe('futureformat');
      fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Renamed Song' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(api.updateSong).toHaveBeenCalled());
      expect(api.updateSong.mock.calls[0][1]).toEqual({ title: 'Renamed Song' });
    });

    it('switching a blank song to Drums defaults its format to drum', async () => {
      api.getSong.mockResolvedValue(song({ instrument: 'guitar', content: { format: 'tab', text: '' } }));
      await renderEditPage();
      const instrument = await screen.findByLabelText('Instrument');
      fireEvent.change(instrument, { target: { value: 'drums' } });
      await waitFor(() => expect(screen.getByLabelText('Format').value).toBe('drum'));
    });

    it('does NOT re-format a song that already has sheet text', async () => {
      api.getSong.mockResolvedValue(song());
      await renderEditPage();
      const instrument = await screen.findByLabelText('Instrument');
      fireEvent.change(instrument, { target: { value: 'drums' } });
      await waitFor(() => expect(screen.getByLabelText('Instrument').value).toBe('drums'));
      expect(screen.getByLabelText('Format').value).toBe('tab');
    });
  });

  it('saves only the edited fields, keeps text typed meanwhile and shows changes made elsewhere', async () => {
    let finish;
    api.updateSong.mockImplementation((_id, patch) => new Promise((resolve) => {
      finish = () => resolve(song({ notes: 'Written in the other tab', ...patch, content: { format: 'tab', text: SHEET } }));
    }));
    await renderEditPage();
    const titleInput = await screen.findByLabelText('Title');
    expect(titleInput.value).toBe('Example Song');
    fireEvent.change(titleInput, { target: { value: 'Renamed Song' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.updateSong).toHaveBeenCalled());
    expect(api.updateSong.mock.calls[0][1]).toEqual({ title: 'Renamed Song' });
    fireEvent.change(screen.getByLabelText('Content'), { target: { value: 'Typed during the save' } });
    await act(async () => { finish(); });
    expect(screen.getByLabelText('Content').value).toBe('Typed during the save');
    expect(screen.getByDisplayValue('Written in the other tab')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.updateSong).toHaveBeenCalledTimes(2));
    expect(api.updateSong.mock.calls[1][1]).toEqual({ content: { text: 'Typed during the save' } });
    await act(async () => { finish(); });
  });

  // Cross-links to the other music record kinds — Rounds and music Tracks.
  describe('cross-links to Rounds / Tracks (#4103)', () => {
    it('renders stored links as chips pointing at the target routes in play mode', async () => {
      api.getSong.mockResolvedValue(song({
        links: [
          { type: 'round', id: 'r1', label: 'Example Round' },
          { type: 'track', id: 't1', label: 'Example Track' },
        ],
      }));
      renderPage();
      const round = await screen.findByRole('link', { name: /Example Round/ });
      expect(round.getAttribute('href')).toBe('/rounds/r1');
      expect(screen.getByRole('link', { name: /Example Track/ }).getAttribute('href')).toBe('/music/daw/track/t1');
    });

    // A song synced from a NEWER peer can carry a link type this client has no
    // route for — it must still render its name, not a dead link.
    it('renders an unknown link type as a plain chip, not a link', async () => {
      api.getSong.mockResolvedValue(song({ links: [{ type: 'stem-pack', id: 'x1', label: 'Future Record' }] }));
      renderPage();
      expect(await screen.findByText('Future Record')).toBeTruthy();
      expect(screen.queryByRole('link', { name: /Future Record/ })).toBeNull();
    });

    it('adds a link from the picker and sends it on save with the target title', async () => {
      api.updateSong.mockImplementation((_id, patch) => Promise.resolve(song({ ...patch })));
      await renderEditPage();
      const target = await screen.findByLabelText('Record to link');
      await waitFor(() => expect(within(target).getAllByRole('option').length).toBe(2));
      fireEvent.change(target, { target: { value: 'r1' } });
      fireEvent.click(screen.getByRole('button', { name: 'Add link' }));

      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(api.updateSong).toHaveBeenCalled());
      const [, patch] = api.updateSong.mock.calls[0];
      expect(patch.links).toEqual([{ type: 'round', id: 'r1', label: 'Example Round' }]);
    });

    // Absent vs. intentionally-empty: removing the last link must SEND [] so the
    // stored list is cleared, not omit the key (which would preserve it).
    it('sends an explicit empty array when the last link is removed', async () => {
      api.getSong.mockResolvedValue(song({ links: [{ type: 'round', id: 'r1', label: 'Example Round' }] }));
      api.updateSong.mockImplementation((_id, patch) => Promise.resolve(song({ ...patch })));
      await renderEditPage();
      fireEvent.click(await screen.findByRole('button', { name: 'Remove link to Example Round' }));
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(api.updateSong).toHaveBeenCalled());
      expect(api.updateSong.mock.calls[0][1].links).toEqual([]);
    });

    // Re-validating an untouched array on every save would 400 the WHOLE save
    // for a song synced from a newer peer whose links exceed this version's
    // bounds — a field the user never touched. Omitting the key takes the
    // schema's absent-preserves branch instead.
    it('omits links from the PATCH when the user edited something else', async () => {
      api.getSong.mockResolvedValue(song({ links: [{ type: 'round', id: 'r1', label: 'Example Round' }] }));
      api.updateSong.mockImplementation((_id, patch) => Promise.resolve(song({ ...patch })));
      await renderEditPage();
      const titleInput = await screen.findByLabelText('Title');
      fireEvent.change(titleInput, { target: { value: 'Renamed Song' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(api.updateSong).toHaveBeenCalled());
      const [, patch] = api.updateSong.mock.calls[0];
      expect(patch.title).toBe('Renamed Song');
      expect('links' in patch).toBe(false);
    });

    // A label is free text — it is another record's title, captured at link
    // time — so a delimiter-joined comparison lets two DIFFERENT link lists
    // serialize identically and hides a real edit from the unsaved-changes
    // guard. Reachable: two links stored, the first target later renamed to a
    // title that happens to contain the separators, then the user replaces the
    // two links with just that one. Both lists join to the same string.
    it('sees a link edit that a delimiter-joined comparison would miss', async () => {
      api.getSong.mockResolvedValue(song({
        links: [
          { type: 'round', id: 'r1', label: 'A' },
          { type: 'round', id: 'r2', label: 'B' },
        ],
      }));
      api.listRounds.mockResolvedValue({
        rounds: [{ id: 'r1', title: 'A\nround:r2|B' }, { id: 'r2', title: 'B' }],
      });
      const { router } = await renderEditPage('/songbook/abc?mode=edit', { history: ['/songbook'] });

      // Drop both links, then re-add the renamed one → a single link whose label
      // is the two old rows run together.
      const removals = await screen.findAllByRole('button', { name: /^Remove link to/ });
      expect(removals).toHaveLength(2);
      fireEvent.click(removals[1]);
      fireEvent.click(screen.getAllByRole('button', { name: /^Remove link to/ })[0]);
      fireEvent.change(screen.getByLabelText('Record to link'), { target: { value: 'r1' } });
      fireEvent.click(screen.getByRole('button', { name: 'Add link' }));

      await navigate(router, '/songbook');
      // Blocked: the discard prompt is up and we're still on the song.
      expect(screen.queryByText('All songs index')).toBeNull();
      expect(screen.getByText('Discard your unsaved changes to this song?')).toBeTruthy();
    });

    it('keeps editing usable when the picker lists fail to load', async () => {
      api.listRounds.mockRejectedValue(new Error('boom'));
      api.listTrackSummaries.mockRejectedValue(new Error('boom'));
      await renderEditPage();
      const target = await screen.findByLabelText('Record to link');
      await waitFor(() => expect(target.disabled).toBe(true));
      expect(screen.getByLabelText('Title').value).toBe('Example Song');
    });

    // Opening Edit must not read as dirty just because `links` is an array —
    // a by-reference compare would flag every open (#3902 guard).
    it('does not treat an untouched links array as an unsaved edit', async () => {
      api.getSong.mockResolvedValue(song({ links: [{ type: 'round', id: 'r1', label: 'Example Round' }] }));
      const { router } = await renderEditPage('/songbook/abc?mode=edit', { history: ['/songbook'] });
      await navigate(router, '/songbook');
      expect(await screen.findByText('All songs index')).toBeTruthy();
    });
  });

  describe('fit-to-duration autoscroll preset (#4100)', () => {
    // The test DOM lays nothing out, so the scroll container reports 0/0 — stub the two
    // metrics the preset measures. 2000 tall in a 500 viewport = 1500px of travel.
    const stubScrollMetrics = (scrollHeight, clientHeight) => {
      // HTMLElement, not Element: `clientHeight` is declared on HTMLElement in some
      // DOM implementations, and vi.spyOn only walks *up* the prototype chain (#6144).
      const sh = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(scrollHeight);
      const ch = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(clientHeight);
      return () => { sh.mockRestore(); ch.mockRestore(); };
    };

    it('hides the Fit button for a song with no scroll-time target', async () => {
      renderPage();
      expect(await screen.findByLabelText('Autoscroll speed')).toBeTruthy();
      expect(screen.queryByRole('button', { name: /^Fit autoscroll/ })).toBeNull();
    });

    it('sets the speed from the sheet travel over the target time', async () => {
      const restore = stubScrollMetrics(2000, 500);
      api.getSong.mockResolvedValue(song({ scrollDurationSec: 100 }));
      renderPage();
      // The button announces the target in M:SS.
      const fit = await screen.findByRole('button', { name: 'Fit autoscroll to 1:40' });
      const speed = screen.getByLabelText('Autoscroll speed');
      expect(speed.value).toBe('30'); // hook default, untouched until the click

      toast.error.mockClear(); // the shared module mock outlives earlier tests
      fireEvent.click(fit);
      // 1500px of travel / 100s = 15px/s. Measuring raw scrollHeight (2000/100 =
      // 20) would land the sheet at the bottom a full screenful early.
      expect(speed.value).toBe('15');
      expect(toast.error).not.toHaveBeenCalled();
      restore();
    });

    it('clamps a target the speed slider cannot honour', async () => {
      const restore = stubScrollMetrics(2000, 500);
      api.getSong.mockResolvedValue(song({ scrollDurationSec: 3600 }));
      renderPage();
      fireEvent.click(await screen.findByRole('button', { name: 'Fit autoscroll to 60:00' }));
      // 1500px over an hour is 0.4px/s — floored at the slider's own minimum,
      // never set to an off-scale value the control can't represent.
      const speed = screen.getByLabelText('Autoscroll speed');
      expect(speed.value).toBe('5');
      expect(Number(speed.min)).toBe(5);
      restore();
    });

    it('says so instead of silently "fitting" when the sheet fits on screen', async () => {
      const restore = stubScrollMetrics(400, 400); // zero travel
      api.getSong.mockResolvedValue(song({ scrollDurationSec: 100 }));
      renderPage();
      const fit = await screen.findByRole('button', { name: 'Fit autoscroll to 1:40' });
      toast.error.mockClear();
      fireEvent.click(fit);
      expect(toast.error).toHaveBeenCalledWith('Nothing to autoscroll — this sheet already fits on screen');
      expect(screen.getByLabelText('Autoscroll speed').value).toBe('30'); // unchanged
      restore();
    });

    it('saves a typed scroll time and clears it with an explicit null', async () => {
      api.updateSong.mockImplementation((_id, patch) => Promise.resolve(song({ ...patch })));
      await renderEditPage();
      const input = await screen.findByLabelText('Scroll time (seconds)');
      expect(input.value).toBe(''); // no target on the fixture

      fireEvent.change(input, { target: { value: '210' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(api.updateSong).toHaveBeenCalled());
      expect(api.updateSong.mock.calls[0][1].scrollDurationSec).toBe(210);

      // Clearing sends null (a real clear), not an omitted key — which the PATCH
      // merge would read as "leave the stored target alone".
      fireEvent.change(screen.getByLabelText('Scroll time (seconds)'), { target: { value: '' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(api.updateSong).toHaveBeenCalledTimes(2));
      const cleared = api.updateSong.mock.calls[1][1];
      expect('scrollDurationSec' in cleared).toBe(true);
      expect(cleared.scrollDurationSec).toBe(null);
    });

    it('treats a retyped scroll time as clean (unsaved-changes guard)', async () => {
      api.getSong.mockResolvedValue(song({ scrollDurationSec: 210 }));
      await renderEditPage();
      const input = await screen.findByLabelText('Scroll time (seconds)');
      expect(input.value).toBe('210');
      fireEvent.change(input, { target: { value: '120' } });
      fireEvent.change(input, { target: { value: '210' } });
      fireEvent.click(screen.getByRole('button', { name: 'View' }));
      await waitFor(() => expect(screen.queryByLabelText('Content')).toBeNull());
      expect(screen.queryByText(/Discard your unsaved changes/)).toBeNull();
    });

    it('prompts before dropping an edited scroll time', async () => {
      await renderEditPage();
      fireEvent.change(await screen.findByLabelText('Scroll time (seconds)'), { target: { value: '210' } });
      fireEvent.click(screen.getByRole('button', { name: 'View' }));
      expect(await screen.findByText('Discard your unsaved changes to this song?')).toBeTruthy();
    });
  });

  describe('unsaved-edit guard (#3902)', () => {
    // Model the picker results arriving after the edit form has rendered, as
    // they can on a slower CI runner. The helper above must settle both loads.
    beforeEach(() => {
      api.listRounds.mockImplementation(() => Promise.resolve().then(() => ({
        rounds: [{ id: 'r1', title: 'Example Round' }],
      })));
      api.listTrackSummaries.mockImplementation(() => Promise.resolve().then(() => [
        { id: 't1', title: 'Example Track' },
      ]));
    });

    const editSheet = async (value = 'Edited sheet text') => {
      const textarea = await screen.findByLabelText('Content');
      fireEvent.change(textarea, { target: { value } });
      return textarea;
    };

    it('switches straight to play mode when the draft is clean', async () => {
      await renderEditPage();
      fireEvent.click(screen.getByRole('button', { name: 'View' }));
      // The edit-mode PREVIEW renders the sheet text too, so "we left edit
      // mode" is asserted on the form going away, not on the sheet appearing.
      await waitFor(() => expect(screen.queryByLabelText('Content')).toBeNull());
      expect(screen.queryByText(/Discard your unsaved changes/)).toBeNull();
      expect([...screen.getByText('Nonsense').closest('[data-chord-lyric-pair]').children]
      .map((chunk) => chunk.lastChild.textContent).join('')).toBe('Nonsense words here');
    });

    it('confirms before the View toggle discards unsaved edits', async () => {
      await renderEditPage();
      await editSheet();
      fireEvent.click(screen.getByRole('button', { name: 'View' }));
      // Still in edit mode, with the discard confirm armed.
      expect(await screen.findByText('Discard your unsaved changes to this song?')).toBeTruthy();
      expect(screen.getByLabelText('Content')).toBeTruthy();

      // Keep editing → stay put, draft intact.
      fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
      expect(screen.queryByText(/Discard your unsaved changes/)).toBeNull();
      expect(screen.getByLabelText('Content').value).toBe('Edited sheet text');

      // Discard → the exit runs and the draft resets to the saved song.
      fireEvent.click(screen.getByRole('button', { name: 'View' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
      await waitFor(() => expect(screen.queryByLabelText('Content')).toBeNull());
      fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
      await waitForEditMode();
      expect(screen.getByLabelText('Content').value).toBe(SHEET);
      expect(api.updateSong).not.toHaveBeenCalled();
    });

    it('confirms before the All songs link leaves with unsaved edits', async () => {
      await renderEditPage();
      await editSheet();
      fireEvent.click(screen.getByRole('link', { name: /All songs/ }));
      expect(await screen.findByText('Discard your unsaved changes to this song?')).toBeTruthy();
      // The navigation was swallowed — the editor is still mounted.
      expect(screen.getByLabelText('Content').value).toBe('Edited sheet text');
    });

    it('treats a retyped capo value as clean (number input round-trip)', async () => {
      await renderEditPage();
      const capo = screen.getByLabelText('Capo');
      fireEvent.change(capo, { target: { value: '3' } });
      fireEvent.change(capo, { target: { value: '2' } });
      fireEvent.click(screen.getByRole('button', { name: 'View' }));
      await waitFor(() => expect(screen.queryByLabelText('Content')).toBeNull());
      expect(screen.queryByText(/Discard your unsaved changes/)).toBeNull();
    });

    it('uses the saved capo normalization when deciding whether View needs confirmation', async () => {
      await renderEditPage();
      fireEvent.change(screen.getByLabelText('Capo'), { target: { value: '2.9' } });
      fireEvent.click(screen.getByRole('button', { name: 'View' }));
      await waitFor(() => expect(screen.queryByLabelText('Content')).toBeNull());
      expect(screen.queryByText(/Discard your unsaved changes/)).toBeNull();
      expect(api.updateSong).not.toHaveBeenCalled();
    });

    it('treats tag whitespace and a trailing comma as clean (parseTags round-trip)', async () => {
      api.getSong.mockResolvedValue(song({ tags: ['campfire', 'fingerstyle'] }));
      await renderEditPage();
      const tags = screen.getByLabelText('Tags (comma-separated)');
      expect(tags.value).toBe('campfire, fingerstyle');
      // Same saved value — different raw text.
      fireEvent.change(tags, { target: { value: 'campfire,fingerstyle,' } });
      fireEvent.click(screen.getByRole('button', { name: 'View' }));
      await waitFor(() => expect(screen.queryByLabelText('Content')).toBeNull());
      expect(screen.queryByText(/Discard your unsaved changes/)).toBeNull();
    });

    it('hides the discard row while a save is in flight', async () => {
      let resolveSave;
      api.updateSong.mockImplementation((_id, patch) => new Promise((resolve) => {
        resolveSave = () => resolve(song({ ...patch }));
      }));
      await renderEditPage();
      await editSheet();
      fireEvent.click(screen.getByRole('button', { name: 'View' }));
      expect(await screen.findByText('Discard your unsaved changes to this song?')).toBeTruthy();
      // Save starts → the row goes away, so Discard can't reset the draft under
      // the in-flight PATCH.
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Discard' })).toBeNull());
      expect(screen.getByRole('button', { name: 'Saving…' })).toBeTruthy();
      // The save settles the draft, so the exit the user asked for runs instead
      // of being swallowed with the confirm row.
      resolveSave();
      await waitFor(() => expect(screen.queryByLabelText('Content')).toBeNull());
      expect(api.updateSong).toHaveBeenCalled();
    });

    it('lets a modified click open All songs in a new tab without prompting', async () => {
      await renderEditPage();
      await editSheet();
      // ⌘/Ctrl-click opens a second tab and leaves this editor standing — there
      // is no unsaved work at risk, so the guard must not swallow it.
      fireEvent.click(screen.getByRole('link', { name: /All songs/ }), { metaKey: true });
      expect(screen.queryByText(/Discard your unsaved changes/)).toBeNull();
      expect(screen.getByLabelText('Content').value).toBe('Edited sheet text');
    });

    // Exits that never touch a control on this page — a sidebar link, a ⌘K
    // palette jump, a voice ui_navigate, the browser Back button. They all
    // reach the router the same way, so driving router.navigate covers them.
    it('confirms before a sidebar/⌘K navigation leaves with unsaved edits', async () => {
      const { router } = await renderEditPage();
      await editSheet();
      await navigate(router, '/songbook');
      expect(await screen.findByText('Discard your unsaved changes to this song?')).toBeTruthy();
      // Parked, not run — the editor is still mounted with the draft intact.
      expect(screen.getByLabelText('Content').value).toBe('Edited sheet text');
      expect(screen.queryByText('All songs index')).toBeNull();

      // Keep editing → the navigation is dropped and the draft survives.
      fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
      await waitFor(() => expect(screen.queryByText(/Discard your unsaved changes/)).toBeNull());
      expect(screen.getByLabelText('Content').value).toBe('Edited sheet text');
    });

    it('discards and completes the parked navigation on confirm', async () => {
      const { router } = await renderEditPage();
      await editSheet();
      await navigate(router, '/songbook');
      fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
      expect(await screen.findByText('All songs index')).toBeTruthy();
      expect(api.updateSong).not.toHaveBeenCalled();
    });

    it('confirms before the browser Back button leaves with unsaved edits', async () => {
      const { router } = await renderEditPage('/songbook/abc?mode=edit', { history: ['/songbook'] });
      await editSheet();
      await navigate(router, -1);
      expect(await screen.findByText('Discard your unsaved changes to this song?')).toBeTruthy();
      expect(screen.getByLabelText('Content').value).toBe('Edited sheet text');
    });

    it('lets a navigation through once the draft is saved clean', async () => {
      api.updateSong.mockImplementation((_id, patch) => Promise.resolve(song({ ...patch })));
      const { router } = await renderEditPage();
      await editSheet();
      await navigate(router, '/songbook');
      expect(await screen.findByText('Discard your unsaved changes to this song?')).toBeTruthy();
      // Saving settles the draft, so the parked navigation RUNS rather than
      // being swallowed with the confirm row.
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      expect(await screen.findByText('All songs index')).toBeTruthy();
    });

    it('drops the armed confirm once a save settles the draft', async () => {
      api.updateSong.mockImplementation((_id, patch) => Promise.resolve(song({ ...patch })));
      await renderEditPage();
      await editSheet();
      fireEvent.click(screen.getByRole('button', { name: 'View' }));
      expect(await screen.findByText('Discard your unsaved changes to this song?')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(screen.queryByText(/Discard your unsaved changes/)).toBeNull());
    });
  });
});
