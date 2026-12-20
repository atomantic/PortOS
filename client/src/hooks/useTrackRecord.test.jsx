import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import useTrackRecord from './useTrackRecord.js';
import { getTrack } from '../services/apiTracks.js';

vi.mock('../services/apiTracks.js', () => ({ getTrack: vi.fn() }));

beforeEach(() => vi.clearAllMocks());

describe('useTrackRecord', () => {
  it('stays idle without an id and reads the one record when given one', async () => {
    getTrack.mockResolvedValue({ id: 'track-a', lyrics: 'La' });
    const { result, rerender } = renderHook(({ id }) => useTrackRecord(id), { initialProps: { id: null } });
    expect(result.current.state).toBe('idle');
    expect(getTrack).not.toHaveBeenCalled();
    rerender({ id: 'track-a' });
    expect(result.current.state).toBe('loading');
    await waitFor(() => expect(result.current.state).toBe('ready'));
    expect(result.current.track).toEqual({ id: 'track-a', lyrics: 'La' });
    expect(getTrack).toHaveBeenCalledWith('track-a', { silent: true });
  });

  it('never shows the previous track while the next one loads, and drops a superseded answer', async () => {
    let resolveA;
    getTrack.mockImplementation((id) => (id === 'track-a'
      ? new Promise((resolve) => { resolveA = resolve; })
      : Promise.resolve({ id, lyrics: 'B lyrics' })));
    const { result, rerender } = renderHook(({ id }) => useTrackRecord(id), { initialProps: { id: 'track-a' } });
    rerender({ id: 'track-b' });
    await waitFor(() => expect(result.current.track?.id).toBe('track-b'));
    resolveA({ id: 'track-a' });
    await Promise.resolve();
    expect(result.current.track?.id).toBe('track-b');
  });

  it('reports a failed read as an error, never an empty record', async () => {
    getTrack.mockRejectedValue(new Error('offline'));
    const { result } = renderHook(() => useTrackRecord('track-a'));
    await waitFor(() => expect(result.current.state).toBe('error'));
    expect(result.current.track).toBeNull();
    expect(result.current.error.message).toBe('offline');
  });
});
