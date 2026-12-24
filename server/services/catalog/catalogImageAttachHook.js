/**
 * Catalog image-attach hook (issue #1359).
 *
 * Subscribes to mediaJobEvents and, for each completed image job that carries
 * `params.catalogAttach.ingredientId`, attaches the rendered filename onto that
 * catalog ingredient — server-side, independent of any mounted client. This is
 * the durable counterpart to the catalog ingredient editor's mounted `onFilename`
 * callback: a long-running local/Codex render that completes after the user has
 * navigated away, refreshed, or switched ingredients still lands a portrait or
 * reference row (previously the image reached the media library but no row was
 * ever created, so the attachment was silently lost).
 *
 * Decision mirrors the client's optimistic path (`handleGeneratedImage`): the
 * first image becomes the portrait, later ones attach as references — unless an
 * explicit `kind` was requested. Idempotent against the client path: both
 * decide under the ingredient's row lock (`attachGeneratedMedia`, #13833), and
 * when the filename is already attached (the still-mounted client won the race)
 * the hook is a no-op, so the same render never lands as both portrait AND reference.
 *
 * The shared completion-hook scaffold (tag-decode, per-ingredient
 * serialization, best-effort error handling, idempotent init/reset) lives in
 * `createMediaJobImageHook` (#1791) — this file is just the catalog-specific
 * config plus the portrait newest-render-wins guard below. Mounted once at
 * server boot from server/index.js (after the media job queue is running).
 */

import { effectiveJobPrompt } from '../../lib/federatedMediaWire.js';
import { assertCatalogIdentityWritable } from '../catalogDB/identityAccess.js';

import { createMediaJobImageHook } from '../mediaJobImageHook.js';
import { attachGeneratedMedia, getIngredient, updateMediaLibrary } from './catalogDB.js';
import { catalogEvents } from './catalogEvents.js';
import { readImageGenerationMetadata } from './catalogMedia.js';
import { createNewestWinsGuard } from '../../lib/createNewestWinsGuard.js';

// Newest-render-wins for the PORTRAIT slot only (#1791). The per-ingredient
// serialize already stops two concurrent renders from clobbering each other,
// but an OLDER render completing AFTER a newer portrait (e.g. an out-of-order
// Codex regenerate) would still demote the newer one. Unlike the scene-frame
// hooks — which drop a stale render outright — catalog references are additive,
// so instead of losing the image we file a stale would-be-portrait as a
// reference. Keyed per ingredient; absent `queuedAt` is never stale, so the
// guard is inert for renders the queue didn't timestamp.
const portraitGuard = createNewestWinsGuard();

// Resolve the render onto the ingredient. Returns the kind attached
// ('portrait' | 'reference'), 'metadata-updated' when an existing row changes,
// 'duplicate' when the client already filed it without a metadata change,
// 'gone' when the target ingredient no longer exists, or throws on a real DB
// error (caught by the factory).
async function attachGeneratedImage({ ingredientId, kind, role, library, filename, queuedAt, job, inspect }) {
  await assertCatalogIdentityWritable(ingredientId);
  // The ingredient can be deleted between enqueue and completion (a render
  // outlives its editor by minutes). `getIngredient` filters `deleted = false`,
  // so this skips a hard-deleted ingredient (FK would throw) AND a soft-deleted
  // one (FK is satisfied — attaching would silently file media onto a tombstone
  // and fan those rows to peers via sync_sequence).
  if (!(await getIngredient(ingredientId))) return 'gone';
  // A role-tagged render (a reference sheet, `sheet:<variant>`) is always a
  // reference: it must never take the portrait slot. Otherwise explicit kind
  // wins; else auto: first image → portrait, later → reference (the same
  // decision the mounted client's optimistic attach requests).
  const mediaRole = typeof role === 'string' && role.trim() ? role.trim() : null;
  let target = mediaRole ? 'reference'
    : kind === 'portrait' || kind === 'reference' ? kind : 'auto';
  // A stale would-be-portrait must not demote a newer portrait. Keep the image
  // as a reference rather than dropping it (references are additive).
  if (target !== 'reference' && portraitGuard.isStale(ingredientId, queuedAt)) target = 'reference';
  let inspectionLibrary = null;
  if (inspect === true) {
    const inspection = await import('../imageRenderInspection.js').then(async ({ reviewRenderedImage }) => {
      const { resolvePlateReviewer } = await import('../musicVideo/plateReview.js');
      return reviewRenderedImage({ inputs: { imageId: filename, planPrompt: effectiveJobPrompt(job) },
        reviewer: await resolvePlateReviewer({}), source: 'catalog-sheet-inspection' });
    }).catch(() => ({ verdict: 'unreviewed', discrepancy: 'Vision inspection unavailable or incomplete. Review this sheet before using it.' }));
    // An advisory (local-model) reviewer's lone render-quality fail is a hint, not a rejection.
    const advisoryOnly = inspection.advisory === true && inspection.verdict === 'mismatch'
      && inspection.checks?.filter((c) => c.status === 'fail').every((c) => c.id === 'render-quality');
    inspectionLibrary = { review: { status: inspection.verdict === 'pass' ? 'good' : inspection.verdict === 'mismatch' && !advisoryOnly ? 'bad' : 'unreviewed',
      feedback: inspection.discrepancy || 'Vision: matches the saved prompt; no rendering defect found.' } };
  }
  const metadata = await readImageGenerationMetadata(filename);
  // attachGeneratedMedia re-reads the live kinds under the ingredient lock and
  // leaves an existing row (the client won, under any kind) untouched. With a
  // library tag, a revived tombstone keeps its fields; lineage is filled below.
  const result = await attachGeneratedMedia(ingredientId, filename, {
    kind: target,
    ...(queuedAt ? { queuedAt } : {}),
    ...(mediaRole ? { role: mediaRole } : {}),
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    ...((library || inspectionLibrary) ? { library: { ...library, ...inspectionLibrary }, preserveExistingOnConflict: true } : {}),
  });
  // The client's optimistic attach is not seen by the guard. Record a portrait
  // either path filed so a later OLDER portrait render is treated as stale.
  if (result.kind === 'portrait') portraitGuard.mark(ingredientId, queuedAt);
  const needsMetadata = library && !result.media?.library?.derivedFrom;
  if (needsMetadata) await updateMediaLibrary(ingredientId, filename, result.kind, library, { preserveExisting: true });
  // Preserve a director's rating if the mounted editor already reviewed this file.
  if (inspectionLibrary && !result.attached) await updateMediaLibrary(ingredientId, filename, result.kind, inspectionLibrary, { preserveExisting: true });
  if (result.attached) return result.kind;
  return needsMetadata || inspectionLibrary ? 'metadata-updated' : 'duplicate';
}

const hook = createMediaJobImageHook({
  label: 'catalog image-attach',
  initLog: '🏷️ Catalog image-attach hook initialized',
  tagKey: 'catalogAttach',
  identify: (tag) => (typeof tag?.ingredientId === 'string' && tag.ingredientId
    ? { ingredientId: tag.ingredientId }
    : null),
  // Keeps the portrait guard's read and mark ordered per ingredient; the
  // database lock in attachGeneratedMedia also covers the client's attach.
  serializeKey: ({ ingredientId }) => ingredientId,
  describe: ({ ingredientId }) => ingredientId,
  attach: async ({ ingredientId, tag, filename, queuedAt, job }) => {
    const status = await attachGeneratedImage({
      ingredientId, kind: tag.kind, role: tag.role, library: tag.library, filename, queuedAt, job, inspect: tag.inspect,
    });
    // A surface map (#25639) is checked against its view image once it is filed.
    if (typeof tag.surfaceMap === 'string' && status !== 'gone') {
      // A map is not a picture to browse: keep it out of Media History, the pickers and collections.
      const { setImageHidden } = await import('../imageGen/localGallery.js');
      await setImageHidden(filename, true).catch((error) => {
        console.log(`⚠️ ${tag.surfaceMap} map ${filename} left visible: ${error.message}`);
      });
      const { checkCatalogSurfaceMap } = await import('./catalogSurfaceMaps.js');
      // A check that cannot run leaves the map unchecked; it must not block the filing below.
      const check = await checkCatalogSurfaceMap(ingredientId, filename).catch((error) => {
        console.log(`⚠️ ${tag.surfaceMap} map ${filename} left unchecked: ${error.message}`);
        return null;
      });
      if (check) console.log(`🧭 ${tag.surfaceMap} map ${filename} ${check.ok ? 'passed' : `failed: ${check.reasons.join(' ')}`}`);
    }
    // A made view image (#25619) takes its slot when the slot is still empty.
    if (typeof tag.viewSlot === 'string' && status !== 'gone') {
      const { claimEmptyViewSlot } = await import('./catalogSurfaceMaps.js');
      const claimed = await claimEmptyViewSlot(ingredientId, filename, tag.viewSlot).catch((error) => {
        console.log(`⚠️ ${tag.viewSlot} view ${filename} left unassigned: ${error.message}`);
        return false;
      });
      if (claimed) console.log(`🧭 ${tag.viewSlot} view ${filename} filed in its slot`);
    }
    // A comparison sheet also lands on the partner, and each record gets its own half.
    const partnerId = typeof tag.comparison?.partnerId === 'string' ? tag.comparison.partnerId : null;
    if (partnerId && status !== 'gone') {
      const { publishComparisonSheet } = await import('./catalogComparisonSheet.js');
      const published = await publishComparisonSheet({ ingredientId, partnerId, filename,
        metadata: await readImageGenerationMetadata(filename), derivedFrom: tag.library?.derivedFrom ?? null });
      if (published) {
        console.log(`🏷️ comparison sheet ${filename} → partner ${partnerId.slice(0, 8)}, halves ${published.left} / ${published.right}`);
        catalogEvents.emit('primitive-changed', { ingredientId: partnerId });
        catalogEvents.emit('primitive-changed', { ingredientId });
      }
    }
    return status;
  },
  onAttached: ({ ingredientId, filename }, status) => {
    if (status === 'portrait' || status === 'reference' || status === 'metadata-updated') {
      console.log(`🏷️ catalog ingredient ${ingredientId.slice(0, 8)} ← ${status} ${filename}`);
      catalogEvents.emit('primitive-changed', { ingredientId });
    }
  },
});

export function initCatalogImageAttachHook() {
  hook.init();
}

// A completed render is usable only after its attachment, view assignment and map check finish.
export const catalogImagesSettled = hook.settled;

// Test-only reset — also clears the portrait guard the factory doesn't own.
export const __testing = {
  reset: () => {
    hook.__testing.reset();
    portraitGuard.clear();
  },
  settled: hook.__testing.settled,
};
