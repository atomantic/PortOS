/**
 * The classic voice turn this browser is in, named by the server's turn id, so a turn's late events and audio are admitted or dropped by id.
 *
 * The server stamps every event of a turn with its `turnId`. Playback and the
 * voice widget share this one record instead of inferring turn boundaries from
 * event order:
 *
 * - The first event carrying a new id names the current turn. Socket.IO keeps
 *   one socket's events in order, and the server aborts a turn before it starts
 *   the next, so a new id is always the newer turn.
 * - When the user starts a turn (barge-in, a sent message, a submitted
 *   utterance) the record is cleared at once: the turn it replaces is retired,
 *   and its frames still in flight are dropped before the server's cancel
 *   arrives. A retired id never becomes current again.
 * - An event with no id comes from an older server during a rolling update. It
 *   belongs to the current server-named turn, and to nothing while a turn the
 *   user started is waiting for its id.
 *
 * The realtime call has its own reply ids and does not use this record.
 */

// Ids of turns the browser has moved past. Only the last few can still have
// events in flight, so the list stays short.
const RETIRED_LIMIT = 16;
const retiredTurnIds = [];

// `startedBy` says which side opened the record: 'client' when the user began
// a turn the server has not named yet, 'server' once an event named it.
/** @type {{ turnId: string|null, startedBy: 'client'|'server' } | null} */
let currentTurn = null;

const retire = (turnId) => {
  if (!turnId || retiredTurnIds.includes(turnId)) return;
  retiredTurnIds.push(turnId);
  if (retiredTurnIds.length > RETIRED_LIMIT) retiredTurnIds.shift();
};

/** The current turn record; a new object whenever the turn changes, so callers can compare identity. */
export const getVoiceTurn = () => currentTurn;

/** The user started a turn the server has not named yet: retire the current one so its late events are dropped. */
export const beginClientVoiceTurn = () => {
  retire(currentTurn?.turnId);
  currentTurn = { turnId: null, startedBy: 'client' };
  return currentTurn;
};

/**
 * Match a server event's `turnId` to the current turn. A new id becomes the
 * current turn. Returns the current record when the event belongs to it, or
 * null when the event is from a retired turn or arrives without an id while
 * the user's new turn is waiting for one.
 */
export const claimVoiceTurnEvent = (turnId) => {
  if (typeof turnId !== 'string' || !turnId) {
    return currentTurn?.startedBy === 'server' ? currentTurn : null;
  }
  if (currentTurn?.turnId === turnId) return currentTurn;
  if (retiredTurnIds.includes(turnId)) return null;
  retire(currentTurn?.turnId);
  currentTurn = { turnId, startedBy: 'server' };
  return currentTurn;
};
