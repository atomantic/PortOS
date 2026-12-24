import { describe, expect, it } from 'vitest';
import { repointSessionTrack } from './dawRepoint.js';

const session = {
  trackId: 'other',
  lanes: [{ id: 'lane-1', clips: [{ id: 'clip-1', sourceTrackId: 'old', sourceRenderId: 'r-old' }, { id: 'clip-2', sourceTrackId: 'other' }] }],
  bounces: [{ id: 'bounce-1', trackId: 'old', renderId: 'r-old' }],
};

describe('repointSessionTrack', () => {
  it('moves clips and bounces to the kept track and take, leaving other tracks alone', () => {
    expect(repointSessionTrack(session, 'old', 'kept', { 'r-old': 'r-kept' })).toEqual({
      lanes: [{ id: 'lane-1', clips: [{ id: 'clip-1', sourceTrackId: 'kept', sourceRenderId: 'r-kept' }, { id: 'clip-2', sourceTrackId: 'other' }] }],
      bounces: [{ id: 'bounce-1', trackId: 'kept', renderId: 'r-kept' }],
    });
  });

  it('returns null for a session that does not use the merged track', () => {
    expect(repointSessionTrack(session, 'absent', 'kept')).toBeNull();
  });
});
