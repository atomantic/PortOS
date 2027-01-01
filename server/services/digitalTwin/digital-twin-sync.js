/**
 * Digital Twin Sync
 *
 * Snapshot + merge for the FULL Digital Twin / identity dataset between PortOS
 * peer instances. The `digitalTwin` snapshot category in `dataSync.js` delegates
 * here (the same way the universe/pipeline categories delegate to their owning
 * services).
 *
 * Historically only four files synced — identity, chronotype, longevity,
 * feedback — so the "Digital Twin: synced" badge could read green while the
 * documents, taste profile, and autobiography never crossed between peers. This
 * module widens the snapshot to cover everything under `data/digital-twin/`:
 *
 *   - identity.json        — LWW on updatedAt
 *   - chronotype.json      — signal-aware LWW on derivedAt
 *   - longevity.json       — signal-aware LWW on derivedAt
 *   - taste-profile.json   — per-section union of responses; a section reset drops older answers
 *   - meta.json            — union of documents/histories/personas, deep-union
 *                            enrichment, fill-missing settings, and the newer
 *                            confidence scores
 *   - *.md documents       — content shipped by filename; a missing file is
 *                            added, an existing body is replaced only when the
 *                            peer's text is strictly newer (#14160) MINUS
 *                            anything either side tombstoned (see below);
 *                            Enrich answers that the newer text never had are
 *                            added to it on both peers (answerBlocks.js)
 *   - autobiography/        — stories union by id (LWW) MINUS anything either
 *                            side tombstoned (see below); config (the prompt
 *                            schedule) is NOT synced — it's machine-local
 *   - social-accounts.json  — the user's own social accounts, union by id (LWW)
 *                            MINUS anything either side tombstoned (see below)
 *   - production-rules.json — house rules for video prompts, LWW per rule and per
 *                            project switch; a deleted rule stays as a marker
 *
 * Collection merges use union semantics, and every field is key-presence
 * guarded so an older peer sending only the four legacy keys cannot blank out
 * taste, documents or autobiography. The retired `feedback` key (the
 * "sounds like me" ratings) is neither sent nor applied: an older peer's copy is
 * ignored, and feedback.json is never written from sync. The
 * snapshot is additive and ignore-if-unknown, so it needs no schemaVersions gate
 * (digitalTwin stays unversioned — see SNAPSHOT_CATEGORY_SCHEMA_KEYS).
 *
 * DELETES are the one thing pure union semantics can't express, so documents
 * carry tombstones (#3530): `meta.deletedDocuments` is a `{ filename, deletedAt }`
 * list that unions in BOTH directions, suppressing the document metadata entry
 * and reaping the `.md` file on whichever peer still has it. A document
 * re-created after a delete carries a `createdAt` that supersedes the tombstone,
 * so it is never permanently suppressed. Autobiography stories carry the same
 * mechanism (#3531) as `deletedStories` inside autobiography/stories.json, keyed
 * on the story id. This stays additive too: an older peer simply drops the
 * unknown tombstone key (Zod strips it, or it never reads it), keeps
 * resurrecting its own copy, and the upgraded peer defends locally — degraded,
 * but never corrupting, so still no schemaVersions bump. See lib/tombstones.js.
 *
 * Personas carry the same tombstone (#3533) as `meta.deletedPersonas`, keyed on
 * the persona id — a persona lives only in meta.json, so the merge alone
 * completes the delete with no file to reap.
 *
 * Social accounts carry the same machinery on `deletedAccounts`, keyed on the
 * account id (#3532) — see mergeSocialAccounts.
 */

import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';

import { isPlainObject } from '../../lib/objects.js';
import { normalizeTombstones } from '../../lib/tombstones.js';
import { compareNewerWins } from '../../lib/lwwTimestamp.js';
import {
  mergeChronotype, mergeLongevity, mergeObjectLWW, mergeTaste, mergeTasteObserved, mergeChronotypeObserved,
  mergeMeta, mergeSocialAccounts, mergeAutobiographyStories, newerStamp, documentContentStamp, safeMdName, withoutDocumentAttestation,
} from '../../lib/digitalTwin/syncMerge.js';
import { mergeAnswerBlocks, mergeAnswerDocuments } from '../../lib/digitalTwin/answerBlocks.js';
import { liveEntries } from '../../lib/digitalTwin/tasteMemory.js';
import { meatspaceEvents } from '../meatspace/meatspaceEvents.js';
import { basename, join } from 'node:path';
import { readdir, readFile, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { atomicWrite, readJSONFile, PATHS, unreadableStoreError } from '../../lib/fileUtils.js';
import { canonicalSnapshotChecksum } from '../../lib/snapshotChecksum.js';
import { queueAutobiographyStoriesWrite } from '../autobiographyFileQueues.js';
import { eraseDeletedStoryCopies } from './autobiographyDeletedCopies.js';

const DIR = PATHS.digitalTwin;
const IDENTITY_FILE = join(DIR, 'identity.json');
const CHRONOTYPE_FILE = join(DIR, 'chronotype.json');
const LONGEVITY_FILE = join(DIR, 'longevity.json');
const TASTE_FILE = join(DIR, 'taste-profile.json');
// Observed-behavior evidence records (Phase 7, #2156) — supplement, never
// overwrite, the questionnaire/genome twin. Regenerated on each aggregation, so
// they federate LWW on `derivedAt` (newest observation wins wholesale — a
// per-key union would splice one machine's top-artists into another's).
const TASTE_OBSERVED_FILE = join(DIR, 'taste-observed.json');
const CHRONOTYPE_OBSERVED_FILE = join(DIR, 'chronotype-observed.json');
const META_FILE = join(DIR, 'meta.json');
const AUTOBIO_DIR = join(DIR, 'autobiography');
const AUTOBIO_STORIES_FILE = join(AUTOBIO_DIR, 'stories.json');
const SOCIAL_ACCOUNTS_FILE = join(DIR, 'social-accounts.json');
const PRODUCTION_RULES_FILE = join(DIR, 'production-rules.json');

// Paths whose fingerprints feed the dataSync checksum cache. The whole
// digital-twin dir is watched (two levels deep — covers top-level files, the
// .md documents, and autobiography/*) so any edit invalidates the snapshot.
// goals.json also lives here under its own `goals` category — re-checksumming
// on a goals edit is harmless over-invalidation (the snapshot omits goals, so
// the checksum is unchanged and the orchestrator still skips the transfer).
export const DIGITAL_TWIN_CHECKSUM_PATHS = [DIR];

// Pure merge helpers live in lib/digitalTwin/syncMerge.js; re-exported so existing importers and tests keep working.
export {
  mergeObjectLWW, unionByKey, mergeTasteObserved, mergeChronotypeObserved, mergeTaste, mergeConfidence,
  TEST_HISTORY_KEYS, mergeDocumentsWithTombstones, mergePersonasWithTombstones, mergeMeta,
  mergeSocialAccounts, mergeAutobiographyStories, safeMdName,
} from '../../lib/digitalTwin/syncMerge.js';

// --- Snapshot ---

async function readMarkdownDocuments() {
  const files = await readdir(DIR).catch(() => []);
  const reads = await Promise.all(
    files.filter((f) => safeMdName(f)).map((name) =>
      readFile(join(DIR, name), 'utf-8').then((content) => [name, content], () => [name, null])
    )
  );
  // Keep the snapshot payload's document order independent of readdir().
  reads.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const out = {};
  for (const [name, content] of reads) if (typeof content === 'string') out[name] = content;
  return out;
}

export async function getDigitalTwinSnapshot() {
  // The reads are independent — run them concurrently. The snapshot is
  // re-materialized whenever the dir fingerprint changes (every sync cycle on a
  // checksum-cache miss), so the parallelism is worth it.
  // autobiography/config.json (the prompt schedule: enabled, intervalHours,
  // lastPromptAt, and the daily reminder's enabled/time) is deliberately NOT in
  // the snapshot — it is machine-local scheduling state, and a fresh peer must
  // not inherit another machine's cadence, wake-up time, or have prompts
  // enabled without local opt-in. Only the stories sync.
  // meta.json and the markdown bodies are read as one pair under the meta lock:
  // document writes hold it from the body write through the stamp, so a peer
  // never receives a new updatedAt with the old body or the reverse (#14160).
  const { withMetaLock } = await import('./digital-twin-meta.js');
  const [identity, chronotype, longevity, taste, tasteObserved, chronotypeObserved, [meta, documents], stories, socialAccounts, productionRules] =
    await Promise.all([
      readSyncStore(IDENTITY_FILE),
      readSyncStore(CHRONOTYPE_FILE),
      readSyncStore(LONGEVITY_FILE),
      readSyncStore(TASTE_FILE),
      readSyncStore(TASTE_OBSERVED_FILE),
      readSyncStore(CHRONOTYPE_OBSERVED_FILE),
      withMetaLock(() => Promise.all([readSyncStore(META_FILE), readMarkdownDocuments()])),
      readSyncStore(AUTOBIO_STORIES_FILE),
      readSyncStore(SOCIAL_ACCOUNTS_FILE),
      readSyncStore(PRODUCTION_RULES_FILE),
    ]);
  // includePrivacyContext is machine-local: never on the wire or in checksums.
  let wireMeta = meta;
  if (isPlainObject(meta?.settings) && 'includePrivacyContext' in meta.settings) {
    const { includePrivacyContext: _local, ...settings } = meta.settings;
    wireMeta = { ...meta, settings };
  }
  if (Array.isArray(wireMeta?.documents)) {
    wireMeta = { ...wireMeta, documents: wireMeta.documents.map(withoutDocumentAttestation) };
  }
  // Sent also when empty: it tells a peer that this machine records its answers and has had none of the peer's.
  if (isPlainObject(wireMeta?.enrichment)) {
    wireMeta = { ...wireMeta, enrichment: { ...wireMeta.enrichment, answerBlocks: wireMeta.enrichment.answerBlocks ?? {} } };
  }
  const data = { identity, chronotype, longevity, taste, tasteObserved, chronotypeObserved, meta: wireMeta, documents, autobiography: { stories }, socialAccounts, productionRules };
  // A field already present on one peer may be appended by the other on merge.
  return { data, checksum: canonicalSnapshotChecksum(data) };
}

// Sync stores have fixed filenames. Keep only the filename in diagnostics.
function readSyncStore(path) {
  return readJSONFile(path, null, { strict: true, logError: false }).catch(err => {
    if (err.code === 'UNREADABLE_STORE') throw unreadableStoreError(basename(path));
    throw err;
  });
}

// --- Apply ---

async function applyMerge(path, remote, mergeFn, writeOptions) {
  if (remote === undefined || remote === null) return 0;
  const local = await readSyncStore(path);
  const { merged, changed } = mergeFn(local, remote);
  if (!changed) return 0;
  await atomicWrite(path, merged, writeOptions);
  if (path === LONGEVITY_FILE) meatspaceEvents.emit('death-clock:changed', {});
  return 1;
}

// Compute suppression from the prepared merge before publishing references.
function suppressedDocuments(meta) {
  if (!isPlainObject(meta)) return new Set();
  const live = new Set(
    (Array.isArray(meta.documents) ? meta.documents : [])
      .filter(isPlainObject)
      .map((d) => d.filename)
  );
  return new Set(
    normalizeTombstones(meta.deletedDocuments, 'filename')
      .map((t) => t.filename)
      .filter((name) => !live.has(name))
  );
}

// Remove local .md files for documents that are tombstoned. This is what makes a
// delete PROPAGATE: mergeMeta drops the metadata entry on the receiving peer,
// and this removes the file the entry pointed at. Without it the receiver would
// keep serving the file and re-ship it in its own snapshot forever (#3530).
async function reapTombstonedDocuments(suppressed) {
  let count = 0;
  for (const rawName of suppressed) {
    const name = safeMdName(rawName);
    if (!name) continue;
    const filePath = join(DIR, name);
    if (!existsSync(filePath)) continue;
    // A file we can't remove (permissions, or it vanished between the check and
    // the call) must not abort the rest of the sync — report and move on.
    const removed = await unlink(filePath).then(() => true, () => {
      console.error('❌ Digital twin sync: could not remove deleted document');
      return false;
    });
    if (!removed) continue;
    count++;
  }
  return count;
}

/** The newest time of the text per document filename in a meta object. */
function documentStamps(meta) {
  const stamps = new Map();
  const docs = isPlainObject(meta) && Array.isArray(meta.documents) ? meta.documents : [];
  for (const doc of docs) {
    if (!isPlainObject(doc) || !safeMdName(doc.filename)) continue;
    stamps.set(doc.filename, newerStamp(documentContentStamp(doc), stamps.get(doc.filename)));
  }
  return stamps;
}

// A document the receiver is missing is written verbatim; an existing body is
// replaced only when the peer's text (`documentContentStamp`) is strictly newer
// than the local one — last writer wins on the text,
// while its settings follow their own date in mergeDocumentsWithTombstones.
// Equal or older stamps keep the local file. A tombstoned filename is skipped:
// the user deleted it and the peer is simply behind. An empty remote body never
// replaces a file: no document write produces one, so it is not an edit.
// When both sides record their Enrich answers, each answer that the newer text has never
// had is added to it, also when that is the local one (`mergeAnswerDocuments`). Both
// records must be from before `mergeMeta` joins them, or an answer that is only new
// there reads as one the user deleted.
// Returns the names it wrote, those that took the peer's text, the stamps of the joined
// texts, and the replaced files' previous bodies so a failed meta write can put them back
// instead of leaving new bytes under the old stamp.
async function applyDocuments(documents, { suppressed, localMeta, remoteMeta }) {
  const result = { written: [], received: [], replaced: [], joinedStamps: new Map() };
  if (!isPlainObject(documents)) return result;
  const localStamps = documentStamps(localMeta);
  const remoteStamps = documentStamps(remoteMeta);
  // With a peer from before the record, the newer text wins whole.
  const recorded = isPlainObject(remoteMeta?.enrichment?.answerBlocks);
  const [localRecord, remoteRecord] = [localMeta, remoteMeta].map((meta) => (recorded ? mergeAnswerBlocks(meta.enrichment?.answerBlocks) : {}));
  for (const [rawName, content] of Object.entries(documents)) {
    const name = safeMdName(rawName);
    if (!name || typeof content !== 'string') continue;
    if (suppressed.has(name)) continue;
    const filePath = join(DIR, name);
    if (existsSync(filePath)) {
      if (!content) continue;
      const hasAnswers = localRecord[name] || remoteRecord[name];
      if (!hasAnswers && !compareNewerWins(remoteStamps.get(name), localStamps.get(name))) continue;
      const previous = await readFile(filePath, 'utf-8');
      const { text, stamp, fromPeer } = mergeAnswerDocuments(
        { text: previous, stamp: localStamps.get(name), blocks: localRecord[name] ?? {} },
        { text: content, stamp: remoteStamps.get(name), blocks: remoteRecord[name] ?? {} },
      );
      // Also when the text is here already: a sync that stopped before meta.json left it under the old stamp.
      if (stamp) result.joinedStamps.set(name, stamp);
      if (previous === text) continue;
      await atomicWrite(filePath, text, { mode: 0o600, dirMode: 0o700 });
      result.replaced.push({ filePath, previous });
      if (fromPeer) result.received.push(name);
    } else {
      await atomicWrite(filePath, content, { mode: 0o600, dirMode: 0o700 });
      result.received.push(name);
    }
    result.written.push(name);
  }
  return result;
}

async function restoreReplacedDocuments(replaced) {
  for (const { filePath, previous } of replaced) {
    await atomicWrite(filePath, previous, { mode: 0o600, dirMode: 0o700 }).catch(() => {
      console.error('❌ Digital twin sync: could not restore document');
    });
  }
}

// taste-questionnaire and digital-twin-meta keep their own in-memory caches (the
// taste cache has NO TTL), so a raw atomicWrite to their files would leave the UI
// serving pre-sync data. Route those two through the owning services so the
// cache is republished after the write (taste) and the cache refreshes +
// `meta:changed` fires (meta). Dynamic import keeps those services — and taste's heavy digital-twin.js
// barrel — out of this module's load path (mirrors dataSync's peerSync import).

// Taste goes further than a cache refresh: taste-questionnaire owns the single
// write queue for taste-profile.json, so the merge runs against the record as it
// stands inside that queue. A raw write here would race a local answer, reset,
// or a summary save and one side would silently drop the other's data (#9785).
async function applyTaste(remoteTaste) {
  if (!isPlainObject(remoteTaste)) return 0;
  const { applyTasteProfileMerge } = await import('../taste-questionnaire.js');
  return (await applyTasteProfileMerge((local) => mergeTaste(local, remoteTaste))) ? 1 : 0;
}

// taste-observed.json is also written by twinEnrichment (aggregate);
// merge inside its queue so a sync can't clobber fresh counts.
async function applyTasteObserved(remote) {
  if (remote === undefined || remote === null) return 0;
  const { applyTasteObservedMerge } = await import('../twinEnrichment.js');
  return (await applyTasteObservedMerge((local) => mergeTasteObserved(local, remote))) ? 1 : 0;
}

// chronotype-observed.json is also written by twinEnrichment; merge inside its
// queue so peer sync cannot race a local aggregate or erasure stamp.
async function applyChronotypeObserved(remote) {
  if (remote === undefined || remote === null) return 0;
  const { applyChronotypeObservedMerge } = await import('../twinEnrichment.js');
  return (await applyChronotypeObservedMerge((local) => mergeChronotypeObserved(local, remote))) ? 1 : 0;
}

// The record of a document whose text did not arrive would make its answers read as deleted here.
function withRecordOfReceived(meta, documents) {
  const record = meta?.enrichment?.answerBlocks;
  if (!isPlainObject(record)) return meta;
  const answerBlocks = Object.fromEntries(Object.entries(record).filter(([name]) => documents?.[name]));
  return { ...meta, enrichment: { ...meta.enrichment, answerBlocks } };
}

async function applyMeta(remoteMeta, joinedStamps) {
  if (!isPlainObject(remoteMeta)) return 0;
  const { loadMeta, saveMeta } = await import('./digital-twin-meta.js');
  const local = await loadMeta();
  const { merged, changed } = mergeMeta(local, remoteMeta);
  if (!changed && !joinedStamps.size) return 0;
  if (joinedStamps.size) {
    merged.documents = merged.documents.map((doc) =>
      (joinedStamps.has(doc.filename) ? { ...doc, contentUpdatedAt: joinedStamps.get(doc.filename) } : doc));
  }
  await saveMeta(merged); // updates the meta cache + emits `meta:changed`
  return 1;
}

// Route through socialAccounts.js's own store so its cache stays fresh — a raw
// write would leave the UI serving pre-sync data until the store's TTL lapses.
async function applySocialAccounts(remoteSocial) {
  if (!isPlainObject(remoteSocial)) return 0;
  const { mutateAccounts } = await import('../socialAccounts.js');
  // Merge against the freshest state under the store's write queue so a local
  // account edit landing mid-sync is not dropped.
  let applied = false;
  await mutateAccounts((local) => {
    const { merged, changed } = mergeSocialAccounts(local, remoteSocial);
    applied = changed;
    return changed ? merged : local;
  });
  return applied ? 1 : 0;
}

// The store owns its cache, its write queue and the event the pages listen to.
async function applyProductionRules(remoteRules) {
  if (!isPlainObject(remoteRules)) return 0;
  const { applyProductionRulesMerge } = await import('../productionRules/store.js');
  return (await applyProductionRulesMerge(remoteRules)) ? 1 : 0;
}

export async function applyDigitalTwinRemote(remoteData) {
  if (!isPlainObject(remoteData)) return { applied: false, count: 0 };

  let count = 0;
  count += await applyMerge(IDENTITY_FILE, remoteData.identity, (l, r) => mergeObjectLWW(l, r, 'updatedAt'), { mode: 0o600, dirMode: 0o700 });
  let geneticsCleared = false;
  if (isPlainObject(remoteData.chronotype) || isPlainObject(remoteData.longevity)) {
    const { queueDerivedIdentityWrite, SSA_BASELINE_LIFE_EXPECTANCY } = await import('../identity/store.js');
    try {
      if (isPlainObject(remoteData.chronotype)) {
        let cleared = false;
        const applied = await queueDerivedIdentityWrite(CHRONOTYPE_FILE, () =>
          applyMerge(CHRONOTYPE_FILE, remoteData.chronotype, (local, remote) => {
            const result = mergeChronotype(local, remote);
            if (result.changed && compareNewerWins(result.merged?.geneticsClearedAt, local?.geneticsClearedAt)) {
              cleared = true;
            }
            return result;
          }, { mode: 0o600, dirMode: 0o700 })
        );
        count += applied;
        if (applied && cleared) geneticsCleared = true;
      }
      if (isPlainObject(remoteData.longevity)) {
        let cleared = false;
        const applied = await queueDerivedIdentityWrite(LONGEVITY_FILE, () =>
          applyMerge(LONGEVITY_FILE, remoteData.longevity, (local, remote) => {
            const result = mergeLongevity(local, remote, SSA_BASELINE_LIFE_EXPECTANCY);
            if (result.changed && compareNewerWins(result.merged?.geneticsClearedAt, local?.geneticsClearedAt)) {
              cleared = true;
            }
            return result;
          }, { mode: 0o600, dirMode: 0o700 })
        );
        count += applied;
        if (applied && cleared) geneticsCleared = true;
      }
    } finally {
      if (geneticsCleared) {
        // A newer `geneticsClearedAt` is a genome deletion made on another machine:
        // run the same local derived-copy cleanup as deleteGenome() even if the
        // sibling derived-identity write fails, since a retry will see the stamp
        // already applied.
        const { stripGenomeFromSnapshots } = await import('../timeCapsule.js');
        const { clearCrossDomainNarrative } = await import('../insightsService.js');
        const { purgeRunsAfterDelete } = await import('../privacy/runPurge.js');
        await stripGenomeFromSnapshots();
        await clearCrossDomainNarrative();
        await purgeRunsAfterDelete('insights-narrative', 'genome');
      }
    }
  }
  const { readTasteMemory, readTasteSections, publishMergedTasteDocument, purgeTasteAnswerRuns } = await import('../taste-questionnaire.js');
  const tasteBefore = await readTasteMemory();
  const sectionsBefore = await readTasteSections();
  const tasteChanged = await applyTaste(remoteData.taste);
  count += tasteChanged;
  // A newer `resetAt` is a section reset made on another machine.
  if (tasteChanged && Object.entries(await readTasteSections())
    .some(([id, section]) => section?.resetAt && section.resetAt !== sectionsBefore?.[id]?.resetAt)) {
    await purgeTasteAnswerRuns();
  }
  if (tasteChanged) {
    const tasteAfter = await readTasteMemory();
    const liveIdsAfter = new Set(liveEntries(tasteAfter).map((entry) => entry.id));
    if (liveEntries(tasteBefore).some((entry) => !liveIdsAfter.has(entry.id))) {
      const { clearInsightsNarrativeAfterDelete } = await import('../insightsNarrativeCache.js');
      await clearInsightsNarrativeAfterDelete('taste memory');
    }
  }
  // Observed evidence (Phase 7): regenerated derived records — body is LWW on
  // derivedAt; taste also preserves the newest user-triggered AI interpretation.
  count += await applyTasteObserved(remoteData.tasteObserved);
  count += await applyChronotypeObserved(remoteData.chronotypeObserved);
  const { loadMeta, withMetaLock } = await import('./digital-twin-meta.js');
  // The meta lock (inside the backup lease, the order document writes use) keeps
  // a local edit from landing between the stamp comparison and the body write,
  // where the peer's older body would replace it under the local newer stamp.
  let reaped = 0;
  const applyMetaAndDocuments = () => withMetaLock(async () => {
    // Load before copying: a missing meta file is rebuilt from local markdown,
    // and must not manufacture defaults for the peer's not-yet-published files.
    const local = await loadMeta();
    const remoteMeta = withRecordOfReceived(remoteData.meta, remoteData.documents);
    const prepared = isPlainObject(remoteMeta) ? mergeMeta(local, remoteMeta).merged : local;
    // A failed file write must leave the durable metadata unchanged, and a
    // failed meta write puts replaced bodies back. Persist tombstones before
    // removing their bytes, so failure cannot strand a live document reference
    // pointing at an already-reaped file.
    const { written, received, replaced, joinedStamps } = await applyDocuments(remoteData.documents, {
      suppressed: suppressedDocuments(prepared), localMeta: local, remoteMeta,
    });
    let documentCount = written.length;
    try {
      documentCount += await applyMeta(remoteMeta, joinedStamps);
    } catch (err) {
      await restoreReplacedDocuments(replaced);
      throw err;
    }
    reaped = await reapTombstonedDocuments(suppressedDocuments(await loadMeta()));
    documentCount += reaped;
    return { documentCount, documentReceived: received.includes('AESTHETICS.md') };
  });
  count += await withBackupAssetPublication(async () => {
    const { documentCount: documentsChanged, documentReceived } = await applyMetaAndDocuments();
    // The newer AESTHETICS.md may be one that never saw this machine's likes, dislikes, section resets or answers.
    if (tasteChanged || documentsChanged) {
      await publishMergedTasteDocument({
        memories: [tasteBefore, remoteData.taste?.memory],
        sections: [sectionsBefore, remoteData.taste?.sections],
        documentReceived,
      });
    }
    return documentsChanged;
  }).finally(async () => {
    // Once per sync, and also when a later step fails: a retry finds no file left to remove.
    if (reaped === 0) return;
    const { purgeDocumentRuns } = await import('./digital-twin-documents.js');
    await purgeDocumentRuns();
  });

  if (isPlainObject(remoteData.autobiography)) {
    // stories only — config (prompt schedule) is intentionally machine-local.
    let deletedStoryIds = [];
    count += await queueAutobiographyStoriesWrite(() =>
      applyMerge(AUTOBIO_STORIES_FILE, remoteData.autobiography.stories, (local, remote) => {
        const result = mergeAutobiographyStories(local, remote);
        // With no local stories, `merged` can be the peer's payload verbatim and in any shape.
        if (Array.isArray(local?.stories)) {
          const kept = new Set(result.merged.stories.map((story) => story.id));
          deletedStoryIds = local.stories.map((story) => story.id).filter((id) => !kept.has(id));
        }
        return result;
      }, { mode: 0o600, dirMode: 0o700 })
    );
    // A peer's delete must reach the same copies as a local one, outside the stories queue.
    await eraseDeletedStoryCopies(deletedStoryIds);
  }

  count += await applySocialAccounts(remoteData.socialAccounts);
  count += await applyProductionRules(remoteData.productionRules);

  // Refresh status after the complete document and metadata publication.
  if (count > 0) {
    const { digitalTwinEvents } = await import('./digital-twin-meta.js');
    digitalTwinEvents.emit('sync:completed');
  }
  if (count > 0) console.log(`🔄 Digital twin sync: updated ${count} items`);
  return { applied: count > 0, count };
}
