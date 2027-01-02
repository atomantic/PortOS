/**
 * The user's own blind Playground votes: which local model answered their prompts best.
 *
 * Storage (docs/STORAGE.md): `file-primary` (`data/local-llm/preference-votes.json`),
 * machine-local and never federated, because quantization and runtime differ between
 * machines. A vote holds no prompt and no answer text. Votes are user-authored, so an
 * unreadable file is never treated as empty and overwritten.
 */

import { randomUUID } from 'node:crypto';
import { rename } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { ServerError } from '../lib/errorHandler.js';
import { PATHS, atomicWrite, ensureDir, safeJSONParse, tryReadFileStrict } from '../lib/fileUtils.js';
import { createFileWriteQueue } from '../lib/fileWriteQueue.js';
import { unreadableStoreError } from './localModelAssessmentStore.js';

const storeDir = () => join(PATHS.data, 'local-llm');
const storeFile = () => join(storeDir(), 'preference-votes.json');
const STORE_SCHEMA_VERSION = 1;
export const MAX_VOTES = 2000;
export const MIN_COMPARISONS_TO_RANK = 5;

const queueWrite = createFileWriteQueue();
const keyOf = ({ backend, modelId }) => `${backend}\n${modelId}`;

const isVote = (vote) => typeof vote?.id === 'string' && Array.isArray(vote.models)
  && vote.models.every((model) => typeof model?.backend === 'string' && typeof model.modelId === 'string');

async function loadStore() {
  const { ok, value: raw } = await tryReadFileStrict(storeFile());
  if (!ok) return { votes: [], unreadable: true };
  if (raw == null) return { votes: [] };
  const parsed = safeJSONParse(raw, null);
  if (!Array.isArray(parsed?.votes) || !parsed.votes.every(isVote)) return { votes: [], corrupt: true };
  return { votes: parsed.votes };
}

const corruptError = () => new ServerError(
  'Your saved votes file is damaged. The next vote starts a new file and keeps the damaged one.',
  { status: 503, code: 'UNREADABLE_STORE' },
);

/** Votes for a change that must not run on top of a file PortOS cannot understand. */
async function loadForEdit() {
  const { votes, unreadable, corrupt } = await loadStore();
  if (unreadable) throw unreadableStoreError('Your model votes');
  if (corrupt) throw corruptError();
  return votes;
}

async function write(votes) {
  await ensureDir(storeDir());
  await atomicWrite(storeFile(), { schemaVersion: STORE_SCHEMA_VERSION, votes });
  return summarize(votes);
}

/** Wins and comparisons per model. Models with enough comparisons rank first, each group by win rate. */
function summarize(votes) {
  const byKey = new Map();
  for (const vote of votes) {
    const winnerKey = vote.winner ? keyOf(vote.winner) : null;
    for (const { backend, modelId } of vote.models) {
      const key = keyOf({ backend, modelId });
      const row = byKey.get(key) ?? { backend, modelId, wins: 0, comparisons: 0 };
      row.comparisons += 1;
      if (key === winnerKey) row.wins += 1;
      byKey.set(key, row);
    }
  }
  const models = [...byKey.values()]
    .map((row) => ({ ...row, ranked: row.comparisons >= MIN_COMPARISONS_TO_RANK }))
    .sort((a, b) => b.ranked - a.ranked
      || b.wins / b.comparisons - a.wins / a.comparisons
      || b.comparisons - a.comparisons
      || a.modelId.localeCompare(b.modelId));
  const latest = votes.at(-1);
  const latestVote = latest
    ? {
        id: latest.id,
        outcome: latest.outcome,
        winner: latest.winner ? { backend: latest.winner.backend, modelId: latest.winner.modelId } : null,
        models: latest.models.map(({ backend, modelId }) => ({ backend, modelId })),
        at: latest.at ?? null,
      }
    : null;
  return {
    models,
    totalVotes: votes.length,
    latestId: latest?.id ?? null,
    minComparisonsToRank: MIN_COMPARISONS_TO_RANK,
    latestVote,
  };
}

export async function getPreferenceSummary() {
  return summarize(await loadForEdit());
}

export const recordPreferenceVote = ({ outcome, models, winner }) => queueWrite(async () => {
  const { votes, unreadable, corrupt } = await loadStore();
  if (unreadable) throw unreadableStoreError('Your model votes');
  if (corrupt) {
    // Park the damaged file so nothing is lost; if that fails, refuse to write over it.
    const parked = `${storeFile()}.corrupt-${Date.now()}`;
    await rename(storeFile(), parked);
    console.error(`❌ Model votes: damaged votes file parked as ${basename(parked)}`);
  }
  const runIds = new Set(models.map((model) => model.runId).filter(Boolean));
  if (votes.some((vote) => vote.models.some((model) => runIds.has(model.runId)))) {
    throw new ServerError('This comparison already has a vote', { status: 409, code: 'ALREADY_VOTED' });
  }
  const vote = {
    id: randomUUID(),
    at: new Date().toISOString(),
    outcome,
    models: models.map(({ backend, modelId, runId }) => ({ backend, modelId, ...(runId ? { runId } : {}) })),
    winner: outcome === 'winner' ? { backend: winner.backend, modelId: winner.modelId } : null,
  };
  return write([...votes, vote].slice(-MAX_VOTES));
});

/** Removes one vote by id, so a repeated undo request cannot take a second vote with it. */
export const deletePreferenceVote = (id) => queueWrite(async () => {
  const votes = await loadForEdit();
  const next = votes.filter((vote) => vote.id !== id);
  if (next.length === votes.length) throw new ServerError('That vote is already gone', { status: 404, code: 'NOT_FOUND' });
  return write(next);
});

export const clearPreferenceVotes = () => queueWrite(async () => {
  await loadForEdit();
  return write([]);
});
