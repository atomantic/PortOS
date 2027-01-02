import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within, waitFor } from '@testing-library/react';
import CreateProjectDrawer from './CreateProjectDrawer.jsx';
import TrackPanel from './TrackPanel.jsx';
import AudioTimingPanel from './AudioTimingPanel.jsx';
import SoundBedControl from './SoundBedControl.jsx';
import * as api from '../../services/apiMusicVideo.js';
import { trackLabel } from '../../lib/trackReference.js';
vi.mock('../../lib/router/index.js', async (orig) => {
  const React = await import('react');
  return { ...(await orig()), Link: ({ to, children, ...rest }) => React.createElement('a', { href: to, ...rest }, children) };
});

vi.mock('../../services/apiMusicVideo.js', () => ({
  previewMusicVideoAudioTiming: vi.fn(),
  applyMusicVideoAudioTiming: vi.fn(),
  updateMusicVideoProject: vi.fn(),
  listMusicVideoCharacterStyles: vi.fn(() => Promise.resolve([])),
  getMusicVideoMidiPlanning: vi.fn(() => Promise.resolve({ facts: null })),
}));
// The picker rows are summaries; lyrics and take provenance come from the chosen track's own record.
vi.mock('../../services/apiTracks.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getTrack: vi.fn(async (id) => tracks.find((track) => track.id === id)),
}));
vi.mock('../../services/apiUniverseBuilder.js', () => ({
  getUniverse: vi.fn(() => Promise.resolve(null)),
}));
vi.mock('../../services/apiBrainIdeas.js', () => ({ getIdeaSuggestions: vi.fn(async () => ({ ideas: [] })) }));
vi.mock('../moodBoard/MoodBoardReferenceStrip.jsx', () => ({ default: () => null }));
vi.mock('./VocalStemControl.jsx', () => ({ default: () => null }));
vi.mock('../ui/Toast');

const common = { title: 'Example Song', artist: 'Example Artist', durationSec: 75, createdAt: '2026-01-02T12:00:00Z' };
const tracks = [
  { ...common, id: 'example-a-123456', audioFilename: 'example-a.wav', lyrics: 'One line', renders: [{ audioFilename: 'example-a.wav', source: 'suno' }] },
  { ...common, id: 'example-b-123456', audioFilename: 'example-b.wav', lyrics: 'First line\nSecond line', renders: [{ audioFilename: 'example-b.wav', source: 'youtube' }] },
  { ...common, id: 'example-long', durationSec: 90, createdAt: '2025-01-02T12:00:00Z', updatedAt: '2027-01-02T12:00:00Z', audioFilename: 'example-long.wav' },
  { id: 'example-missing', title: '  ', durationSec: null, createdAt: 'invalid' },
];
const project = { id: 'example-project', trackId: tracks[0].id, audioAnalysis: { durationSec: 75 } };
const youtube = {
  createJob: { active: false }, editJob: { active: false }, createUrl: '', editUrl: '',
  setCreateUrl: vi.fn(), setEditUrl: vi.fn(), startCreate: vi.fn(), startEdit: vi.fn(),
};
const trackName = (id) => tracks.find((track) => track.id === id)?.title || id;

beforeEach(() => vi.clearAllMocks());

// Uniquely catches inaccessible duplicate choices, wrong-record selection,
// and eligibility drift at the rendered selectors rather than helper internals.
describe('Music Video track choices', () => {
  it('distinguishes colliding records and shows metadata for the chosen ID without submitting or importing', async () => {
    const onSubmit = vi.fn();
    function NewProject() {
      const [form, setForm] = useState({ mode: 'director', mediaMode: 'code-images-video', name: '', trackId: '', universeId: '' });
      return <CreateProjectDrawer open form={form} onFormChange={(patch) => setForm((current) => ({ ...current, ...patch }))}
        tracks={tracks} universes={[]} trackName={trackName} youtube={youtube} onSubmit={onSubmit} onClose={vi.fn()} />;
    }
    render(<NewProject />);
    const select = screen.getByRole('combobox', { name: /Track \(music audio source\)/ });
    const first = within(select).getByRole('option', { name: /Example Song · Example Artist · 1:15 · Created .*2026 \[a-123456\]/ });
    const second = within(select).getByRole('option', { name: /Example Song · Example Artist · 1:15 · Created .*2026 \[b-123456\]/ });
    expect(first.value).toBe(tracks[0].id);
    expect(second.value).toBe(tracks[1].id);
    expect(within(select).getByRole('option', { name: /1:30 · Updated .*2027$/ })).toHaveValue('example-long');
    expect(within(select).getByRole('option', { name: 'Untitled track · Duration unknown · Created unknown · No audio' })).toHaveValue('example-missing');
    select.focus();
    fireEvent.change(select, { target: { value: second.value } });
    expect(select).toHaveFocus();
    expect(select).toHaveValue(tracks[1].id);
    expect(await screen.findByText('2 lyric lines loaded')).toBeInTheDocument();
    expect(screen.getByText('YouTube')).toBeInTheDocument();
    expect(screen.queryByText('Suno')).not.toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(youtube.startCreate).not.toHaveBeenCalled();
    await act(async () => {});
  });

  // Uniquely catches the character style dropping out of the New music video drawer.
  it('offers built-in character styles on a new project and says who is cast', async () => {
    api.listMusicVideoCharacterStyles.mockResolvedValueOnce([
      { id: 'example-style', label: 'Example style', characterName: 'Example Performer', referenceImageId: null },
    ]);
    let latest = null;
    function NewProject() {
      const [form, setForm] = useState({ mode: 'director', mediaMode: 'code-images-video', name: '', trackId: '', universeId: '' });
      latest = form;
      return <CreateProjectDrawer open form={form} onFormChange={(patch) => setForm((current) => ({ ...current, ...patch }))}
        tracks={tracks} universes={[]} trackName={trackName} youtube={youtube} onSubmit={vi.fn()} onClose={vi.fn()} />;
    }
    render(<NewProject />);
    const select = screen.getByRole('combobox', { name: 'Character style' });
    await waitFor(() => expect(within(select).getByRole('option', { name: 'Example style' })).toBeInTheDocument());
    fireEvent.change(select, { target: { value: 'example-style' } });
    expect(latest.characterStyleId).toBe('example-style');
    expect(screen.getByText(/Example Performer is cast as protagonist/)).toBeInTheDocument();
    expect(screen.getByText(/No character sheet on this install yet/)).toBeInTheDocument();
  });

  it('uses the same stable labels after reordering and relinks the exact ID while preserving render locks', async () => {
    const onChangeTrack = vi.fn();
    const props = { project, tracks, trackName, youtube, onChangeTrack, onProjectUpdated: vi.fn() };
    const { rerender } = render(<TrackPanel {...props} />);
    await act(async () => {});
    const select = screen.getByRole('combobox', { name: 'Change track' });
    const labels = Array.from(select.options, (option) => [option.value, option.textContent]);
    expect(within(select).getByRole('option', { name: /\[b-123456\]$/ })).toHaveValue(tracks[1].id);
    expect(within(select).getByRole('option', { name: /No audio$/ })).toHaveValue('example-missing');
    fireEvent.change(select, { target: { value: tracks[1].id } });
    fireEvent.click(screen.getByRole('button', { name: 'Change track' }));
    expect(onChangeTrack).toHaveBeenCalledWith(tracks[1].id, { saveCut: true, cleared: ['beat/tempo analysis'] });
    expect(api.updateMusicVideoProject).not.toHaveBeenCalled();
    expect(youtube.startEdit).not.toHaveBeenCalled();
    rerender(<TrackPanel {...props} tracks={[...tracks].reverse()} renderBound />);
    expect(select).toBeDisabled();
    for (const [id, label] of labels) expect(Array.from(select.options).find((option) => option.value === id)?.textContent).toBe(label);
  });

  // Uniquely catches a track pick silently wiping analysis/alignment/MIDI/stem.
  it('confirms before a track change that would clear timed data, and keeps the current edit as a cut', async () => {
    const onChangeTrack = vi.fn();
    const rich = { ...project, midiTranscription: { filename: 'x.mid' }, vocalStemFilename: 's.wav',
      lyricCues: [{ text: 'a', startSec: 1, endSec: 2 }] };
    const props = { project: rich, tracks, trackName, youtube, onChangeTrack, onProjectUpdated: vi.fn() };
    const { rerender } = render(<TrackPanel {...props} />);
    await act(async () => {});
    const select = screen.getByRole('combobox', { name: 'Change track' });
    fireEvent.change(select, { target: { value: tracks[1].id } });
    expect(onChangeTrack).not.toHaveBeenCalled();
    const dialog = screen.getByRole('alertdialog');
    for (const t of ['beat/tempo analysis', 'lyric and phrase timing', 'MIDI transcription', 'vocal stem']) {
      expect(dialog.textContent).toContain(t);
    }
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(onChangeTrack).not.toHaveBeenCalled();
    fireEvent.change(select, { target: { value: tracks[1].id } });
    fireEvent.click(screen.getByRole('button', { name: 'Change track' }));
    expect(onChangeTrack).toHaveBeenCalledWith(tracks[1].id, expect.objectContaining({ saveCut: true }));
    rerender(<TrackPanel {...props} project={{ id: 'p', trackId: tracks[0].id }} />);
    fireEvent.change(select, { target: { value: tracks[1].id } });
    expect(onChangeTrack).toHaveBeenLastCalledWith(tracks[1].id, { cleared: [] });
  });

  // Uniquely catches the confirm omitting the approvals and cue times a track change resets (#24591).
  it('lists the approvals and cue times a track change resets, and omits them when absent', async () => {
    const timed = { ...project, composition: { textCues: [{ text: 'a', startSec: 1, endSec: 2 }], posterSec: 3 },
      productionReview: { approvals: { storyboard: { basis: 'x' }, proof: { basis: 'y' } } } };
    const props = { tracks, trackName, youtube, onChangeTrack: vi.fn(), onProjectUpdated: vi.fn() };
    const { rerender } = render(<TrackPanel {...props} project={timed} />);
    await act(async () => {});
    fireEvent.change(screen.getByRole('combobox', { name: 'Change track' }), { target: { value: tracks[1].id } });
    const text = screen.getByRole('alertdialog').textContent;
    expect(text).toContain('composition cue times and poster frame');
    expect(text).toContain('storyboard and proof approvals');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    rerender(<TrackPanel {...props} project={{ id: 'p', trackId: tracks[0].id, composition: { textCues: [{ text: 'a' }] } }} />);
    fireEvent.change(screen.getByRole('combobox', { name: 'Change track' }), { target: { value: tracks[1].id } });
    expect(props.onChangeTrack).toHaveBeenLastCalledWith(tracks[1].id, { cleared: [] });
  });

  // Uniquely catches a deleted song surfacing as its raw id, or flashing as deleted while the library loads.
  it('names a deleted track instead of showing its id, and only once the library has loaded', async () => {
    const gone = { id: 'example-project', trackId: 'track-deleted-id' };
    const panel = (state, list) => (
      <TrackPanel project={gone} tracks={list} trackLibrary={{ state, items: list }}
        trackName={(id) => trackLabel(list, state, id)} youtube={youtube} onChangeTrack={vi.fn()} onProjectUpdated={vi.fn()} />
    );
    const { rerender } = render(panel('loading', []));
    await act(async () => {});
    expect(screen.queryByText('Deleted track')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Choose another track' })).toBeNull();
    expect(screen.queryByText(/track-deleted-id/)).toBeNull();

    rerender(panel('ready', tracks));
    await act(async () => {});
    expect(screen.getByText('Deleted track')).toBeInTheDocument();
    expect(screen.queryByText(/track-deleted-id/)).toBeNull();
    const select = screen.getByRole('combobox', { name: 'Change track' });
    fireEvent.click(screen.getByRole('button', { name: 'Choose another track' }));
    expect(select).toHaveFocus();
  });

  it('offers no replacement action for a project whose track still exists', async () => {
    render(<TrackPanel project={project} tracks={tracks} trackLibrary={{ state: 'ready', items: tracks }}
      trackName={(id) => trackLabel(tracks, 'ready', id)} youtube={youtube} onChangeTrack={vi.fn()} onProjectUpdated={vi.fn()} />);
    await act(async () => {});
    expect(screen.getByText('Example Song')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Choose another track' })).toBeNull();
  });

  // Uniquely catches the destructive alertdialog opening silently with focus stranded on the trigger.
  it('moves focus to Cancel in the track-change alertdialog, traps Tab, and restores focus on Escape', async () => {
    const rich = { ...project, midiTranscription: { filename: 'x.mid' } };
    render(<TrackPanel project={rich} tracks={tracks} trackName={trackName} youtube={youtube} onChangeTrack={vi.fn()} onProjectUpdated={vi.fn()} />);
    await act(async () => {});
    const select = screen.getByRole('combobox', { name: 'Change track' });
    select.focus();
    fireEvent.change(select, { target: { value: tracks[1].id } });
    const dialog = screen.getByRole('alertdialog');
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(document.getElementById(dialog.getAttribute('aria-describedby')).textContent).toContain('MIDI transcription');
    expect(cancel).toHaveFocus();
    fireEvent.keyDown(cancel, { key: 'Tab' });
    expect(screen.getByRole('button', { name: 'Change track' })).toHaveFocus();
    fireEvent.keyDown(screen.getByRole('button', { name: 'Change track' }), { key: 'Tab', shiftKey: true });
    expect(cancel).toHaveFocus();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(select).toHaveFocus();
  });

  it('keeps timing revisions audio-only, excludes the current track, and waits for explicit preview', () => {
    render(<AudioTimingPanel project={project} tracks={tracks} onApplied={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Preview audio timing revision' }));
    const select = screen.getByRole('combobox', { name: 'Edited track' });
    expect(Array.from(select.options, (option) => option.value)).toEqual(['', tracks[1].id, 'example-long']);
    const second = within(select).getByRole('option', { name: /\[b-123456\]$/ });
    fireEvent.change(select, { target: { value: second.value } });
    expect(select).toHaveValue(tracks[1].id);
    expect(api.previewMusicVideoAudioTiming).not.toHaveBeenCalled();
    expect(api.applyMusicVideoAudioTiming).not.toHaveBeenCalled();
  });

  it('keeps sound-bed eligibility and saves the intended duplicate ID without media processing', async () => {
    const onUpdated = vi.fn();
    const updated = { ...project, soundBed: { trackId: tracks[1].id, volume: 0.3 } };
    api.updateMusicVideoProject.mockResolvedValue(updated);
    render(<SoundBedControl project={project} tracks={tracks} onUpdated={onUpdated} />);
    const select = screen.getByRole('combobox', { name: 'Sound-design bed' });
    expect(Array.from(select.options, (option) => option.value)).toEqual(['', tracks[1].id, 'example-long', 'example-missing']);
    fireEvent.change(select, { target: { value: within(select).getByRole('option', { name: /\[b-123456\]$/ }).value } });
    await waitFor(() => expect(onUpdated).toHaveBeenCalledWith(updated));
    expect(api.updateMusicVideoProject).toHaveBeenCalledWith(project.id, { soundBed: { trackId: tracks[1].id, volume: 0.3 } }, { silent: true });
    expect(api.previewMusicVideoAudioTiming).not.toHaveBeenCalled();
    expect(api.applyMusicVideoAudioTiming).not.toHaveBeenCalled();
  });

  it('shows universe style refusal and disables submit when selected universe exceeds limit', async () => {
    const { getUniverse } = await import('../../services/apiUniverseBuilder.js');
    getUniverse.mockResolvedValueOnce({
      id: 'uni-over',
      name: 'Overloaded',
      styleNotes: 'x'.repeat(3500),
      influences: { embrace: ['lots '.repeat(100)], avoid: ['avoid '.repeat(50)] },
      visualProfile: { version: 1, generation: { enabled: true, lighting: 'Natural' }, finishing: { mode: 'preview' } },
    });
    function NewProject() {
      const [form, setForm] = useState({ mode: 'director', mediaMode: 'code-images-video', name: 'Valid Name', trackId: '', universeId: '' });
      return <CreateProjectDrawer open form={form} onFormChange={(patch) => setForm((current) => ({ ...current, ...patch }))}
        tracks={tracks} universes={[{ id: 'uni-over', name: 'Overloaded' }]} trackName={trackName} youtube={youtube} onSubmit={vi.fn()} onClose={vi.fn()} />;
    }
    render(<NewProject />);
    const universeSelect = screen.getByLabelText('Universe');
    fireEvent.change(universeSelect, { target: { value: 'uni-over' } });
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/Universe style has \d+ characters; the video concept limit is 4000/);
    });
    expect(screen.getByRole('alert')).toHaveTextContent(/Shorten style notes \(3500 characters\) or influences/);
    expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled();
  });
});
