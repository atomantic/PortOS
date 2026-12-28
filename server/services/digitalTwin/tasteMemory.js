/**
 * The aesthetic memory (#25739): what the user likes and avoids, learned from their reactions and edited by them.
 *
 * `taste-questionnaire.js` owns `taste-profile.json`, so every change goes
 * through its `changeTasteMemory`, which also rewrites the likes and dislikes in
 * AESTHETICS.md. A learning run makes one tool-free model call and only on a
 * click or on the schedule the user turned on. The record of the last run that
 * sent something, with the exact prompt, stays on this machine.
 */
import { join } from 'node:path';
import { v4 as uuidv4 } from '../../lib/uuid.js';
import { atomicWrite, PATHS, readJSONFile } from '../../lib/fileUtils.js';
import { createMutex } from '../../lib/asyncMutex.js';
import { ServerError } from '../../lib/errorHandler.js';
import { parseLLMJSON } from '../../lib/llmText.js';
import { isToolFreeOneShotProvider } from '../../lib/provider/providerVendors.js';
import {
  applyMemoryOperations, askQuestion, liveEntries, MAX_MEMORY_ENTRIES, memoryReplySchema, memoryTextSchema, usedTasteEntryIds, withEntries,
} from '../../lib/digitalTwin/tasteMemory.js';
import { buildTasteMemoryPrompt, chooseReactions } from '../../lib/digitalTwin/tasteMemoryPrompt.js';
import { resolveTasteMemorySettings } from '../../lib/digitalTwin/tasteMemorySettings.js';
import { changeTasteMemory, readTasteMemory } from '../taste-questionnaire.js';
import { digitalTwinEvents } from './digital-twin-meta.js';
import { readTasteReactions } from './tasteReactions.js';

/** A run with fewer new reactions than this makes no model call. */
export const MIN_NEW_REACTIONS = 5;
/** Marks carry the date of their take, so a run also reads two weeks back: a mark set late is not missed. */
const LOOK_BACK_MS = 14 * 24 * 60 * 60 * 1000;
const LAST_RUN_FILE = join(PATHS.digitalTwin, 'taste-memory-run.json');

const now = () => new Date().toISOString();
const changed = () => digitalTwinEvents.emit('taste:profile-updated', {});
let learning = false;
/** The run in progress, `erased` once the user erased history it may have sent. */
let currentRun = null;
/** An erase and the end of a run both rewrite the last run's file. */
const withLastRunFile = createMutex();
/** The last run when it ended before it sent anything. It must not replace the record of what was sent. */
let unsentRun = null;

/** The live entries, the learning settings and the last run on this machine. */
export async function getTasteMemory() {
  const { getSettings } = await import('../settings.js');
  const [memory, settings, sentRun] = await Promise.all([readTasteMemory(), getSettings(), readJSONFile(LAST_RUN_FILE, null)]);
  const used = usedTasteEntryIds(memory);
  return {
    entries: liveEntries(memory),
    // Likes and dislikes that found no room in what the other pages read.
    unusedIds: liveEntries(memory).filter(({ id, kind }) => kind !== 'question' && !used.has(id)).map(({ id }) => id),
    learnedAt: memory.learnedAt, evidenceThrough: memory.evidenceThrough,
    learning, settings: resolveTasteMemorySettings(settings), lastRun: sentRun || unsentRun ? { ...sentRun, ...unsentRun } : null,
  };
}

// ---------------------------------------------------------------------------
// The user's own changes. They make an entry the user's, so no run changes it.
// ---------------------------------------------------------------------------

/** The entry stays as deleted, so it leaves the other machines too and no run adds it again. */
const removed = (entry, at) => ({ ...entry, source: 'owner', deletedAt: at, updatedAt: at, ownerAt: at });

/** Change the live entry `id`, or the one `redirect` names for it. A change answers the open questions about that entry. */
async function changeEntry(id, change, redirect = () => null) {
  let result;
  await changeTasteMemory((memory) => {
    const find = (wanted) => liveEntries(memory).find((candidate) => candidate.id === wanted);
    const named = find(id);
    if (!named) throw new ServerError('That entry is no longer in the memory.', { status: 404, code: 'NOT_FOUND' });
    const entry = find(redirect(named)) || named;
    const at = now();
    result = { ...change(entry, at), updatedAt: at, ownerAt: at };
    return withEntries(memory, memory.entries.map((candidate) => {
      if (candidate.id === entry.id) return result;
      return candidate.kind === 'question' && candidate.about === entry.id && !candidate.deletedAt ? removed(candidate, at) : candidate;
    }));
  });
  changed();
  return result;
}

export async function addTasteEntry({ kind, domain, text }) {
  const at = now();
  const entry = {
    id: uuidv4(), kind, domain, text, evidence: [], confidence: 3, source: 'owner', pinned: false, updatedAt: at, ownerAt: at, deletedAt: null,
  };
  await changeTasteMemory((memory) => {
    if (liveEntries(memory).filter((live) => live.kind !== 'question').length >= MAX_MEMORY_ENTRIES) {
      throw new ServerError(`The memory holds ${MAX_MEMORY_ENTRIES} entries. Delete one first.`, { status: 409, code: 'TASTE_MEMORY_FULL' });
    }
    return withEntries(memory, [...memory.entries, entry]);
  });
  changed();
  return entry;
}

/**
 * Edit an entry, pin it, or answer a question by giving it a kind and a text.
 * The answer to a question about an entry changes that entry, so the two never stand side by side.
 */
export function updateTasteEntry(id, { pinned, ...stated }) {
  const answered = (question) => {
    if (question.kind !== 'question') return null;
    if (!(stated.kind && stated.text)) {
      throw new ServerError('Answer the question with something you like or avoid.', { status: 400, code: 'TASTE_QUESTION_UNANSWERED' });
    }
    return question.about;
  };
  return changeEntry(id, ({ answers, about, why, ...entry }) => ({
    ...entry, ...(pinned === undefined ? {} : { pinned }), ...stated,
    ...(Object.keys(stated).length ? { source: 'owner', confidence: 3 } : {}),
  }), answered);
}

/** Put one question of the Persistent Mind to the user, next to those of a learning run. */
export async function askTasteQuestion({ domain, text, why }) {
  await changeTasteMemory((memory) => {
    const next = askQuestion(memory, { id: uuidv4(), domain, text: memoryTextSchema.parse(text), why, at: now() });
    if (!next) throw new ServerError('Three questions are open already, or the owner has seen this one.', { status: 409, code: 'TASTE_QUESTION' });
    return next;
  });
  changed();
}

export async function deleteTasteEntry(id) {
  const deleted = await changeEntry(id, removed);
  const { clearInsightsNarrativeAfterDelete } = await import('../insightsNarrativeCache.js');
  await clearInsightsNarrativeAfterDelete('taste memory');
  return deleted;
}

// ---------------------------------------------------------------------------
// Learning
// ---------------------------------------------------------------------------

async function resolveLearningProvider({ providerId, model }) {
  const { assertProvider, resolveProviderAndModel } = await import('../promptRunner.js');
  const { provider, selectedModel } = await resolveProviderAndModel({ providerId, model });
  assertProvider(provider, { message: 'Choose an AI provider for the aesthetic memory first.', status: 400, code: 'TASTE_MEMORY_PROVIDER' });
  // The prompt carries private history and text from the web, so nothing that can act may read it.
  if (!isToolFreeOneShotProvider(provider)) {
    throw new ServerError(`${provider.name || provider.id} cannot run without tools. Choose an API provider or a command-line provider that can.`,
      { status: 422, code: 'PROVIDER_MODE_NOT_PERMITTED' });
  }
  return { provider, model: selectedModel };
}

async function readConsumption() {
  const { buildConsumptionBrief, getTasteEvidence } = await import('../twinEnrichment.js');
  const taste = await getTasteEvidence();
  const { listen, watch } = taste?.windows?.month || {};
  return listen?.total || watch?.total ? { text: buildConsumptionBrief(taste), at: taste.derivedAt || null } : null;
}

async function learn(choose, record) {
  const { provider, model, effort } = await choose();
  const { evidenceThrough } = await readTasteMemory();
  const since = evidenceThrough && new Date(Date.parse(evidenceThrough) - LOOK_BACK_MS).toISOString();
  const { reactions, sources } = await readTasteReactions({ since, limit: Infinity });
  // A run moves on in time, so what it could not read now would never be learned from.
  if (sources.some(({ state, incomplete }) => state === 'unavailable' || incomplete)) {
    throw new ServerError('PortOS could not read all your choices. Try again later.', { status: 503, code: 'TASTE_EVIDENCE_UNAVAILABLE' });
  }
  record.newReactions = reactions.filter(({ at }) => !evidenceThrough || at > evidenceThrough).length;
  if (record.newReactions < MIN_NEW_REACTIONS) {
    record.status = 'too-few';
    return;
  }

  const { prompt, evidence, sentEntries } = buildTasteMemoryPrompt({
    memory: await readTasteMemory(), reactions: chooseReactions(reactions), consumption: await readConsumption(),
  });
  Object.assign(record, { sentPrompt: prompt, providerName: provider.name || provider.id, model });
  const { runPromptThroughProvider } = await import('../promptRunner.js');
  const result = await runPromptThroughProvider({
    provider, model, effort, prompt, source: 'taste-memory', toolFree: true, allowFallback: false,
  });
  const reply = memoryReplySchema.safeParse(parseLLMJSON(result.text || ''));
  if (!reply.success) throw new ServerError('The model did not return the changes in the asked form. Nothing was changed.', { status: 502, code: 'TASTE_MEMORY_REPLY' });

  const { operations } = reply.data;
  await changeTasteMemory((memory) => {
    // The user may have edited during the call, so the changes meet the memory as it is now.
    const at = now();
    const applied = applyMemoryOperations(memory, operations, { evidence, sentEntries, at, newId: uuidv4 });
    if (operations.length && applied.counts.dropped === operations.length) {
      throw new ServerError('The model gave no change with evidence behind it. Nothing was changed.', { status: 502, code: 'TASTE_MEMORY_REPLY' });
    }
    record.counts = applied.counts;
    const newest = reactions.reduce((latest, { at: seen }) => (seen > latest ? seen : latest), evidenceThrough || '');
    return { ...applied.memory, learnedAt: at, evidenceThrough: newest || null };
  });
  record.status = 'learned';
}

const purgeLearningRuns = async () => {
  const { purgeStoredRunsBySource } = await import('../privacy/runPurge.js');
  await purgeStoredRunsBySource('taste-memory', { runsPath: PATHS.runs });
};

/**
 * Forget what the learning runs sent, after the user erased the history their prompts quote (#26116). The saved runs
 * go, and the last run keeps its result without its prompt. A run in progress forgets its own when it ends.
 */
export async function forgetSentPrompts() {
  if (currentRun) currentRun.erased = true;
  try {
    await withLastRunFile(async () => {
      const lastRun = await readJSONFile(LAST_RUN_FILE, null, { strict: true });
      if (!lastRun?.sentPrompt) return;
      const { sentPrompt: _erased, ...kept } = lastRun;
      await atomicWrite(LAST_RUN_FILE, kept, { mode: 0o600, dirMode: 0o700 });
    });
    changed();
  } finally {
    await purgeLearningRuns();
  }
}

/** Keep the record of a run that sent something. */
const saveLastRun = (record, run) => withLastRunFile(async () => {
  const { sentPrompt, ...kept } = record;
  await atomicWrite(LAST_RUN_FILE, run.erased ? kept : { ...kept, sentPrompt }, { mode: 0o600, dirMode: 0o700 });
});

async function runLearning(choose, trigger) {
  const record = { at: now(), trigger, status: 'failed' };
  const run = { erased: false };
  currentRun = run;
  try {
    await learn(choose, record);
    console.log(record.status === 'learned'
      ? `🎨 Taste memory learned from ${record.newReactions} new reactions: ${Object.entries(record.counts).map(([name, count]) => `${count} ${name}`).join(', ')}`
      : `🎨 Taste memory: ${record.newReactions} new reactions, waiting for ${MIN_NEW_REACTIONS}`);
  } catch (err) {
    record.error = err.message;
    throw err;
  } finally {
    learning = false;
    unsentRun = record.sentPrompt ? null : record;
    if (record.sentPrompt) await saveLastRun(record, run);
    if (currentRun === run) currentRun = null;
    changed();
    // Its own run record may have been written after the erase removed the others.
    if (run.erased) await purgeLearningRuns();
  }
  return record;
}

/** The model the click named, else the one saved for learning, else the default model. */
async function chooseModel(choice) {
  const { getSettings } = await import('../settings.js');
  const wanted = choice.providerId ? choice : resolveTasteMemorySettings(await getSettings());
  return { ...await resolveLearningProvider(wanted), effort: wanted.effort };
}

/** Start a run for a click. It answers at once; `taste:profile-updated` tells the page when it ends. */
export async function startLearning(choice = {}) {
  if (learning) throw new ServerError('PortOS is already learning from your choices.', { status: 409, code: 'TASTE_MEMORY_RUNNING' });
  learning = true;
  let chosen;
  try {
    chosen = await chooseModel(choice);
  } catch (err) {
    learning = false;
    throw err;
  }
  changed();
  runLearning(() => chosen, 'click').catch((err) => console.log(`🎨 Taste memory run did not finish: ${err.message}`));
  return { learning: true };
}

/** Run on the user's schedule and wait for the end, so the scheduler records a failure. */
export async function learnOnSchedule() {
  if (learning) return { status: 'running' };
  learning = true;
  return runLearning(() => chooseModel({}), 'schedule');
}
