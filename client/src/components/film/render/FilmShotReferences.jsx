import { useState } from 'react';
import { FILM_SHOT_REFERENCE_LIMIT } from '../../../../../server/lib/film/shotFrames.js';
import GalleryImagePicker from '../../imageGen/GalleryImagePicker.jsx';
import ShotReferenceChip from '../../shotStudio/ShotReferenceChip.jsx';
import ShotReferencePicker from '../../shotStudio/ShotReferencePicker.jsx';

const NOT_SENT = { missing: 'file missing', unsupported: 'not sent', 'stills-only': 'sent with frames only' };

/**
 * The cast, environment and object pictures one kind of render sends. `picks` is the saved list, null for automatic;
 * `automatic` is what the preview sends then. `offers` is the film's cast library (`GET /works/:id/cast`), and `skipped`
 * the preview's list of pictures this renderer leaves behind. `onSave(list | null)` saves with the shot.
 */
export default function FilmShotReferences({ label, picks = null, automatic = [], automaticText, resetLabel = 'Back to auto', offers = [], offersStatus = 'ready', skipped = [], unsentText = 'This renderer does not take every reference. Choose another to send them all.', moodBoardId = null, limit = FILM_SHOT_REFERENCE_LIMIT, disabled = false, onSave }) {
  const [open, setOpen] = useState(null);
  const auto = picks === null;
  const chosen = auto
    ? automatic.map((reference) => offers.find((offer) => offer.filename === reference.filename) ?? reference) : picks;
  const others = offers.filter((offer) => !chosen.some((reference) => reference.filename === offer.filename));
  const full = chosen.length >= limit;
  const save = (list) => onSave(list.map(({ filename, name, role }) => ({ filename, name, ...(role ? { role } : {}) })));
  const add = (reference) => { if (!chosen.some((item) => item.filename === reference.filename)) save([...chosen, reference]); };
  const reasons = new Map(skipped.map((reference) => [reference.filename, NOT_SENT[reference.reason]]));
  const unsent = chosen.some((reference) => reasons.get(reference.filename) === NOT_SENT.unsupported);

  return (
    <div role="group" aria-label={label} className="space-y-1">
      <div className="flex flex-wrap items-center gap-x-2 text-[11px] text-port-text-muted">
        <span className="font-medium text-port-text">{label}</span>
        {auto ? <span>{automaticText}</span> : (
          <button type="button" className="underline pointer-coarse:min-h-11" disabled={disabled} onClick={() => onSave(null)}>{resetLabel}</button>
        )}
      </div>
      <ul className="flex flex-wrap gap-1">
        {chosen.map((reference) => (
          <ShotReferenceChip key={reference.filename} filename={reference.filename} name={reference.name} note={reasons.get(reference.filename)}
            removeLabel={`Remove reference ${reference.name}`} disabled={disabled}
            onRemove={() => save(chosen.filter((item) => item.filename !== reference.filename))} />
        ))}
        {others.length > 0 && (
          <li><button type="button" className="port-studio-btn" disabled={disabled || full} onClick={() => setOpen('cast')}>Add reference</button></li>
        )}
        <li><button type="button" className="port-studio-btn" disabled={disabled || full} onClick={() => setOpen('gallery')}>From gallery</button></li>
      </ul>
      {offers.length === 0 && offersStatus === 'ready' && (
        <p className="text-[11px] text-port-text-muted">Link characters, places and objects in this film&apos;s Cast tab to pick them here.</p>
      )}
      {unsent && <p role="status" className="text-[11px] text-port-warning">{unsentText}</p>}
      <ShotReferencePicker open={open === 'cast'} label={`${label} to add`} onClose={() => setOpen(null)}
        references={others.map((offer) => ({ id: offer.filename, imageId: offer.filename, label: offer.name, role: offer.role }))}
        tileProps={(tile) => ({ onClick: () => { add(others.find((offer) => offer.filename === tile.id)); setOpen(null); } })} />
      <GalleryImagePicker open={open === 'gallery'} onClose={() => setOpen(null)} moodBoardId={moodBoardId} allowUpload
        excluded={chosen.map((reference) => reference.filename)}
        onSelect={(item) => { if (item?.filename) add({ filename: item.filename, name: item.filename }); }} />
    </div>
  );
}
