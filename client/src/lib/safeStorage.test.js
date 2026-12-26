import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  safeReadStorage, safeReadJsonStorage, safeWriteStorage, safeWriteJsonStorage, safeRemoveStorage,
  safeReadBoolStorage, safeWriteBoolStorage, clearBoolStorageFallback,
  safeReadJsonSession, safeWriteJsonSession, safeRemoveSession,
  safeReadSession, safeWriteSession,
} from './safeStorage.js';

// Blocked storage is simulated with `vi.stubGlobal`, not `vi.spyOn`: assigning
// a method onto jsdom's Storage proxy is swallowed as a stored key, so a spy
// never installs and the test passes on a storage that never threw.
const throwingStorage = () => {
  const boom = () => { throw new DOMException('The operation is insecure.', 'SecurityError'); };
  return { getItem: boom, setItem: boom, removeItem: boom, clear: () => {} };
};

afterEach(() => {
  clearBoolStorageFallback();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

describe('safeStorage', () => {
  it('round-trips through a healthy localStorage', () => {
    expect(safeWriteStorage('k', 'v')).toBeUndefined();
    expect(safeReadStorage('k')).toBe('v');
    safeRemoveStorage('k');
    expect(safeReadStorage('k')).toBeNull();
  });

  it('returns null for a missing key (distinguishes absent from empty)', () => {
    expect(safeReadStorage('missing')).toBeNull();
    window.localStorage.setItem('empty', '');
    expect(safeReadStorage('empty')).toBe('');
  });

  it('returns null instead of throwing when getItem throws', () => {
    window.localStorage.setItem('k', 'v');
    vi.stubGlobal('localStorage', throwingStorage());
    // Asserting on a key that IS set: a null from a missing key would pass on a
    // storage that never threw at all.
    expect(safeReadStorage('k')).toBeNull();
    expect(safeReadJsonStorage('k', 'fallback')).toBe('fallback');
  });

  it('reads JSON and returns the supplied fallback for missing or corrupt values', () => {
    window.localStorage.setItem('valid', JSON.stringify(['/brain/inbox']));
    window.localStorage.setItem('corrupt', '{not-json');

    expect(safeReadJsonStorage('valid', [])).toEqual(['/brain/inbox']);
    expect(safeReadJsonStorage('missing', [])).toEqual([]);
    expect(safeReadJsonStorage('corrupt', [])).toEqual([]);
  });

  it('writes JSON and swallows a circular-value serialization throw', () => {
    expect(safeWriteJsonStorage('obj', { a: 1 })).toBe(true);
    expect(safeReadJsonStorage('obj', null)).toEqual({ a: 1 });

    const circular = {};
    circular.self = circular;
    expect(safeWriteJsonStorage('circular', circular)).toBe(false);
    expect(safeReadStorage('circular')).toBeNull();
  });

  it('swallows setItem / removeItem throws', () => {
    vi.stubGlobal('localStorage', throwingStorage());
    expect(() => safeWriteStorage('k', 'v')).not.toThrow();
    expect(safeWriteJsonStorage('k', { a: 1 })).toBe(false);
    expect(() => safeRemoveStorage('k')).not.toThrow();
  });

  it('round-trips session JSON without touching localStorage', () => {
    safeWriteJsonSession('draft', { a: 1 });
    expect(safeReadJsonSession('draft')).toEqual({ a: 1 });
    // Session scope is the point: the same key must not have been persisted
    // where it would outlive the tab.
    expect(safeReadStorage('draft')).toBeNull();
    safeRemoveSession('draft');
    expect(safeReadJsonSession('draft', 'fallback')).toBe('fallback');
  });

  it('falls back on corrupt session JSON', () => {
    window.sessionStorage.setItem('corrupt', '{not-json');
    expect(safeReadJsonSession('corrupt', 'fallback')).toBe('fallback');
    expect(safeReadJsonSession('missing', 'fallback')).toBe('fallback');
  });

  it('stores a session string verbatim, with no JSON quoting', () => {
    safeWriteSession('flag', 'build-abc');
    // The raw bytes are the contract: the stale-chunk flag is compared against
    // values already written by tabs open across an upgrade, so a JSON-quoted
    // `"build-abc"` would silently never match and the anti-loop guard would
    // stop working the day the helper was adopted.
    expect(window.sessionStorage.getItem('flag')).toBe('build-abc');
    expect(safeReadSession('flag')).toBe('build-abc');
    expect(safeReadSession('missing')).toBeNull();
  });

  it('swallows a session storage that throws on every access', () => {
    // Blocked storage (Safari private mode, a sandboxed iframe) throws from the
    // accessor itself, so the whole call has to be inside the guard.
    vi.stubGlobal('sessionStorage', throwingStorage());

    expect(() => safeWriteJsonSession('k', { a: 1 })).not.toThrow();
    expect(safeReadJsonSession('k', 'fallback')).toBe('fallback');
    expect(() => safeRemoveSession('k')).not.toThrow();
    expect(() => safeWriteSession('k', 'v')).not.toThrow();
    expect(safeReadSession('k')).toBeNull();
  });

  it('persists booleans and falls back to shared in-memory state when localStorage writes fail', () => {
    expect(safeReadBoolStorage('pref', true)).toBe(true);
    expect(safeWriteBoolStorage('pref', false)).toBe(true);
    expect(window.localStorage.getItem('pref')).toBe('0');
    expect(safeReadBoolStorage('pref', true)).toBe(false);

    // Block all storage access: writes fall back to memory and reads return the effective value.
    vi.stubGlobal('localStorage', throwingStorage());
    expect(safeWriteBoolStorage('pref', true)).toBe(false);
    expect(safeReadBoolStorage('pref', false)).toBe(true);
    expect(safeWriteBoolStorage('pref', false)).toBe(false);
    expect(safeReadBoolStorage('pref', true)).toBe(false);

    // When storage recovers, a successful write clears the in-memory fallback.
    vi.unstubAllGlobals();
    expect(safeWriteBoolStorage('pref', true, { format: 'true' })).toBe(true);
    expect(window.localStorage.getItem('pref')).toBe('true');
    window.localStorage.removeItem('pref');
    expect(safeReadBoolStorage('pref', false)).toBe(false);
  });
});
