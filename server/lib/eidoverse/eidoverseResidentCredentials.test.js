import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { readEidoverseResidentCredential as read } from './eidoverseResidentCredentials.js';

const root = mkdtempSync(join(tmpdir(), 'portos-eido-env-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const envPath = join(root, '.env');
writeFileSync(envPath, 'PORTOS_EIDOVERSE_AGENT_TOKEN="fixture-agent"\nPORTOS_EIDOVERSE_JOIN_TOKEN=fixture-join\n', { mode: 0o600 });

describe('resident credentials', () => {
  it('reads the install file for the managed loopback world without exporting it', () => {
    expect(read('agent', {}, envPath)).toBe('fixture-agent');
    expect(read('join', {}, envPath)).toBe('fixture-join');
    expect(read('agent', {}, join(root, 'missing'))).toBeNull();
  });

  it('respects an exported override and never sends file credentials to an overridden endpoint', () => {
    const remote = { EIDOVERSE_WS_URL: 'wss://another-world.example/ws' };
    expect(read('agent', remote, envPath)).toBeNull();
    expect(read('join', remote, envPath)).toBeNull();
    expect(read('agent', { ...remote, PORTOS_EIDOVERSE_AGENT_TOKEN: ' explicit ' }, envPath)).toBe('explicit');
  });
});
