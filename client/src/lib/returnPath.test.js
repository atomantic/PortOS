import { describe, expect, it } from 'vitest';
import { appendPostReturnPath, appendReturnPath, buildPostLauncherLink, readReturnPath, returnPageLabel } from './returnPath.js';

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

describe('buildPostLauncherLink', () => {
  it('builds a same-origin /post/launcher link with start=one, from, and returnTo', () => {
    expect(buildPostLauncherLink({ from: 'dashboard', returnTo: '/' }))
      .toBe('/post/launcher?start=one&from=dashboard&returnTo=%2F');
    expect(buildPostLauncherLink({ from: 'reminder', returnTo: '/review?view=all#top' }))
      .toBe('/post/launcher?start=one&from=reminder&returnTo=%2Freview%3Fview%3Dall%23top');
  });

  it.each([
    'https://example.com/a', '//example.com/a', '/\\example.com/a', '/.//example.com/a', 'javascript:alert(1)', '',
  ])('omits off-origin or invalid returnTo %j', (returnTo) => {
    expect(buildPostLauncherLink({ from: 'dashboard', returnTo }))
      .toBe('/post/launcher?start=one&from=dashboard');
  });

  it('supports omitting optional parameters', () => {
    expect(buildPostLauncherLink({ start: '' })).toBe('/post/launcher');
  });

  it('emits mutually exclusive launch intents for mode=train + drill while preserving start=one defaults otherwise', () => {
    expect(buildPostLauncherLink({ mode: 'train', returnTo: '/post/explore' }))
      .toBe('/post/launcher?start=one&mode=train&returnTo=%2Fpost%2Fexplore');
    expect(buildPostLauncherLink({ mode: 'train', drill: 'applied-numeracy', returnTo: '/post/explore' }))
      .toBe('/post/launcher?mode=train&drill=applied-numeracy&returnTo=%2Fpost%2Fexplore');
    expect(buildPostLauncherLink({ start: 'one', mode: 'train', drill: 'applied-numeracy', returnTo: '/post/explore' }))
      .toBe('/post/launcher?mode=train&drill=applied-numeracy&returnTo=%2Fpost%2Fexplore');
    expect(buildPostLauncherLink({ start: 'benchmark', mode: 'train', drill: 'applied-numeracy' }))
      .toBe('/post/launcher?mode=train&drill=applied-numeracy');
    expect(buildPostLauncherLink({ start: null, mode: 'train', drill: 'applied-numeracy', returnTo: '/post/explore' }))
      .toBe('/post/launcher?mode=train&drill=applied-numeracy&returnTo=%2Fpost%2Fexplore');
    expect(buildPostLauncherLink({ mode: 'test', drill: 'applied-numeracy' }))
      .toBe('/post/launcher?start=one&mode=test');
    expect(buildPostLauncherLink({ start: null, mode: 'test' }))
      .toBe('/post/launcher?mode=test');
    expect(buildPostLauncherLink({ start: null, mode: 'invalid', drill: '   ' }))
      .toBe('/post/launcher');
  });
});

describe('appendReturnPath', () => {
  it('appends returnTo to any same-origin path while preserving existing params and hash', () => {
    expect(appendReturnPath('/post/config?tab=ai-drills', '/review?view=today#notes'))
      .toBe('/post/config?tab=ai-drills&returnTo=%2Freview%3Fview%3Dtoday%23notes');
    expect(appendReturnPath('/post/memory/raven/spaced', '/review?view=today'))
      .toBe('/post/memory/raven/spaced?returnTo=%2Freview%3Fview%3Dtoday');
    expect(appendReturnPath('/post/morse/copy?ref=tree#section', '/'))
      .toBe('/post/morse/copy?ref=tree&returnTo=%2F#section');
    expect(appendReturnPath('/post/memory#top', '/post/explore'))
      .toBe('/post/memory?returnTo=%2Fpost%2Fexplore#top');
    expect(appendReturnPath('/post/launcher', '/cos/tasks?tab=active'))
      .toBe('/post/launcher?returnTo=%2Fcos%2Ftasks%3Ftab%3Dactive');
  });

  it('returns the original target unchanged when returnTo is absent or invalid', () => {
    expect(appendReturnPath('/post/morse/copy?ref=tree', null)).toBe('/post/morse/copy?ref=tree');
    expect(appendReturnPath('/post/morse/copy?ref=tree', '')).toBe('/post/morse/copy?ref=tree');
    expect(appendReturnPath('/post/morse/copy?ref=tree', 'https://example.com/evil')).toBe('/post/morse/copy?ref=tree');
    expect(appendReturnPath('/post/morse/copy?ref=tree', '//example.com/evil')).toBe('/post/morse/copy?ref=tree');
    expect(appendReturnPath('/post/config?tab=ai-drills', '/.//evil.example/phish')).toBe('/post/config?tab=ai-drills');
  });

  it('returns the original target unchanged when target is off-origin or invalid', () => {
    expect(appendReturnPath('https://example.com/post/morse/copy', '/review')).toBe('https://example.com/post/morse/copy');
    expect(appendReturnPath('//example.com/post/morse/copy', '/review')).toBe('//example.com/post/morse/copy');
    expect(appendReturnPath('post/morse/copy', '/review')).toBe('post/morse/copy');
  });
});

describe('appendPostReturnPath', () => {
  it('appends returnTo to /post/launcher links while preserving existing params', () => {
    expect(appendPostReturnPath('/post/launcher?start=one&from=reminder', '/cos/tasks?tab=active'))
      .toBe('/post/launcher?start=one&from=reminder&returnTo=%2Fcos%2Ftasks%3Ftab%3Dactive');
    expect(appendPostReturnPath('/post/launcher', '/review?view=today'))
      .toBe('/post/launcher?returnTo=%2Freview%3Fview%3Dtoday');
  });

  it('leaves non-POST links and external URLs unchanged', () => {
    expect(appendPostReturnPath('/cos/tasks', '/')).toBe('/cos/tasks');
    expect(appendPostReturnPath('https://example.com/post/launcher', '/')).toBe('https://example.com/post/launcher');
  });

  it('ignores off-origin returnTo values', () => {
    expect(appendPostReturnPath('/post/launcher?start=one&from=reminder', 'https://example.com/evil'))
      .toBe('/post/launcher?start=one&from=reminder');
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
