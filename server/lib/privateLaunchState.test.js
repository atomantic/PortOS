import { describe, it, expect } from 'vitest';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquirePrivateLaunchGate, privateLaunchPolicyMatches, privateLaunchIdentityDiffers } from './privateLaunchState.js';

describe('local private launch admission', () => {
  it('serializes spawn and revocation without deleting another app gate', async () => {
    const root = await mkdtemp(join(tmpdir(), 'private-gates-'));
    try {
      const release = await acquirePrivateLaunchGate('fixture', { root });
      const other = await acquirePrivateLaunchGate('other', { root });
      await expect(acquirePrivateLaunchGate('fixture', { root, timeoutMs: 0 })).rejects.toThrow('busy');
      await release();
      const next = await acquirePrivateLaunchGate('fixture', { root, timeoutMs: 0 });
      expect((await readdir(root)).length).toBe(2);
      await next();
      await other();
      expect(await readdir(root)).toEqual([]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('only revocation may retain and retire a provably dead gate owner', async () => {
    const root = await mkdtemp(join(tmpdir(), 'private-gates-dead-'));
    try {
      const original = await acquirePrivateLaunchGate('fixture', { root });
      const [lock] = await readdir(root);
      await writeFile(join(root, lock), JSON.stringify({ pid: 2147483647, token: 'fixture-dead' }));
      await expect(acquirePrivateLaunchGate('fixture', { root, timeoutMs: 0 })).rejects.toThrow('busy');
      const revoke = await acquirePrivateLaunchGate('fixture', { root, timeoutMs: 0, allowDeadOwnerForRevocation: true });
      await expect(acquirePrivateLaunchGate('fixture', { root, timeoutMs: 0 })).rejects.toThrow('busy');
      await original();
      expect(await readdir(root)).toEqual([lock]);
      await revoke();
      expect(await readdir(root)).toEqual([]);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('revocation is not an eligible token, and a complete identity snapshot detects added fields', () => {
    expect(privateLaunchPolicyMatches({ privateLaunchPolicy: { token: 'token', revoking: true } }, 'token')).toBe(false);
    expect(privateLaunchIdentityDiffers({ repoPath: '/fixture', pm2Home: '/fixture/pm2' }, { repoPath: '/fixture' }, { complete: true })).toBe(true);
    expect(privateLaunchIdentityDiffers({ repoPath: '/fixture' }, { description: 'Updated' })).toBe(false);
  });
});
