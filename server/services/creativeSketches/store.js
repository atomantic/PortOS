/** Store every small creative draft: Idea Workbench versions, commission sketches and Mind sketches.
 *
 * Storage: `db-primary` — machine-local records in normal database backups.
 * No record events or peer write path; an idea draft keeps private owner context, and a synced
 * sketch would arrive without its render job. The media and the reactions federate on their own.
 *
 * A sketch is `queued` or `running` until its text or render lands, then `ready` or `failed`.
 * `request` holds what was asked for: an idea draft's snapshot, or a sketch's premise and prompt.
 */
import { randomUUID } from 'node:crypto';
import { query, withTransaction } from '../../lib/db.js';
import { toPgJson } from '../../lib/pgJson.js';
import { createKeyCachedQueue } from '../../lib/createKeyCachedQueue.js';
import { getInstanceId, UNKNOWN_INSTANCE_ID } from '../instanceIdentity.js';
import { ServerError } from '../../lib/errorHandler.js';

const activeDraft = () => new ServerError('This idea already has an active draft. Review or park it first.', { status: 409, code: 'IDEA_DRAFT_CONFLICT' });
const wrongState = () => new ServerError('This sketch changed and no longer allows that. Reload it.', { status: 409, code: 'SKETCH_STATE' });
const missing = () => new ServerError('Sketch not found.', { status: 404, code: 'NOT_FOUND' });
// A database copy restored onto another installation never inherits dispatch consent.
const owner = async () => {
  const id = await getInstanceId();
  if (!id || id === UNKNOWN_INSTANCE_ID) throw new ServerError('This instance has not initialized its identity.', { status: 503, code: 'IDEA_DRAFT_INSTANCE' });
  return id;
};
const EXPIRED_REASON = 'The draft did not finish before its night window ended.';
const lock = client => client.query('SELECT pg_advisory_xact_lock($1)', [1196406704]);

// Tell open pages and the Review Hub, which lists drafts waiting for the user.
async function announce(ids) {
  const [{ emitToOperators }, { invalidateQueueSnapshots }, { reviewEvents }] = await Promise.all([
    import('../socketIo.js'), import('../reviewQueueSnapshots.js'), import('../reviewEvents.js'),
  ]);
  invalidateQueueSnapshots();
  reviewEvents.emit('queue:changed');
  emitToOperators('creative-sketch:changed', { ids });
}

async function insertRow(client, instanceId, sketch) {
  const { rows: [row] } = await client.query(`INSERT INTO creative_sketches
    (id, instance_id, kind, source, source_id, run_id, idea_id, version, title, status, request, parent_id, feedback, output, sent_prompt, seed, media_key)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13, $14, $15, $16::jsonb, $17) RETURNING *`,
  [randomUUID(), instanceId, sketch.kind, sketch.source, sketch.sourceId ?? null, sketch.runId ?? null, sketch.ideaId ?? null,
    sketch.version ?? 1, sketch.title, sketch.status, toPgJson(sketch.request ?? {}), sketch.parentId ?? null, sketch.feedback ?? null,
    sketch.output ?? null, sketch.sentPrompt ?? null, sketch.seed ? toPgJson(sketch.seed) : null, sketch.mediaKey ?? null]);
  return row;
}

/** Save one set together. A sketch that waits for a render starts `queued`; settleSketch finishes it. */
export async function insertSketches(sketches) {
  const instanceId = await owner();
  const rows = await withTransaction(async client => {
    const saved = [];
    for (const sketch of sketches) saved.push(await insertRow(client, instanceId, sketch));
    return saved;
  });
  await announce(rows.map(row => row.id));
  return rows;
}

/** Add finished media another part of PortOS made. A media item that is already here, in any state, is not added again. */
export async function insertFinishedSketches(sketches) {
  const instanceId = await owner();
  const rows = await withTransaction(async client => {
    await lock(client);
    const { rows: known } = await client.query('SELECT media_key FROM creative_sketches WHERE instance_id = $1 AND media_key = ANY($2)',
      [instanceId, sketches.map(sketch => sketch.mediaKey)]);
    const keys = new Set(known.map(row => row.media_key));
    const saved = [];
    for (const sketch of sketches) if (!keys.has(sketch.mediaKey)) saved.push(await insertRow(client, instanceId, { ...sketch, status: 'ready' }));
    return saved;
  });
  if (rows.length) await announce(rows.map(row => row.id));
  return rows;
}

/** Point the ideas of one track at the track it was merged into, so they still play. */
export async function repointSketchTrack(fromTrackId, intoTrackId) {
  const { rows } = await query('UPDATE creative_sketches SET media_key = $2 WHERE media_key = $1 RETURNING id',
    [`track:${fromTrackId}`, `track:${intoTrackId}`]);
  if (rows.length) await announce(rows.map(row => row.id));
}

/** Work a restart ended: a tune, which this process writes, and a render that never got its queue job. A queued job survives. */
export async function failInterruptedSketches() {
  const { rows } = await query(`UPDATE creative_sketches SET status = 'failed', failure_reason = 'PortOS restarted before this sketch was finished.', updated_at = NOW()
    WHERE ((kind = 'synth' AND status = 'running') OR (kind IN ('image', 'clip') AND status = 'queued' AND job_id IS NULL)) AND instance_id = $1 RETURNING id`, [await owner()]);
  if (rows.length) await announce(rows.map(row => row.id));
}

export async function setSketchJob(id, jobId) {
  await query("UPDATE creative_sketches SET job_id = $2 WHERE id = $1 AND instance_id = $3 AND status <> 'deleted'", [id, jobId, await owner()]);
  await announce([id]);
}

/** The exact input of each call that wrote a tune's code in its latest try, so the owner can open and copy it. */
export async function setSketchCodePrompts(id, codePrompts) {
  await query("UPDATE creative_sketches SET request = jsonb_set(request, '{codePrompts}', $2::jsonb) WHERE id = $1 AND instance_id = $3 AND status <> 'deleted'",
    [id, toPgJson(codePrompts), await owner()]);
}

/**
 * Finish a queued or running sketch. Null when it was parked, or already settled. A failed one still takes a
 * picture or clip that arrives after all, such as from a retry in the Render Queue.
 */
export async function settleSketch(id, { status, output = null, mediaKey = null, failureReason = null }) {
  const { rows: [row] } = await query(`UPDATE creative_sketches SET status = $2, output = COALESCE($3, output),
      media_key = COALESCE($4, media_key), failure_reason = $5, updated_at = NOW()
    WHERE id = $1 AND (status IN ('queued', 'running') OR (status = 'failed' AND $4::text IS NOT NULL)) AND instance_id = $6 RETURNING *`,
  [id, status, output, mediaKey, failureReason, await owner()]);
  if (row) await announce([id]);
  return row ?? null;
}

// A tune carries the audio file of its track, so a page can play it in place, and a commission's
// sketch the name of its commission, null once that is deleted.
const FROM_OTHER_RECORDS = `(SELECT data->>'audioFilename' FROM tracks WHERE id = substring(media_key FROM '^track:(.*)$') AND deleted = FALSE) AS audio_filename,
      (SELECT name FROM creative_commissions WHERE id = creative_sketches.source_id AND deleted = FALSE) AS source_name`;

/**
 * One page, latest work first: `updated_at` moves when a sketch's own text or render lands, never on
 * a reaction, so a card stays put while the user goes through a page. `before` is the last id seen.
 */
export async function listSketches({ source = null, sourceId = null, runId = null, kind = null, statuses = null, unrated = false, limit = 30, before = null } = {}) {
  const { rows } = await query(`SELECT id, kind, source, source_id, run_id, idea_id, version, title, status,
      request->>'premise' AS premise, LEFT(output, 2000) AS excerpt, seed, media_key, job_id, failure_reason,
      rating, note, rated_at, created_at, updated_at,
      ${FROM_OTHER_RECORDS}
    FROM creative_sketches
    WHERE instance_id = $1 AND ($2::text IS NULL OR source = $2) AND ($3::text IS NULL OR kind = $3)
      AND (CASE WHEN $4::text[] IS NULL THEN status <> 'deleted' ELSE status = ANY($4) END) AND (NOT $5::boolean OR (status = 'ready' AND rating IS NULL AND note IS NULL))
      AND ($6::uuid IS NULL OR (updated_at, id) < (SELECT updated_at, id FROM creative_sketches WHERE id = $6))
      AND ($8::text IS NULL OR run_id = $8) AND ($9::text IS NULL OR source_id = $9)
    ORDER BY updated_at DESC, id DESC LIMIT $7`, [await owner(), source, kind, statuses, unrated, before, limit, runId, sourceId]);
  return rows.map(row => row.status === 'deleted' ? { id: row.id, status: row.status, run_id: row.run_id, source_id: row.source_id, updated_at: row.updated_at } : row);
}

/**
 * What waits for a first look: the ready sketches of the last week without a rating or a note, neither kept nor parked.
 * Older ones stay in the feed and out of the count, so time away never makes it grow.
 */
export async function readNewSketches() {
  const { rows: [row] } = await query(`SELECT COUNT(*)::int AS count, MAX(updated_at) AS newest_at FROM creative_sketches
    WHERE instance_id = $1 AND status = 'ready' AND rating IS NULL AND note IS NULL AND updated_at > NOW() - INTERVAL '7 days'`, [await owner()]);
  return row;
}

// What each idea came to. A deleted one keeps the state it had, and a failed one that was parked is still failed.
const SKETCH_STATE = `SELECT id, CASE WHEN status = 'deleted' THEN request->>'deletedFromStatus'
      WHEN status = 'parked' AND failure_reason IS NOT NULL AND media_key IS NULL AND output IS NULL THEN 'failed'
      ELSE status END AS status, failure_reason AS "failureReason"`;

export async function getSketchStates(ids) {
  const { rows } = await query(`${SKETCH_STATE} FROM creative_sketches WHERE instance_id = $1 AND id = ANY($2)`, [await owner(), ids]);
  return rows;
}

/** The same for every idea of one commission run, with its commission's name, null once that is deleted. */
export async function listRunSketchStates(runId) {
  const { rows } = await query(`${SKETCH_STATE},
      (SELECT name FROM creative_commissions WHERE id = creative_sketches.source_id AND deleted = FALSE) AS "commissionName"
    FROM creative_sketches WHERE instance_id = $1 AND source = 'commission' AND run_id = $2`, [await owner(), runId]);
  return rows;
}

/** When one source made each sketch since `since`, and what the user said about it and when. */
export async function listSketchVerdicts({ source, since }) {
  const { rows } = await query(`SELECT created_at, rating, rated_at FROM creative_sketches
    WHERE instance_id = $1 AND source = $2 AND created_at >= $3 AND COALESCE(CASE WHEN status = 'deleted' THEN request->>'deletedFromStatus' END, status) <> 'failed'`, [await owner(), source, since]);
  return rows;
}

/** How many sketches one maker started in the day `day`. A failed one counts, so a broken renderer is not tried all day. */
export async function countSketches({ source, sourceId, day: { startDate, endDate } }) {
  const { rows: [{ count }] } = await query(`SELECT COUNT(*)::int AS count FROM creative_sketches
    WHERE instance_id = $1 AND source = $2 AND source_id = $3 AND created_at BETWEEN $4 AND $5`, [await owner(), source, sourceId, startDate, endDate]);
  return count;
}

/**
 * The media every commission idea came to, and what the user said about it. Text ideas have none. A deleted idea
 * is left out unless `includeDeleted`: its media is still a commission's and must not count as the user's own.
 */
export async function listCommissionSketchOutputs({ since = null, includeDeleted = false } = {}) {
  const { rows } = await query(`SELECT run_id, created_at, media_key, rating, note FROM creative_sketches
    WHERE instance_id = $1 AND source = 'commission' AND media_key IS NOT NULL AND status <> 'failed'
      AND ($2::boolean OR status <> 'deleted') AND ($3::timestamptz IS NULL OR created_at >= $3)`, [await owner(), includeDeleted, since]);
  return rows;
}

/** Bounded internal evidence for the Digital Twin. Deleted commission output is not
 * readable via the sketch API, but explicit ratings/notes still teach the Twin.
 */
export async function listSketchTasteEvidence(limit = 500) {
  const { rows } = await query(`SELECT id, kind, source_id, run_id, title, status, request->>'premise' AS premise,
    LEFT(output, 2000) AS excerpt, media_key, rating, note, rated_at, updated_at FROM creative_sketches
    WHERE instance_id = $1 AND (rating IS NOT NULL OR note IS NOT NULL OR status IN ('kept', 'parked'))
    ORDER BY updated_at DESC, id DESC LIMIT $2`, [await owner(), limit]);
  return rows;
}

/** What the user last said about any sketch, a rating, a note or both, newest first. */
export async function listLatestRatings(limit) {
  const { rows } = await query(`SELECT title, request->>'premise' AS premise, rating, note, rated_at FROM creative_sketches
    WHERE instance_id = $1 AND (rating IS NOT NULL OR note IS NOT NULL) ORDER BY rated_at DESC NULLS LAST, id LIMIT $2`, [await owner(), limit]);
  return rows;
}

/**
 * What one commission made before and what the user said about it, newest first: the last 40, about ten days of a daily
 * set of four, and the last `reactions` the user rated or wrote a note on, however old. `run_size` is how many its run made.
 */
export async function listEarlierSketches(commissionId, reactions) {
  const { rows } = await query(`SELECT id, run_id, title, premise, rating, note, rated_at, run_size FROM (
      SELECT id, run_id, title, request->>'premise' AS premise, rating, note, rated_at, created_at,
        (count(*) OVER (PARTITION BY run_id))::int AS run_size,
        row_number() OVER (ORDER BY created_at DESC, id) AS recent,
        row_number() OVER (ORDER BY (rating IS NOT NULL OR note IS NOT NULL) DESC, rated_at DESC NULLS LAST, id) AS reacted
      FROM creative_sketches WHERE instance_id = $1 AND source = 'commission' AND source_id = $2) made
    WHERE recent <= 40 OR (reacted <= $3 AND (rating IS NOT NULL OR note IS NOT NULL))
    ORDER BY recent`, [await owner(), commissionId, reactions]);
  return rows;
}

/**
 * Where every sketch started and how the user took it, for the seed picker. A failed sketch never
 * showed its seed, so it is left out. A Workbench draft counts as a use of its idea.
 */
export async function listSeedHistory() {
  const { rows } = await query(`SELECT COALESCE(seed, jsonb_build_object('type', 'idea', 'refs', jsonb_build_array(jsonb_build_object('kind', 'brain.idea', 'id', idea_id)))) AS seed,
      rating, rated_at AS "ratedAt", created_at AS "createdAt" FROM creative_sketches
    WHERE instance_id = $1 AND COALESCE(CASE WHEN status = 'deleted' THEN request->>'deletedFromStatus' END, status) <> 'failed' AND (seed IS NOT NULL OR idea_id IS NOT NULL)`, [await owner()]);
  return rows;
}

export async function readSketch(id) {
  const { rows: [row] } = await query(`SELECT *, ${FROM_OTHER_RECORDS} FROM creative_sketches WHERE id = $1 AND instance_id = $2 AND status <> 'deleted'`, [id, await owner()]);
  if (!row) throw missing();
  return row;
}

/** An idea's highest version (0 without one), and whether one of its drafts is active. An earlier version can be the active one. */
async function versionsOf(client, instanceId, ideaId) {
  const { rows: [versions] } = await client.query(`SELECT COALESCE(MAX(version), 0) AS version,
      COALESCE(BOOL_OR(status IN ('queued', 'running', 'ready', 'failed')), FALSE) AS active
    FROM creative_sketches WHERE idea_id = $1 AND instance_id = $2`, [ideaId, instanceId]);
  return versions;
}

const DECISIONS = {
  keep: { from: ['ready'], status: 'kept' },
  park: { from: ['queued', 'ready', 'failed'], status: 'parked' },
  restore: { from: ['kept', 'parked', 'superseded'], status: 'ready' },
  revise: { from: ['ready', 'failed'], status: 'superseded' },
};

/**
 * Keep, park, restore or revise. `restore` takes a keep or a park back, for a sketch that has something to show; one that
 * failed goes back to `failed`, where it can be tried again. It also takes an earlier version up again and parks the newer one.
 * A revision is a new queued version for the nightly run, so only an idea draft has one.
 */
export async function decideSketch(id, { action, feedback }) {
  const instanceId = await owner();
  const changed = [id];
  const result = await withTransaction(async client => {
    await lock(client);
    const { rows: [sketch] } = await client.query('SELECT * FROM creative_sketches WHERE id = $1 AND instance_id = $2 FOR UPDATE', [id, instanceId]);
    if (!sketch) throw missing();
    const { from, status: next } = DECISIONS[action];
    const empty = !sketch.output && !sketch.media_key;
    const status = action === 'restore' && empty ? 'failed' : next;
    if (!from.includes(sketch.status) || (action === 'revise' && !sketch.idea_id)
      || (action === 'restore' && empty && !sketch.failure_reason)) throw wrongState();
    if (sketch.status === 'superseded') {
      // One that is being written now is not parked, so the update below is refused.
      const { rows } = await client.query(`UPDATE creative_sketches SET status = 'parked'
        WHERE idea_id = $1 AND instance_id = $2 AND status IN ('queued', 'ready', 'failed') RETURNING id`, [sketch.idea_id, instanceId]);
      changed.push(...rows.map(row => row.id));
    }
    const { rows: [updated] } = await client.query('UPDATE creative_sketches SET status = $2 WHERE id = $1 RETURNING *', [id, status]);
    if (action !== 'revise') return updated;
    const { version } = await versionsOf(client, instanceId, sketch.idea_id);
    return insertRow(client, instanceId, { kind: sketch.kind, source: sketch.source, ideaId: sketch.idea_id, version: version + 1,
      title: sketch.title, status: 'queued', request: sketch.request, parentId: sketch.id, feedback });
  }).catch(err => {
    // One idea has one active draft: a newer version took the place of the draft that was put away.
    if (err?.code === '23505') throw activeDraft();
    throw err;
  });
  await announce([...new Set([...changed, result.id])]);
  return result;
}

/**
 * Send a commission's failed image, clip or tune back for one more try: one conditional update, so a second press
 * finds nothing to do. A tune goes to `running`, which `failInterruptedSketches` looks for. What the last try ended
 * with moves to `request.attempts`.
 */
export async function requeueSketch(id) {
  const { rows: [row] } = await query(`UPDATE creative_sketches SET status = CASE WHEN kind = 'synth' THEN 'running' ELSE 'queued' END, job_id = NULL, failure_reason = NULL,
      request = jsonb_set(request, '{attempts}', COALESCE(request->'attempts', '[]'::jsonb)
        || jsonb_build_array(jsonb_build_object('failedAt', updated_at, 'failureReason', failure_reason, 'jobId', job_id)))
    WHERE id = $1 AND status = 'failed' AND source = 'commission' AND kind IN ('image', 'clip', 'synth') AND instance_id = $2 RETURNING *`, [id, await owner()]);
  if (!row) throw wrongState();
  await announce([id]);
  return row;
}

// A changed mind is a second request soon after the first. Each waits for the one before it, so every store ends with the last word.
const inOrder = createKeyCachedQueue();

/** Save the user's reaction, then copy it to each store that already learns from one. The saved reaction stands when a copy fails. */
export const rateSketch = (id, input) => inOrder(id, () => saveReaction(id, input));

/** Remove a finished commission sketch, not its shared media or catalog copy.
 * Keep just the reaction, title/premise, seed and run identity so the next commission
 * still learns from a disliked sketch and a replay cannot re-import its media.
 * A history list can request deleted rows to account for the original run IDs.
 */
export const deleteCommissionSketch = (id) => inOrder(id, async () => {
  const instanceId = await owner();
  const result = await withTransaction(async client => {
    const { rows: [sketch] } = await client.query('SELECT source, status FROM creative_sketches WHERE id = $1 AND instance_id = $2 FOR UPDATE', [id, instanceId]);
    if (!sketch) throw missing();
    if (sketch.source !== 'commission') throw new ServerError('Only commission sketches can be deleted here.', { status: 409, code: 'SKETCH_SOURCE' });
    if (sketch.status === 'deleted') return { id, deleted: true };
    if (!['ready', 'kept', 'parked', 'failed'].includes(sketch.status)) throw wrongState();
    await client.query(`UPDATE creative_sketches SET status = 'deleted', output = NULL, sent_prompt = NULL,
      request = jsonb_strip_nulls(jsonb_build_object('premise', request->>'premise', 'deletedFromStatus', status)),
      feedback = NULL, failure_reason = NULL, job_id = NULL, updated_at = NOW()
      WHERE id = $1 AND instance_id = $2`, [id, instanceId]);
    return { id, deleted: true };
  });
  await announce([id]);
  return result;
});

const NOTE_MAX = 1000; // As creativeSketchRatingSchema.

/**
 * A like or dislike given on the media item itself, here or on another machine of the user, is one of the sketch
 * that made it, and goes on to its commission or the Mind. The last word counts, so an older one changes nothing.
 */
export async function takeMediaRating({ key, rating, note, before, at }) {
  const { rows } = await query("SELECT id FROM creative_sketches WHERE media_key = $1 AND instance_id = $2 AND status <> 'deleted'", [key, await owner()]);
  for (const { id } of rows) {
    await inOrder(id, async () => {
      const current = await readSketch(id).catch(err => { if (err.code === 'NOT_FOUND') return null; throw err; });
      if (!current) return;
      const words = note ? note.slice(0, NOTE_MAX) : current.note;
      // One that was taken back may have been replaced here since.
      if (rating === null ? current.rating !== before : current.rating === rating && current.note === words) return;
      if (current.rated_at >= new Date(at)) return;
      await saveReaction(id, { rating, note: words }, { ratedOnMediaAt: at });
    });
  }
}

async function saveReaction(id, { tags, ...input }, { ratedOnMediaAt = null } = {}) {
  const instanceId = await owner();
  const { sketch, before } = await withTransaction(async client => {
    const { rows: [current] } = await client.query("SELECT rating, note FROM creative_sketches WHERE id = $1 AND instance_id = $2 AND status <> 'deleted' FOR UPDATE", [id, instanceId]);
    if (!current) throw missing();
    const { rating, note } = { ...current, ...input };
    const { rows: [saved] } = await client.query(`UPDATE creative_sketches SET rating = $2, note = $3,
        rated_at = CASE WHEN $2::text IS NULL AND $3::text IS NULL THEN NULL ELSE COALESCE($4::timestamptz, NOW()) END WHERE id = $1 RETURNING *`,
    [id, rating, note || null, ratedOnMediaAt]);
    return { sketch: saved, before: current };
  });
  await announce([id]);
  const copyTo = (place, copy) => copy().catch(err => console.error(`❌ Reaction to idea ${id} was saved but not copied to ${place}: ${err.message}`));
  if (!ratedOnMediaAt && /^(image|video):/.test(sketch.media_key ?? '')) {
    await copyTo('its media item', async () => (await import('../mediaAnnotations.js')).setAnnotation(sketch.media_key, input, { quiet: true }));
  }
  if (sketch.source === 'commission' && sketch.run_id) await copyTo('its commission run', () => rateCommissionRun(sketch, tags));
  if (sketch.source === 'mind' && (sketch.rating || sketch.note || before.rating || before.note)) await copyTo('the Mind', () => tellMind(sketch));
  return sketch;
}

async function rateCommissionRun({ id: sketchId, source_id: commissionId, run_id: runId, rating, note }, tags) {
  const { submitCommissionFeedback, clearCommissionFeedback, ERR_NOT_FOUND } = await import('../creativeCommissions/store.js');
  const write = rating
    ? submitCommissionFeedback(commissionId, { runId, sketchId, rating: rating === 'good' ? 'up' : 'down', note: note ?? '', tags })
    : clearCommissionFeedback(commissionId, sketchId);
  // A deleted commission has nothing left to steer.
  await write.catch(err => { if (err?.code !== ERR_NOT_FOUND) throw err; });
}

async function tellMind({ id, title, rating, note, rated_at: ratedAt }) {
  const { appendPersistentMindAnnotation } = await import('../persistent/persistentMindContext.js');
  // The Mind keeps every event, so what the user took back needs one too.
  const said = rating ? `rated your sketch "${title}": thumbs ${rating === 'good' ? 'up' : 'down'}.`
    : note ? `wrote a note on your sketch "${title}".` : `took back the rating of your sketch "${title}".`;
  const result = await appendPersistentMindAnnotation({
    id: `sketch-feedback-${id}-${(ratedAt ?? new Date()).getTime()}`,
    text: `Owner ${said}${note ? ` Feedback: ${note}` : ''}`,
    outputFeedback: { kind: 'research-draft', rating: { good: 'positive', bad: 'negative' }[rating] ?? null, target: id, link: `/creative-commission?sketch=${id}` },
  });
  if (result.error) throw new ServerError(result.error, { status: 409, code: 'MIND_OUTPUT_FEEDBACK_CONFLICT' });
}

// The Idea Workbench's nightly queue: explicit, one text draft a night, source `idea` only.

export async function queueIdeaDraft(idea, input) {
  const instanceId = await owner();
  const draft = await withTransaction(async client => {
    await lock(client);
    const { version, active } = await versionsOf(client, instanceId, idea.id);
    if (active) throw activeDraft();
    return insertRow(client, instanceId, { kind: input.kind, source: 'idea', ideaId: idea.id, version: version + 1, title: idea.title, status: 'queued',
      request: { ...input, idea: { title: idea.title, oneLiner: idea.oneLiner, notes: idea.notes || '' } } });
  });
  await announce([draft.id]);
  return draft;
}

export async function claimNightlyDraft(day) {
  const instanceId = await owner();
  const claimed = await withTransaction(async client => {
    await lock(client);
    const { rowCount } = await client.query("SELECT 1 FROM creative_sketches WHERE instance_id = $2 AND source = 'idea' AND (attempted_day = $1 OR status = 'running') LIMIT 1", [day, instanceId]);
    if (rowCount) return null;
    const { rows: [draft] } = await client.query(`UPDATE creative_sketches SET status = 'running', attempted_day = $1, updated_at = NOW()
      WHERE id = (SELECT id FROM creative_sketches WHERE status = 'queued' AND source = 'idea' AND instance_id = $2 ORDER BY created_at, id LIMIT 1)
      RETURNING *`, [day, instanceId]);
    return draft ?? null;
  });
  if (claimed) await announce([claimed.id]);
  return claimed;
}

export async function updateRunningPrompt(id, prompt) {
  const { rowCount } = await query('UPDATE creative_sketches SET sent_prompt = $2 WHERE id = $1 AND status = $3 AND instance_id = $4', [id, prompt, 'running', await owner()]);
  if (rowCount) await announce([id]);
  return rowCount === 1;
}

// Only the server process runs this scheduler. Claims from previous local
// calendar days are never replayed; they can be explicitly revised or parked.
export async function markExpiredDrafts(day) {
  const { rows } = await query(`UPDATE creative_sketches SET status = 'failed', failure_reason = $3, updated_at = NOW()
    WHERE status = 'running' AND attempted_day < $1 AND instance_id = $2 RETURNING id`, [day, await owner(), EXPIRED_REASON]);
  if (rows.length) await announce(rows.map(row => row.id));
}
