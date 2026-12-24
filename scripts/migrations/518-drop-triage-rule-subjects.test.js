import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import migration from './518-drop-triage-rule-subjects.js';

describe('migration 518: drop stored triage rule subjects and rules of removed mailboxes', () => {
  let rootDir;
  const rulesPath = () => join(rootDir, 'data', 'messages', 'triage-rules.json');
  const write = (value) => {
    mkdirSync(dirname(rulesPath()), { recursive: true });
    writeFileSync(rulesPath(), typeof value === 'string' ? value : JSON.stringify(value));
  };
  const read = () => JSON.parse(readFileSync(rulesPath(), 'utf8'));
  const writeAccounts = (value) => {
    mkdirSync(dirname(rulesPath()), { recursive: true });
    writeFileSync(join(dirname(rulesPath()), 'accounts.json'), typeof value === 'string' ? value : JSON.stringify(value));
  };
  const senders = () => read().rules.map((rule) => rule.senderPattern);

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'migration-518-'));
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

    expect(await migration.up({ rootDir })).toEqual({ rules: 1, removed: 0 });

    const { exampleSubject, ...kept } = rule;
    expect(read()).toEqual({ rules: [kept, { senderPattern: 'No Subject', correctedAction: 'review' }] });
    expect(readFileSync(rulesPath(), 'utf8')).not.toContain('Example private subject');
  });

  it('is a no-op when the rules file is missing, creating nothing', async () => {
    expect(await migration.up({ rootDir })).toEqual({ rules: 0, removed: 0 });
    expect(existsSync(rulesPath())).toBe(false);
  });

  it('is idempotent: a second run leaves the file byte-for-byte unchanged', async () => {
    write({ rules: [{ senderPattern: 'Example Sender', exampleSubject: 'Example subject', correctedAction: 'delete' }] });
    await migration.up({ rootDir });
    const once = readFileSync(rulesPath(), 'utf8');

    expect(await migration.up({ rootDir })).toEqual({ rules: 0, removed: 0 });
    expect(readFileSync(rulesPath(), 'utf8')).toBe(once);
  });

  it('leaves an unparseable file alone instead of replacing it', async () => {
    write('{ not json');
    await migration.up({ rootDir });
    expect(readFileSync(rulesPath(), 'utf8')).toBe('{ not json');
  });

  describe('rules of removed mailboxes', () => {
    const legacy = { rules: [
      { senderPattern: 'outlook@example.com', source: 'outlook', correctedAction: 'delete', exampleSubject: 'Example subject' },
      { senderPattern: 'teams@example.com', source: 'teams', correctedAction: 'delete' },
      { senderPattern: 'unknown@example.com', correctedAction: 'delete' },
      { senderPattern: 'owned@example.com', source: 'outlook', accountId: 'account-1', correctedAction: 'delete' },
    ] };

    it('drops a rule without an account only when no account of its source is left', async () => {
      write(legacy);
      writeAccounts({ a: { id: 'a', type: 'teams' }, b: { id: 'b', type: 'gmail' } });
      expect(await migration.up({ rootDir })).toEqual({ rules: 0, removed: 1 });
      expect(senders()).toEqual(['teams@example.com', 'unknown@example.com', 'owned@example.com']);
    });

    it('drops every rule without an account when no mailbox is left', async () => {
      write(legacy);
      writeAccounts({});
      expect(await migration.up({ rootDir })).toEqual({ rules: 0, removed: 3 });
      expect(senders()).toEqual(['owned@example.com']);
    });

    it.each([['missing', null], ['unparseable', '{ not json'], ['not an object', []]])(
      'drops no rule when the accounts file is %s', async (_label, accounts) => {
        write(legacy);
        if (accounts !== null) writeAccounts(accounts);
        expect(await migration.up({ rootDir })).toEqual({ rules: 1, removed: 0 });
        expect(senders()).toHaveLength(4);
      });
  });
});
