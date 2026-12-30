import { FILM_SHOT_REFERENCE_LIMIT } from '../../../../../server/lib/film/shotFrames.js';

const NOT_SENT = { missing: 'file missing', unsupported: 'not sent', 'stills-only': 'sent with frames only' };

/**
 * The cast, environment and object pictures one kind of render sends, as `ShotReferences` takes them. `picks` is the saved
 * list, null for automatic; `automatic` is what the preview sends then. `cast` is `useFilmPromptCast`'s answer, and `skipped`
 * the preview's list of pictures this renderer leaves behind. `onSave(list | null)` saves with the shot.
 */
export function filmReferences({ label, picks = null, automatic = [], autoText, resetLabel = 'Back to auto', cast, skipped = [], unsentText = 'This renderer does not take every reference. Choose another to send them all.', moodBoardId = null, limit = FILM_SHOT_REFERENCE_LIMIT, disabled = false, onSave }) {
  const offers = cast?.references ?? [];
  const auto = picks === null;
  const chosen = auto
    ? automatic.map((reference) => offers.find((offer) => offer.filename === reference.filename) ?? reference) : picks;
  const others = offers.filter((offer) => !chosen.some((reference) => reference.filename === offer.filename));
  const full = chosen.length >= limit;
  const save = (list) => onSave(list.map(({ filename, name, role }) => ({ filename, name, ...(role ? { role } : {}) })));
  const add = (reference) => { if (!chosen.some((item) => item.filename === reference.filename)) save([...chosen, reference]); };
  const reasons = new Map(skipped.map((reference) => [reference.filename, NOT_SENT[reference.reason]]));
  const unsent = chosen.some((reference) => reasons.get(reference.filename) === NOT_SENT.unsupported);
  return {
    label, disabled, auto, autoText,
    reset: { label: resetLabel, onReset: () => onSave(null) },
    items: chosen.map((reference) => ({
      id: reference.filename, filename: reference.filename, name: reference.name, note: reasons.get(reference.filename),
      removeLabel: `Remove reference ${reference.name}`, onRemove: () => save(chosen.filter((item) => item.filename !== reference.filename)),
    })),
    add: others.length > 0 ? {
      label: 'Add reference', pickerLabel: `${label} to add`, disabled: full,
      offers: others.map((offer) => ({ id: offer.filename, imageId: offer.filename, label: offer.name, role: offer.role })),
      onAdd: ({ id }) => add(others.find((offer) => offer.filename === id)),
    } : null,
    gallery: {
      moodBoardId, disabled: full, excluded: chosen.map((reference) => reference.filename),
      onAdd: ({ filename }) => add({ filename, name: filename }),
    },
    notices: [
      offers.length === 0 && (cast?.status ?? 'ready') === 'ready'
        && { id: 'no-cast', text: 'Link characters, places and objects in this film\'s Cast tab to pick them here.' },
      unsent && { id: 'unsent', role: 'status', tone: 'warning', text: unsentText },
    ],
  };
}
