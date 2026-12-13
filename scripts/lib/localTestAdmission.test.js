import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HELD_ENV, acquireLocalTestSlot, admissionSkipReason, admissionSlotCount } from './localTestAdmission.js';

describe('admissionSlotCount', () => {
  it('is a quarter of the cores and never below one', () => {
    expect(admissionSlotCount(18)).toBe(4);
    expect(admissionSlotCount(8)).toBe(2);
    expect(admissionSlotCount(2)).toBe(1);
  });
});

describe('local test admission', () => {
  let root;
  let fakeLockf;
  let calls;
  let block;
  const logs = [];
  const log = (line) => logs.push(line);
  // The fake reports "busy" (lockf's EX_TEMPFAIL) while the block file exists, like a held slot.
  const base = () => ({ dir: root, env: {}, platform: 'darwin', hasLockf: true, lockf: fakeLockf, slots: 2, log, name: 'server tests' });

  beforeEach(() => {
    logs.length = 0;
    root = mkdtempSync(join(tmpdir(), 'portos-admission-'));
    calls = join(root, 'calls');
    block = join(root, 'block');
    fakeLockf = join(root, 'fake-lockf.sh');
    writeFileSync(fakeLockf, `#!/bin/sh\necho x >> "${calls}"\n[ -e "${block}" ] && exit 75\nexit 0\n`);
    chmodSync(fakeLockf, 0o755);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const callCount = () => (existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').filter(Boolean).length : 0);

  it('takes the first free slot at once without a wait message', async () => {
    const slot = await acquireLocalTestSlot(base());
    expect(slot.slot).toBe(0);
    expect(logs).toEqual([]);
    slot.release();
    slot.release();
  });

  it('makes a run wait while every slot is held and starts it when one frees', async () => {
    writeFileSync(block, '');
    let sleeps = 0;
    const sleep = async () => { if (++sleeps === 2) rmSync(block); };
    const slot = await acquireLocalTestSlot({ ...base(), sleep });
    expect(slot).not.toBeNull();
    expect(sleeps).toBe(2);
    expect(logs[0]).toMatch(/^⏳ server tests waiting for a shared local test slot \(all 2 in use.*after 45 min \(set PORTOS_TEST_SLOT_WAIT_MS/);
    expect(logs[1]).toMatch(/^▶️ server tests waited .*s for a shared local test slot/);
    slot.release();
  });

  it('gives up after the bounded wait with a clear message and runs unqueued', async () => {
    writeFileSync(block, '');
    let clock = 0;
    const slot = await acquireLocalTestSlot({
      ...base(), env: { PORTOS_TEST_SLOT_WAIT_MS: '3000' }, now: () => clock, sleep: async () => { clock += 1000; },
    });
    expect(slot).toBeNull();
    expect(logs.at(-1)).toMatch(/^⚠️ server tests: no shared local test slot free after 3s .*running unqueued/);
  });

  it.each([
    ['hosted CI', { env: { CI: '1' } }],
    ['a focused run', { filtered: true }],
    ['a nested run', { env: { [HELD_ENV]: '1' } }],
    ['watch mode', { watch: true }],
    ['a host without lockf', { hasLockf: false }],
    ['a non-macOS host', { platform: 'linux' }],
  ])('takes no slot for %s', async (_label, override) => {
    writeFileSync(block, '');
    expect(await acquireLocalTestSlot({ ...base(), ...override })).toBeNull();
    expect(callCount()).toBe(0);
    expect(logs).toEqual([]);
  });

  it('names the reason a run is not queued', () => {
    expect(admissionSkipReason({ env: { CI: 'true' } })).toBe('hosted CI');
    expect(admissionSkipReason({ env: {}, filtered: true })).toBe('focused run');
    expect(admissionSkipReason({ env: {}, platform: 'darwin', hasLockf: true })).toBeNull();
  });

  it('runs unqueued, never throws, when the lock tool misbehaves', async () => {
    writeFileSync(fakeLockf, '#!/bin/sh\nexit 2\n');
    expect(await acquireLocalTestSlot(base())).toBeNull();
    expect(logs[0]).toMatch(/^⚠️ server tests: shared local test slots unavailable \(lockf exit 2\); running unqueued\./);
  });

  it('runs unqueued without a slot directory', async () => {
    expect(await acquireLocalTestSlot({ ...base(), dir: null })).toBeNull();
  });
});

describe.skipIf(process.platform !== 'darwin' || !existsSync('/usr/bin/lockf'))('with the real lockf', () => {
  it('holds a slot across holders until it is released', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'portos-admission-real-'));
    mkdirSync(dir, { recursive: true });
    try {
      const options = { dir: dir, env: {}, slots: 1, log: () => {}, name: 'real' };
      const first = await acquireLocalTestSlot(options);
      expect(first.slot).toBe(0);
      expect(await acquireLocalTestSlot({ ...options, env: { PORTOS_TEST_SLOT_WAIT_MS: '0' } })).toBeNull();
      first.release();
      const second = await acquireLocalTestSlot(options);
      expect(second.slot).toBe(0);
      second.release();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
