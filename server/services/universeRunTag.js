import { randomUUID } from 'node:crypto';
import { findOrCreateUniverseCollection } from './mediaCollections.js';

/**
 * Resolve a universe media collection and assemble the `universeRun` job tag
 * that `universeBuilderCollectionHook` consumes to file a finished render into
 * the universe's "Universe: <name>" bucket (and append it to the source entry's
 * `imageRefs[]` when `entryRef` is present).
 *
 * Provisioning is best-effort: a `findOrCreateUniverseCollection` failure logs
 * `errorContext` and drops the collection portion of the tag. The tag is
 * `undefined` only when there is no collection AND no `entryRef`.
 *
 * Batch callers provision once and pass both `collection` and `runId` so each
 * per-item tag reuses them; single-render callers omit both.
 *
 * @param {object} args
 * @param {string} args.universeId
 * @param {string} [args.universeName]
 * @param {string} [args.label]
 * @param {string} [args.category]
 * @param {object} [args.entryRef]
 * @param {string} [args.runId] - minted per call when omitted.
 * @param {object|null} [args.collection] - `undefined` provisions; an explicit `null` means "already resolved, none".
 * @param {string} [args.errorContext] - prefix for the provisioning error log.
 * @returns {Promise<object|undefined>} the `universeRun` tag, or `undefined` when there
 *   is no collection and no `entryRef`.
 */
export async function buildUniverseRunTag({
  universeId,
  universeName,
  label,
  category,
  entryRef,
  runId,
  collection,
  errorContext = 'universe collection provision failed',
}) {
  const resolved = collection !== undefined
    ? collection
    : await findOrCreateUniverseCollection({
        universeId,
        universeName,
        description: `Universe Builder renders for "${universeName}"`,
      }).catch((err) => {
        console.error(`❌ universe run: ${errorContext}: ${err?.message || err}`);
        return null;
      });

  // Drop the tag entirely only when there's nothing left to do — no collection
  // to file into AND no entry to append to.
  if (!resolved && !entryRef) return undefined;

  return {
    universeId,
    ...(resolved ? { runId: runId || randomUUID(), collectionId: resolved.id } : {}),
    ...(label ? { label } : {}),
    ...(category ? { category } : {}),
    ...(entryRef ? { entryRef } : {}),
  };
}
