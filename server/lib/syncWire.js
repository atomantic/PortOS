/**
 * Single source of truth for what fields cross the federated-peer wire (snapshot loop + per-record
 * push agree).
 */

import { festivalPacketSchema } from './musicVideo/musicVideoFestivalPacket.js';
import { makingOfStorySchema } from './musicVideo/musicVideoMakingOfStory.js';
import { sketchSetWireShape } from './creative/creativeCommissionSpec.js';
import { isPlainObject } from './objects.js';
import {
  BIBLE_LIMITS,
  IDENTITY_ASSET_ROLES,
  VOICE_CANON_SOURCE_POLICIES,
} from './story/storyBible.js';
import { isNonBlankStr, trimTo } from './textUtils.js';

const IDENTITY_ASSET_ROLE_SET = new Set(IDENTITY_ASSET_ROLES);
const VOICE_CANON_SOURCE_POLICY_SET = new Set(VOICE_CANON_SOURCE_POLICIES);

const portableStringArray = (value, itemMax, listMax) => {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const result = [];
  for (const item of value) {
    const text = trimTo(item, itemMax);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    result.push(text);
    if (result.length >= listMax) break;
  }
  return result;
};

/**
 * Normalize the `deleted` + `deletedAt` tombstone fields on a raw record.
 * Used by every sanitizer that participates in soft-delete / peer sync
 * (`sanitizeTemplate` for universes, `sanitizeSeries`, `sanitizeIssue`) so
 * the shape of a tombstone is identical regardless of which file owns the
 * record. The invariants are:
 *   1. when `deleted=false`, `deletedAt` is always `null` — never a stray
 *      timestamp from a corrupted payload.
 *   2. `deletedAt` is a NON-EMPTY string when present; empty/whitespace
 *      strings normalize to `null` so a malformed payload (`{ deleted: true,
 *      deletedAt: '' }`) doesn't persist a useless tombstone marker.
 */
export function sanitizeSoftDeleteFields(raw) {
  const deleted = raw?.deleted === true;
  const deletedAt = deleted && isNonBlankStr(raw?.deletedAt) ? raw.deletedAt : null;
  return { deleted, deletedAt };
}

/**
 * Remove Music Video render choices that belong to the receiving install.
 * The production-run checkpoint (#9066) is always stripped: it names this
 * install's providers and jobs, and a peer must never execute (or hash) it.
 * Transport keeps the legacy `videoSettings.backend` by default so an older
 * receiver is not regressed; upgraded receivers and content hashing opt into
 * stripping it as well.
 */
export function stripMusicVideoLocalRenderPins(record, { stripVideoBackend = true } = {}) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return record;
  const {
    imageMode: _imageMode, imageModelId: _imageModelId, productionRuns: _productionRuns,
    // Development artifacts and the Cast & Sets checkpoint name files and jobs
    // on this install only (services/musicVideo/devArtifacts.js, castAndSets.js).
    devArtifacts: _devArtifacts, castAndSets: _castAndSets, productionReview: _productionReview,
    // A fully-autonomous run names this install's providers, Suno songs and
    // production run (services/musicVideo/autonomous/autonomousService.js).
    autonomousRun: _autonomousRun,
    // Festival variants name renders in this install's video history (services/musicVideo/festivalVariants.js).
    festivalVariants: _festivalVariants,
    // Render diagnostics describe a job on this machine, never a peer job, and
    // only this machine may resume its own interrupted render.
    renderError: _renderError, renderResume: _renderResume,
    songRevision: _songRevision, songRevisionHistory: _songRevisionHistory,
    // A Blender film's settings, shot-to-scene map and director notes describe a
    // workspace on this install (services/musicVideo/blender/); the render mode still syncs.
    blender: _blender,
    ...shared
  } = record;
  // Trust is installation-local. A peer receiving imported code must make its own decision.
  if (shared.bundleImport?.requiresCodeTrust === true) shared.importedCodeInert = true;
  // Only the portable versioned packet crosses the existing opted-in project wire.
  // Reject malformed/unsafe peer payloads instead of preserving unknown fields.
  if (shared.festivalPacket != null) {
    const packet = festivalPacketSchema.safeParse(shared.festivalPacket);
    if (packet.success) shared.festivalPacket = packet.data;
    else delete shared.festivalPacket;
  }
  if (shared.makingOfStory != null) {
    const story = makingOfStorySchema.safeParse(shared.makingOfStory);
    if (story.success) shared.makingOfStory = story.data;
    else delete shared.makingOfStory;
  }
  // A composition document names a folder on this install only
  // (services/musicVideo/composition/compositionDocument.js); the render mode and HUD
  // settings still sync, and a peer without the files refuses to render.
  if (shared.composition && typeof shared.composition === 'object' && !Array.isArray(shared.composition)
    && (Object.hasOwn(shared.composition, 'document') || Object.hasOwn(shared.composition, 'documentDraft'))) {
    const { document: _document, documentDraft: _documentDraft, ...composition } = shared.composition;
    shared.composition = composition;
  }
  if (shared.videoSettings && typeof shared.videoSettings === 'object' && !Array.isArray(shared.videoSettings)) {
    const { renderPool: _renderPool, ...settings } = shared.videoSettings;
    shared.videoSettings = settings;
  }
  if (stripVideoBackend && shared.videoSettings
    && typeof shared.videoSettings === 'object' && !Array.isArray(shared.videoSettings)) {
    const { backend: _backend, ...sharedVideoSettings } = shared.videoSettings;
    shared.videoSettings = sharedVideoSettings;
  }
  return shared;
}

// Defense in depth for Universe character production packages (#5378). The
// record sanitizer already allowlists these nested fields on normal reads and
// writes, but peer sync is a privacy boundary: old/corrupt persisted records
// must not send local profile ids, provider ids, artifact paths, recordings, or
// performer/source material merely because they bypassed a normal PATCH.
function stripUniverseCharacterLocalProductionFields(record) {
  if (!Array.isArray(record.characters)) return record;
  return {
    ...record,
    characters: record.characters.map((character) => {
      if (!character || typeof character !== 'object' || Array.isArray(character)) return character;
      const { voiceCanon, identityPack, ...characterRest } = character;
      const portableVoiceCanon = voiceCanon && typeof voiceCanon === 'object' && !Array.isArray(voiceCanon) ? {
        version: Number.isInteger(voiceCanon.version) && voiceCanon.version > 0
          ? Math.min(voiceCanon.version, BIBLE_LIMITS.VOICE_CANON_VERSION_MAX)
          : 1,
        description: trimTo(voiceCanon.description, BIBLE_LIMITS.VOICE_CANON_DESCRIPTION_MAX),
        defaultDelivery: trimTo(voiceCanon.defaultDelivery, BIBLE_LIMITS.VOICE_CANON_DELIVERY_MAX),
        emotionalRange: portableStringArray(
          voiceCanon.emotionalRange,
          BIBLE_LIMITS.VOICE_CANON_RANGE_ITEM_MAX,
          BIBLE_LIMITS.VOICE_CANON_RANGE_MAX,
        ),
        avoid: portableStringArray(
          voiceCanon.avoid,
          BIBLE_LIMITS.VOICE_CANON_AVOID_ITEM_MAX,
          BIBLE_LIMITS.VOICE_CANON_AVOID_MAX,
        ),
        pronunciations: (Array.isArray(voiceCanon.pronunciations) ? voiceCanon.pronunciations : [])
          .flatMap((item) => {
            if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
            const term = trimTo(item.term, BIBLE_LIMITS.VOICE_CANON_PRONUNCIATION_TERM_MAX);
            const pronunciation = trimTo(
              item.pronunciation,
              BIBLE_LIMITS.VOICE_CANON_PRONUNCIATION_VALUE_MAX,
            );
            return term && pronunciation ? [{ term, pronunciation }] : [];
          })
          .slice(0, BIBLE_LIMITS.VOICE_CANON_PRONUNCIATIONS_MAX),
        sourcePolicy: VOICE_CANON_SOURCE_POLICY_SET.has(voiceCanon.sourcePolicy)
          ? voiceCanon.sourcePolicy
          : null,
        approved: voiceCanon.approved === true,
      } : null;
      const imageRefs = Array.isArray(characterRest.imageRefs) ? characterRest.imageRefs : [];
      const seenAssets = new Set();
      const portableAssets = (Array.isArray(identityPack?.assets) ? identityPack.assets : [])
        .flatMap((asset) => {
          if (!asset || typeof asset !== 'object' || Array.isArray(asset)
            || !IDENTITY_ASSET_ROLE_SET.has(asset.role)
            || typeof asset.imageRef !== 'string'
            || !imageRefs.includes(asset.imageRef)) return [];
          const assetKey = `${asset.role}:${asset.imageRef}`;
          if (seenAssets.has(assetKey)) return [];
          seenAssets.add(assetKey);
          return [{
            role: asset.role,
            imageRef: asset.imageRef,
            approved: asset.approved === true,
          }];
        })
        .slice(0, BIBLE_LIMITS.IDENTITY_PACK_ASSETS_MAX);
      const portableIdentityPack = identityPack && typeof identityPack === 'object' && !Array.isArray(identityPack)
        ? {
          ...(Array.isArray(identityPack.assets) ? { assets: portableAssets } : {}),
          ...(Array.isArray(identityPack.avoid) ? {
            avoid: portableStringArray(
              identityPack.avoid,
              BIBLE_LIMITS.IDENTITY_PACK_AVOID_ITEM_MAX,
              BIBLE_LIMITS.IDENTITY_PACK_AVOID_MAX,
            ),
          } : {}),
        }
        : null;
      return {
        ...characterRest,
        ...(portableVoiceCanon ? { voiceCanon: portableVoiceCanon } : {}),
        ...(portableIdentityPack ? { identityPack: portableIdentityPack } : {}),
      };
    }),
  };
}

// Single source of truth for what fields cross the federated-peer wire.
//
// Two transports carry universe / series / issue records between peers:
//
//   1. The 60s snapshot loop in `server/services/dataSync.js` — sends the full
//      per-category state every cycle for LWW reconciliation.
//   2. The per-record push pipeline in `server/services/sharing/peerSync.js` —
//      sends one record (+ asset manifest) when a subscription fires after a
//      local edit.
//
// Both transports MUST agree on which fields are wire-safe and which are
// peer-local (ephemeral state, transcripts, render history that's too large
// to round-trip). The helpers here are the single decision point — change
// them and every transport updates together.

/**
 * Wire-safe projection of a single record. Normalizes soft-delete fields so
 * the on-disk shape is irrelevant to the wire hash — a legacy record without
 * `deleted` / `deletedAt` and a freshly-rewritten record with
 * `{ deleted: false, deletedAt: null }` carry the same logical content and
 * MUST produce the same checksum. Without this, the 60s snapshot loop would
 * see a permanent checksum mismatch between an upgraded peer and a not-yet-
 * upgraded peer for the same live records (the merge LWW would no-op because
 * `updatedAt` is equal, so the files never converge and sync churns forever).
 *
 * Stage run history is local. Only the conflict journal sets
 * `includeIssueRunHistory` to reproduce pre-v2 baseline hashes.
 */
export function sanitizeRecordForWire(kind, record, { includeIssueRunHistory = false } = {}) {
  // Reject non-objects, arrays (typeof [] === 'object'), and records missing
  // a usable id. Receiver-side merge functions (mergeUniversesFromSync etc.)
  // skip records without an `id`, so including such records here would mean
  // the snapshot checksum reflects content the receiver can never apply —
  // permanent mismatch + churn until both sides clean up the corrupt entries.
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  if (!isNonBlankStr(record.id)) return null;
  // Ephemeral records are local-only — scratch universes/series/issues the
  // user (or a test fixture) explicitly marks "don't sync to peers." Filter
  // here so BOTH transports (60s snapshot + per-record push) skip them
  // identically. We never emit `ephemeral` on the wire — the field stays
  // local to whatever instance owns the record, and the wire checksum for
  // non-ephemeral records is byte-stable against pre-flag peers.
  //
  // EXCEPT: tombstones (deleted=true) still cross the wire even when
  // ephemeral=true. If a record was live + shared, then later marked
  // ephemeral, then deleted, peers still have the live copy — they need
  // the tombstone to converge. The strip-below-then-readd-tail dance
  // ensures `ephemeral` never appears in the serialized wire form even
  // when the record carries it on disk.
  if (record.ephemeral === true && record.deleted !== true) return null;
  switch (kind) {
    case 'universe':
    case 'series':
    case 'issue': {
      // Strip the soft-delete fields AND the local-only `ephemeral` flag
      // from the input first, then re-add the soft-delete pair in canonical
      // position at the END. JS object spread preserves key position when
      // *overwriting* an existing key — without this strip, a record where
      // `deleted` happens to sit in a non-tail position would serialize
      // differently from a freshly-rewritten record where it sits at the
      // tail, defeating the byte-stable-checksum invariant the dataSync
      // snapshot loop relies on (computeChecksum uses JSON.stringify, which
      // is key-order sensitive). The `ephemeral` strip protects the same
      // invariant for the tombstone-cross-wire case above: a deleted record
      // that carried `ephemeral: true` on disk MUST hash identically against
      // a pre-flag peer's tombstone for the same record.
      // `importDraft` (issue #727) is a local-only importer-orphan GC marker,
      // analogous to `ephemeral` — strip it here too so it never appears in the
      // serialized wire form and the checksum stays byte-stable against peers
      // that predate the flag. In practice an import-draft record is always
      // `ephemeral: true` and already short-circuits at the top, but stripping
      // unconditionally keeps the invariant robust if the two flags ever
      // diverge.
      const { deleted: _deleted, deletedAt: _deletedAt, ephemeral: _ephemeral, importDraft: _importDraft, ...rest } = record;
      // EPHEMERAL TOMBSTONES — minimize the payload. If a record was
      // created ephemeral and never shared, deleting it would otherwise
      // ship the full content to peers that never had it (just because
      // tombstones cross the wire). Minimize to the structural fields
      // the receiver's sanitizers REQUIRE (otherwise sanitizeTemplate /
      // sanitizeSeries / sanitizeIssue drops the record on the floor
      // and the tombstone never lands) plus the tombstone fields.
      //
      // Required fields by kind, derived from sanitizeTemplate /
      // sanitizeSeries / sanitizeIssue:
      //   universe → name (non-empty string)
      //   series   → name (non-empty string)
      //   issue    → seriesId + title
      // We send a placeholder when the on-disk value is missing — the
      // receiver only uses these to pass the sanitizer; the tombstone
      // fields drive everything downstream.
      if (record.ephemeral === true) {
        const minimized = {
          id: record.id,
          ...(record.updatedAt ? { updatedAt: record.updatedAt } : {}),
        };
        if (kind === 'universe' || kind === 'series') {
          minimized.name = isNonBlankStr(record.name) ? record.name : '_';
        } else if (kind === 'issue') {
          // seriesId is REQUIRED by sanitizeIssue on the receiver. Without
          // a placeholder, an ephemeral issue tombstone whose on-disk
          // seriesId got cleared (rare, but possible via hand-edit or a
          // partial-delete race) would be silently dropped on receive and
          // the tombstone would never land — peer keeps the live issue
          // copy forever.
          minimized.seriesId = isNonBlankStr(record.seriesId) ? record.seriesId : '_';
          minimized.title = isNonBlankStr(record.title) ? record.title : '_';
        }
        return { ...minimized, ...sanitizeSoftDeleteFields(record) };
      }
      // `styleImageRefs` (universe base "style probe" renders) is WIRE-LOCAL:
      // per-peer, regenerable, and NOT a restorable conflict field
      // (RESTORABLE_FIELDS.universe omits it). Strip it from every universe
      // payload so (1) an older peer that lacks the field in its sanitizer
      // can't drop-then-LWW-strip it back off a newer peer on round-trip, and
      // (2) it never feeds the conflict-journal content hash (contentHashForRecord
      // reuses this projection) — a probe render alone would otherwise register a
      // phantom 3-way divergence whose diff can't mention the field. Stripping
      // here (rather than bumping the `universes` schema version) keeps universe
      // sync flowing to not-yet-upgraded peers: a whole-category gate would
      // 412-reject ALL universe transfers over a low-stakes, one-click-regenerable
      // field. The strip is byte-stable against pre-field peers — they never sent
      // it, so the wire/hash form is unchanged for them.
      // `imageMode`/`imageModelId` (#3231 Phase 3 per-record render pin, on
      // universes AND series) are WIRE-LOCAL for the same reasons as
      // styleImageRefs: a pinned backend is an install-capability choice (the
      // peer may not have codex/agy configured), the pair is one click to
      // re-set, and stripping keeps sync flowing to pre-field peers without a
      // whole-category schema gate. The receive side restores the local
      // values (universeBuilder/sync.js for universes; ADDITIVE_SERIES_FIELDS
      // for series).
      if (kind === 'universe' || kind === 'series') {
        const { imageMode: _imageMode, imageModelId: _imageModelId, ...noPinRest } = rest;
        if (kind === 'universe') {
          const portableUniverse = stripUniverseCharacterLocalProductionFields(noPinRest);
          const { styleImageRefs: _styleImageRefs, ...universeRest } = portableUniverse;
          return { ...universeRest, ...sanitizeSoftDeleteFields(record) };
        }
        return { ...noPinRest, ...sanitizeSoftDeleteFields(record) };
      }
      if (!includeIssueRunHistory && isPlainObject(rest.stages)) {
        rest.stages = Object.fromEntries(Object.entries(rest.stages).map(([id, stage]) => {
          if (!isPlainObject(stage)) return [id, stage];
          const { runHistory: _runHistory, ...current } = stage;
          return [id, current];
        }));
      }
      return { ...rest, ...sanitizeSoftDeleteFields(record) };
    }
    case 'mediaCollection': {
      // Strip then re-add soft-delete fields at tail so the byte-stable
      // checksum invariant holds regardless of the on-disk key position.
      // Collections have no `ephemeral` field — unlike universe/series,
      // they are always wire-syncable when non-ephemeral (there is no
      // collection-level ephemeral flag), so no ephemeral minimization path.
      //
      // `source` (#3311 provenance: 'auto' vs 'user') is LOCAL-ONLY, stripped
      // here for the same reason as `ephemeral`/`importDraft` above. It drives
      // the grid's card ordering + badge, not record content, and every install
      // derives its own: the creators stamp at mint time and migration 220
      // classifies whatever was already on disk. Emitting it would give an
      // upgraded peer a permanently different `mediaCollections` checksum from a
      // not-yet-upgraded one (whose sanitizer drops the unknown field), which
      // the UI reads as "behind" forever and the 60s snapshot loop re-exchanges
      // every cycle for a merge that can never converge. The alternative —
      // bumping `schemaVersions.mediaCollections` — would pause ALL collection
      // sync between version-mismatched peers over a card-ordering flag. A peer
      // that receives an unstamped record falls back to the marker heuristic in
      // `client/src/lib/mediaCollectionList.js`, exactly as it did before #3311.
      // If provenance ever needs to federate, it needs a schemaVersions bump —
      // do NOT simply stop stripping it here.
      const { deleted: _d, deletedAt: _da, source: _source, primaryInstanceId: _primary, photosAlbumKey: _photosAlbum, ...rest } = record;
      return { ...rest, ...sanitizeSoftDeleteFields(record) };
    }
    case 'author':
    case 'artist':
    case 'album':
    case 'track':
    case 'creativeDirectorProject': {
      // Whole-record LWW like the group below, with ONE machine-local field
      // stripped: `commissionId`, the back-pointer to the Creative Commission
      // whose fire minted this project. It must not travel, for the same reason
      // the commission's own `schedule`/`runs`/`assignment` don't (see the
      // creativeCommission case): a commission federates its BRIEF only and lands
      // DORMANT on the receiver, so only the minting machine runs it. If the
      // back-pointer rode the wire, a peer holding a synced copy of both records
      // would resolve the commission's projects to ANOTHER machine's live work —
      // and pausing or deleting the commission there would park a project whose
      // agent, CoS task, and queued renders are running on the other machine,
      // with no local process to actually stop. Stripping keeps the fan-out
      // machine-local by construction. `mergeProjectRecord` re-attaches the
      // receiver's own value so a remote LWW win can't erase it.
      // A track's bundle supplier grants write access only on this receiver.
      const {
        deleted: _d, deletedAt: _da, commissionId: _c, commissionProduction: _production, commissionOutput: _output, videoExecution: _execution, videoComposition: _composition,
        videoReplica: _replica, peerReplica: _peerReplica, bundledByPeerId: _supplier, ...rest
      } = record;
      return { ...rest, ...sanitizeSoftDeleteFields(record) };
    }
    case 'moodBoard':
    case 'fableLoom':
    case 'writersRoomFolder':
    case 'writersRoomExercise':
    case 'commissionFeedback': {
      // Persona/music/mood-board/FableLoom records: like mediaCollection,
      // no `ephemeral` flag — always wire-syncable when present. Strip-then-tail-
      // re-add the soft-delete pair for byte-stable checksums. The whole record
      // is LWW-overwritten on merge (no item-union), so the wire form converges
      // byte-for-byte and feeds the conflict-journal content hash directly (no
      // scalar narrowing in contentHashForRecord). A moodBoard
      // (name/description/items) follows the same whole-record LWW contract.
      // Writers Room folders + exercises (#1645) are also body-less whole-record
      // LWW kinds with no ephemeral counters — they wire identically (no liveMode
      // A commissionFeedback (#2686: one reaction — commissionId/runId/rating/
      // note/tags/at) is a body-less whole-record LWW record with no local-only
      // fields to strip, so it rides this same group.
      const { deleted: _d, deletedAt: _da, ...rest } = record;
      return { ...rest, ...sanitizeSoftDeleteFields(record) };
    }
    case 'deck': {
      // A deck (#decks) federates as ONE whole-record LWW unit: the deck row
      // plus its full card roster. Three classes of field stay wire-local:
      //  - `imageMode` / `imageModelId` / `promptLlm` are install-capability
      //    pins (the peer may not have that provider configured) — same
      //    contract as musicVideoProject's render pins.
      //  - `completion` is derived from the cards, so shipping it would be a
      //    second source of truth AND a hash that moves with no user edit.
      //  - each card's `id` (a local row id) and `render` (an in-flight media
      //    jobId, meaningless on another machine). `imageRefs` /
      //    `primaryImageRef` DO travel: the push asset manifest carries their
      //    gallery bytes, so the receiver can show the rendered cards.
      // Cards are addressed by their stable roster `key` and sorted by it so
      // the wire form (and the conflict-journal content hash) is byte-stable
      // regardless of local row ordering.
      const { deleted: _d, deletedAt: _da, imageMode: _im, imageModelId: _imi,
        promptLlm: _pl, completion: _c, cards, ...rest } = record;
      const soft = sanitizeSoftDeleteFields(record);
      // A TOMBSTONE carries no roster at all. The sender still holds its cards
      // locally (they survive until the GC sweep so a conflict-journal restore
      // has something to restore), and the receiver's merge deliberately leaves
      // its own roster untouched on a delete — so shipping them would make the
      // deleted deck's content hash depend on whether a given peer ever held
      // the live record, permanently diverging the base hashes of a sender that
      // has cards and a receiver that inserted the tombstone cold.
      if (soft.deleted) return { ...rest, ...soft };
      const wireCards = (Array.isArray(cards) ? cards : [])
        .filter((c) => isNonBlankStr(c?.key))
        .map(({ id: _cid, deckId: _did, render: _r, ...card }) => card)
        .sort((a, b) => a.key.localeCompare(b.key));
      return { ...rest, cards: wireCards, ...soft };
    }
    case 'storyboard': {
      // A storyboard federates as ONE whole-record LWW unit. The only wire-local
      // field is in-flight panel-maker state: a queued/running node carries a
      // media jobId that means nothing on another machine and would read as a
      // run that never finishes there, so it ships as idle with no job ids.
      // Everything authored (recipe, beats, panels, takes — a `sketch:` take as
      // its key only) travels as written.
      const { deleted: _d, deletedAt: _da, beats, ...rest } = record;
      const settled = (state) => (state?.status === 'running' || state?.status === 'queued'
        ? { ...state, status: 'idle', jobIds: [], failedJobIds: [] }
        : state);
      const wireBeats = (Array.isArray(beats) ? beats : []).map((beat) => ({
        ...beat,
        panels: (Array.isArray(beat?.panels) ? beat.panels : []).map((panel) => (panel?.make?.nodes
          ? { ...panel, make: { ...panel.make, nodes: Object.fromEntries(Object.entries(panel.make.nodes).map(([nodeId, state]) => [nodeId, settled(state)])) } }
          : panel)),
      }));
      return { ...rest, beats: wireBeats, ...sanitizeSoftDeleteFields(record) };
    }
    case 'musicVideoProject': {
      // Music Video projects are whole-record LWW, but their image render pin
      // and video backend are install-capability choices: a peer may not have
      // the selected provider configured. Keep those fields wire-local while
      // preserving the rest of videoSettings (model, pacing, generation mode).
      // Stripping also keeps the wire/hash form byte-stable with peers from
      // before these fields shipped, so no schema-version gate is required.
      // `videoSettings.backend` predates the local-pin contract. Keep it on
      // transport for older receivers whose LWW merge still expects it;
      // upgraded receivers strip it before persistence, and content hashing
      // excludes it so local choices never create phantom divergence.
      const projected = stripMusicVideoLocalRenderPins(record, { stripVideoBackend: false });
      const { deleted: _d, deletedAt: _da, ...rest } = projected;
      return { ...rest, ...sanitizeSoftDeleteFields(record) };
    }
    case 'writersRoomWork': {
      // A writersRoomWork is the manifest + decomposed draft-version METADATA in
      // drafts[] (the .md prose bodies ride a separate body manifest). Whole-record
      // LWW like the kinds above, BUT `liveMode.usage` / `liveMode.renderUsage` are
      // LOCAL-ONLY daily-budget counters (per machine, regenerable) — strip them
      // from the wire so (1) they never transit and reset a peer's budget on a
      // whole-record overwrite, and (2) the conflict-journal content hash stays
      // byte-stable across peers regardless of counter state (mirrors the
      // styleImageRefs strip for universes). The user-editable live-mode knobs
      // (enabled/debounceMs/dailyCallBudget/dailyRenderBudget) still sync.
      const { deleted: _d, deletedAt: _da, ...rest } = stripLocalFilmAudioCandidates(record);
      if (rest.liveMode && typeof rest.liveMode === 'object' && !Array.isArray(rest.liveMode)) {
        const { usage: _u, renderUsage: _ru, ...liveModeKnobs } = rest.liveMode;
        rest.liveMode = liveModeKnobs;
      }
      return { ...rest, ...sanitizeSoftDeleteFields(record) };
    }
    case 'creativeCommission': {
      // The commission BRIEF federates (#2686) so a synced reaction attaches to
      // the SAME commission on every peer — but `schedule`, `runs`, `assignment`,
      // `enabled` and the scheduler's slot times are MACHINE-LOCAL and MUST NOT transit: a federated schedule
      // (or enabled flag) would arm/double-run the cron on every peer (the whole
      // reason the commission was machine-local pre-#2686), `runs` is per-machine
      // execution history, and `assignment` pins a provider/model that may not
      // exist on the peer. Strip them; the receiver keeps its OWN values on merge
      // (preserveLocalCommissionFields) and a fresh insert lands dormant. `feedback`
      // never rides here either — it federates as its own `commissionFeedback`
      // record kind. Of a `sketchSet` only `sketchSetWireShape` travels. The LWW key on the wire is the BRIEF clock (`briefUpdatedAt`),
      // NOT the general `updatedAt` (which local-only edits bump) — so a
      // schedule-only edit can't push a stale brief and a delayed brief edit still
      // wins. Whole-record LWW over what remains (id/name/targetAbility/brief/
      // generation/feedbackWindow), hashed in full by contentHashForRecord.
      const { deleted: _d, deletedAt: _da, schedule: _s, runs: _r, assignment: _a,
        feedback: _f, enabled: _e, lastSlotAt: _ls, openSlotAt: _os, sketchSet, briefUpdatedAt: _bu, updatedAt: _ua, ...rest } = record;
      const briefClock = typeof record.briefUpdatedAt === 'string' ? record.briefUpdatedAt
        : (typeof record.updatedAt === 'string' ? record.updatedAt : undefined);
      return {
        ...rest,
        ...(sketchSet ? { sketchSet: sketchSetWireShape(sketchSet) } : {}),
        ...(briefClock ? { updatedAt: briefClock } : {}),
        ...sanitizeSoftDeleteFields(record),
      };
    }
    default:
      return null;
  }
}

/**
 * Wire-safe projection of a top-level state file. The 60s snapshot loop
 * stripped `runs[]` from `universe-builder.json` here inline; centralising it
 * means the per-record push uses the same rule when it bootstraps a peer with
 * the full universe set on first subscribe.
 *
 * Returns `{ kind, data }` so callers can pass the result straight to
 * `computeChecksum` and the receiver-side merge entry points.
 */
export function sanitizeStateForWire(kind, state) {
  if (!state || typeof state !== 'object') return { kind, data: null };
  switch (kind) {
    case 'universe': {
      const universes = Array.isArray(state.universes)
        ? state.universes
            .map((u) => sanitizeRecordForWire('universe', u))
            .filter(Boolean)
        : [];
      // `runs[]` is local LLM run history (transcripts, ephemeral). Each peer
      // keeps its own — never cross the wire.
      return { kind, data: { universes } };
    }
    case 'pipeline': {
      const series = Array.isArray(state.series)
        ? state.series
            .map((s) => sanitizeRecordForWire('series', s))
            .filter(Boolean)
        : [];
      // Cascade ephemeral protection from series to their child issues.
      // `updateSeries` doesn't auto-flip every child issue's `ephemeral` flag
      // when the parent is marked ephemeral, so an unfiltered issues array
      // would leak private issue stages (prose, comic pages, render
      // metadata) even though the parent series itself is filtered out.
      // Build the set of locally-ephemeral series ids by inspecting the
      // raw state.series (NOT the sanitized array — `sanitizeRecordForWire`
      // strips the ephemeral flag on the way out so it can't be used as
      // the gate).
      const ephemeralSeriesIds = Array.isArray(state.series)
        ? new Set(state.series.filter((s) => s?.ephemeral === true).map((s) => s.id))
        : new Set();
      const issues = Array.isArray(state.issues)
        ? state.issues
            .filter((i) => !ephemeralSeriesIds.has(i?.seriesId))
            .map((i) => sanitizeRecordForWire('issue', i))
            .filter(Boolean)
        : [];
      return { kind, data: { series, issues } };
    }
    case 'mediaCollections': {
      const collections = Array.isArray(state.collections)
        ? state.collections
            .map((c) => sanitizeRecordForWire('mediaCollection', c))
            .filter(Boolean)
        : [];
      return { kind, data: { collections } };
    }
    default:
      return { kind, data: null };
  }
}

/** Pending Film audio provider work stays on the install that submitted it. Bound cues travel normally. */
export function stripLocalFilmAudioCandidates(work) {
  if (!Array.isArray(work?.drafts)) return work;
  return { ...work, drafts: work.drafts.map(draft => {
    if (!draft || !Object.hasOwn(draft, 'audioCue')) return draft;
    const { audioCue: _candidate, ...rest } = draft;
    return rest;
  }) };
}
