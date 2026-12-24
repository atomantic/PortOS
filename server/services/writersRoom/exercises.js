// Writers Room exercises — timed writing sprints: create, finish, discard, promote into a work draft, and conflict-restore.

import { randomUUID } from 'node:crypto';
import { emitRecordUpdated, autoSubscribeRecordToAllPeers } from '../sharing/recordEvents.js';
import { nowIso, badRequest, notFound, queueWorkWrite, queueExerciseWrite, restoreBodylessRecord } from './_shared.js';
import { writersRoomStore } from './store.js';
import { WRITERS_ROOM_EXERCISE_KIND } from './syncLogic.js';
import { announceWorkChanged, draftTextPending, getWork, getWorkWithBody } from './workManifest.js';
import { onceDraftTextArrives, saveDraftBodyNow } from './drafts.js';

const store = () => writersRoomStore();

export async function listExercises({ workId } = {}) {
  const all = await store().listExercises();
  const filtered = workId ? all.filter((e) => e.workId === workId) : all;
  return filtered.sort((a, b) => (b.startedAt || '').localeCompare(a.startedAt || ''));
}

function settled(exercise) {
  return exercise.status === 'finished' || exercise.status === 'discarded';
}

export async function createExercise({ workId = null, prompt = '', durationSeconds = 600, startingWords = 0 }) {
  if (workId) await getWork(workId); // 404 if missing
  const exercise = {
    id: `wr-ex-${randomUUID()}`,
    workId,
    prompt: String(prompt || '').trim(),
    durationSeconds: Math.max(60, Math.min(durationSeconds, 60 * 60)),
    startingWords,
    endingWords: null,
    wordsAdded: null,
    appendedText: null,
    status: 'running',
    startedAt: nowIso(),
    finishedAt: null,
    updatedAt: nowIso(),
  };
  await queueExerciseWrite(() => store().writeExercise(exercise));
  // Auto-subscribe every writersRoomExercises-enabled peer so brand-new sprints
  // propagate; later finish/discard transitions ride emitRecordUpdated (#1645).
  autoSubscribeRecordToAllPeers(WRITERS_ROOM_EXERCISE_KIND, exercise.id).catch(() => {});
  return exercise;
}

export async function finishExercise(id, { endingWords, appendedText = null } = {}) {
  return queueExerciseWrite(async () => {
    const all = await store().listExercises();
    const existing = all.find((e) => e.id === id);
    if (!existing) throw notFound('Exercise');
    if (settled(existing)) throw badRequest('Exercise is already settled');
    // Default missing endingWords to startingWords so wordsAdded never goes
    // negative when the caller forgets to send it; clamp the delta as a final
    // backstop for the case where the user backspaces past their starting count.
    const startingWords = existing.startingWords || 0;
    const resolvedEnding = endingWords ?? startingWords;
    const wordsAdded = Math.max(0, resolvedEnding - startingWords);
    const now = nowIso();
    const finished = {
      ...existing,
      endingWords: resolvedEnding,
      wordsAdded,
      appendedText: appendedText ?? null,
      status: 'finished',
      finishedAt: now,
      updatedAt: now,
    };
    await store().writeExercise(finished);
    // The settle transition stamps a fresh updatedAt (the LWW key) — push it so
    // subscribed peers converge on the finished state. updatedAt must be bumped
    // explicitly (not left to the finishedAt-derived fallback): a sync-seeded
    // exercise already carries a stored updatedAt the sanitizer would otherwise
    // prefer over the new finishedAt, so the finish wouldn't advance the key (#1645).
    emitRecordUpdated(WRITERS_ROOM_EXERCISE_KIND, id);
    return finished;
  });
}

async function requirePromotableExercise(id) {
  const all = await store().listExercises();
  const existing = all.find((exercise) => exercise.id === id);
  if (!existing) throw notFound('Exercise');
  if (existing.promotedAt) throw badRequest('Exercise already promoted');
  if (existing.status !== 'finished') throw badRequest('Exercise must be finished before promotion');
  if (!existing.workId) throw badRequest('Exercise is not linked to a work');
  const text = typeof existing.appendedText === 'string' ? existing.appendedText.trim() : '';
  if (!text) throw badRequest('Exercise has no text to promote');
  return { exercise: existing, text };
}

export async function promoteExercise(id) {
  const { exercise: initial } = await requirePromotableExercise(id);
  // Re-read the exercise after earlier work writes finish, and retain the turn
  // until its promotion marker is saved. A duplicate request must see that
  // marker before it can append the same sprint to the draft again.
  return queueWorkWrite(initial.workId, () => queueExerciseWrite(async () => {
    const { exercise: existing, text } = await requirePromotableExercise(id);
    if (existing.workId !== initial.workId) throw badRequest('Exercise work changed; retry promotion');
    const { manifest, body, textPending } = await getWorkWithBody(existing.workId);
    if (textPending) {
      // The second announcement comes after the sprint's own record is saved, so an open sprint list can re-read it.
      onceDraftTextArrives(manifest.activeDraftVersionId, id, () => promoteExercise(id).then(() => announceWorkChanged(manifest.id, null, 'meta')));
      throw draftTextPending('The sprint is kept, and is added when the text is here.');
    }
    const nextBody = body.trimEnd() === '' ? text : `${body.trimEnd()}\n\n${text}\n`;
    const { manifest: updatedManifest } = await saveDraftBodyNow(existing.workId, nextBody);
    const promoted = {
      ...existing,
      promotedAt: nowIso(),
      promotedDraftVersionId: updatedManifest.activeDraftVersionId,
      updatedAt: nowIso(),
    };
    await store().writeExercise(promoted);
    emitRecordUpdated(WRITERS_ROOM_EXERCISE_KIND, id);
    return { exercise: promoted, work: { ...updatedManifest, activeDraftBody: nextBody } };
  }));
}

export async function discardExercise(id) {
  return queueExerciseWrite(async () => {
    const all = await store().listExercises();
    const existing = all.find((e) => e.id === id);
    if (!existing) throw notFound('Exercise');
    if (settled(existing)) throw badRequest('Exercise is already settled');
    const now = nowIso();
    const discarded = { ...existing, status: 'discarded', finishedAt: now, updatedAt: now };
    await store().writeExercise(discarded);
    emitRecordUpdated(WRITERS_ROOM_EXERCISE_KIND, id);
    return discarded;
  });
}

// Conflict-restore for an exercise sprint — see restoreBodylessRecord above.
export const EXERCISE_RESTORABLE = ['workId', 'prompt', 'durationSeconds', 'startingWords', 'endingWords', 'wordsAdded', 'appendedText', 'status', 'finishedAt', 'promotedAt', 'promotedDraftVersionId'];
export async function restoreExercise(id, patch) {
  return restoreBodylessRecord(id, patch, {
    queue: queueExerciseWrite,
    read: (rid, opts) => store().readExercise(rid, opts),
    write: (e) => store().writeExercise(e),
    kind: WRITERS_ROOM_EXERCISE_KIND, fields: EXERCISE_RESTORABLE, label: 'Exercise',
  });
}
