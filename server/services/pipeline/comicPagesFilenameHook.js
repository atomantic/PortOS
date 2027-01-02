/**
 * Pipeline comic-pages — filename hook.
 *
 * Stamps `filename` onto the matching cover/page record on media-job
 * completion so the UI keeps rendering after mediaJobQueue's 24h archive
 * TTL expires. Panel renders are intentionally NOT handled here —
 * enqueueVisualImage's owner string doesn't encode page/panel position,
 * so the hook can't locate the target. Encode position into that owner
 * before extending this hook to panels.
 *
 * `parsed.variant` ('proof' | 'final') routes the completion to the right
 * slot. Legacy in-flight jobs (no variant in the owner) parse as 'proof'
 * and land via the legacy-jobId fallback below.
 */

import { join } from 'node:path';
import { GALLERY_IMAGE_EXTENSIONS, PATHS, isSafeFilename } from '../../lib/fileUtils.js';
import { parseComicPagesOwner, slotKeyForVariant } from './owners.js';
import { createFilenameHook } from './filenameHookFactory.js';
import { isJobOrItsRetry } from '../mediaJobQueue/jobOrigin.js';
import { buildRenderSlot } from '../../lib/renderSlot.js';
import { getIssue } from './issues.js';
import { fileCoverIntoAutoCollection } from './coverUniverseFiler.js';
import { refreshSeriesCoverImage } from './seriesCoverImage.js';

// Slot record for a legacy in-flight completion (job enqueued before the
// proof/final split). `job.params` carries the originally-requested width
// and height; the rest of the slot shape matches what the new route writes
// at enqueue time.
const legacySlotRecord = (slotKey, job, filename, legacyPrompt) =>
  buildRenderSlot({
    slotKey,
    jobId: job.id,
    filename,
    prompt: legacyPrompt,
    width: job.params?.width,
    height: job.params?.height,
  });

// A new render leaves the legacy root `imageJobId` in place, so a Retry of that
// old job may only land while nothing has been rendered into the slot since.
const ownsLegacyRender = (record, slotKey, job) => isJobOrItsRetry(job, record.imageJobId)
  && (record.imageJobId === job.id || !(record[slotKey]?.jobId || record[slotKey]?.filename));

// A requested canvas is only a hint to some image providers. Stamp the
// decoded dimensions when available, leaving the original request on the job.
async function renderedSize(filename) {
  if (!isSafeFilename(filename, GALLERY_IMAGE_EXTENSIONS)) return null;
  try {
    const { default: sharp } = await import('sharp');
    const info = await sharp(join(PATHS.images, filename)).metadata();
    return info.width && info.height ? { width: info.width, height: info.height } : null;
  } catch {
    // A missing decoder or inaccessible file must not lose the completion.
    return null;
  }
}

const hook = createFilenameHook({
  name: 'comicPages',
  stageId: 'comicPages',
  parseOwner: parseComicPagesOwner,
  prepareStamp: renderedSize,
  applyFilename: (currentStage, parsed, job, filename, size) => {
    const slotKey = slotKeyForVariant(parsed.variant);
    // Cover and backCover share the exact same slot shape, so the
    // stamp/migrate logic is identical — only the field name on
    // `currentStage` differs. Branch on `parsed.target` instead of
    // duplicating two near-identical blocks.
    if (parsed.target === 'cover' || parsed.target === 'backCover') {
      const field = parsed.target;             // 'cover' | 'backCover'
      const record = currentStage?.[field];
      if (!record) return null;
      // New shape: the route stamped { jobId, …, filename: null } into
      // record[slotKey] at enqueue. Only stamp the filename if this job (or
      // one it replaced through Retry) is still the slot's active render — a
      // re-render that landed between enqueue and this event would otherwise
      // be overwritten with the older filename.
      if (isJobOrItsRetry(job, record[slotKey]?.jobId)) {
        return {
          patch: { [field]: { ...record, [slotKey]: { ...record[slotKey], ...size, jobId: job.id, filename } } },
          label: `${field}.${slotKey}`,
        };
      }
      // Legacy shape — pre-split job that wrote record.imageJobId.
      // Stamp the result into the matching new slot AND clear the
      // legacy imageJobId/filename so the UI reads exclusively from
      // the slot.
      if (ownsLegacyRender(record, slotKey, job)) {
        return {
          patch: {
            [field]: {
              ...record,
              [slotKey]: { ...legacySlotRecord(slotKey, job, filename, record.prompt), ...size },
              imageJobId: null,
              filename: null,
            },
          },
          label: `${field}.${slotKey} (migrated)`,
        };
      }
      return null;
    }
    const pages = Array.isArray(currentStage?.pages) ? currentStage.pages : [];
    const page = pages[parsed.pageIndex];
    if (!page) return null;
    const nextPages = [...pages];
    if (isJobOrItsRetry(job, page[slotKey]?.jobId)) {
      nextPages[parsed.pageIndex] = {
        ...page,
        [slotKey]: { ...page[slotKey], ...size, jobId: job.id, filename },
      };
      return { patch: { pages: nextPages }, label: `page${parsed.pageIndex}.${slotKey}` };
    }
    if (ownsLegacyRender(page, slotKey, job)) {
      // Same migration pattern as cover, but pages have a pass-through
      // sanitizer — divergent legacy field names would be missed here, so
      // the clear is inlined for visibility rather than hidden in a helper.
      nextPages[parsed.pageIndex] = {
        ...page,
        [slotKey]: { ...legacySlotRecord(slotKey, job, filename, page.prompt), ...size },
        imageJobId: null,
        filename: null,
      };
      return { patch: { pages: nextPages }, label: `page${parsed.pageIndex}.${slotKey} (migrated)` };
    }
    return null;
  },
  // Post-stamp side effect: when an issue COVER or BACK-COVER render
  // commits, file the image into the owning universe's media collection.
  // Panels are excluded — the universe bucket is for poster-style artwork,
  // not every interior frame. Gating on `onStamped` (rather than a parallel
  // mediaJobEvents listener) means stale renders that the `applyFilename`
  // skipped because the slot's active jobId changed AND failed writes both
  // skip filing automatically — there's a single success path.
  onStamped: async ({ parsed, filename }) => {
    if (parsed.target !== 'cover' && parsed.target !== 'backCover') return;
    const issue = await getIssue(parsed.issueId).catch(() => null);
    if (!issue?.seriesId) return;
    await fileCoverIntoAutoCollection({ seriesId: issue.seriesId, filename });
    // Refresh the series' list thumbnail. Only a FRONT cover render can change
    // it (the thumbnail derives from front covers, never back covers), so a
    // back-cover landing skips the recompute + its issue scan. The recompute
    // no-ops the write when the chosen cover is unchanged.
    if (parsed.target === 'cover') await refreshSeriesCoverImage(issue.seriesId);
  },
});

export function initComicPagesFilenameHook() {
  hook.init();
}

export const __testing = hook.__testing;
