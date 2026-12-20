import { describe, expect, it } from 'vitest';
import { deleteTrackPrompt } from './trackUsage.js';

describe('deleteTrackPrompt', () => {
  it('stays plain when nothing uses the track', () => {
    expect(deleteTrackPrompt(null)).toBe('Delete track?');
    expect(deleteTrackPrompt({ musicVideos: [], games: [] })).toBe('Delete track?');
  });

  it('names the music videos that would lose their song', () => {
    expect(deleteTrackPrompt({ musicVideos: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], games: [] }))
      .toBe('Delete track? 2 music videos use it: A, B. They will have no song until you choose another.');
    expect(deleteTrackPrompt({ musicVideos: [{ id: 'a', name: null }], games: [] }))
      .toBe('Delete track? 1 music video uses it: Untitled. It will have no song until you choose another.');
  });

  it('names games and caps a long list', () => {
    const games = [{ id: 'g', name: 'Orbit' }];
    expect(deleteTrackPrompt({ musicVideos: [], games })).toBe('Delete track? 1 game uses it: Orbit. Games will flag the missing track until you unbind it.');
    const many = Array.from({ length: 7 }, (_, i) => ({ id: `m${i}`, name: `V${i}` }));
    expect(deleteTrackPrompt({ musicVideos: many, games: [] })).toContain('V0, V1, V2, V3, V4 and 2 more.');
  });

  it('says so when the usage read failed instead of reading as empty', () => {
    expect(deleteTrackPrompt({ unknown: true })).toBe('Delete track? PortOS could not check which Music Videos or games use it.');
  });
});
