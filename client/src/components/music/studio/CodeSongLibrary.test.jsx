import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import CodeSongLibrary from './CodeSongLibrary';
import { getTrack, listCodeSongs } from '../../../services/apiTracks.js';

vi.mock('../../../services/apiTracks.js', () => ({ getTrack: vi.fn(), listCodeSongs: vi.fn() }));

const DEMOS = [{ id: 'synth-demo', title: 'Shipped demo', language: 'synth', song: 'demo code' }];
const LANGUAGES = { synth: 'PortOS Synth', strudel: 'Strudel' };
const row = (n, extra = {}) => ({
  trackId: `track-${n}`, renderId: `render-${n}`, title: `Saved song ${n}`, language: 'synth', tempoBpm: 100, durationSec: 75, savedAt: '2026-01-02T00:00:00Z', ...extra,
});

const field = () => screen.getByRole('combobox', { name: 'Search tracks' });
const open = (props = {}) => {
  const onPick = vi.fn();
  const onNew = vi.fn();
  render(<CodeSongLibrary demos={DEMOS} languages={LANGUAGES} onPick={onPick} onNew={onNew} {...props} />);
  fireEvent.focus(field());
  return { onPick, onNew };
};

describe('<CodeSongLibrary>', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('lists saved songs and demos, and opens a saved song from its recorded source', async () => {
    listCodeSongs.mockResolvedValue({ items: [row(1), row(2, { language: 'gone' })], total: 2 });
    getTrack.mockResolvedValue({
      id: 'track-1', title: 'Saved song 1',
      renders: [{ id: 'other' }, { id: 'render-1', codeProvenance: { language: 'synth', source: 'saved code' } }],
    });
    const { onPick } = open();
    const saved = await screen.findByRole('option', { name: /Saved song 1/ });
    expect(saved).toHaveTextContent('PortOS Synth · 100 BPM · 1:15');
    expect(screen.getByRole('option', { name: /Shipped demo/ })).toHaveTextContent('Demo · PortOS Synth');
    // A language the editor no longer opens stays listed but cannot be loaded.
    expect(screen.getByRole('option', { name: /Saved song 2/ })).toBeDisabled();

    fireEvent.click(saved);
    await waitFor(() => expect(onPick).toHaveBeenCalledWith({ title: 'Saved song 1', language: 'synth', code: 'saved code', trackId: 'track-1', renderId: 'render-1' }));
    expect(getTrack).toHaveBeenCalledWith('track-1', undefined);
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
  });

  it('opens a demo without a request', async () => {
    listCodeSongs.mockResolvedValue({ items: [], total: 0 });
    const { onPick } = open();
    expect(await screen.findByText('Songs you save as a take appear here.')).toBeTruthy();
    fireEvent.click(screen.getByRole('option', { name: /Shipped demo/ }));
    expect(onPick).toHaveBeenCalledWith({ title: 'Shipped demo', language: 'synth', code: 'demo code' });
    expect(getTrack).not.toHaveBeenCalled();
  });

  it('searches on the server, filters demos in place, and pages', async () => {
    listCodeSongs.mockResolvedValueOnce({ items: [row(1)], total: 2 });
    open();
    await screen.findByRole('option', { name: /Saved song 1/ });
    expect(listCodeSongs).toHaveBeenLastCalledWith({ q: '', limit: 30 }, { silent: true });

    listCodeSongs.mockResolvedValueOnce({ items: [row(2)], total: 2 });
    fireEvent.click(screen.getByRole('button', { name: 'Show more (1)' }));
    await screen.findByRole('option', { name: /Saved song 2/ });
    expect(listCodeSongs).toHaveBeenLastCalledWith({ q: '', limit: 30, offset: 1 });
    expect(screen.queryByRole('button', { name: /Show more/ })).toBeNull();

    listCodeSongs.mockResolvedValueOnce({ items: [], total: 0 });
    fireEvent.change(field(), { target: { value: 'rain' } });
    expect(screen.queryByRole('option', { name: /Shipped demo/ })).toBeNull();
    await waitFor(() => expect(listCodeSongs).toHaveBeenLastCalledWith({ q: 'rain', limit: 30 }, { silent: true }));
    expect(await screen.findByText('No songs match.')).toBeTruthy();
  });

  it('says so when the saved songs fail to load, and still offers the demos', async () => {
    listCodeSongs.mockRejectedValue(new Error('offline'));
    open();
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded');
    expect(screen.getByRole('option', { name: /Shipped demo/ })).toBeEnabled();
  });

  it('stays closed until the field is used, and offers New track first', async () => {
    listCodeSongs.mockResolvedValue({ items: [row(1)], total: 1 });
    const onNew = vi.fn();
    render(<CodeSongLibrary demos={DEMOS} languages={LANGUAGES} onNew={onNew} current="Saved song 1" />);
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(listCodeSongs).not.toHaveBeenCalled();
    expect(field()).toHaveAttribute('placeholder', 'Saved song 1');

    fireEvent.focus(field());
    await screen.findByRole('option', { name: /Saved song 1/ });
    const options = screen.getAllByRole('option');
    expect(options[0]).toHaveTextContent('New track');
    expect(options[0]).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(options[0]);
    expect(onNew).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('opens the first match with Enter, moves with the arrow keys, and closes with Escape', async () => {
    listCodeSongs.mockResolvedValue({ items: [], total: 0 });
    const { onPick, onNew } = open();
    fireEvent.change(field(), { target: { value: 'ship' } });
    expect(screen.getByRole('option', { name: /Shipped demo/ })).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(field(), { key: 'ArrowUp' });
    expect(screen.getByRole('option', { name: /New track/ })).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(field(), { key: 'ArrowDown' });
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(onPick).toHaveBeenCalledWith({ title: 'Shipped demo', language: 'synth', code: 'demo code' });
    expect(onNew).not.toHaveBeenCalled();

    fireEvent.focus(field());
    expect(screen.getByRole('listbox')).toBeTruthy();
    fireEvent.keyDown(field(), { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
  });
});
