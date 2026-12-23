/**
 * `BOARD_FOLLOW_UNIVERSE` / `BOARD_NONE` — the mood-board choice sentinels shared by the
 * universe/mood-board style pickers (Code Animation, Creative Commissions).
 */

/**
 * Mood-board choice sentinels shared by every universe/mood-board style picker
 * (`components/media/UniverseMoodBoardPicker.jsx`): follow the universe's
 * linked board, or none. Form-only values — each surface maps them onto its
 * own wire contract. Code Animation persists them in saved drafts, so the
 * values are frozen. Pure and DOM-free so node-side parity tests can import
 * the commission form helpers that use it.
 */
export const BOARD_FOLLOW_UNIVERSE = 'universe';
export const BOARD_NONE = 'none';

// A stored `moodBoardId` (Creative Commissions, World Builder): null follows the universe's board, '' means none.
export function boardChoiceFromRecord(moodBoardId) {
  if (moodBoardId == null) return BOARD_FOLLOW_UNIVERSE;
  return moodBoardId === '' ? BOARD_NONE : moodBoardId;
}

export function boardIdFromChoice(choice) {
  if (choice === BOARD_FOLLOW_UNIVERSE) return null;
  return choice === BOARD_NONE ? '' : choice;
}
