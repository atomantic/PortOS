/** Inbound live browser-tab view payloads, shared by the view service and the Socket.IO contract catalog. */

import { z } from '../schema/index.js';

const viewId = z.string().uuid();

export const openSchema = z.object({
  viewId,
  targetId: z.string().regex(/^[A-Za-z0-9-]{1,64}$/, 'targetId must be a browser tab id'),
}).strict();

export const ackSchema = z.object({ viewId, seq: z.number().int().positive() }).strict();

export const pauseSchema = z.object({ viewId, paused: z.boolean() }).strict();

export const closeSchema = z.object({ viewId }).strict();

export const takeControlSchema = z.object({
  viewId,
  takeover: z.boolean(),
  takeSeq: z.number().int().positive().optional(),
}).strict();

// Names one grant of control, so what was sent under an earlier grant is refused.
const controlId = z.string().uuid();

export const releaseControlSchema = z.object({ viewId, controlId }).strict();

const LIVE_INPUT_MAX_EVENTS = 64;
const LIVE_INPUT_MAX_TEXT = 10_000;

// Chrome's bits: 1 Alt, 2 Ctrl, 4 Meta, 8 Shift.
const modifiers = z.number().int().min(0).max(15);
// A point in the picture, in the units of the frame's `page`.
const point = { x: z.number().min(-100_000).max(100_000), y: z.number().min(-100_000).max(100_000) };
const button = z.enum(['left', 'middle', 'right']);
const key = {
  key: z.string().min(1).max(32),
  code: z.string().max(32),
  keyCode: z.number().int().min(0).max(65_535),
  location: z.number().int().min(0).max(3),
  modifiers,
};
const distance = z.number().min(-100_000).max(100_000);

const inputEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('move'), ...point, modifiers }).strict(),
  z.object({ type: z.literal('down'), ...point, button, clicks: z.number().int().min(1).max(3), modifiers }).strict(),
  z.object({ type: z.literal('up'), ...point, button, clicks: z.number().int().min(1).max(3), modifiers }).strict(),
  z.object({ type: z.literal('wheel'), ...point, dx: distance, dy: distance, modifiers }).strict(),
  z.object({ type: z.literal('keydown'), ...key }).strict(),
  z.object({ type: z.literal('keyup'), ...key }).strict(),
  z.object({ type: z.literal('text'), text: z.string().min(1).max(LIVE_INPUT_MAX_TEXT) }).strict(),
  z.object({ type: z.literal('release') }).strict(),
]);

export const inputSchema = z.object({
  viewId,
  controlId,
  seq: z.number().int().positive(),
  events: z.array(inputEventSchema).min(1).max(LIVE_INPUT_MAX_EVENTS),
}).strict();

export const navigateTabSchema = z.object({
  viewId,
  controlId,
  action: z.enum(['back', 'forward', 'reload', 'address']),
  url: z.string().max(8192).optional(),
}).strict();
