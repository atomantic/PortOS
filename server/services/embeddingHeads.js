/**
 * The on-disk store for embedding heads: the adopted head a decision is answered with, candidates awaiting adoption, and the engine's status read.
 *
 * Storage: machine-local `data/jev/embedding-heads/<decisionId>.json` (adopted) and
 * `<decisionId>.candidate.json` (trained, not adopted), written atomically and
 * serialized through one queue. Never federated and never in a status payload
 * beyond counts, metrics and the held-out table. Retained in backups, as the Jev
 * heads beside them are: a head is not regenerable once its corpus is gone, and it
 * is the one artifact here an operator decided about.
 *
 * TRAINING NEVER ADOPTS. A run writes a candidate; `adoptEmbeddingHead` refuses one
 * that loses to a baseline, decided a held-out item wrong toward a guarded option,
 * or was trained on another embeddings model than the one configured now. The
 * refusal is here, not in a page that hides a button.
 *
 * WITH NO HEAD NOTHING HAPPENS. A decision with no adopted head costs one cached
 * file probe: no settings read, no provider resolution, no embedding call.
 */

import { readdir, unlink } from 'fs/promises';
import { join } from 'path';
import { notifyJevChanged } from './jevEvents.js';
import {
  embeddingHeadAdoptionBlocker, embeddingHeadFileName, embeddingHeadStaleReason, parseEmbeddingHead,
} from '../lib/embeddingHead.js';
import { atomicWrite, ensureDir, safeJSONParse, tryReadFile } from '../lib/fileUtils.js';
import { createFileWriteQueue } from '../lib/fileWriteQueue.js';
import { getJevDecision, JEV_DECISION_IDS } from '../lib/jevDecisions.js';
import { embeddingHeadsDir } from '../lib/jevPaths.js';
import { resolveDecisionEmbeddings } from './decisionEmbeddings.js';

const failure = (code) => ({ ok: false, code });
const headPath = (decisionId, options) => join(embeddingHeadsDir(), embeddingHeadFileName(decisionId, options));

/** Each decision's adopted head, parsed, or null for none or an unreadable one. Invalidated by every write here. */
let adoptedCache = null;
const queueHeadWork = createFileWriteQueue();

/** Test seam. */
export const resetEmbeddingHeadCache = () => { adoptedCache = null; };

/** Backup restore holds head work while it replaces `jev/embedding-heads/`, then forgets every cached head. */
export const withLiveRestore = (restore) => queueHeadWork(() => restore(resetEmbeddingHeadCache));

async function readHeadFile(path) {
  const content = await tryReadFile(path);
  if (content === null) return failure('embedding-head-not-found');
  const parsed = safeJSONParse(content, null, { allowArray: false, logError: false });
  if (parsed === null) return failure('embedding-head-unreadable');
  return parseEmbeddingHead(parsed);
}

async function adoptedHead(decisionId) {
  if (adoptedCache?.has(decisionId)) return adoptedCache.get(decisionId);
  return queueHeadWork(async () => {
    if (adoptedCache?.has(decisionId)) return adoptedCache.get(decisionId);
    const result = await readHeadFile(headPath(decisionId));
    adoptedCache ??= new Map();
    adoptedCache.set(decisionId, result.ok ? result.head : null);
    return adoptedCache.get(decisionId);
  });
}

/**
 * The adopted head `decisionId` is answered with, or null: none adopted, unreadable, or stale against the embeddings
 * provider and model configured now (`embeddingHeadStaleReason`). The provider is resolved only when a head exists.
 */
export async function getAdoptedEmbeddingHead(decisionId) {
  if (!JEV_DECISION_IDS.includes(decisionId)) return null;
  const head = await adoptedHead(decisionId);
  if (!head) return null;
  const embeddings = await resolveDecisionEmbeddings();
  return embeddings.ok && !embeddingHeadStaleReason(head, embeddings) ? head : null;
}

/**
 * The engine's status read: whether the provider may be used (`embeddings`), and how many adopted heads are current
 * and how many stale. Reads settings and the heads directory; never embeds.
 */
export async function getEmbeddingHeadStatus() {
  const embeddings = await resolveDecisionEmbeddings();
  if (!embeddings.ok) return { embeddings: { ok: false, code: embeddings.code }, adopted: 0, stale: 0 };
  const names = new Set(await readdir(embeddingHeadsDir()).catch(() => []));
  let adopted = 0;
  let stale = 0;
  for (const decisionId of JEV_DECISION_IDS) {
    if (!names.has(embeddingHeadFileName(decisionId))) continue;
    const head = await adoptedHead(decisionId);
    if (!head) continue;
    if (embeddingHeadStaleReason(head, embeddings)) stale += 1;
    else adopted += 1;
  }
  return { embeddings: { ok: true, provider: embeddings.provider, model: embeddings.model }, adopted, stale };
}

/**
 * Every artifact on disk, for the page: metrics, the held-out table, the model it was trained on, whether it is stale
 * and what blocks adoption. Never a corpus row, a premise, a weight or a path.
 */
export async function describeEmbeddingHeads() {
  const [names, embeddings] = await Promise.all([readdir(embeddingHeadsDir()).catch(() => []), resolveDecisionEmbeddings()]);
  const rows = [];
  for (const decisionId of JEV_DECISION_IDS) {
    for (const candidate of [false, true]) {
      const name = embeddingHeadFileName(decisionId, { candidate });
      if (!names.includes(name)) continue;
      const result = await readHeadFile(join(embeddingHeadsDir(), name));
      if (!result.ok) {
        rows.push({ decisionId, label: getJevDecision(decisionId).label, adopted: !candidate, ok: false, code: result.code });
        continue;
      }
      const { head } = result;
      rows.push({
        decisionId,
        label: getJevDecision(decisionId).label,
        adopted: !candidate,
        ok: true,
        metrics: head.metrics,
        zeroShotEngine: head.zeroShotEngine,
        heldOut: head.heldOut,
        corpus: head.corpus,
        embedding: head.embedding,
        trainedAt: head.trainedAt,
        stale: embeddings.ok ? embeddingHeadStaleReason(head, embeddings) : embeddings.code,
        blocker: embeddingHeadAdoptionBlocker(head),
      });
    }
  }
  return { heads: rows };
}

/** Persist a freshly trained head as a CANDIDATE. Never adopts. */
export const saveCandidateEmbeddingHead = (decisionId, raw) => queueHeadWork(async () => {
  const parsed = parseEmbeddingHead(raw);
  if (!parsed.ok) return parsed;
  if (parsed.head.decisionId !== decisionId) return failure('embedding-head-invalid');
  await ensureDir(embeddingHeadsDir());
  await atomicWrite(headPath(decisionId, { candidate: true }), parsed.head);
  notifyJevChanged('heads');
  return { ok: true, head: parsed.head };
});

/**
 * Promote the candidate for `decisionId`. THE GATE LIVES HERE: a candidate trained on another embeddings model, one that
 * loses to a baseline, or one that decided a held-out item wrong toward a guarded option is refused, with the reason.
 */
export const adoptEmbeddingHead = (decisionId) => queueHeadWork(async () => {
  if (!JEV_DECISION_IDS.includes(decisionId)) return failure('embedding-head-invalid');
  const result = await readHeadFile(headPath(decisionId, { candidate: true }));
  if (!result.ok) return result;
  const { head } = result;
  const embeddings = await resolveDecisionEmbeddings();
  if (!embeddings.ok) return failure(embeddings.code);
  const stale = embeddingHeadStaleReason(head, embeddings);
  if (stale) return failure(stale);
  const blocker = embeddingHeadAdoptionBlocker(head);
  if (blocker) return failure(blocker);
  await ensureDir(embeddingHeadsDir());
  await atomicWrite(headPath(decisionId), head);
  // Consumed, not kept: a copy beside the adopted head would show one artifact in two states.
  await unlink(headPath(decisionId, { candidate: true })).catch(() => null);
  resetEmbeddingHeadCache();
  notifyJevChanged('heads');
  return { ok: true, head };
});

/** Discard an artifact. Discarding the ADOPTED head returns the decision to the engines it had before. */
export const discardEmbeddingHead = (decisionId, { candidate = true } = {}) => queueHeadWork(async () => {
  if (!JEV_DECISION_IDS.includes(decisionId)) return failure('embedding-head-invalid');
  const removed = await unlink(headPath(decisionId, { candidate })).then(() => true, () => false);
  resetEmbeddingHeadCache();
  if (removed) notifyJevChanged('heads');
  return { ok: true, removed };
});
