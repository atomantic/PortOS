import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AVAILABLE_FORWARD_TYPES } from '../../server/lib/notificationTypes.js';
import migration from './532-retire-briefing-notifications.js';

describe('migration 532: retire the briefing notification type', () => {
  let rootDir;
  const file = () => join(rootDir, 'data', 'settings.json');
  const write = (value) => writeFileSync(file(), typeof value === 'string' ? value : JSON.stringify(value));
  const read = () => JSON.parse(readFileSync(file(), 'utf8'));
  const known = AVAILABLE_FORWARD_TYPES.map(({ key }) => key);

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'migration-532-'));
    mkdirSync(join(rootDir, 'data'));
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(rootDir, { recursive: true, force: true });
  });

  it.each([
    ['keeps the other choices', ['health_issue', 'briefing_ready', 'action_due'], ['health_issue', 'action_due']],
    // An empty list means "forward every type", so the only choice must not vanish.
    ['never turns a narrow choice into every type', ['briefing_ready'], ['goal_check_in']],
  ])('%s', async (_name, saved, expected) => {
    write({ telegram: { method: 'manual', forwardTypes: saved }, timezone: 'UTC' });
    expect(await migration.up({ rootDir })).toEqual({ updated: true });
    expect(read()).toEqual({ telegram: { method: 'manual', forwardTypes: expected }, timezone: 'UTC' });
    expect(known).toEqual(expect.arrayContaining(expected));
    expect(await migration.up({ rootDir })).toEqual({ updated: false });
  });

  it('leaves a choice of every type, a missing file and an unreadable file alone', async () => {
    expect(await migration.up({ rootDir })).toEqual({ updated: false });
    for (const raw of ['{"telegram":{"forwardTypes":[]}}', '{ not json']) {
      write(raw);
      expect(await migration.up({ rootDir })).toEqual({ updated: false });
      expect(readFileSync(file(), 'utf8')).toBe(raw);
    }
  });
});
