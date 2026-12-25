import { describe, expect, it } from 'vitest';
import { compareSemver, crossesMajorVersion, hasBreakingChangeMarker, semverMajor } from './versionUtils.js';

describe('compareSemver', () => {
  it('should return 0 for equal versions', () => {
    expect(compareSemver('1.0.0', '1.0.0')).toBe(0);
    expect(compareSemver('1.26.0', '1.26.0')).toBe(0);
  });

  it('should return -1 when a < b', () => {
    expect(compareSemver('1.0.0', '1.0.1')).toBe(-1);
    expect(compareSemver('1.0.0', '1.1.0')).toBe(-1);
    expect(compareSemver('1.0.0', '2.0.0')).toBe(-1);
    expect(compareSemver('1.25.0', '1.26.0')).toBe(-1);
  });

  it('should return 1 when a > b', () => {
    expect(compareSemver('1.0.1', '1.0.0')).toBe(1);
    expect(compareSemver('1.1.0', '1.0.0')).toBe(1);
    expect(compareSemver('2.0.0', '1.0.0')).toBe(1);
    expect(compareSemver('1.27.0', '1.26.0')).toBe(1);
  });

  it('should handle missing minor/patch', () => {
    expect(compareSemver('1', '1.0.0')).toBe(0);
    expect(compareSemver('1.1', '1.1.0')).toBe(0);
  });
});

describe('crossesMajorVersion', () => {
  it('is true only for a higher major', () => {
    expect(crossesMajorVersion('2.141.0', '3.0.0')).toBe(true);
    expect(crossesMajorVersion('v2.141.0', 'v2.142.0')).toBe(false);
    expect(crossesMajorVersion('3.0.0', '2.9.9')).toBe(false);
  });

  it('returns null for an unreadable version instead of guessing', () => {
    expect(crossesMajorVersion('2.1.0', 'latest')).toBeNull();
    expect(crossesMajorVersion(undefined, '3.0.0')).toBeNull();
    expect(semverMajor('10.0.0-rc.1')).toBe(10);
  });
});

describe('hasBreakingChangeMarker', () => {
  it.each([
    'feat!: retire the example integration',
    'refactor(api)!: drop the legacy route',
    'fix!(scope): change the stored format',
    'breaking: remove the example page',
    'feat: retire the example integration\n\nBREAKING CHANGE: the example page is removed.',
    'chore: tidy\n\nBREAKING-CHANGE: settings key renamed',
  ])('flags %j', (message) => {
    expect(hasBreakingChangeMarker(message)).toBe(true);
  });

  it.each([
    'feat: add a page',
    'fix(update): keep the cooldown',
    'Merge pull request #1 from example/branch',
    'docs: explain what a BREAKING CHANGE: footer does',
    'Wow! that was fast: a plain subject',
    '',
    null,
  ])('ignores %j', (message) => {
    expect(hasBreakingChangeMarker(message)).toBe(false);
  });
});
