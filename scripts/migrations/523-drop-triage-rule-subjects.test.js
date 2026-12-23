import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';

import migration from './523-drop-triage-rule-subjects.js';

describe('migration 523: drop stored triage rule subjects', () => {
  let rootDir;
  const rulesPath = () => join(rootDir, 'data', 'messages', 'triage-rules.json');
  const write = (value) => {
    mkdirSync(dirname(rulesPath()), { recursive: true });
    writeFileSync(rulesPath(), typeof value === 'string' ? value : JSON.stringify(value));
  };
  const read = () => JSON.parse(readFileSync(rulesPath(), 'utf8'));

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'migration-523-'));
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('removes exampleSubject from every rule and keeps all other fields', async () => {
    const rule = {
      senderPattern: 'Example Sender', source: 'outlook', accountId: '11111111-1111-4111-8111-111111111111',
      exampleSubject: 'Example private subject', originalAction: 'archive', correctedAction: 'delete',
      count: 3, createdAt: '2026-01-01T00:00:00.000Z', lastSeen: '2026-02-01T00:00:00.000Z', futureField: 'kept',
    };
    write({ rules: [rule, { senderPattern: 'No Subject', correctedAction: 'review' }] });

    expect(await migration.up({ rootDir })).toEqual({ rules: 1 });

    const { exampleSubject, ...kept } = rule;
    expect(read()).toEqual({ rules: [kept, { senderPattern: 'No Subject', correctedAction: 'review' }] });
    expect(readFileSync(rulesPath(), 'utf8')).not.toContain('Example private subject');
  });

  it('is a no-op when the rules file is missing, creating nothing', async () => {
    expect(await migration.up({ rootDir })).toEqual({ rules: 0 });
    expect(existsSync(rulesPath())).toBe(false);
  });

  it('is idempotent: a second run leaves the file byte-for-byte unchanged', async () => {
    write({ rules: [{ senderPattern: 'Example Sender', exampleSubject: 'Example subject', correctedAction: 'delete' }] });
    await migration.up({ rootDir });
    const once = readFileSync(rulesPath(), 'utf8');

    expect(await migration.up({ rootDir })).toEqual({ rules: 0 });
    expect(readFileSync(rulesPath(), 'utf8')).toBe(once);
  });

  it('leaves an unparseable file alone instead of replacing it', async () => {
    write('{ not json');
    await migration.up({ rootDir });
    expect(readFileSync(rulesPath(), 'utf8')).toBe('{ not json');
  });
});
