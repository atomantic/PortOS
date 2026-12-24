import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { untrustedContentSettingsSchema } from '../../server/lib/untrustedContent.js';
import { managedUntrustedCredentialDocumentSchema } from '../../server/lib/managedUntrustedValidation.js';
import migration from './486-retire-social-agents-data.js';

const digest = (char) => char.repeat(64);
const credential = (appId, sources) => ({
  appId, digest: digest('a'), sources, actorPresets: [], repoScan: false, createdAt: 1, expiresAt: 2,
});

describe('migration 486: retire Social Agents data', () => {
  let rootDir;
  const path = (name) => join(rootDir, 'data', name);
  const write = (name, value) => writeFileSync(path(name), JSON.stringify(value));
  const read = (name) => JSON.parse(readFileSync(path(name), 'utf8'));

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'migration-486-'));
    mkdirSync(join(rootDir, 'data'), { recursive: true });
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('removes a stored moltbook policy so the strict settings schema accepts the slice again', async () => {
    const before = {
      theme: 'dark',
      untrustedContent: { defaults: { classifierMode: 'required' }, sources: { moltbook: { classifierMode: 'optional' }, email: { classifierMode: 'required' } } },
    };
    expect(untrustedContentSettingsSchema.safeParse(before.untrustedContent).success).toBe(false);

    write('settings.json', before);
    await migration.up({ rootDir });

    const after = read('settings.json');
    expect(after).toEqual({ theme: 'dark', untrustedContent: { defaults: { classifierMode: 'required' }, sources: { email: { classifierMode: 'required' } } } });
    expect(untrustedContentSettingsSchema.safeParse(after.untrustedContent).success).toBe(true);
  });

  it('strips moltbook from credential grants and drops a credential granted nothing else', async () => {
    const before = {
      schemaVersion: 1,
      credentials: [
        credential('mixed-app', ['moltbook', 'github-issue']),
        credential('moltbook-only-app', ['moltbook']),
        credential('untouched-app', ['email']),
      ],
    };
    expect(managedUntrustedCredentialDocumentSchema.safeParse(before).success).toBe(false);

    write('managed-untrusted-credentials.json', before);
    await migration.up({ rootDir });

    const after = read('managed-untrusted-credentials.json');
    expect(after.credentials.map(({ appId, sources }) => [appId, sources])).toEqual([
      ['mixed-app', ['github-issue']],
      ['untouched-app', ['email']],
    ]);
    expect(managedUntrustedCredentialDocumentSchema.safeParse(after).success).toBe(true);
    if (process.platform !== 'win32') expect(statSync(path('managed-untrusted-credentials.json')).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(rootDir, 'data')).filter((name) => name.startsWith('managed-untrusted-credentials.json.tmp-'))).toEqual([]);
  });

  it('leaves the retired data/agents directory for the user to delete', async () => {
    mkdirSync(join(rootDir, 'data', 'agents', 'activity'), { recursive: true });
    write('agents/accounts.json', { accounts: [{ id: 'acct-1', credentials: { apiKey: 'placeholder-key' } }] });
    write('agents/activity/2026-01-01.json', []);

    expect(await migration.up({ rootDir })).toEqual({ settings: false, credentials: false });
    expect(read('agents/accounts.json')).toEqual({ accounts: [{ id: 'acct-1', credentials: { apiKey: 'placeholder-key' } }] });
    expect(read('agents/activity/2026-01-01.json')).toEqual([]);
  });

  it('writes nothing when no moltbook entry is stored, and tolerates absent stores', async () => {
    expect(await migration.up({ rootDir })).toEqual({ settings: false, credentials: false });
    expect(existsSync(path('settings.json'))).toBe(false);

    const settings = JSON.stringify({ untrustedContent: { sources: { email: { classifierMode: 'required' } } } });
    writeFileSync(path('settings.json'), settings);
    write('managed-untrusted-credentials.json', { schemaVersion: 1, credentials: [credential('app', ['email'])] });
    const credentials = readFileSync(path('managed-untrusted-credentials.json'), 'utf8');

    expect(await migration.up({ rootDir })).toEqual({ settings: false, credentials: false });
    expect(readFileSync(path('settings.json'), 'utf8')).toBe(settings);
    expect(readFileSync(path('managed-untrusted-credentials.json'), 'utf8')).toBe(credentials);
  });
});
