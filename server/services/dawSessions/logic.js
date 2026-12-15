/** Build DAW session records and validate mutations against the current routing graph. */
import { dawSessionSchema } from '../../lib/daw/dawValidation.js';
import { validateRequest } from '../../lib/validateRequest.js';

export function buildSession(input, { id, now }) {
  return { ...validateRequest(dawSessionSchema, input), id, createdAt: now, updatedAt: now, deleted: false };
}

export function applySessionPatch(current, change) {
  const { id, createdAt, updatedAt: _updatedAt, deleted, ...fields } = current;
  const patch = typeof change === 'function' ? change(current) : change;
  return { ...validateRequest(dawSessionSchema, { ...fields, ...patch }), id, createdAt, updatedAt: new Date().toISOString(), deleted };
}

export const sessionSummary = ({ id, title, trackId, bpm, bars, timeSignature, lanes, createdAt, updatedAt }) => ({
  id, title, trackId, bpm, bars, timeSignature, laneCount: lanes.length, createdAt, updatedAt,
});
