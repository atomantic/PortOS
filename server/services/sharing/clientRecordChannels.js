/**
 * Every record kind the services announce through `recordEvents.js`, and where
 * the server tells clients about it. A kind is either forwarded on a client
 * channel (`RECORD_KIND_CHANNELS` in domainBridges.js, payload `{ id }`) or listed in
 * `NO_CLIENT_CHANNEL` with the reason no page needs one. Adding a kind to
 * neither fails the record-kind guard, so a page can never silently miss a
 * change because the bridge dropped the event.
 */

// Kinds forwarded on a client channel. The kind → channel map lives in
// socket/domainBridges.js (the socket event inventory reads channel names from
// the file that emits them); the guard keeps the two in step.
export const CHANNELED_RECORD_KINDS = Object.freeze([
  'creativeDirectorProject', 'creativeCommission', 'storyboard', 'series', 'universe', 'musicVideoProject',
  'deck', 'mediaCollection', 'moodBoard', 'track', 'album', 'artist', 'author',
]);

export const NO_CLIENT_CHANNEL = Object.freeze({
  writersRoomWork: 'Writers Room loads a work when it opens and the work is edited from one tab; no page follows another writer.',
  writersRoomFolder: 'Folders change only from the Writers Room tree the user is editing, which applies its own responses.',
  writersRoomExercise: 'Exercises are read when their page opens and have no live view.',
  fableLoom: 'FableLoom pages follow the run events on the fableloom channels, not the record.',
  commissionFeedback: 'Feedback is read with its commission, whose own change already emits commission:changed.',
});

export const RECORD_KINDS = Object.freeze([
  ...CHANNELED_RECORD_KINDS,
  ...Object.keys(NO_CLIENT_CHANNEL),
]);

const KNOWN_KINDS = new Set(RECORD_KINDS);

export const isKnownRecordKind = (kind) => KNOWN_KINDS.has(kind);
