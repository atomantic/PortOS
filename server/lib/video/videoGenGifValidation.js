/** Validate the bounded trim, dimensions, and playback settings for a GIF export. */

import { z } from '../schema/index.js';
import { GIF_LIMITS } from '../gifExportSpec.js';

const range = (key) => z.number().min(GIF_LIMITS[key][0]).max(GIF_LIMITS[key][1]);
export const gifExportSchema = z.strictObject({
  startSec: range('startSec').optional(),
  durationSec: range('durationSec').optional(),
  width: range('width').int().optional(),
  fps: range('fps').int().optional(),
});
