import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { MANAGED_RESIDENT_BASENAME } from './eidoverseManagedResident.js';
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

  it('uses only an active scoped managed key and refuses every endpoint override', () => {
    const dir = join(root, 'managed');
    mkdirSync(dir);
    const localEnv = join(dir, '.env');
    const key = `portos-resident-1.${'a'.repeat(64)}`;
    const record = { v: 1, world: 'selected-yard', name: 'Orchard', id: 'a'.repeat(32), token: key };
    const secretPath = join(dir, MANAGED_RESIDENT_BASENAME);
    writeFileSync(secretPath, JSON.stringify({ ...record, active: false }), { mode: 0o600 });
    expect(read('agent', {}, localEnv, 'selected-yard')).toBeNull();
    writeFileSync(secretPath, JSON.stringify({ ...record, active: true }), { mode: 0o600 });
    expect(read('agent', {}, localEnv, 'selected-yard')).toBe(key);
    expect(read('agent', {}, localEnv, 'neighbor-yard')).toBeNull();
    expect(read('agent', {}, localEnv)).toBeNull();
    expect(read('agent', { EIDOVERSE_WS_URL: 'wss://remote.example/ws' }, localEnv, 'selected-yard')).toBeNull();
    expect(read('agent', { EIDOVERSE_HTTP_URL: 'https://remote.example/' }, localEnv, 'selected-yard')).toBeNull();
    writeFileSync(localEnv, 'EIDOVERSE_HTTP_URL=https://remote.example/');
    expect(read('agent', {}, localEnv, 'selected-yard')).toBeNull();
  });
});
