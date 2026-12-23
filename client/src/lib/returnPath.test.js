import { describe, expect, it } from 'vitest';
import { readReturnPath, returnPageLabel } from './returnPath.js';

const read = (returnTo) => readReturnPath(`?${new URLSearchParams({ start: 'one', returnTo })}`);

describe('readReturnPath', () => {
  it('keeps the query and hash of a path in this app', () => {
    expect(read('/music-video/example/shots?shot=3#notes')).toBe('/music-video/example/shots?shot=3#notes');
  });

  it.each([
    'https://example.com/a', '//example.com/a', '/\\example.com/a', '/\t/example.com/a', '/.//example.com/a',
    'javascript:alert(1)', 'music-video', '',
  ])('refuses %j', (value) => {
    expect(read(value)).toBeNull();
  });

  it('is null without the param', () => {
    expect(readReturnPath('?start=one')).toBeNull();
  });
});

describe('returnPageLabel', () => {
  it.each([
    ['/', 'Dashboard'],
    ['/?layout=example', 'Dashboard'],
    ['/music-video/example/shots?shot=3', 'Music Video'],
    ['/not-a-page', 'where you were'],
  ])('names %s', (path, label) => {
    expect(returnPageLabel(path)).toBe(label);
  });
});
