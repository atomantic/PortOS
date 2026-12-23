/**
 * The aesthetic memory (#25739): what the user likes and avoids, learned from their reactions and edited by them.
 *
 * `taste-questionnaire.js` owns `taste-profile.json`, so every change goes
 * through its `changeTasteMemory`, which also rewrites the likes and dislikes in
 * AESTHETICS.md. A learning run makes one tool-free model call and only on a
 * click or on the schedule the user turned on. The record of the last run, with
 * the exact prompt, stays on this machine.
 */
import { join } from 'path';
import { v4 as uuidv4 } from '../../lib/uuid.js';
import { atomicWrite, PATHS, readJSONFile } from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { parseLLMJSON } from '../../lib/llmText.js';
import { isToolFreeOneShotProvider } from '../../lib/provider/providerVendors.js';
import {
  applyMemoryOperations, liveEntries, MAX_MEMORY_ENTRIES, memoryReplySchema, withEntries,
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

/** The live entries, the learning settings and the last run on this machine. */
export async function getTasteMemory() {
  const { getSettings } = await import('../settings.js');
  const [memory, settings, lastRun] = await Promise.all([readTasteMemory(), getSettings(), readJSONFile(LAST_RUN_FILE, null)]);
  return {
    entries: liveEntries(memory), learnedAt: memory.learnedAt, evidenceThrough: memory.evidenceThrough,
    learning, settings: resolveTasteMemorySettings(settings), lastRun,
  };
}

// ---------------------------------------------------------------------------
// The user's own changes. They make an entry the user's, so no run changes it.
// ---------------------------------------------------------------------------

async function changeEntry(id, change) {
  let result;
  await changeTasteMemory((memory) => {
    const entry = liveEntries(memory).find((candidate) => candidate.id === id);
    if (!entry) throw new ServerError('That entry is no longer in the memory.', { status: 404, code: 'NOT_FOUND' });
    result = { ...change(entry), updatedAt: now() };
    return withEntries(memory, memory.entries.map((candidate) => (candidate.id === id ? result : candidate)));
  });
  changed();
  return result;
}

export async function addTasteEntry({ kind, domain, text }) {
  const entry = {
    id: uuidv4(), kind, domain, text, evidence: [], confidence: 3, source: 'owner', pinned: false, updatedAt: now(), deletedAt: null,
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

/** Edit an entry, pin it, or answer a question by giving it a kind and a text. */
export function updateTasteEntry(id, { pinned, ...stated }) {
  return changeEntry(id, ({ answers, ...entry }) => {
    if (entry.kind === 'question' && !(stated.kind && stated.text)) {
      throw new ServerError('Answer the question with something you like or avoid.', { status: 400, code: 'TASTE_QUESTION_UNANSWERED' });
    }
    return {
      ...entry, ...(pinned === undefined ? {} : { pinned }), ...stated,
      ...(Object.keys(stated).length ? { source: 'owner', confidence: 3 } : {}),
    };
  });
}

/** The entry stays as deleted, so it leaves the other machines too and no run adds it again. */
export const deleteTasteEntry = (id) => changeEntry(id, (entry) => ({ ...entry, source: 'owner', deletedAt: now() }));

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
  const { reactions } = await readTasteReactions({ since, limit: Infinity });
  record.newReactions = reactions.filter(({ at }) => !evidenceThrough || at > evidenceThrough).length;
  if (record.newReactions < MIN_NEW_REACTIONS) {
    record.status = 'too-few';
    return;
  }

  const { prompt, evidence, entryIds } = buildTasteMemoryPrompt({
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
    const applied = applyMemoryOperations(memory, operations, { evidence, entryIds, at, newId: uuidv4 });
    if (operations.length && applied.counts.dropped === operations.length) {
      throw new ServerError('The model gave no change with evidence behind it. Nothing was changed.', { status: 502, code: 'TASTE_MEMORY_REPLY' });
    }
    record.counts = applied.counts;
    const newest = reactions.reduce((latest, { at: seen }) => (seen > latest ? seen : latest), evidenceThrough || '');
    return { ...applied.memory, learnedAt: at, evidenceThrough: newest || null };
  });
  record.status = 'learned';
}

async function runLearning(choose, trigger) {
  const record = { at: now(), trigger, status: 'failed' };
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
    await atomicWrite(LAST_RUN_FILE, record, { mode: 0o600, dirMode: 0o700 });
    changed();
  }
  return record;
}

/** The model saved for learning, else the one the click named, else the default model. */
async function chooseModel(choice) {
  const { getSettings } = await import('../settings.js');
  const saved = resolveTasteMemorySettings(await getSettings());
  if (saved.providerId) return resolveLearningProvider(saved);
  return { ...await resolveLearningProvider(choice), effort: choice.effort };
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
