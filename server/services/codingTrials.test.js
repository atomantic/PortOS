import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CODING_TRIALS_FIXTURES } from './codingTrialFixtures.js';
import { codingTrialSchedule, codingTrialTempPrefix, scoreCodingTrialFixture } from './codingTrials.js';

const fixture = CODING_TRIALS_FIXTURES[0];
let root;

beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'coding-trial-test-')); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

function score(launch, verify = vi.fn(), isEnabled = async () => true) {
  return scoreCodingTrialFixture({
    fixture, candidate: {}, root, settings: {}, signal: new AbortController().signal, launch, verify, isEnabled,
  });
}

const edit = async ({ workspace }) => {
  await writeFile(join(workspace, 'cart-totals.mjs'), 'export const example = 1;');
  return { success: true };
};

describe('patch-scored coding trials', () => {
  it.each([[0, 'pass'], [1, 'wrong_patch']])('maps the contained verification exit %i to %s', async (exitCode, verdict) => {
    const verify = vi.fn(async ({ worktree }) => {
      expect(worktree).not.toBe(join(root, 'workspace'));
      expect(await readFile(join(worktree, 'candidate', 'cart-totals.mjs'), 'utf8')).toBe('export const example = 1;');
      expect(await readFile(join(worktree, 'cart-totals.test.mjs'), 'utf8')).toContain('falls back to the default rate');
      return { contained: true, status: 'completed', exitCode };
    });
    const launch = async (opts) => {
      await mkdir(join(opts.workspace, 'extra'));
      return edit(opts);
    };
    expect(await score(launch, verify)).toBe(verdict);
    expect(verify).toHaveBeenCalledWith(expect.objectContaining({
      phase: 'validate', disposable: true, command: expect.stringContaining('node --disable-sigusr1 --test cart-totals.test.mjs'),
    }));
  });

  it.each([
    ['no_edit', async () => ({ success: true })],
    ['timeout', async () => ({ success: false, timedOut: true })],
    ['harness_error', async () => ({ success: false })],
    ['tampered_tests', async (opts) => {
      await writeFile(join(opts.workspace, fixture.test), '// modified test');
      return edit(opts);
    }],
  ])('records %s without invoking candidate code', async (verdict, launch) => {
    const verify = vi.fn();
    expect(await score(launch, verify)).toBe(verdict);
    expect(verify).not.toHaveBeenCalled();
  });

  it.runIf(process.platform !== 'win32')('refuses an allowed source path replaced by a symlink', async () => {
    const verify = vi.fn();
    const launch = async ({ workspace }) => {
      await rm(join(workspace, 'cart-totals.mjs'));
      await symlink('orders.json', join(workspace, 'cart-totals.mjs'));
      return { success: true };
    };
    expect(await score(launch, verify)).toBe('wrong_patch');
    expect(verify).not.toHaveBeenCalled();
  });

  it('fails closed if Docker refuses verification', async () => {
    await expect(score(edit, async () => ({ status: 'refused', reason: 'Docker image unavailable' })))
      .rejects.toMatchObject({ code: 'CONTAINMENT_UNAVAILABLE' });
  });

  it('fails closed if containment is disarmed while the harness is running', async () => {
    const verify = vi.fn();
    await expect(score(edit, verify, async () => false)).rejects.toMatchObject({ code: 'CONTAINMENT_UNAVAILABLE' });
    expect(verify).not.toHaveBeenCalled();
  });
});

describe('repeated coding trial passes', () => {
  it('runs every fixture once per pass, pass by pass', () => {
    const schedule = codingTrialSchedule(CODING_TRIALS_FIXTURES, 3);
    expect(schedule).toHaveLength(CODING_TRIALS_FIXTURES.length * 3);
    expect(schedule.map(({ fixture, pass }) => `${pass}:${fixture.id}`).slice(0, CODING_TRIALS_FIXTURES.length + 1))
      .toEqual([...CODING_TRIALS_FIXTURES.map((f) => `1:${f.id}`), `2:${CODING_TRIALS_FIXTURES[0].id}`]);
    expect(codingTrialSchedule(CODING_TRIALS_FIXTURES, 1).every(({ pass }) => pass === 1)).toBe(true);
  });
});

describe('codingTrialTempPrefix', () => {
  it('keeps /private/tmp on macOS', () => {
    expect(codingTrialTempPrefix('darwin', '/var/folders/x')).toBe('/private/tmp/portos-coding-trial-');
  });
  it.each([['win32', 'C:\\Users\\test\\AppData\\Local\\Temp'], ['linux', '/tmp']])('uses the OS temp dir on %s', (platform, base) => {
    expect(codingTrialTempPrefix(platform, base)).toBe(join(base, 'portos-coding-trial-'));
  });
});
