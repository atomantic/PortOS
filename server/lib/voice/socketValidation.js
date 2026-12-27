/**
 * Inbound Voice Socket.IO payload schemas shared by the voice handlers and the contract catalog.
 *
 * Size and string caps stay in the handlers, which truncate rather than refuse; these schemas fix
 * the shape. Binary audio payloads (`voice:turn`, `voice:call:audio`) are not representable here and
 * keep their byte-length checks in `sockets/voice/audioFrames.js`.
 */

import { z } from '../schema/index.js';

export const voiceTextSchema = z.object({
  text: z.union([z.string(), z.number()]),
  source: z.enum(['voice', 'text']).optional(),
  turnId: z.string().optional(),
});

export const voiceInterruptSchema = z.object({ bargeIn: z.boolean().nullish() });

export const voiceDictationSetSchema = z.object({
  enabled: z.boolean(),
  date: z.string().nullish(),
});

// `elements` entries are filtered one by one in the handler so a single malformed DOM node
// does not discard the rest of the page index.
export const voiceUiIndexSchema = z.object({
  path: z.string().nullish(),
  title: z.string().nullish(),
  elements: z.array(z.unknown()),
  text: z.string().nullish(),
  textOnDemand: z.boolean().nullish(),
  privateOmitted: z.boolean().optional(),
});

export const voiceScreenshotResultSchema = z.object({
  requestId: z.string(),
  dataUrl: z.string().nullable().optional(),
  signature: z.array(z.unknown()).optional(),
  name: z.string().optional(),
  privateOmitted: z.boolean().optional(),
});

export const voiceUiReadResponseSchema = z.object({
  requestId: z.string(),
  text: z.string().nullable(),
  privateOmitted: z.boolean().optional(),
});

export const voiceImageAttachSchema = z.object({
  id: z.string(),
  dataUrl: z.string(),
  source: z.enum(['upload', 'tab']),
  name: z.string().optional(),
});

export const voiceImageRemoveSchema = z.object({ id: z.string() });
export const voiceVisionStateSchema = z.object({ live: z.boolean() });
export const voiceDebugTimingSchema = z.object({ enabled: z.boolean() });
