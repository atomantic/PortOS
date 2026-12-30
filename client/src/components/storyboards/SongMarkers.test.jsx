import { Profiler } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SongMarkers from './SongMarkers';

const track = (filename, sections = [], lines = []) => ({ filename, name: filename, sections, lines });

describe('SongMarkers draft reconciliation', () => {
  afterEach(() => vi.restoreAllMocks());

  it('reverts an optimistic marker when its save fails', async () => {
    let rejectSave;
    const onChange = vi.fn(() => new Promise((_, reject) => { rejectSave = reject; }));
    render(<SongMarkers track={track('first.wav')} time={2} onSeek={() => {}} onChange={onChange} />);

    fireEvent.click(screen.getByRole('button', { name: /Mark section at/ }));
    expect(screen.getByLabelText('Section name').value).toBe('Section 1');
    await act(async () => { await Promise.resolve(); });
    await act(async () => { rejectSave(new Error('save failed')); });
    await waitFor(() => expect(screen.queryByLabelText('Section name')).toBeNull());
  });

  it('keeps a replacement temp track while a marker save is pending', async () => {
    let releaseSave;
    const onChange = vi.fn(() => new Promise((resolve) => { releaseSave = resolve; }));
    const { rerender } = render(<SongMarkers track={track('first.wav')} time={2} onSeek={() => {}} onChange={onChange} />);

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Mark section at/ })); await Promise.resolve(); });
    rerender(<SongMarkers track={track('replacement.wav')} time={3} onSeek={() => {}} onChange={onChange} />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Mark section at/ })); await Promise.resolve(); });
    await act(async () => { releaseSave({}); await Promise.resolve(); });

    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange.mock.calls[1][0]).toMatchObject({ filename: 'replacement.wav', name: 'replacement.wav' });
    expect(onChange.mock.calls[1][0].sections).toHaveLength(2);
  });

  it('updates the mark label and stamps live time via subscribeTime without re-rendering or re-running mergeLyrics', async () => {
    let liveTime = 1.25;
    const listeners = new Set();
    const getTime = () => liveTime;
    const subscribeTime = (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    };
    const emit = (t) => {
      liveTime = t;
      for (const fn of listeners) fn(t);
    };

    const onChange = vi.fn(() => Promise.resolve({}));
    const onRender = vi.fn();
    const initialTrack = track(
      'song.wav',
      [{ id: 'sec-1', label: 'Intro', at: 0 }],
      [{ id: 'line-1', text: 'First line', at: null }],
    );

    render(
      <Profiler id="song-markers" onRender={onRender}>
        <SongMarkers track={initialTrack} getTime={getTime} subscribeTime={subscribeTime} onSeek={() => {}} onChange={onChange} />
      </Profiler>,
    );

    expect(screen.getByRole('button', { name: /Mark section at/ }).textContent).toContain('0:01.25');

    // Open the lyrics editor with an unmatched line so mergeLyrics would mint UUIDs if re-run.
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('Lyrics, one line per row'), { target: { value: 'First line\nBrand new line' } });

    const rendersBeforeTicks = onRender.mock.calls.length;
    const uuidSpy = vi.spyOn(globalThis.crypto, 'randomUUID');

    emit(2.5);
    emit(3.756);
    emit(4.124);

    expect(onRender).toHaveBeenCalledTimes(rendersBeforeTicks);
    expect(uuidSpy).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /Mark section at/ }).textContent).toContain('0:04.12');

    // Cancel lyrics edit and verify click handlers stamp the live rounded time.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    emit(6.789);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Mark section at/ })); await Promise.resolve(); });
    expect(onChange.mock.calls.at(-1)[0].sections.some((s) => s.at === 6.79)).toBe(true);

    emit(8.334);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Move Intro to the playhead' })); await Promise.resolve(); });
    expect(onChange.mock.calls.at(-1)[0].sections.find((s) => s.id === 'sec-1').at).toBe(8.33);

    emit(9.506);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Stamp next line' })); await Promise.resolve(); });
    expect(onChange.mock.calls.at(-1)[0].lines.find((l) => l.id === 'line-1').at).toBe(9.51);
  });
});
