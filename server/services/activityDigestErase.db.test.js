/**
 * Postgres-backed proof that erasing Timeline events also removes them from the
 * Activity Digest in the Brain Daily Log (#26075): through the HTTP erase route,
 * and through an iMessage purge that deletes inside a transaction.
 *
 * `*.db.test.js` → runs ONLY via `npm run test:db` against `portos_test`.
 * Placeholder data with a per-run nonce; the Daily Log is in a temp data root.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import express from '../lib/http/index.js';
import { checkHealth, close, ensureSchema, query } from '../lib/db.js';
import { requireDbOrSkip } from '../lib/dbTestGate.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { request } from '../lib/testHelper.js';

vi.mock('../lib/fileUtils.js', async (original) => {
  const dataRoot = () => lazyTempDataRoot('activity-digest-erase-db-');
  return makePathsProxy(await original(), {
    dataRoot,
    overrides: { dataPath: (...parts) => join(dataRoot(), ...parts) },
  });
});
// West of UTC, so an evening event's local day differs from its UTC day.
vi.mock('./userTimezone.js', async (original) => ({ ...await original(), getUserTimezone: async () => 'America/Los_Angeles' }));
afterAll(cleanupTempDataRoots);

import { PATHS } from '../lib/fileUtils.js';
import timelineRoutes from '../routes/timeline.js';
import { runDigestForDate } from './activityDigest.js';
import * as journal from './brain/brainJournal.js';
import * as humanActivity from './humanActivity.js';
import { encodeChatKey, purgeConversation } from './imessageManage.js';

let dbReady = false;
let skipReason = '';
{
  const health = await checkHealth().catch((e) => ({ connected: false, error: e?.message }));
  if (!health.connected) {
    skipReason = `Postgres not reachable (${health.error || 'no connection'})`;
  } else {
    await ensureSchema().catch(() => {});
    dbReady = true;
  }
}
const runDb = requireDbOrSkip('services/activityDigestErase.db.test', dbReady, skipReason);

const nonce = `digest${Date.now()}`;
const ERASED = `erased-${nonce}`;
const KEPT = `kept-${nonce}`;
const CHAT = `chat;${nonce}`;
// A year no other suite writes to, so each day holds only these events.
const MIXED_DAY = '2018-03-04';
const EMPTIED_DAY = '2018-03-05';
const UNDRAFTED_DAY = '2018-03-06';
const UNTOUCHED_DAY = '2018-03-07';
const PURGE_DAY = '2018-03-08';

afterAll(async () => {
  if (!dbReady) return;
  await query(
    `DELETE FROM human_activity_events WHERE source = ANY($1::text[]) OR metadata->>'chatGuid' = $2`,
    [[ERASED, KEPT], CHAT],
  ).catch(() => {});
  await query('DELETE FROM human_activity_sync_floors WHERE source = $1', [ERASED]).catch(() => {});
  await close();
});

// 04:00Z on the next UTC day is the evening of `day` in Los Angeles.
const eveningOf = (day) => new Date(Date.parse(`${day}T04:00:00Z`) + 86_400_000).toISOString();
const meeting = (source, day, title) => ({
  source, kind: 'calendar.event', happenedAt: eveningOf(day), dedupeKey: `${nonce}:${source}:${day}`, title,
});

/** A saved AI run, which keeps its exact prompt until the erase. */
async function savedRun(source) {
  const dir = join(PATHS.runs, `${source}-run`);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'metadata.json'), JSON.stringify({ source }));
  return () => existsSync(dir);
}

const app = express();
app.use('/api/timeline', timelineRoutes);
app.use(errorMiddleware);

describe.skipIf(!runDb)('Activity Digest after an erase (#26075, #26116)', () => {
  it('DELETE /api/timeline/events takes the erased source out of each affected digest and leaves other days alone', async () => {
    await humanActivity.recordEvents([
      meeting(ERASED, MIXED_DAY, 'Private appointment'),
      meeting(KEPT, MIXED_DAY, 'Team standup'),
      meeting(ERASED, EMPTIED_DAY, 'Private appointment'),
      meeting(ERASED, UNDRAFTED_DAY, 'Private appointment'),
      meeting(KEPT, UNTOUCHED_DAY, 'Team standup'),
    ]);
    for (const day of [MIXED_DAY, EMPTIED_DAY, UNDRAFTED_DAY, UNTOUCHED_DAY]) await journal.setJournalContent(day, 'My own note');
    for (const day of [MIXED_DAY, EMPTIED_DAY, UNTOUCHED_DAY]) await runDigestForDate(day);
    // Saving the day in the editor stores its whole text, digest included, as a segment.
    const drafted = await journal.getJournal(MIXED_DAY);
    expect(drafted.content).toContain('Private appointment');
    await journal.setJournalContent(MIXED_DAY, drafted.content);
    const undrafted = await journal.getJournal(UNDRAFTED_DAY);
    const untouched = await journal.getJournal(UNTOUCHED_DAY);

    const digestRunExists = await savedRun('activity-digest');
    expect((await request(app).delete(`/api/timeline/events?source=none-${nonce}`)).body).toEqual({ deleted: 0 });
    expect(digestRunExists()).toBe(true);

    const response = await request(app).delete(`/api/timeline/events?source=${ERASED}`);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ deleted: 3 });
    expect(digestRunExists()).toBe(false);

    const mixed = await journal.getJournal(MIXED_DAY);
    expect(mixed.content).toMatch(/^My own note\n\n/);
    expect(mixed.content).toContain('- Team standup');
    expect(JSON.stringify(mixed)).not.toContain('Private appointment');
    expect((await journal.getJournal(EMPTIED_DAY)).content).toBe('My own note');
    expect(await journal.getJournal(UNDRAFTED_DAY)).toEqual(undrafted);
    expect(await journal.getJournal(UNTOUCHED_DAY)).toEqual(untouched);
  });

  it('an iMessage purge refreshes the digest from the committed Timeline', async () => {
    await humanActivity.recordEvents([
      {
        source: 'imessage', kind: 'message.received', happenedAt: eveningOf(PURGE_DAY), dedupeKey: `${nonce}:im`,
        title: 'Example chat', participants: [{ name: 'Example Contact' }], metadata: { chatGuid: CHAT },
      },
      meeting(KEPT, PURGE_DAY, 'Team standup'),
    ]);
    await runDigestForDate(PURGE_DAY);
    expect((await journal.getJournal(PURGE_DAY)).content).toContain('Example Contact');

    const digestRunExists = await savedRun('activity-digest');
    expect(await purgeConversation(encodeChatKey(CHAT))).toEqual({ deleted: 1, chatGuid: CHAT, chatKey: encodeChatKey(CHAT) });

    expect(digestRunExists()).toBe(false);
    const { content } = await journal.getJournal(PURGE_DAY);
    expect(content).not.toContain('Example Contact');
    expect(content).toContain('- Team standup');
  });
});
