/**
 * Ledger writes for an accepted Grok Imagine image or video. Shared behavior
 * lives in usage/mediaUsageLedger.js; this binds it to the Grok family and
 * adds the video rows.
 */

import {
  GROK_IMAGINE_IMAGE_MODEL,
  GROK_IMAGINE_VIDEO_MODEL,
} from '../lib/modelPricing.js';
import { createMediaUsageRecorder, usageDayOf } from './usage/mediaUsageLedger.js';

const recorder = createMediaUsageRecorder({
  family: 'grok',
  fallbackProviderId: 'grok',
  label: 'Grok',
  imageModel: GROK_IMAGINE_IMAGE_MODEL,
});

export const grokUsageProviderIdFromList = recorder.providerIdFromList;

export async function recordGrokImageUsage({
  jobId, createdAt, inputImages = 0, providerId = null, repairId = null,
} = {}) {
  return recorder.recordImageUsage({ jobId, createdAt, inputImages, providerId, repairId });
}

/**
 * One accepted video. `images: 1` is the hidden text-to-video base still,
 * recorded as its own image-model row (`video-base:<jobId>`).
 */
export async function recordGrokVideoUsage({
  jobId, createdAt, videoSeconds = 0, images = 0, inputImages = 0, providerId = null,
} = {}) {
  if (!jobId) return;
  const resolved = providerId || await recorder.resolveProviderId();
  const day = await usageDayOf(createdAt);
  await recorder.record(day, {
    providerId: resolved,
    model: GROK_IMAGINE_VIDEO_MODEL,
    messages: 0,
    videoSeconds: Math.max(0, videoSeconds || 0),
    inputImages: Math.max(0, inputImages || 0),
    source: 'measured',
  }, `video:${jobId}`);
  if (images > 0) {
    await recorder.record(day, {
      providerId: resolved,
      model: GROK_IMAGINE_IMAGE_MODEL,
      messages: 0,
      images: 1,
      source: 'measured',
    }, `video-base:${jobId}`);
  }
}
