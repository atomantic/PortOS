/**
 * Where a project-specific jev head, an embedding head, their corpora and cached embeddings live under `data/jev/`.
 *
 * Machine-local and never federated (ADR privacy-records-machine-local); one definition shared by the head store,
 * corpus builder, trainer and `services/jev.js`. `DEFAULT_EXCLUDES` in `services/backup/excludes.js` hard-codes the same
 * `data/jev/` layout, so change both together.
 */

import { join } from 'node:path';
import { PATHS } from './paths.js';

/** The one directory every jev artifact lives under. */
export const jevDataDir = () => join(PATHS.data, 'jev');

/** Trained heads — adopted and candidate. Retained in backups: not regenerable. */
export const jevHeadsDir = () => join(jevDataDir(), 'heads');

/** Built training corpora. Rebuildable from the forge, so excluded from backups. */
export const jevCorporaDir = () => join(jevDataDir(), 'corpora');

/**
 * Labelled examples collected from this install's own comparisons, one corpus directory per decision
 * (`services/decisionExamples.js`). Copies of what the source stores keep and refilled by traffic, so excluded from
 * backups.
 */
export const decisionCorporaDir = () => join(jevDataDir(), 'decision-corpora');
export const decisionCorpusDir = (decisionId) => join(decisionCorporaDir(), decisionId);

/** Cached frozen-encoder outputs, per decision. Pure cache, excluded from backups. */
export const jevEmbeddingsDir = () => join(jevDataDir(), 'embeddings');

/** Per-decision, so a training run can prune its unused keys without deleting another decision's cache. */
export const jevDecisionEmbeddingsDir = (decisionId) => join(jevEmbeddingsDir(), decisionId);

/**
 * Adopted and candidate embedding heads (`lib/embeddingHead.js`). Retained in backups like the Jev heads beside them: a head
 * is not regenerable once the corpus it was fit on is gone.
 */
export const embeddingHeadsDir = () => join(jevDataDir(), 'embedding-heads');
