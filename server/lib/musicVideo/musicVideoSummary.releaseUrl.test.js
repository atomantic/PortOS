import { describe, expect, it } from 'vitest';
import { summarizeMusicVideoProject } from './musicVideoSummary.js';

const releaseOf = (publishKit) => summarizeMusicVideoProject({ id: 'p1', name: 'x', publishKit }, {}).releaseUrl;

describe('summary releaseUrl', () => {
  it('carries the YouTube link when it is http(s), else null', () => {
    expect(releaseOf({ links: { youtube: 'https://example.com/watch?v=1' } })).toBe('https://example.com/watch?v=1');
    expect(releaseOf({ links: { song: 'https://example.com/song' } })).toBeNull();
    expect(releaseOf(undefined)).toBeNull();
    expect(releaseOf({ links: { youtube: 'javascript:alert(1)' } })).toBeNull();
  });
});
