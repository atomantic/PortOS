import { describe, expect, it } from 'vitest';
import { DELETED_TRACK_LABEL, isTrackMissing, trackLabel } from './trackReference.js';

const tracks = [{ id: 'track-1', title: 'Intro' }];

describe('trackReference', () => {
  it('names a listed track by its title', () => {
    expect(trackLabel(tracks, 'ready', 'track-1')).toBe('Intro');
    expect(isTrackMissing(tracks, 'ready', 'track-1')).toBe(false);
  });

  it('calls a track absent from a ready list deleted, never showing its id', () => {
    expect(trackLabel(tracks, 'ready', 'track-gone')).toBe(DELETED_TRACK_LABEL);
    expect(isTrackMissing(tracks, 'ready', 'track-gone')).toBe(true);
  });

  it('does not claim a deletion while the list is loading or failed', () => {
    expect(trackLabel([], 'loading', 'track-1')).toBe('Loading…');
    expect(trackLabel([], 'error', 'track-1')).toBe('Unknown track');
    expect(isTrackMissing([], 'loading', 'track-1')).toBe(false);
    expect(isTrackMissing([], 'error', 'track-1')).toBe(false);
  });

  it('shows a dash for a project with no track', () => {
    expect(trackLabel(tracks, 'ready', null)).toBe('—');
    expect(isTrackMissing(tracks, 'ready', null)).toBe(false);
  });
});
