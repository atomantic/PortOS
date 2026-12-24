import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { blackHoleInstalled, compileHelper, offerBlackHole } from './setup-facetime.js';

let root;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'portos-facetime-'));
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('compileHelper', () => {
  const compileWith = (body, { fail = false } = {}) => vi.fn((_cmd, args) => {
    writeFileSync(args.at(-1), body);
    if (fail) throw new Error('compile failed');
  });

  it('publishes the finished build over the previous helper', () => {
    const output = join(root, 'voice', 'facetime-ax');
    compileHelper(['a.swift'], output, { exec: compileWith('one') });
    compileHelper(['a.swift'], output, { exec: compileWith('two') });
    expect(readFileSync(output, 'utf8')).toBe('two');
    expect(readdirSync(join(root, 'voice'))).toEqual(['facetime-ax']);
  });

  it('keeps the working helper and removes the partial build when swiftc fails', () => {
    const output = join(root, 'facetime-ax');
    writeFileSync(output, 'working');
    expect(() => compileHelper(['a.swift'], output, { exec: compileWith('partial', { fail: true }) })).toThrow('compile failed');
    expect(readFileSync(output, 'utf8')).toBe('working');
    expect(readdirSync(root)).toEqual(['facetime-ax']);
  });
});

describe('BlackHole setup', () => {
  const missing = () => '{}';

  it('bounds the device probe and treats a failed probe as not installed', () => {
    const exec = vi.fn(() => { throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }); });
    expect(blackHoleInstalled({ exec })).toBe(false);
    expect(exec.mock.calls[0][2].timeout).toBeGreaterThan(0);
  });

  it('does not prompt or run brew when Homebrew is absent', async () => {
    const exec = vi.fn(missing);
    const ask = vi.fn();
    await offerBlackHole({ exec, ask, hasCommand: async () => false, isTTY: true });
    expect(ask).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalledWith('brew', expect.anything(), expect.anything());
  });

  it('runs brew install only after the user accepts', async () => {
    const exec = vi.fn(missing);
    await offerBlackHole({ exec, ask: async () => false, hasCommand: async () => true, isTTY: true });
    expect(exec).toHaveBeenCalledTimes(1);
    await offerBlackHole({ exec, ask: async () => true, hasCommand: async () => true, isTTY: true });
    expect(exec).toHaveBeenLastCalledWith('brew', ['install', 'blackhole-2ch', 'blackhole-16ch'], { stdio: 'inherit' });
  });
});
