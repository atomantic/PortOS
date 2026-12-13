import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, readdir, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let root;
vi.mock('../cos/cosAgentIndex.js', () => ({ getAgentDir: (id) => join(root, id) }));

import { recordRunCommitterEmail, readRunCommitterEmail } from './agentRunIdentity.js';

beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'portos-run-identity-')); });
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });

describe('run committer identity record', () => {
  it('round-trips the spawn env committer email in the agent run directory only', async () => {
    await recordRunCommitterEmail('agent-1', { GIT_COMMITTER_EMAIL: ' pinned@example.com ' });
    expect(await readRunCommitterEmail('agent-1')).toBe('pinned@example.com');
    // A private file, outside the archive files the peer history sync copies.
    expect(await readdir(join(root, 'agent-1'))).toEqual(['run-identity.json']);
  });

  it('distinguishes "spawned with no override" (null) from "nothing recorded" (undefined)', async () => {
    await recordRunCommitterEmail('agent-2', { PATH: '/bin' });
    expect(await readRunCommitterEmail('agent-2')).toBeNull();
    expect(await readRunCommitterEmail('agent-3')).toBeUndefined();
    expect(await readRunCommitterEmail(undefined)).toBeUndefined();
    await mkdir(join(root, 'agent-4'));
    await writeFile(join(root, 'agent-4', 'run-identity.json'), '{ not json');
    expect(await readRunCommitterEmail('agent-4')).toBeUndefined();
  });

  it('never throws or logs the address when the record cannot be written', async () => {
    await writeFile(join(root, 'blocked'), 'a file where the run directory should be');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await expect(recordRunCommitterEmail('blocked', { GIT_COMMITTER_EMAIL: 'pinned@example.com' })).resolves.toBeUndefined();
    expect(log).toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toContain('pinned@example.com');
  });
});
