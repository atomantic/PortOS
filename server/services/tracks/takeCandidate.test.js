import { describe, expect, it } from 'vitest';
import { findTakeCandidate } from './takeCandidate.js';

const imported = (title, lyrics = '') => ({ id: 'track-new', title, lyrics });
const existing = (title, lyrics = '') => ({ id: 'track-old', title, lyrics });
const found = (library, track) => findTakeCandidate([existing(...library), track], track)?.id ?? null;

describe('findTakeCandidate', () => {
  it.each(['Ember 2', 'ember (3)', 'Ember #4', 'Ember - v5', 'Ember take 6'])('treats "%s" as the idea "Ember"', (title) => {
    expect(found(['Ember'], imported(title))).toBe('track-old');
  });

  it('keeps different songs apart and ignores importer fallback names and bare section tags', () => {
    expect(found(['Ember'], imported('Ember Part 2'))).toBeNull();
    expect(found(['Studio 54'], imported('Studio'))).toBe('track-old');
    expect(found(['Area51'], imported('Area'))).toBeNull();
    expect(found(['Suno song'], imported('Suno song'))).toBeNull();
    expect(found(['One', '[Instrumental]'], imported('Two', '[Instrumental]'))).toBeNull();
  });

  it('matches the same sung words under another title', () => {
    expect(found(['One', '[Verse]\nRain on   the roof'], imported('Two', 'rain on the roof'))).toBe('track-old');
  });
});
