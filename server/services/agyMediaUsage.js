/**
 * Ledger writes for an accepted Antigravity Image Gen image. Shared behavior
 * lives in usage/mediaUsageLedger.js; this binds it to the Antigravity family.
 */

import { AGY_IMAGEGEN_IMAGE_MODEL } from '../lib/image/imageGenCapabilities.js';
import { createMediaUsageRecorder } from './usage/mediaUsageLedger.js';

const recorder = createMediaUsageRecorder({
  family: 'agy',
  fallbackProviderId: 'antigravity-cli',
  label: 'Antigravity',
  imageModel: AGY_IMAGEGEN_IMAGE_MODEL,
});

export const agyUsageProviderIdFromList = recorder.providerIdFromList;
export const recordAgyImageUsage = recorder.recordImageUsage;
