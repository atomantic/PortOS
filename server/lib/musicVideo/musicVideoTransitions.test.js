import { describe, expect, it } from 'vitest';
import {
  MUSIC_VIDEO_TRANSITION_GROUP_LABELS, MUSIC_VIDEO_TRANSITION_GROUPS, MUSIC_VIDEO_TRANSITION_LABELS, MUSIC_VIDEO_TRANSITION_STYLES,
  MUSIC_VIDEO_TRANSITIONS,
} from './musicVideoTransitions.js';

describe('MUSIC_VIDEO_TRANSITION_GROUPS', () => {
  it('partitions all 29 transition styles into four mutually exclusive labeled categories', () => {
    const groupKeys = Object.keys(MUSIC_VIDEO_TRANSITION_GROUPS);
    expect(groupKeys).toEqual(['vhs', 'film', 'optics', 'crt']);
    expect(Object.keys(MUSIC_VIDEO_TRANSITION_GROUP_LABELS)).toEqual(groupKeys);
    for (const key of groupKeys) {
      expect(MUSIC_VIDEO_TRANSITION_GROUP_LABELS[key]).toBeTruthy();
      expect(MUSIC_VIDEO_TRANSITION_GROUPS[key].length).toBeGreaterThan(0);
    }

    const flattened = Object.values(MUSIC_VIDEO_TRANSITION_GROUPS).flat();
    expect(flattened).toHaveLength(29);
    expect(new Set(flattened).size).toBe(flattened.length);
    expect(MUSIC_VIDEO_TRANSITIONS).toEqual(flattened);
    expect(new Set(Object.keys(MUSIC_VIDEO_TRANSITION_LABELS))).toEqual(new Set(MUSIC_VIDEO_TRANSITIONS));
    expect(new Set(Object.keys(MUSIC_VIDEO_TRANSITION_STYLES))).toEqual(new Set(MUSIC_VIDEO_TRANSITIONS));
  });
});
