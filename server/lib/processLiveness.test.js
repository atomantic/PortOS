import { describe, expect, it, vi } from 'vitest';
import {
  isLinuxZombieState, isPidAlive, isPidConfirmedDead, isPidPossiblyAlive, readLinuxProcessStatAsync,
} from './processLiveness.js';

describe('individual PID liveness', () => {
  it.each([0, -1, 1.5, NaN, Infinity, 2 ** 31, Number.MAX_SAFE_INTEGER + 1, '42', null, undefined])(
    'rejects the invalid PID %s without asking the OS',
    pid => {
      const kill = vi.fn();
      expect(isPidAlive(pid, { kill })).toBe(false);
      expect(isPidConfirmedDead(pid, { kill })).toBe(false);
      expect(isPidPossiblyAlive(pid, { kill })).toBe(false);
      expect(kill).not.toHaveBeenCalled();
    },
  );

  it.each([
    { code: null, alive: true, dead: false, possiblyAlive: true },
    { code: 'EPERM', alive: true, dead: false, possiblyAlive: true },
    { code: 'ESRCH', alive: false, dead: true, possiblyAlive: false },
    { code: 'EIO', alive: false, dead: false, possiblyAlive: true },
  ])('classifies a signal-zero probe with error $code', ({ code, alive, dead, possiblyAlive }) => {
    const kill = vi.fn(() => {
      if (code) throw Object.assign(new Error(code), { code });
    });
    expect(isPidAlive(42, { kill })).toBe(alive);
    expect(isPidConfirmedDead(42, { kill })).toBe(dead);
    expect(isPidPossiblyAlive(42, { kill })).toBe(possiblyAlive);
    expect(kill.mock.calls).toEqual([[42, 0], [42, 0], [42, 0]]);
  });
});

describe('readLinuxProcessStatAsync', () => {
  it.each([0, -1, 1.5, NaN, Infinity, 2 ** 31, '42', null, undefined])(
    'returns null for invalid PID %s without reading /proc',
    async (pid) => {
      const readFile = vi.fn();
      expect(await readLinuxProcessStatAsync(pid, { readFile })).toBeNull();
      expect(readFile).not.toHaveBeenCalled();
    },
  );

  it.each([
    { label: 'live sleeping process', line: '1234 (node) S 1 1234 1234 0 -1', expected: { state: 'S', group: 1234 }, zombie: false },
    { label: 'live running process', line: '1235 (blender) R 1234 1234 1234 0 -1', expected: { state: 'R', group: 1234 }, zombie: false },
    { label: 'zombie state Z', line: '1236 (worker) Z 1 1234 1234 0 -1', expected: { state: 'Z', group: 1234 }, zombie: true },
    { label: 'dead state X', line: '1237 (worker) X 1 1234 1234 0 -1', expected: { state: 'X', group: 1234 }, zombie: true },
    { label: 'spaces and parens in command', line: '1238 (my (cool) worker proc) S 1 5678 5678 0 -1', expected: { state: 'S', group: 5678 }, zombie: false },
  ])('parses $label from /proc/<pid>/stat', async ({ line, expected, zombie }) => {
    const readFile = vi.fn(async () => line);
    const stat = await readLinuxProcessStatAsync(1234, { readFile });
    expect(readFile).toHaveBeenCalledWith('/proc/1234/stat', 'utf8');
    expect(stat).toEqual(expected);
    expect(isLinuxZombieState(stat.state)).toBe(zombie);
  });

  it.each(['ENOENT', 'ESRCH', 'EACCES'])(
    'returns null when reading /proc/<pid>/stat fails with %s',
    async (code) => {
      const readFile = vi.fn(async () => {
        throw Object.assign(new Error(code), { code });
      });
      expect(await readLinuxProcessStatAsync(9999, { readFile })).toBeNull();
    },
  );

  it('returns null when stat content is missing a closing parenthesis', async () => {
    const readFile = vi.fn(async () => '1234 (unterminated');
    expect(await readLinuxProcessStatAsync(1234, { readFile })).toBeNull();
  });
});
