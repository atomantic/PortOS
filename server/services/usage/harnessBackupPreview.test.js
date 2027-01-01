import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { previewHarnessBackupUsage } from './harnessBackupPreview.js';
import { overlayNativeUsage } from '../../lib/nativeUsageOverlay.js';
import { buildUsageReport } from '../../lib/usageReport.js';
import { createNativeUsageStore } from '../nativeUsageDayStore.js';

vi.mock('../userTimezone.js', () => ({ getUserTimezone: vi.fn(async () => 'UTC') }));

const day = '2026-09-01';
const timestamp = day + 'T12:00:00Z';
const claude = (id, tokens) => JSON.stringify({
  type: 'assistant', timestamp, message: { id, model: 'example-claude', content: 'NOT FOR REPORTING', usage: { input_tokens: tokens } },
});
const codex = (id, tokens, parent) => [
  { type: 'session_meta', payload: { id, model: 'example-codex', ...(parent && { forked_from_id: parent }) } },
  { type: 'event_msg', timestamp, payload: { type: 'token_count', info: { total_token_usage: { input_tokens: tokens, output_tokens: 0, total_tokens: tokens } } } },
].map(row => JSON.stringify(row)).join('\n');
const write = async (path, body) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, body);
};

describe('read-only harness backup preview', () => {
  let root, backupPath, liveRoot, savedPath;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'portos-usage-preview-'));
    backupPath = join(root, 'backup');
    liveRoot = join(root, 'live');
    savedPath = join(root, 'usage.json');
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  it('deduplicates Claude messages across roots and does not modify saved history', async () => {
    const backup = join(backupPath, 'projects', 'test', 'a.jsonl');
    await write(backup, [claude('copied', 100), claude('archive-only', 60)].join('\n'));
    await write(join(liveRoot, 'test', 'a.jsonl'), claude('copied', 100));
    const savedStore = createNativeUsageStore({
      family: 'claude', file: savedPath, fields: ['input'], scan: async () => ({ days: { [day]: { 'example-claude': { input: 100 } } } }),
    });
    await savedStore.refresh({ now: Date.parse(timestamp) });
    const original = await readFile(savedPath, 'utf8');
    const providers = [{ id: 'claude-code', name: 'Claude Code', type: 'cli', command: 'claude' }];
    const report = async () => buildUsageReport(overlayNativeUsage({}, {
      stores: { claude: await savedStore.read() }, providers,
    }), { providers });
    const before = await report();
    expect(before.totals.tokensIn).toBe(100);
    const result = await previewHarnessBackupUsage({ family: 'claude', backupPath, liveRoot, savedStore });
    expect(result).toEqual({ complete: true, includesLive: true, filesScanned: 2,
      from: day, to: day, observedTokens: 160, savedTokens: 100, daysAboveSaved: 1 });
    expect(await readFile(savedPath, 'utf8')).toBe(original);
    expect(await readFile(backup, 'utf8')).toContain('NOT FOR REPORTING');

    await rm(backupPath, { recursive: true });
    expect(await report()).toEqual(before);
  });

  it('deduplicates Codex copies and replayed fork events across roots', async () => {
    await write(join(backupPath, 'archived_sessions', 'copy.jsonl'), codex('same-session', 100));
    await write(join(backupPath, 'archived_sessions', 'old.jsonl'), codex('old-session', 60));
    await write(join(liveRoot, 'sessions', 'live.jsonl'), codex('same-session', 100));
    await write(join(liveRoot, 'sessions', 'fork.jsonl'), codex('fork', 100, 'same-session'));
    const result = await previewHarnessBackupUsage({
      family: 'codex', backupPath, liveRoot, savedStore: { read: async () => ({ days: {} }) },
    });
    expect(result).toMatchObject({ complete: true, filesScanned: 4, observedTokens: 160 });
    expect(JSON.stringify(result)).not.toContain('same-session');
  });

  it.each(['claude', 'codex'])('files %s backup records under the days the saved history uses', async (family) => {
    const late = '2026-09-01T23:00:00Z'; // 2026-09-02 in Sydney
    const log = (family === 'claude' ? claude('late', 100) : codex('late', 100)).replaceAll(timestamp, late);
    await write(join(backupPath, family === 'claude' ? 'projects' : 'sessions', 'a.jsonl'), log);
    const savedStore = { read: async () => ({ dayZone: 'Australia/Sydney', earlierZones: [], days: { '2026-09-02': { m: { input: 100 } } } }) };
    expect(await previewHarnessBackupUsage({ family, backupPath, liveRoot, savedStore }))
      .toMatchObject({ complete: true, from: '2026-09-02', to: '2026-09-02', savedTokens: 100, daysAboveSaved: 0 });
  });

  it('withholds totals when Codex copies conflict', async () => {
    await write(join(backupPath, 'archived_sessions', 'a.jsonl'), codex('same-session', 100));
    await write(join(liveRoot, 'sessions', 'b.jsonl'), codex('same-session', 200));
    const result = await previewHarnessBackupUsage({ family: 'codex', backupPath, liveRoot });
    expect(result).toMatchObject({ complete: false, reason: expect.stringContaining('conflicting_copies') });
    expect(result).not.toHaveProperty('observedTokens');
  });

  it('never marks a corrupt Claude transcript complete', async () => {
    await write(join(backupPath, 'projects', 'bad.jsonl'), '{not json');
    expect(await previewHarnessBackupUsage({ family: 'claude', backupPath, liveRoot }))
      .toMatchObject({ complete: false, reason: 'unreadable_or_invalid_source' });
  });
});
