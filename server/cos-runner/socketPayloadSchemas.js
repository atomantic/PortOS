/**
 * Payload schemas for the CoS runner's inbound Socket.IO events.
 *
 * Socket.IO hands a listener whatever the peer sent: `undefined`, a primitive, an array or a
 * function (an ack-only emit). A handler that destructures that value throws a TypeError, and the
 * runner owns live agent PTYs, so each event is checked before it is read. A malformed frame is
 * ignored like any other frame that names no live TUI session.
 */

import { z } from '../lib/schema/index.js';

const TUI_SIGNALS = Object.freeze(['SIGTERM', 'SIGKILL', 'SIGINT']);

export const tuiInputPayloadSchema = z.object({
  sessionId: z.string(),
  data: z.string(),
  // Only a literal `true` counts as a prompt submission; any other value is an ordinary keystroke.
  promptSubmission: z.unknown().optional(),
});

export const tuiResizePayloadSchema = z.object({
  sessionId: z.string(),
  cols: z.number().int().min(1),
  rows: z.number().int().min(1),
});

export const tuiKillPayloadSchema = z.object({
  sessionId: z.string(),
  signal: z.enum(TUI_SIGNALS).default('SIGTERM'),
});
