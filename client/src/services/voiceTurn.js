/**
 * The classic voice turn this browser is in, named by its turn id, so a turn's late events and audio are admitted or dropped by id.
 *
 * The server stamps every event of a turn with its `turnId`. Playback and the
 * voice widget share this one record instead of inferring turn boundaries from
 * event order:
 *
 * - The browser names each turn it submits and sends the id with the request;
 *   the server runs the turn under that id. A request the user replaced before
 *   any of its events arrived is therefore retired by id too.
 * - When the user starts a turn (barge-in, a sent message, a submitted
 *   utterance) the record is cleared at once: the turn it replaces is retired,
 *   and its frames still in flight are dropped before the server's cancel
 *   arrives. A retired id never becomes current again.
 * - An event with an id the browser did not submit (a turn another surface
 *   started on this socket, or an older server that names turns itself) names
 *   the current turn. Socket.IO keeps one socket's events in order, and the
 *   server aborts a turn before it starts the next, so a new id is the newer turn.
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
// a turn (named once it is submitted), 'server' when a server event named it.
/** @type {{ turnId: string|null, startedBy: 'client'|'server' } | null} */
let currentTurn = null;

const retire = (turnId) => {
  if (!turnId || retiredTurnIds.includes(turnId)) return;
  retiredTurnIds.push(turnId);
  if (retiredTurnIds.length > RETIRED_LIMIT) retiredTurnIds.shift();
};

/** The current turn record; a new object whenever the turn changes, so callers can compare identity. */
export const getVoiceTurn = () => currentTurn;

/** The user started a turn that is not submitted yet: retire the current one so its late events are dropped. */
export const beginClientVoiceTurn = () => {
  retire(currentTurn?.turnId);
  currentTurn = { turnId: null, startedBy: 'client' };
  return currentTurn;
};

// Not crypto.randomUUID: that exists only in secure contexts, and PortOS is
// often opened over plain HTTP on the private network.
let submitSeq = 0;
const newTurnId = () => `c${Date.now().toString(36)}${(++submitSeq).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** Name a turn the browser is about to submit, retiring the current one; send the returned id with the request. */
export const submitClientVoiceTurn = () => {
  retire(currentTurn?.turnId);
  currentTurn = { turnId: newTurnId(), startedBy: 'client' };
  return currentTurn.turnId;
};

/** An older server's transcript carries no id: it still starts the turn its untagged events belong to. */
export const beginUntaggedServerVoiceTurn = () => {
  retire(currentTurn?.turnId);
  currentTurn = { turnId: null, startedBy: 'server' };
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
