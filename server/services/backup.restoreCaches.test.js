/** File restore reconciliation against live services and their cached file stores. */
import { fakeProc, flush, testDataRoot } from './backup.test.fixture.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import { dirname, join } from 'path';
import { createPromptsService } from '../lib/aiToolkit/prompts.js';
import { setAIToolkitInstance } from '../lib/aiToolkitState.js';
import { spawn } from '../lib/childProcess.js';
import { PATHS, getDateString } from '../lib/fileUtils.js';
import { restoreSnapshot } from './backup/restore.js';
import * as apps from './apps.js';
import * as notifications from './notifications.js';
import * as feeds from './feeds.js';
import { searchSNP, saveMarker, updateMarkerNotes } from './genome.js';
import { getAccountById, updateAccount } from './socialAccounts.js';
import { updateMeta } from './digitalTwin/digital-twin-meta.js';
import { getDigitalTwinForPrompt } from './digitalTwin/digital-twin-context.js';
import { scheduleTimer, __resetVoiceTimers } from './voice/timers.js';
import * as decisionLog from './decisionLog.js';
import * as memoryClassifier from './memory/memoryClassifier.js';
import * as feedbackStore from './feedbackStore.js';
import * as tasteQuestionnaire from './taste-questionnaire.js';
import * as taskLearningStore from './taskLearning/store.js';
import * as tools from './tools.js';
import { listCollections, updateCollection } from './mediaCollections.js';
import { mergePeerAnnotations } from './mediaAnnotations.js';
import { unsubscribe } from './sharing/subscriptions.js';
import { dismissInboxItem } from './sharing/importerInbox.js';
import { markProcessed } from './sharing/manifest.js';
import { setKochLevel } from './meatspace/meatspacePostMorse.js';
import { loadCheckins, queueCheckinsWrite, saveCheckins } from './telegramCheckins.js';
import { deleteMoaPreset } from './moaPresets.js';
import { createCustomTask } from './htmlPages/customTasks.js';
import { addAudioModel } from './audioModels.js';
import { applyChronotypeObservedMerge, applyTasteObservedMerge } from './twinEnrichment.js';
import { stopMaintenanceRun } from './maintenanceRun.js';
import { fileRevision } from '../lib/fileRevisionCache.js';

import * as brainStorage from './brain/brainStorage.js';
import * as brainJournal from './brain/brainJournal.js';
import * as brainSyncLog from './brain/brainSyncLog.js';
import { loadBridgeMap } from './brain/brainMemoryBridge.js';
import * as history from './history.js';
import * as jevHeads from './jevHeads.js';
import * as jevRouter from './jevRouter.js';
import { JEV_LABELS, JEV_MODEL } from '../lib/jev.js';
import { JEV_HEAD_POOLING, JEV_HEAD_SCHEMA_VERSION, jevHeadFileName } from '../lib/jevHead.js';
import { getNicotineSummary } from './meatspace/meatspaceNicotine.js';
import { mutateDailyLog } from './meatspace/meatspaceDailyLog.js';
import { updateLifestyle } from './meatspace/meatspace.js';
import { updateEyeExam } from './meatspace/meatspaceHealth.js';
import * as review from './review.js';
import * as messageDrafts from './messageDrafts.js';
import * as messageAccounts from './messageAccounts.js';
import { readinessSubscribers, cancelPendingReadiness } from './readinessSignal.js';
import * as autonomousJobs from './autonomousJobs.js';
import { withLock as withAutonomousJobsLock } from './autonomousJobs/constants.js';
import * as videoHistory from './videoGen/history.js';
import * as autobiography from './autobiography.js';
import * as sharingBuckets from './sharing/buckets.js';
import * as calendarAccounts from './calendarAccounts.js';
import * as epigenetic from './epigenetic.js';
import * as goalScorecard from './goalScorecard.js';
import { mutateGoals, queueDerivedIdentityWrite, loadJSON, saveJSON, GOALS_FILE, CHRONOTYPE_FILE, LONGEVITY_FILE } from './identity/store.js';

vi.mock('../lib/jevPaths.js', async importOriginal => ({
  ...(await importOriginal()),
  jevHeadsDir: () => join(testDataRoot(), 'jev', 'heads'),
}));

describe('live file restore caches', () => {
  beforeEach(() => { spawn.mockReset(); });

  it('invalidates warm media collections after a targeted restore that preserves the file revision', async () => {
    const scope = 'media-collections/example';
    const path = join(testDataRoot(), scope, 'index.json');
    const timestamp = new Date('2026-01-01T00:00:00Z');
    const install = async name => {
      await fs.writeFile(path, JSON.stringify({ id: 'example', name }));
      await fs.utimes(path, timestamp, timestamp);
    };
    await fs.mkdir(dirname(path), { recursive: true });
    await install('before');
    const revision = await fileRevision(path);
    expect(await listCollections()).toMatchObject([{ name: 'before' }]);

    const proc = fakeProc();
    spawn.mockReturnValue(proc);
    const pending = restoreSnapshot('/dest', 'snap-1', { dryRun: false, subdirFilter: scope });
    await flush();
    await install('acuity');
    proc.emit('close', 0);
    await pending;

    expect(await fileRevision(path)).toBe(revision);
    expect(await listCollections()).toMatchObject([{ name: 'acuity' }]);
  });

  it.each([
    {
      subdirFilter: 'MeatSpace/Config.json',
      name: 'config.json',
      original: { lifestyle: { sleepHoursPerNight: 6 } },
      restored: { lifestyle: { sleepHoursPerNight: 8 } },
      edit: () => updateLifestyle({ exerciseMinutesPerWeek: 90 }),
      expected: { lifestyle: { sleepHoursPerNight: 8, exerciseMinutesPerWeek: 90 } },
    },
    {
      subdirFilter: 'MeatSpace/Eyes.json',
      name: 'eyes.json',
      original: { exams: [{ id: 'exam', date: '2025-01-01', leftSphere: -1 }] },
      restored: { exams: [{ id: 'exam', date: '2025-01-01', leftSphere: -2 }] },
      edit: () => updateEyeExam('exam', { rightSphere: -3 }),
      expected: { exams: [{ id: 'exam', leftSphere: -2, rightSphere: -3 }] },
    },
  ])('applies a concurrent MeatSpace edit to restored $name', async ({ subdirFilter, name, original, restored, edit, expected }) => {
    const path = join(PATHS.meatspace, name);
    await fs.mkdir(PATHS.meatspace, { recursive: true });
    await fs.writeFile(path, JSON.stringify(original));
    const proc = fakeProc();
    spawn.mockReturnValueOnce(proc);
    const pending = restoreSnapshot('/dest', 'snap-1', { dryRun: false, subdirFilter });
    let edited;
    try {
      await Promise.race([flush(), pending]);
      edited = edit();
      await fs.writeFile(path, JSON.stringify(restored));
    } finally {
      proc.emit('close', 0);
      await Promise.allSettled([pending, edited]);
    }
    await pending;
    await edited;
    expect(JSON.parse(await fs.readFile(path, 'utf8'))).toMatchObject(expected);
  });

  it.each([
    {
      name: 'goals.json',
      subdirFilter: 'digital-twin/goals.json',
      path: () => GOALS_FILE,
      original: { goals: [], note: 'before' },
      restored: { goals: [], note: 'restored' },
      edit: () => mutateGoals(goals => ({ ...goals, edited: true }), { localOnly: true }),
      expected: { note: 'restored', edited: true },
    },
    {
      name: 'chronotype.json',
      subdirFilter: 'digital-twin/chronotype.json',
      path: () => CHRONOTYPE_FILE,
      original: { type: 'before' },
      restored: { type: 'restored' },
      edit: () => queueDerivedIdentityWrite(CHRONOTYPE_FILE, async () => {
        await saveJSON(CHRONOTYPE_FILE, { ...(await loadJSON(CHRONOTYPE_FILE, {})), edited: true });
      }),
      expected: { type: 'restored', edited: true },
    },
    {
      name: 'longevity.json',
      subdirFilter: 'digital-twin/longevity.json',
      path: () => LONGEVITY_FILE,
      original: { longevityScore: 1 },
      restored: { longevityScore: 2 },
      edit: () => queueDerivedIdentityWrite(LONGEVITY_FILE, async () => {
        await saveJSON(LONGEVITY_FILE, { ...(await loadJSON(LONGEVITY_FILE, {})), edited: true });
      }),
      expected: { longevityScore: 2, edited: true },
    },
    {
      name: 'calendar accounts.json',
      subdirFilter: 'calendar/accounts.json',
      path: () => join(PATHS.calendar, 'accounts.json'),
      original: { 'cal-1': { id: 'cal-1', name: 'Before', type: 'outlook-calendar' } },
      restored: { 'cal-1': { id: 'cal-1', name: 'Restored', type: 'outlook-calendar' } },
      edit: () => calendarAccounts.updateSyncStatus('cal-1', 'success'),
      expected: { 'cal-1': { name: 'Restored', lastSyncStatus: 'success' } },
    },
    {
      name: 'epigenetic.json',
      subdirFilter: 'meatspace/epigenetic.json',
      path: () => join(PATHS.meatspace, 'epigenetic.json'),
      original: { interventions: {}, lastUpdated: null },
      restored: { interventions: { restored: { id: 'restored', name: 'Restored', logs: [] } }, lastUpdated: null },
      edit: () => epigenetic.addIntervention({ id: 'queued', name: 'Queued' }),
      expected: { interventions: { restored: { name: 'Restored' }, queued: { name: 'Queued' } } },
    },
    {
      name: 'a media collection record',
      subdirFilter: 'media-collections/example-col',
      path: () => join(testDataRoot(), 'media-collections', 'example-col', 'index.json'),
      original: { id: 'example-col', name: 'Before', description: '', items: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
      restored: { id: 'example-col', name: 'Restored', description: '', items: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
      edit: () => updateCollection('example-col', { description: 'Queued' }),
      expected: { name: 'Restored', description: 'Queued' },
    },
    {
      name: 'media-annotations.json',
      subdirFilter: 'media-annotations.json',
      path: () => join(testDataRoot(), 'media-annotations.json'),
      original: { annotations: {} },
      restored: { annotations: { 'image:restored.png': { authors: { 'peer-a': { authorName: 'A', starred: true, note: '', updatedAt: '2026-01-01T00:00:00.000Z' } } } } },
      edit: () => mergePeerAnnotations({ instanceId: 'peer-b', authorName: 'B', annotations: { 'image:queued.png': { starred: true, updatedAt: '2026-01-01T00:00:00.000Z' } } }),
      expected: { annotations: { 'image:restored.png': { authors: { 'peer-a': { starred: true } } }, 'image:queued.png': { authors: { 'peer-b': { starred: true } } } } },
    },
    {
      name: 'sharing subscriptions.json',
      subdirFilter: 'sharing/subscriptions.json',
      path: () => join(testDataRoot(), 'sharing', 'subscriptions.json'),
      original: { subscriptions: [{ id: 'sub-kept', bucketId: 'bkt-gone' }] },
      restored: { subscriptions: [{ id: 'sub-kept', bucketId: 'bkt-gone', restored: true }, { id: 'sub-queued', bucketId: 'bkt-gone' }] },
      edit: () => unsubscribe('sub-queued'),
      expected: { subscriptions: [{ id: 'sub-kept', restored: true }] },
    },
    {
      name: 'a sharing inbox',
      subdirFilter: 'sharing/inbox',
      path: () => join(testDataRoot(), 'sharing', 'inbox', 'bkt-example.json'),
      original: { items: [] },
      restored: { items: [{ manifestId: 'm-kept' }, { manifestId: 'm-dismissed' }] },
      edit: () => dismissInboxItem('bkt-example', 'm-dismissed'),
      expected: { items: [{ manifestId: 'm-kept' }] },
    },
    {
      name: 'a sharing cursor',
      subdirFilter: 'sharing',
      path: () => join(testDataRoot(), 'sharing', 'cursors', 'bkt-example.json'),
      original: { processedById: {}, processed: [] },
      restored: { processedById: { 'restored.json': 'm-restored' }, processed: [] },
      edit: () => markProcessed('bkt-example', 'queued.json', 'm-queued'),
      expected: { processedById: { 'restored.json': 'm-restored', 'queued.json': 'm-queued' } },
    },
    {
      name: 'post-morse-progress.json',
      subdirFilter: 'meatspace/post-morse-progress.json',
      path: () => join(PATHS.meatspace, 'post-morse-progress.json'),
      original: { kochLevel: 3, settings: null, rounds: [] },
      restored: { kochLevel: 4, settings: null, rounds: [{ id: 'round-restored' }] },
      edit: () => setKochLevel({ kochLevel: 5 }),
      expected: { kochLevel: 5, rounds: [{ id: 'round-restored' }] },
    },
    {
      name: 'telegram checkins.json',
      subdirFilter: 'telegram/checkins.json',
      path: () => join(testDataRoot(), 'telegram', 'checkins.json'),
      original: { checkins: [{ id: 'checkin-before' }] },
      restored: { checkins: [{ id: 'checkin-restored' }] },
      edit: () => queueCheckinsWrite(async () => {
        const log = await loadCheckins();
        await saveCheckins({ checkins: [...log.checkins, { id: 'checkin-queued' }] });
      }),
      expected: { checkins: [{ id: 'checkin-restored' }, { id: 'checkin-queued' }] },
    },
    {
      name: 'moa-presets.json',
      subdirFilter: 'moa-presets.json',
      path: () => join(testDataRoot(), 'moa-presets.json'),
      original: { presets: [{ id: 'kept' }] },
      restored: { presets: [{ id: 'kept', restored: true }, { id: 'deleted' }] },
      edit: () => deleteMoaPreset('deleted'),
      expected: { presets: [{ id: 'kept', restored: true }] },
    },
    {
      name: 'html-story-tasks.json',
      subdirFilter: 'html-story-tasks.json',
      path: () => join(testDataRoot(), 'html-story-tasks.json'),
      original: { tasks: [] },
      restored: { tasks: [{ id: 'custom-00000000-0000-4000-8000-000000000001', title: 'Restored' }] },
      edit: () => createCustomTask({ title: 'Queued', mode: 'story', durationSec: 30, brief: 'Queued brief' }),
      expected: { tasks: [{ title: 'Restored' }, { title: 'Queued' }] },
    },
    {
      name: 'audio-models.json',
      subdirFilter: 'audio-models.json',
      path: () => join(testDataRoot(), 'audio-models.json'),
      original: {},
      restored: { musicgen: [{ id: 'example/restored', repo: 'example/restored', name: 'restored' }] },
      edit: () => addAudioModel({ engine: 'musicgen', repo: 'example/queued' }),
      expected: { musicgen: [{ repo: 'example/restored' }, { repo: 'example/queued' }] },
    },
    ...['taste', 'chronotype'].map(kind => ({
      name: `${kind}-observed.json`,
      subdirFilter: `digital-twin/${kind}-observed.json`,
      path: () => join(PATHS.digitalTwin, `${kind}-observed.json`),
      original: { source: 'observed', derivedAt: '2026-01-01T00:00:00.000Z' },
      restored: { source: 'observed', derivedAt: '2026-02-01T00:00:00.000Z' },
      edit: () => (kind === 'taste' ? applyTasteObservedMerge : applyChronotypeObservedMerge)(local => ({ merged: { ...local, edited: true }, changed: true })),
      expected: { derivedAt: '2026-02-01T00:00:00.000Z', edited: true },
    })),
    {
      name: 'maintenance-runs.json',
      subdirFilter: 'cos/maintenance-runs.json',
      path: () => join(PATHS.cos, 'maintenance-runs.json'),
      original: { runs: [{ id: 'run-1', appId: 'app-before', status: 'running', completed: {} }] },
      restored: { runs: [{ id: 'run-1', appId: 'app-restored', status: 'running', completed: {} }] },
      edit: () => stopMaintenanceRun('run-1'),
      expected: { runs: [{ id: 'run-1', appId: 'app-restored', status: 'stopped' }] },
    },
  ])('fences $name so a queued write lands on the restored bytes', async ({ subdirFilter, path, original, restored, edit, expected }) => {
    const file = path();
    await fs.mkdir(dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify(original));
    const proc = fakeProc();
    spawn.mockReturnValueOnce(proc);
    const pending = restoreSnapshot('/dest', 'snap-1', { dryRun: false, subdirFilter });
    let edited;
    try {
      await Promise.race([flush(), pending]);
      edited = edit();
      // An unfenced write settles well inside this window (some await identity
      // or directory setup first); a fenced one cannot settle until the close.
      await Promise.race([edited.catch(() => {}), new Promise(resolve => setTimeout(resolve, 100))]);
      // The queued write must not have touched the file while the restore holds the fence.
      expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual(original);
      await fs.writeFile(file, JSON.stringify(restored));
    } finally {
      proc.emit('close', 0);
      await Promise.allSettled([pending, edited]);
    }
    await pending;
    await edited;
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toMatchObject(expected);
  });

  it('refreshes both Review Hub caches before a queued edit resumes after a partial restore', async () => {
    const dir = join(testDataRoot(), 'review');
    const mtime = new Date('2025-01-01T00:00:00Z');
    const item = (id, status) => ({ id, status, title: 'Example', type: 'todo', createdAt: mtime.toISOString() });
    const install = async (suffix) => {
      for (const [file, record] of [
        ['items.json', item(`active-${suffix}`, 'pending')],
        ['archive.json', item(`closed-${suffix}`, 'completed')],
      ]) {
        const path = join(dir, file);
        // Keep the same inode, mtime and size to exercise explicit invalidation.
        await fs.writeFile(path, JSON.stringify([record]));
        await fs.utimes(path, mtime, mtime);
      }
    };
    await fs.mkdir(dir, { recursive: true });
    await install('old');
    expect((await review.getItems()).map(item => item.id)).toEqual(['active-old', 'closed-old']);

    const proc = fakeProc();
    spawn.mockReturnValueOnce(proc);
    const pending = restoreSnapshot('/dest', 'snap-1', { dryRun: false, subdirFilter: 'Review' });
    const failed = expect(pending).rejects.toThrow(/Some files may already have been overwritten/);
    let edited;
    try {
      await Promise.race([flush(), pending]);
      edited = review.updateItem('closed-new', { title: 'Edited' });
      const editResult = Promise.allSettled([edited]);
      await install('new');
      proc.emit('close', 1);
      await failed;
      expect(await editResult).toEqual([{ status: 'fulfilled', value: expect.objectContaining({ id: 'closed-new', title: 'Edited' }) }]);
      expect((await review.getItems()).map(item => item.id)).toEqual(['active-new', 'closed-new']);
    } finally {
      proc.emit('close', 1);
      await Promise.allSettled([failed, edited]);
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('reads and edits the files installed by a full live restore', async () => {
    const original = 'before-restore';
    const restored = 'from-snapshot';
    const item = (id, pubDate) => ({ id, feedId: 'feed', pubDate, read: false });
    const originalItem = item(original, '2025-01-01');
    const older = item('older', '2025-01-02');
    const newer = item(restored, '2025-01-03');
    const stores = [
      ['apps.json', { apps: { [original]: { name: original } } }, { apps: { [restored]: { name: restored } } }],
      ['notifications.json', { notifications: [{ id: original }] }, { notifications: [{ id: restored }] }],
      ['feeds.json', { feeds: [], items: [originalItem] }, { feeds: [], items: [older, newer] }],
    ];
    const install = (version) => Promise.all(stores.map(([path, before, after]) => (
      fs.writeFile(join(testDataRoot(), path), JSON.stringify(version === 'before' ? before : after))
    )));
    await install('before');
    // Keep the TTLs warm even on slow runners.
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      expect(await apps.getAppById(original)).toMatchObject({ id: original });
      expect(await notifications.getNotifications()).toMatchObject([{ id: original }]);
      expect(await feeds.getItems()).toEqual([originalItem]);

      const proc = fakeProc();
      spawn.mockReturnValue(proc);
      const pending = restoreSnapshot('/dest', 'snap-1', { dryRun: false });
      await flush();
      await install('after');
      proc.emit('close', 0);
      await pending;

      expect(await apps.getAppById(restored)).toMatchObject({ id: restored });
      expect(await notifications.getNotifications()).toMatchObject([{ id: restored }]);
      expect(await feeds.getItems()).toEqual([newer, older]);

      await Promise.all([
        apps.updateApp(restored, { name: 'edited' }),
        notifications.markAsRead(restored),
        feeds.markItemRead(restored),
      ]);
      const [appData, notificationData, feedData] = await Promise.all(stores.map(async ([path]) => (
        JSON.parse(await fs.readFile(join(testDataRoot(), path), 'utf8'))
      )));
      expect(appData.apps[restored].name).toBe('edited');
      expect(appData.apps).not.toHaveProperty(original);
      expect(notificationData.notifications).toEqual([{ id: restored, read: true }]);
      expect(feedData.items).toEqual([{ ...newer, read: true }, older]);
    } finally {
      clock.mockRestore();
    }
  });

  it('invalidates Brain, history, jev and nicotine caches before queued writes resume after a partial restore', async () => {
    const day = '2026-01-01';
    const decisionId = 'scope-adherence';
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const write = async (name, content) => {
      const path = join(testDataRoot(), name);
      await fs.mkdir(dirname(path), { recursive: true });
      await fs.writeFile(path, typeof content === 'string' ? content : JSON.stringify(content));
    };
    const locations = name => ({ [day]: { obsidianPath: name, obsidianVaultId: 'example-vault' } });
    const historyLine = id => JSON.stringify({ id, action: id }) + '\n';
    const dailyLog = (date, amount) => ({
      entries: [{ date, nicotine: { items: [{ product: 'Example', mgPerUnit: amount, count: 1 }], totalMg: amount } }]
    });
    const today = getDateString();
    const counters = observed => ({ schemaVersion: 1, decisions: { [decisionId]: { observed } } });
    const record = description => ({ id: 'project', description, title: 'Example' });
    const head = {
      schemaVersion: JEV_HEAD_SCHEMA_VERSION, decisionId, architecture: 'linear', pooling: JEV_HEAD_POOLING,
      baseModel: { id: JEV_MODEL.id, repository: JEV_MODEL.repository, revision: JEV_MODEL.revision },
      hiddenSize: 2, labels: [...JEV_LABELS], layers: [{ weight: [[1, 0], [0, 1], [1, 1]], bias: [0, 0, 0] }],
      metrics: { trained: 0.71, stockZeroShot: 0.58, majorityClass: 0.52, goldSize: 40, trainSize: 120 },
      corpusHash: 'deadbeefcafe0001', corpusSources: ['merged-pr'], trainedAt: '2026-01-01T00:00:00.000Z',
    };
    try {
      await Promise.all([
        write(`brain/journals/${day}/index.json`, { id: day, date: day, content: 'Example' }),
        write('brain/journal-obsidian-locations.json', locations('Earlier.md')),
        write('brain/projects/project/index.json', record('earlier')),
        write('brain/memory-bridge-map.json', { 'projects:project': 'earlier-memory' }),
        write('history.jsonl', historyLine('earlier')),
        write('local-llm/jev-shadow.json', counters(1)),
        write('meatspace/daily-log.json', dailyLog(today, 1)),
      ]);
      await brainSyncLog.initSyncLog();
      await brainSyncLog.appendChange('create', 'projects', 'earlier', { title: 'Earlier' });
      expect(await brainJournal.getJournal(day)).toMatchObject({ obsidianPath: 'Earlier.md' });
      expect(await loadBridgeMap()).toEqual({ 'projects:project': 'earlier-memory' });
      expect((await history.getHistory()).entries).toMatchObject([{ id: 'earlier' }]);
      expect(await jevHeads.getAdoptedJevHeadSlug(decisionId)).toBeNull();
      expect((await jevRouter.readJevDecisionStats()).decisions).toMatchObject([{ observed: 1 }]);
      expect((await getNicotineSummary()).recentEntries).toMatchObject([{ nicotine: { totalMg: 1 } }]);

      const proc = fakeProc();
      spawn.mockReturnValue(proc);
      const restore = restoreSnapshot('/dest', 'snap-1', { dryRun: false });
      const failed = expect(restore).rejects.toThrow(/Some files may already have been overwritten/);
      await flush();
      const writes = [
        brainStorage.update('projects', 'project', { title: 'Edited' }),
        history.deleteEntry('restored'),
        jevHeads.adoptJevHead(decisionId),
        jevRouter.recordJevObservations({ decisionId, kind: 'decided' }),
        mutateDailyLog(log => log.entries[0].nicotine.totalMg),
      ];
      await Promise.all([
        write('brain/journal-obsidian-locations.json', locations('Restored.md')),
        write('brain/projects/project/index.json', record('restored')),
        write('brain/memory-bridge-map.json', { 'projects:project': 'restored-memory' }),
        write('brain/sync_log.jsonl', JSON.stringify({ seq: 40, op: 'create', type: 'ideas', id: 'restored' }) + '\n'),
        write('history.jsonl', historyLine('restored')),
        write(`jev/heads/${jevHeadFileName(decisionId, { candidate: true })}`, head),
        write('local-llm/jev-shadow.json', counters(10)),
        write('meatspace/daily-log.json', dailyLog(today, 3)),
      ]);
      proc.emit('close', 1);
      await failed;
      const [project, deletion, adoption, stats, previousTotal] = await Promise.all(writes);
      expect(project).toMatchObject({ description: 'restored', title: 'Edited' });
      expect((await brainSyncLog.getChangesSince(39)).changes).toMatchObject([
        { seq: 40, id: 'restored' }, { seq: 41, id: 'project' },
      ]);
      expect(await brainJournal.getJournal(day)).toMatchObject({ obsidianPath: 'Restored.md' });
      expect(await loadBridgeMap()).toEqual({ 'projects:project': 'restored-memory' });
      expect(deletion).toMatchObject({ deleted: true });
      expect((await history.getHistory()).entries).toEqual([]);
      expect(adoption.ok).toBe(true);
      expect(await jevHeads.getAdoptedJevHeadSlug(decisionId)).toBe(decisionId);
      // The restored file is schema 1: its ten observations are Jev's, and the queued record lands on top.
      expect(stats.decisions[decisionId].jev.observed).toBe(11);
      expect(previousTotal).toBe(3);
      expect((await getNicotineSummary()).recentEntries).toMatchObject([{ nicotine: { totalMg: 3 } }]);
    } finally {
      clock.mockRestore();
    }
  });

  it('releases queued notification edits onto the restored data after a scoped partial transfer', async () => {
    const path = join(testDataRoot(), 'notifications.json');
    notifications.invalidateCache();
    await fs.writeFile(path, JSON.stringify({ notifications: [{ id: 'original', read: false }] }));
    expect(await notifications.getNotifications()).toMatchObject([{ id: 'original' }]);

    const proc = fakeProc();
    spawn.mockReturnValue(proc);
    const pending = restoreSnapshot('/dest', 'snap-1', { dryRun: false, subdirFilter: './notifications.json/' });
    await flush();
    const edit = notifications.markAsRead('restored');
    await fs.writeFile(path, JSON.stringify({ notifications: [{ id: 'restored', read: false }] }));
    proc.emit('close', 1);

    await expect(pending).rejects.toThrow(/Some files may already have been overwritten/);
    await edit;
    expect(JSON.parse(await fs.readFile(path, 'utf8')).notifications).toEqual([{ id: 'restored', read: true }]);
  });

  it('invalidates the genome index and fences marker edits after a partial MeatSpace restore', async () => {
    const rawPath = join(PATHS.meatspace, 'genome-raw.txt');
    const metaPath = join(PATHS.meatspace, 'genome.json');
    const rsid = 'rs999999999';
    const install = async (genotype, id) => {
      await fs.writeFile(rawPath, `${rsid}\t1\t1\t${genotype}\n`);
      await fs.writeFile(metaPath, JSON.stringify({ uploaded: true, savedMarkers: { [id]: { rsid } } }));
    };
    await fs.mkdir(PATHS.meatspace, { recursive: true });
    await install('AA', 'original');
    await expect(searchSNP(rsid)).resolves.toMatchObject({ genotype: 'A/A' });

    const proc = fakeProc();
    spawn.mockReturnValue(proc);
    const pending = restoreSnapshot('/dest', 'snap-1', { dryRun: false, subdirFilter: 'meatspace' });
    await flush();
    const staleMarker = saveMarker({ rsid });
    const edit = updateMarkerNotes('restored', 'edited');
    await install('CC', 'restored');
    proc.emit('close', 1);

    await expect(pending).rejects.toThrow(/Some files may already have been overwritten/);
    await expect(staleMarker).resolves.toMatchObject({ error: expect.stringContaining('Genome data changed') });
    await expect(edit).resolves.toMatchObject({ id: 'restored', notes: 'edited' });
    await expect(searchSNP(rsid)).resolves.toMatchObject({ genotype: 'C/C' });
    expect(JSON.parse(await fs.readFile(metaPath, 'utf8')).savedMarkers).toEqual({ restored: { rsid, notes: 'edited' } });
  });

  it('releases queued social account edits onto a restored account file', async () => {
    const path = join(PATHS.digitalTwin, 'social-accounts.json');
    const install = id => fs.writeFile(path, JSON.stringify({ accounts: { [id]: { platform: 'github', username: id } } }));
    await fs.mkdir(PATHS.digitalTwin, { recursive: true });
    await install('original');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      await expect(getAccountById('original')).resolves.toMatchObject({ username: 'original' });
      const proc = fakeProc();
      spawn.mockReturnValue(proc);
      const pending = restoreSnapshot('/dest', 'snap-1', { dryRun: false, subdirFilter: 'digital-twin/social-accounts.json' });
      await flush();
      const edit = updateAccount('restored', { notes: 'edited' });
      await install('restored');
      proc.emit('close', 0);

      await pending;
      await expect(edit).resolves.toMatchObject({ username: 'restored', notes: 'edited' });
      await expect(getAccountById('original')).resolves.toBeNull();
      const { accounts } = JSON.parse(await fs.readFile(path, 'utf8'));
      expect(accounts).toMatchObject({ restored: { notes: 'edited' } });
      expect(accounts).not.toHaveProperty('original');
    } finally {
      clock.mockRestore();
    }
  });

  it('allows apps reads during a scoped restore without persisting baseline normalization', async () => {
    const path = join(testDataRoot(), 'apps.json');
    const original = { apps: { original: { name: 'Original app' } } };
    apps.invalidateCache();
    await fs.writeFile(path, JSON.stringify(original));

    const proc = fakeProc();
    spawn.mockReturnValue(proc);
    const pending = restoreSnapshot('/dest', 'snap-1', { dryRun: false, subdirFilter: 'apps.json' });
    await flush();
    try {
      expect(await apps.getAppById('original')).toMatchObject({ name: 'Original app' });
      expect(JSON.parse(await fs.readFile(path, 'utf8'))).toEqual(original);
      await fs.writeFile(path, JSON.stringify({ apps: { restored: { name: 'Restored app' } } }));
    } finally {
      proc.emit('close', 0);
      await pending;
    }
    expect(await apps.getAppById('restored')).toMatchObject({ name: 'Restored app' });
  });

  it('reconciles queued prompt, timer and twin edits after a partial live transfer', async () => {
    const prompts = createPromptsService({ dataDir: testDataRoot() });
    const promptDir = join(testDataRoot(), 'prompts');
    const timerPath = join(testDataRoot(), 'voice-timers.json');
    const docPath = join(PATHS.digitalTwin, 'example.md');
    const docTime = new Date('2025-01-01T00:00:00Z');
    const writePromptFiles = async (key) => {
      await fs.writeFile(join(promptDir, 'stage-config.json'), JSON.stringify({ stages: { [key]: {} } }));
      await fs.writeFile(join(promptDir, 'variables.json'), JSON.stringify({ variables: { [key]: {} } }));
    };
    setAIToolkitInstance({ services: { prompts } });
    try {
      await fs.mkdir(promptDir, { recursive: true });
      await writePromptFiles('original');
      await prompts.init();
      await scheduleTimer({ label: 'original', totalMs: 600000 });
      const originalMeta = await updateMeta({ documents: [{ filename: 'example.md', enabled: true }] });
      await fs.writeFile(docPath, 'original document');
      await fs.utimes(docPath, docTime, docTime);
      expect(await getDigitalTwinForPrompt()).toContain('original document');

      const proc = fakeProc();
      spawn.mockReturnValue(proc);
      const pending = restoreSnapshot('/dest', 'snap-1', { dryRun: false });
      await flush();
      const edits = Promise.all([
        prompts.updateStageConfig('added', {}), prompts.createVariable('added', {}),
        scheduleTimer({ label: 'added', totalMs: 600000 }), updateMeta({ personas: [] }),
      ]);
      // rsync has installed these files when another file fails to transfer.
      await writePromptFiles('restored');
      await fs.writeFile(timerPath, JSON.stringify({ timers: [{ id: 'restored', label: 'restored', fireAt: Date.now() + 300000 }] }));
      await fs.writeFile(join(PATHS.digitalTwin, 'meta.json'), JSON.stringify({ ...originalMeta, version: 'restored' }));
      await fs.writeFile(docPath, 'restored document');
      await fs.utimes(docPath, docTime, docTime);
      proc.emit('close', 1);
      await expect(pending).rejects.toThrow(/Some files may already have been overwritten/);
      await edits;

      expect(JSON.parse(await fs.readFile(join(promptDir, 'stage-config.json'), 'utf8')).stages).toEqual({ restored: {}, added: {} });
      expect(JSON.parse(await fs.readFile(join(promptDir, 'variables.json'), 'utf8')).variables).toEqual({ restored: {}, added: {} });
      expect(JSON.parse(await fs.readFile(timerPath, 'utf8')).timers.map(t => t.label)).toEqual(['restored', 'added']);
      expect(JSON.parse(await fs.readFile(join(PATHS.digitalTwin, 'meta.json'), 'utf8')).version).toBe('restored');
      expect(await getDigitalTwinForPrompt()).toContain('restored document');
    } finally {
      __resetVoiceTimers();
      setAIToolkitInstance(null);
    }
  });

  it('refreshes a nested prompt scope without reading an unrelated timer store', async () => {
    const prompts = createPromptsService({ dataDir: testDataRoot() });
    const promptDir = join(testDataRoot(), 'prompts');
    await fs.mkdir(promptDir, { recursive: true });
    await fs.writeFile(join(promptDir, 'variables.json'), JSON.stringify({ variables: { before: {} } }));
    await prompts.init();
    setAIToolkitInstance({ services: { prompts } });
    try {
      await fs.writeFile(join(testDataRoot(), 'voice-timers.json'), 'unreadable example');
      const proc = fakeProc();
      spawn.mockReturnValue(proc);
      const pending = restoreSnapshot('/dest', 'snap-1', { dryRun: false, subdirFilter: 'prompts/variables.json' });
      await flush();
      await fs.writeFile(join(promptDir, 'variables.json'), JSON.stringify({ variables: { after: {} } }));
      proc.emit('close', 0);
      await pending;
      expect(prompts.getVariables()).toEqual({ after: {} });
    } finally {
      setAIToolkitInstance(null);
      await fs.rm(join(testDataRoot(), 'voice-timers.json'), { force: true });
    }
  });

  it('reconciles decision log, classifier config, twin feedback/taste, learning and tools caches across live restore', async () => {
    const decisionPath = join(PATHS.cos, 'decisions.json');
    const learningPath = join(PATHS.cos, 'learning.json');
    const classifierPath = join(testDataRoot(), 'memory-classifier-config.json');
    const feedbackPath = join(PATHS.digitalTwin, 'feedback.json');
    const tastePath = join(PATHS.digitalTwin, 'taste-profile.json');
    const toolPath = join(PATHS.tools, 'tool-restored.json');
    const oldToolPath = join(PATHS.tools, 'tool-before.json');
    const nowIso = new Date().toISOString();

    await Promise.all([
      fs.mkdir(PATHS.cos, { recursive: true }),
      fs.mkdir(PATHS.digitalTwin, { recursive: true }),
      fs.mkdir(PATHS.tools, { recursive: true }),
    ]);

    decisionLog.invalidateCache();
    memoryClassifier.invalidateCache();
    feedbackStore.invalidateCache();
    tasteQuestionnaire.invalidateCache();
    taskLearningStore.clearLearningCache();
    tools.invalidateCache();

    await Promise.all([
      fs.writeFile(decisionPath, JSON.stringify({
        version: 1,
        decisions: [{ id: 'dec-before', type: 'idle', reason: 'before', count: 1, timestamp: nowIso }],
        stats: { totalDecisions: 1, byType: { idle: 1 } },
      })),
      fs.writeFile(learningPath, JSON.stringify({
        version: 2, lastUpdated: nowIso, byTaskType: {}, byTaskTypeExecution: {},
        byModelTier: {}, errorPatterns: {}, failureSignatures: {}, routingAccuracy: {},
        environmentalFailures: {}, correlationWindow: [],
        totals: { completed: 1, succeeded: 1, failed: 0, totalDurationMs: 100, avgDurationMs: 100 },
      })),
      fs.writeFile(classifierPath, JSON.stringify({ enabled: true, model: 'before-model', timeout: 11111 })),
      fs.writeFile(feedbackPath, JSON.stringify({
        version: '1.0.0', entries: [{ id: 'fb-before', rating: 'sounds_like_me' }],
        stats: { totalFeedback: 1, soundsLikeMe: 1, doesntSoundLikeMe: 0 },
        documentWeightAdjustments: {}, lastCalculatedAt: null,
      })),
      fs.writeFile(tastePath, JSON.stringify({
        version: '1.0.0', createdAt: nowIso, updatedAt: nowIso, profileSummary: 'before-summary',
        lastSessionAt: null, sections: {},
      })),
      fs.writeFile(oldToolPath, JSON.stringify({ id: 'tool-before', name: 'Before Tool', category: 'test', enabled: true })),
    ]);

    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      // Warm every in-memory cache with pre-restore data.
      expect((await decisionLog.getDecisionSummary()).last24Hours.total).toBe(1);
      expect((await memoryClassifier.getConfig()).model).toBe('before-model');
      expect((await feedbackStore.loadFeedback()).entries).toMatchObject([{ id: 'fb-before' }]);
      expect((await tasteQuestionnaire.getTasteProfile()).profileSummary).toBe('before-summary');
      expect((await taskLearningStore.loadLearningData()).totals.completed).toBe(1);
      expect((await tools.getTools()).map((t) => t.id)).toEqual(['tool-before']);

      const proc = fakeProc();
      spawn.mockReturnValue(proc);
      const pending = restoreSnapshot('/dest', 'snap-1', { dryRun: false });
      await flush();

      // Queue live mutations while rsync is running — they must wait for restore and apply onto restored bytes.
      const queuedDecision = decisionLog.recordDecision('task_selected', 'after-restore');
      const queuedClassifier = memoryClassifier.updateConfig({ timeout: 22222 });
      const queuedTool = tools.updateTool('tool-restored', { description: 'edited-after-restore' });

      // Simulate rsync installing the snapshot files.
      await Promise.all([
        fs.writeFile(decisionPath, JSON.stringify({
          version: 1,
          decisions: [{ id: 'dec-restored', type: 'idle', reason: 'restored', count: 5, timestamp: nowIso }],
          stats: { totalDecisions: 5, byType: { idle: 5 } },
        })),
        fs.writeFile(learningPath, JSON.stringify({
          version: 2, lastUpdated: nowIso, byTaskType: {}, byTaskTypeExecution: {},
          byModelTier: {}, errorPatterns: {}, failureSignatures: {}, routingAccuracy: {},
          environmentalFailures: {}, correlationWindow: [],
          totals: { completed: 42, succeeded: 40, failed: 2, totalDurationMs: 4200, avgDurationMs: 100 },
        })),
        fs.writeFile(classifierPath, JSON.stringify({ enabled: false, model: 'restored-model', timeout: 33333 })),
        fs.writeFile(feedbackPath, JSON.stringify({
          version: '1.0.0', entries: [{ id: 'fb-restored', rating: 'sounds_like_me' }],
          stats: { totalFeedback: 1, soundsLikeMe: 1, doesntSoundLikeMe: 0 },
          documentWeightAdjustments: {}, lastCalculatedAt: null,
        })),
        fs.writeFile(tastePath, JSON.stringify({
          version: '1.0.0', createdAt: nowIso, updatedAt: nowIso, profileSummary: 'restored-summary',
          lastSessionAt: null, sections: {},
        })),
        fs.rm(oldToolPath, { force: true }),
        fs.writeFile(toolPath, JSON.stringify({ id: 'tool-restored', name: 'Restored Tool', category: 'test', enabled: true })),
      ]);

      proc.emit('close', 0);
      await pending;
      await Promise.all([queuedDecision, queuedClassifier, queuedTool]);

      const storedDecisions = JSON.parse(await fs.readFile(decisionPath, 'utf8'));
      expect(storedDecisions.stats.totalDecisions).toBe(6);
      expect(storedDecisions.decisions.map((d) => d.reason)).toEqual(['after-restore', 'restored']);

      const storedClassifier = JSON.parse(await fs.readFile(classifierPath, 'utf8'));
      expect(storedClassifier).toMatchObject({ enabled: false, model: 'restored-model', timeout: 22222 });
      expect((await memoryClassifier.getConfig()).model).toBe('restored-model');

      expect((await feedbackStore.loadFeedback()).entries).toMatchObject([{ id: 'fb-restored' }]);
      expect((await tasteQuestionnaire.getTasteProfile()).profileSummary).toBe('restored-summary');
      expect((await taskLearningStore.loadLearningData()).totals.completed).toBe(42);
      expect(await tools.getTools()).toMatchObject([{ id: 'tool-restored', description: 'edited-after-restore' }]);
    } finally {
      clock.mockRestore();
      decisionLog.invalidateCache();
      memoryClassifier.invalidateCache();
      feedbackStore.invalidateCache();
      tasteQuestionnaire.invalidateCache();
      taskLearningStore.clearLearningCache();
      tools.invalidateCache();
    }
  });

  it('drains an in-flight taste answer write and queues a concurrent one without deadlocking live restore', async () => {
    const tastePath = join(PATHS.digitalTwin, 'taste-profile.json');
    const nowIso = new Date().toISOString();
    await fs.mkdir(PATHS.digitalTwin, { recursive: true });
    await fs.writeFile(tastePath, JSON.stringify({
      version: '1.0.0', createdAt: nowIso, updatedAt: nowIso, profileSummary: 'before-summary',
      lastSessionAt: null, sections: {},
    }));
    tasteQuestionnaire.invalidateCache();

    // Start a taste answer publication right as a live restore starts: both
    // acquire backup lease -> taste queue -> metaMutex in the same order, so
    // the in-flight answer drains cleanly before the snapshot cut closes.
    const proc = fakeProc();
    spawn.mockReturnValue(proc);
    const inFlightAnswer = tasteQuestionnaire.submitAnswer('food', 'food-core-1', 'Smoky and spicy');
    const pendingRestore = restoreSnapshot('/dest', 'snap-1', { dryRun: false, subdirFilter: 'digital-twin' });

    await expect(inFlightAnswer).resolves.toMatchObject({ section: 'food', questionId: 'food-core-1' });
    await flush();

    // Queue a second answer while restore holds the snapshot cut and locks.
    const queuedAnswer = tasteQuestionnaire.submitAnswer('food', 'food-core-2', 'Improvisational cooking');
    await fs.writeFile(tastePath, JSON.stringify({
      version: '1.0.0', createdAt: nowIso, updatedAt: nowIso, profileSummary: 'restored-summary',
      lastSessionAt: null, sections: {},
    }));
    proc.emit('close', 0);

    await pendingRestore;
    await expect(queuedAnswer).resolves.toMatchObject({ section: 'food', questionId: 'food-core-2', totalResponses: 1 });
    const stored = JSON.parse(await fs.readFile(tastePath, 'utf8'));
    expect(stored.profileSummary).toBe('restored-summary');
    expect(stored.sections.food.responses.map(r => r.questionId)).toEqual(['food-core-2']);
    tasteQuestionnaire.invalidateCache();
  });

  it('fences messages drafts/accounts, autonomous jobs, video history, autobiography and sharing buckets across partial and full live restores', async () => {
    const messagesDir = PATHS.messages;
    const draftsPath = join(messagesDir, 'drafts.json');
    const accountsPath = join(messagesDir, 'accounts.json');
    const jobsPath = join(PATHS.cos, 'autonomous-jobs.json');
    const videoPath = join(testDataRoot(), 'video-history.json');
    const autobioDir = join(PATHS.digitalTwin, 'autobiography');
    const storiesPath = join(autobioDir, 'stories.json');
    const configPath = join(autobioDir, 'config.json');
    const sharingDir = join(testDataRoot(), 'sharing');
    const bucketsPath = join(sharingDir, 'buckets.json');
    const bucketTarget = join(testDataRoot(), 'example-bucket-target');
    const addedBucketTarget = join(testDataRoot(), 'added-bucket-target');
    const fixedTime = new Date('2026-01-01T00:00:00Z');
    const nowIso = '2026-01-01T00:00:00.000Z';

    await Promise.all([
      fs.mkdir(messagesDir, { recursive: true }),
      fs.mkdir(PATHS.cos, { recursive: true }),
      fs.mkdir(autobioDir, { recursive: true }),
      fs.mkdir(sharingDir, { recursive: true }),
      fs.mkdir(bucketTarget, { recursive: true }),
      fs.mkdir(addedBucketTarget, { recursive: true }),
    ]);

    await Promise.all([
      fs.writeFile(draftsPath, JSON.stringify([
        { id: 'draft-before', accountId: 'acct-before', status: 'draft', body: 'before', createdAt: nowIso },
      ])),
      fs.writeFile(accountsPath, JSON.stringify({
        'acct-before': { id: 'acct-before', name: 'Before', type: 'gmail', email: 'before@example.com', createdAt: nowIso },
      })),
      fs.writeFile(jobsPath, JSON.stringify({
        version: 1,
        jobs: [{ id: 'job-before', name: 'Before Job', type: 'agent', interval: 'daily', intervalMs: 86_400_000, enabled: false, runCount: 1, createdAt: nowIso }],
      })),
      fs.writeFile(videoPath, JSON.stringify([{ id: 'vid-before', prompt: 'before' }])),
      fs.writeFile(storiesPath, JSON.stringify({
        version: 1,
        stories: [{ id: 'story-before', promptId: 'childhood-0', themeId: 'childhood', themeLabel: 'Childhood', content: 'Before', wordCount: 1, createdAt: nowIso }],
        usedPrompts: ['childhood-0'],
        deletedStories: [],
      })),
      fs.writeFile(configPath, JSON.stringify({ intervalHours: 24, enabled: false, lastPromptAt: null, lastPromptId: null })),
      fs.writeFile(bucketsPath, JSON.stringify({
        buckets: [{ id: 'bkt-before', name: 'Before Bucket', path: bucketTarget, mode: 'inbox', createdAt: nowIso, updatedAt: nowIso }],
      })),
    ]);
    await fs.utimes(videoPath, fixedTime, fixedTime);

    // Warm video-history snapshot cache and initialize autonomousJobs once before the test restore.
    expect((await videoHistory.readHistorySnapshot()).map(v => v.id)).toEqual(['vid-before']);
    expect((await videoHistory.loadCompactHistory()).map(v => v.id)).toEqual(['vid-before']);
    expect(await videoHistory.getHistoryItem('vid-before')).toMatchObject({ id: 'vid-before', prompt: 'before' });
    expect((await autonomousJobs.getAllJobs()).some(j => j.id === 'job-before')).toBe(true);

    // Hold an in-flight autonomousJobs lock to verify restore drains it before spawning rsync.
    const jobLockEntered = Promise.withResolvers();
    const releaseJobLock = Promise.withResolvers();
    const inFlightJobWrite = withAutonomousJobsLock(async () => {
      jobLockEntered.resolve();
      await releaseJobLock.promise;
    });
    await jobLockEntered.promise;

    const readinessSocket = { connected: true, emit: vi.fn() };
    readinessSubscribers.add(readinessSocket);

    const proc = fakeProc();
    spawn.mockReturnValueOnce(proc);
    const pendingRestore = restoreSnapshot('/dest', 'snap-1', { dryRun: false });

    let queuedWrites = [];
    try {
      await new Promise(resolve => setImmediate(resolve));
      expect(spawn).not.toHaveBeenCalled();
      releaseJobLock.resolve();
      await inFlightJobWrite;
      await flush();

      // Queue live mutations on every one of the six stores while restore holds all fences.
      queuedWrites = [
        messageDrafts.updateDraft('draft-restored', { body: 'Edited after restore' }),
        messageAccounts.updateSyncStatus('acct-restored', 'success'),
        autonomousJobs.recordJobExecution('job-restored'),
        videoHistory.mutateVideoHistory(rows => [...rows, { id: 'vid-queued', prompt: 'queued' }], { stampOrigin: false }),
        autobiography.saveStory({ promptId: 'family-0', content: 'Queued story after restore' }),
        autobiography.updateConfig({ intervalHours: 48 }),
        sharingBuckets.updateBucket('bkt-restored', { name: 'Edited Restored Bucket' }),
        sharingBuckets.createBucket({ name: 'Added Bucket', path: addedBucketTarget }),
      ];
      await new Promise(resolve => setImmediate(resolve));

      // Simulate a partial transfer (exit 1) that overwrote all six stores on disk,
      // keeping video-history.json's exact mtime and size to exercise explicit invalidation.
      await Promise.all([
        fs.writeFile(draftsPath, JSON.stringify([
          { id: 'draft-restored', accountId: 'acct-restored', status: 'draft', body: 'From backup', createdAt: nowIso },
        ])),
        fs.writeFile(accountsPath, JSON.stringify({
          'acct-restored': { id: 'acct-restored', name: 'Restored', type: 'gmail', email: 'restored@example.com', createdAt: nowIso },
        })),
        fs.writeFile(jobsPath, JSON.stringify({
          version: 1,
          jobs: [{ id: 'job-restored', name: 'Restored Job', type: 'agent', interval: 'weekly', intervalMs: 604_800_000, enabled: true, runCount: 4, createdAt: nowIso }],
        })),
        fs.writeFile(videoPath, JSON.stringify([{ id: 'vid-restor', prompt: 'backup' }])),
        fs.writeFile(storiesPath, JSON.stringify({
          version: 1,
          stories: [{ id: 'story-restored', promptId: 'travel-0', themeId: 'travel', themeLabel: 'Travel & Places', content: 'Restored', wordCount: 1, createdAt: nowIso }],
          usedPrompts: ['travel-0'],
          deletedStories: [],
        })),
        fs.writeFile(configPath, JSON.stringify({ intervalHours: 12, enabled: true, lastPromptAt: null, lastPromptId: 'travel-0' })),
        fs.writeFile(bucketsPath, JSON.stringify({
          buckets: [{ id: 'bkt-restored', name: 'Restored Bucket', path: bucketTarget, mode: 'inbox', createdAt: nowIso, updatedAt: nowIso }],
        })),
      ]);
      await fs.utimes(videoPath, fixedTime, fixedTime);

      proc.emit('close', 1);
      await expect(pendingRestore).rejects.toThrow(/Some files may already have been overwritten/);

      const [updatedDraft, updatedAccount, updatedJob, , savedStory, updatedConfig, updatedBucket, createdBucket] = await Promise.all(queuedWrites);
      expect(updatedDraft).toMatchObject({ id: 'draft-restored', body: 'Edited after restore' });
      expect(updatedAccount).toMatchObject({ id: 'acct-restored', lastSyncStatus: 'success' });
      expect(updatedJob).toMatchObject({ id: 'job-restored', runCount: 5 });
      expect(savedStory).toMatchObject({ promptId: 'family-0', content: 'Queued story after restore' });
      expect(updatedConfig).toMatchObject({ enabled: true, intervalHours: 48, lastPromptId: 'travel-0' });
      expect(updatedBucket).toMatchObject({ id: 'bkt-restored', name: 'Edited Restored Bucket' });
      expect(createdBucket).toMatchObject({ name: 'Added Bucket', path: addedBucketTarget });

      // Disk contents for all six stores retain restored rows plus the queued updates.
      const draftsOnDisk = JSON.parse(await fs.readFile(draftsPath, 'utf8'));
      expect(draftsOnDisk.map(d => d.id)).toEqual(['draft-restored']);

      const accountsOnDisk = JSON.parse(await fs.readFile(accountsPath, 'utf8'));
      expect(Object.keys(accountsOnDisk)).toEqual(['acct-restored']);
      expect(accountsOnDisk['acct-restored'].lastSyncStatus).toBe('success');

      const jobsOnDisk = JSON.parse(await fs.readFile(jobsPath, 'utf8'));
      const restoredJob = jobsOnDisk.jobs.find(j => j.id === 'job-restored');
      expect(restoredJob).toMatchObject({ name: 'Restored Job', runCount: 5 });
      expect(jobsOnDisk.jobs.some(j => j.id === 'job-before')).toBe(false);

      expect(await videoHistory.getHistoryItem('vid-before')).toBeNull();
      expect(await videoHistory.getHistoryItem('vid-restor')).toMatchObject({ id: 'vid-restor', prompt: 'backup' });
      expect((await videoHistory.readHistorySnapshot()).map(v => v.id)).toEqual(['vid-restor', 'vid-queued']);
      expect((await videoHistory.loadCompactHistory()).map(v => v.id)).toEqual(['vid-restor', 'vid-queued']);

      const storiesOnDisk = JSON.parse(await fs.readFile(storiesPath, 'utf8'));
      expect(storiesOnDisk.stories.map(s => s.id)).toEqual(['story-restored', savedStory.id]);
      expect(storiesOnDisk.usedPrompts).toEqual(['travel-0', 'family-0']);

      const configOnDisk = JSON.parse(await fs.readFile(configPath, 'utf8'));
      expect(configOnDisk).toMatchObject({ enabled: true, intervalHours: 48, lastPromptId: 'travel-0' });

      const bucketsOnDisk = JSON.parse(await fs.readFile(bucketsPath, 'utf8'));
      expect(bucketsOnDisk.buckets.map(b => b.name)).toEqual(['Edited Restored Bucket', 'Added Bucket']);

      await vi.waitFor(() => expect(readinessSocket.emit).toHaveBeenCalledWith('capabilities:changed', {}));
    } finally {
      releaseJobLock.resolve();
      cancelPendingReadiness();
      readinessSubscribers.delete(readinessSocket);
      await Promise.allSettled([pendingRestore, inFlightJobWrite, ...queuedWrites]);
    }
  });

  it('fences goalScorecard writes during a live restore of insights', async () => {
    const insightsDir = join(PATHS.data, 'insights');
    const settingsPath = join(insightsDir, 'goal-scorecard-settings.json');
    const rulesPath = join(insightsDir, 'goal-scorecard-rules.json');
    await fs.mkdir(insightsDir, { recursive: true });
    await fs.writeFile(settingsPath, JSON.stringify({ enabled: false, provider: 'before', weekStartsOn: 1 }));
    await fs.writeFile(rulesPath, JSON.stringify({ g1: { keywords: ['before'] } }));

    const proc = fakeProc();
    spawn.mockReturnValueOnce(proc);
    const pendingRestore = restoreSnapshot('/dest', 'snap-insights', { dryRun: false, subdirFilter: 'insights' });
    await flush();

    // Concurrent writes must wait behind the goalScorecard live-restore fence.
    const patchingSettings = goalScorecard.updateSettings({ feedBrainDigest: true });
    const savingRules = goalScorecard.saveRuleOverrides({ g1: { keywords: ['after-restore'] } });
    await new Promise(resolve => setImmediate(resolve));

    expect(JSON.parse(await fs.readFile(settingsPath, 'utf8')).provider).toBe('before');
    expect(JSON.parse(await fs.readFile(rulesPath, 'utf8'))).toEqual({ g1: { keywords: ['before'] } });

    await fs.writeFile(settingsPath, JSON.stringify({ enabled: true, provider: 'restored', weekStartsOn: 7 }));
    await fs.writeFile(rulesPath, JSON.stringify({ g1: { keywords: ['restored'] } }));
    proc.emit('close', 0);

    const [, updatedSettings] = await Promise.all([pendingRestore, patchingSettings, savingRules]);
    expect(updatedSettings).toMatchObject({ enabled: true, provider: 'restored', weekStartsOn: 7, feedBrainDigest: true });
    expect(JSON.parse(await fs.readFile(settingsPath, 'utf8'))).toMatchObject({
      enabled: true,
      provider: 'restored',
      weekStartsOn: 7,
      feedBrainDigest: true,
    });
    expect(JSON.parse(await fs.readFile(rulesPath, 'utf8'))).toEqual({ g1: { keywords: ['after-restore'] } });
  });
});
