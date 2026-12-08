import { beforeEach, describe, expect, it, vi } from 'vitest';
import { bufferedSpawn } from '../../lib/bufferedSpawn.js';
import { typedNameAccount } from './eidoverseImportedOwner.js';
import { MANAGED_RECOVERY_COMMIT } from './eidoverseUpgradeTarget.js';
import { reclaimEidoverseWorldOwner } from './eidoverseOwnerReclaim.js';

vi.mock('../../lib/bufferedSpawn.js', () => ({ bufferedSpawn: vi.fn() }));

const imported = 'u-importedimportedimpo';
const shadow = 'u-shadowshadowshadowsh';
const leaked = 'u-shouldnotleakshouldn';
const approval = 'ab'.repeat(32);
const accountTag = 'tag-should-not-leak';
const name = 'Secret Human';
const account = typedNameAccount(name);
const paths = {
  WORLDS_DIR: '/example/worlds-data', SESSIONS_PATH: '/example/sessions', OPT_DIR: '/example/opt',
  EIDOVERSE_DIR: '/example/video', PATCH_DIR: '/example/patched',
};
const output = (status, fields = {}, code = 0) => ({
  code, success: code === 0, stdout: `managed-identity-json ${JSON.stringify({ v: 1, status, ...fields })}\n`, stderr: '',
});
const described = () => output('available', {
  verbs: ['review', 'apply'], adopts: 'unbound-imported-owner', releases: 'recordless-identity', accounts: 'local', input: 'stdin',
});
const reviewed = (fields = {}) => output('reviewed', {
  world: 'garden', imported: { id: imported, name }, accountTag, willRelease: null, approval, ...fields,
});

describe('Eidoverse owner reclaim', () => {
  const calls = [];
  const lines = [];
  let release, hold, stop, restart, emit, respondReview, respondApply;

  const silence = () => {
    for (const method of ['log', 'warn', 'error']) {
      vi.spyOn(console, method).mockImplementation((...args) => lines.push(args.join(' ')));
    }
  };
  const harness = (overrides = {}) => ({
    readApp: async () => ({ repoPath: '/example/worlds', id: 'worlds' }),
    readConfig: async () => ({ world: 'garden', human: { name } }),
    stage: async (repo, run, options) => {
      expect(repo).toBe('/example/worlds');
      expect(options).toEqual({ expectedCommit: MANAGED_RECOVERY_COMMIT });
      return run({
        commit: MANAGED_RECOVERY_COMMIT, branch: 'portos', checkout: '/example/stage/checkout',
        git: '/usr/bin/git', bun: '/tools/bun',
      });
    },
    pathsFor: async () => paths,
    hold, stop, restart, waitReady: async () => {}, emit,
    reconcile: async (options) => {
      expect(options).toEqual({ waitMs: 30_000 });
      return { enrollment: { status: 'already', token: 'resident-token' }, grant: { status: 'granted' } };
    },
    ...overrides,
  });

  beforeEach(() => {
    calls.length = 0;
    lines.length = 0;
    release = vi.fn(async () => {});
    hold = vi.fn(async () => release);
    stop = vi.fn(async () => { calls.push('stop'); return true; });
    restart = vi.fn(async () => { calls.push('restart'); return { success: true }; });
    emit = vi.fn();
    respondReview = () => reviewed({ willRelease: shadow });
    respondApply = () => output('applied', {
      world: 'garden', imported: { id: imported, name }, accountTag, account, released: leaked,
      replay: { identity: imported, role: 'owner' },
    });
    bufferedSpawn.mockImplementation(async (_bun, args, options) => {
      expect(args[3]).toBe('managed-identity');
      expect(args.join(' ')).not.toContain(account);
      expect(JSON.stringify(options.env)).not.toContain(account);
      expect(options.env).not.toHaveProperty('PORTOS_API_TOKEN');
      const verb = args[4];
      calls.push(verb);
      if (verb === 'describe') {
        expect(args[5]).toBeUndefined();
        expect(options.stdin).toBeUndefined();
        return described();
      }
      if (verb === 'review') {
        expect(args[5]).toBe('garden');
        expect(JSON.parse(options.stdin)).toEqual({ account });
        return respondReview();
      }
      expect(verb).toBe('apply');
      expect(calls).toContain('stop');
      expect(JSON.parse(options.stdin)).toEqual({ account, imported, approved: approval });
      return respondApply();
    });
    silence();
  });

  it('reviews while the writer is up, then applies only after it stops and restarts', async () => {
    const result = await reclaimEidoverseWorldOwner(harness());
    expect(calls).toEqual(['describe', 'review', 'stop', 'apply', 'restart']);
    expect(release.mock.invocationCallOrder[0]).toBeLessThan(restart.mock.invocationCallOrder[0]);
    expect(result).toEqual({ status: 'applied', importedName: name, released: true, grant: { status: 'granted' } });
    const body = JSON.stringify(result);
    for (const secret of [account, approval, accountTag, imported, shadow, leaked, 'resident-token']) {
      expect(body).not.toContain(secret);
    }
    expect(lines.join('\n')).not.toContain(account);
    expect(emit).toHaveBeenCalledOnce();
  });

  it('returns the runtime refusal verbatim and does not stop the writer', async () => {
    const reason = `The account's identity ${imported} has records of its own in "garden"; ${account} stays put`;
    respondReview = () => output('refused', { code: 'has-records', reason }, 1);
    const error = await reclaimEidoverseWorldOwner(harness()).catch((caught) => caught);
    expect(error).toMatchObject({
      status: 409,
      code: 'EIDOVERSE_OWNER_RECLAIM_REFUSED',
      message: 'Eidoverse owner reclaim refused (has-records)',
      responseMessage: reason.replaceAll(account, 'the account'),
    });
    expect(calls).toEqual(['describe', 'review']);
    expect(hold).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(lines.join('\n')).not.toContain(account);
    expect(lines.join('\n')).not.toContain(imported);
  });

  it('restarts after a clean apply refusal so the world is not left down', async () => {
    const reason = 'The directory, the world or the consequence changed since review; review it again';
    respondApply = () => output('refused', { code: 'stale-approval', reason }, 1);
    const error = await reclaimEidoverseWorldOwner(harness()).catch((caught) => caught);
    expect(error.responseMessage).toBe(reason);
    expect(calls).toEqual(['describe', 'review', 'stop', 'apply', 'restart']);
    expect(release).toHaveBeenCalledOnce();
  });

  it('leaves the runtime stopped when apply does not return a trusted receipt', async () => {
    respondApply = () => ({ code: -1, success: false, timedOut: true, stdout: account, stderr: '' });
    const error = await reclaimEidoverseWorldOwner(harness()).catch((caught) => caught);
    expect(error).toMatchObject({ status: 409, code: 'EIDOVERSE_OWNER_RECLAIM_HELD' });
    expect(error.responseMessage).toMatch(/left stopped/);
    expect(release).not.toHaveBeenCalled();
    expect(restart).not.toHaveBeenCalled();
    expect(lines.join('\n')).not.toContain(account);
  });

  it('does not apply when the writer cannot be confirmed stopped', async () => {
    stop.mockImplementation(async () => { calls.push('stop'); return false; });
    const error = await reclaimEidoverseWorldOwner(harness()).catch((caught) => caught);
    expect(error.responseMessage).toMatch(/Nothing was changed/);
    expect(calls).toEqual(['describe', 'review', 'stop']);
    expect(release).toHaveBeenCalledOnce();
    expect(restart).not.toHaveBeenCalled();
  });

  it('does not stop the writer when the runtime has no reclaim command', async () => {
    bufferedSpawn.mockResolvedValue(output('available', { review: 'existing-world-owner' }));
    const error = await reclaimEidoverseWorldOwner(harness()).catch((caught) => caught);
    expect(error).toMatchObject({ code: 'EIDOVERSE_MANAGED_IDENTITY_UNAVAILABLE' });
    expect(error.responseMessage).toMatch(/Update Eidoverse Worlds/);
    expect(stop).not.toHaveBeenCalled();
  });

  it('asks for an Eidoverse Worlds update when the reviewed checkout cannot be staged', async () => {
    const error = await reclaimEidoverseWorldOwner(harness({
      stage: async () => ({ status: 'unavailable', reason: 'checkout-unverified' }),
    })).catch((caught) => caught);
    expect(error.responseMessage).toMatch(/Update Eidoverse Worlds/);
    expect(bufferedSpawn).not.toHaveBeenCalled();
  });

  it('refuses before staging when the human has no Eidoverse name', async () => {
    const stage = vi.fn();
    const error = await reclaimEidoverseWorldOwner(harness({
      stage, readConfig: async () => ({ world: 'garden', human: { name: '  ' } }),
    })).catch((caught) => caught);
    expect(error.responseMessage).toMatch(/Set My Eidoverse name/);
    expect(stage).not.toHaveBeenCalled();
  });
});
