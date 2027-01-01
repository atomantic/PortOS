import { describe, expect, it } from 'vitest';
import { deleteTrackPrompt, trackUserLink } from './trackUsage.js';

const rows = (kind, ...names) => names.map((name, i) => ({ kind, id: `${kind}-${i}`, name }));

describe('deleteTrackPrompt', () => {
  it('stays plain when nothing uses the track', () => {
    expect(deleteTrackPrompt(null)).toBe('Delete track?');
    expect(deleteTrackPrompt({ users: [] })).toBe('Delete track?');
  });

  it('names the music videos that would lose audio', () => {
    expect(deleteTrackPrompt({ users: rows('Music Video', 'A', 'B') }))
      .toBe('Delete track? 2 music videos use it: A, B. Music videos will be missing that audio until you choose another.');
    expect(deleteTrackPrompt({ users: rows('saved cut of Music Video', null) }))
      .toBe('Delete track? 1 music video with a saved cut uses it: Untitled. Music videos will be missing that audio until you choose another.');
  });

  it('names games, releases and the other dependents', () => {
    expect(deleteTrackPrompt({ users: [
      ...rows('unfinished music generation', 'job-1'),
      ...rows('Code Animation', 'Loop'),
      ...rows('video project', 'Short'),
      ...rows('release', 'Premiere'),
      ...rows('game', 'Orbit'),
    ] })).toBe('Delete track? 1 game uses it: Orbit. 1 release uses it: Premiere. 1 video project uses it: Short.'
      + ' 1 Code Animation uses it: Loop. 1 unfinished music generation uses it.'
      + ' Games will flag the missing track until you unbind it. Releases will need another song.');
  });

  it('caps a long list', () => {
    const many = rows('Music Video', ...Array.from({ length: 7 }, (_, i) => `V${i}`));
    expect(deleteTrackPrompt({ users: many })).toContain('V0, V1, V2, V3, V4 and 2 more.');
  });

  it('never reads a pending or failed check as unused', () => {
    expect(deleteTrackPrompt({ checking: true })).toBe('Delete track? Checking what uses it…');
    expect(deleteTrackPrompt({ unknown: true })).toBe('Delete track? PortOS could not check what uses it.');
  });
});

describe('trackUserLink', () => {
  it('links the kinds with a page and shows the others as text', () => {
    expect(trackUserLink({ kind: 'saved cut of Music Video', id: 'mv 1', name: 'A' }))
      .toEqual({ label: 'Saved cut of Music Video “A”', to: '/music-video/mv%201' });
    expect(trackUserLink({ kind: 'game', id: 'g', name: null })).toEqual({ label: 'Game “Untitled”', to: '/game/g' });
    expect(trackUserLink({ kind: 'release', id: 'mp-1', name: 'Premiere' })).toEqual({ label: 'Release “Premiere”', to: null });
  });
});
