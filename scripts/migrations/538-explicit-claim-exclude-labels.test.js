import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import migration from './538-explicit-claim-exclude-labels.js';
import { isActionableIssue } from '../../server/services/perpetualWork.js';
import { sanitizeTaskMetadata } from '../../server/lib/cos/cosTaskMetadata.js';

const DEFAULTS = ['triage', 'blocked', 'needs-input', 'future', 'wontfix', 'question', 'discussion', 'help wanted'];
let rootDir;
const write = (rel, doc) => writeFileSync(join(rootDir, rel), JSON.stringify(doc));
const read = (rel) => JSON.parse(readFileSync(join(rootDir, rel), 'utf-8'));

beforeEach(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'claim-exclude-'));
  mkdirSync(join(rootDir, 'data', 'cos'), { recursive: true });
});
afterEach(() => rmSync(rootDir, { recursive: true, force: true }));

describe('538 explicit claim exclude labels', () => {
  it('seeds global claim lists and per-app override lists with the former implicit labels', async () => {
    write('data/cos/task-schedule.json', { version: 2, tasks: {
      'claim-issue': { taskMetadata: { issueExcludeLabels: [] } },
      'claim-work': { taskMetadata: { issueExcludeLabels: ['Good First Issue', 'blocked'] } },
    } });
    write('data/apps.json', { apps: {
      a: { taskTypeOverrides: { 'claim-issue': { taskMetadata: { issueExcludeLabels: [] } } } },
      b: { taskTypeOverrides: { 'claim-work': { taskMetadata: { issueExcludeLabels: ['hold'] } } } },
      c: { taskTypeOverrides: { 'claim-issue': { enabled: true } } },
    } });
    await migration.up({ rootDir });
    const tasks = read('data/cos/task-schedule.json').tasks;
    expect(tasks['claim-issue'].taskMetadata.issueExcludeLabels).toEqual(DEFAULTS);
    expect(tasks['claim-work'].taskMetadata.issueExcludeLabels).toEqual([...DEFAULTS, 'Good First Issue']);
    const apps = read('data/apps.json').apps;
    expect(apps.a.taskTypeOverrides['claim-issue'].taskMetadata.issueExcludeLabels).toEqual(DEFAULTS);
    expect(apps.b.taskTypeOverrides['claim-work'].taskMetadata.issueExcludeLabels).toEqual([...DEFAULTS, 'hold']);
    expect(apps.c.taskTypeOverrides['claim-issue'].taskMetadata).toBeUndefined();

    const before = read('data/cos/task-schedule.json');
    expect(await migration.up({ rootDir })).toEqual({ scheduleChanged: 0, overridesChanged: 0 });
    expect(read('data/cos/task-schedule.json')).toEqual(before);
  });

  it('keeps a full 20-label list intact through sanitization after seeding', async () => {
    const twenty = Array.from({ length: 20 }, (_, i) => 'reserved-' + (i + 1));
    write('data/cos/task-schedule.json', { version: 2, tasks: {
      'claim-issue': { taskMetadata: { issueExcludeLabels: twenty } },
    } });
    write('data/apps.json', { apps: {
      a: { taskTypeOverrides: { 'claim-work': { taskMetadata: { issueExcludeLabels: twenty } } } },
    } });
    await migration.up({ rootDir });
    const global = read('data/cos/task-schedule.json').tasks['claim-issue'].taskMetadata;
    const app = read('data/apps.json').apps.a.taskTypeOverrides['claim-work'].taskMetadata;
    for (const meta of [global, app]) {
      const clean = sanitizeTaskMetadata(meta).issueExcludeLabels;
      expect(clean).toHaveLength(28);
      for (const label of twenty) expect(clean).toContain(label);
      expect(isActionableIssue({ number: 1, title: 'x', labels: ['reserved-20'], assignees: [] }, new Set(), clean)).toBe(false);
    }
  });
});
