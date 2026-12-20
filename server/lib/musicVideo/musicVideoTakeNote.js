/**
 * The director's note on a shot slot's last take, sent with the slot's next render (#24578).
 *
 * A note saved on a take ("Note what to change on the next attempt") rides that slot's next
 * render as the labeled `take-note` addition (musicVideoShotPrompt.js), so the render that
 * follows a rejection is not made from the same prompt.
 */

const SLOT_TAKE_KIND = Object.freeze({ start: 'image', end: 'endImage', clip: 'video' });

/**
 * The note on the newest take of a slot (`start`, `end` or `clip`), or ''. A newer take with no
 * note means no note: the director's remark belonged to the take it was written on. Motion
 * references are scaffolding for another shot's render, so they never count as the slot's take.
 */
export function slotTakeNote(scene, slot) {
  const kind = SLOT_TAKE_KIND[slot];
  const takes = Array.isArray(scene?.takes) ? scene.takes.filter((take) => take?.kind === kind && take.use !== 'motion-reference') : [];
  // Takes are appended in order; a later entry wins a createdAt tie.
  const newest = takes.reduce((best, take) => (!best || String(take.createdAt || '') >= String(best.createdAt || '') ? take : best), null);
  return typeof newest?.note === 'string' ? newest.note.trim() : '';
}
