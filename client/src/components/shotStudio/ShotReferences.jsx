// The pictures a frame or clip render sends: a chip for each with what stays behind, and the pickers they are added from.

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Plus, X } from '../icons';
import GalleryImagePicker from '../imageGen/GalleryImagePicker.jsx';
import MediaImage from '../MediaImage';
import InfoTooltip from '../ui/InfoTooltip';
import { ShotNotices } from './ShotFormParts.jsx';
import ShotReferenceChip from './ShotReferenceChip.jsx';
import ShotReferencePicker from './ShotReferencePicker.jsx';

const LONG_PRESS_MS = 450;

/** One reference shown large: hovering it with a mouse, or long-pressing it on a phone. */
function useLargePreview() {
  const [shown, setShown] = useState(null);
  const timer = useRef(null);
  const held = useRef(false);
  useEffect(() => () => clearTimeout(timer.current), []);
  return {
    shown,
    close: () => setShown(null),
    surface: (picture) => ({
      onPointerEnter: (event) => { if (event.pointerType === 'mouse') setShown(picture); },
      onPointerLeave: (event) => {
        clearTimeout(timer.current);
        if (event.pointerType === 'mouse') setShown((current) => (current?.id === picture.id ? null : current));
      },
      onPointerDown: (event) => {
        if (event.pointerType === 'mouse') return;
        held.current = false;
        clearTimeout(timer.current);
        timer.current = setTimeout(() => { held.current = true; setShown(picture); }, LONG_PRESS_MS);
      },
      onPointerUp: () => clearTimeout(timer.current),
      onPointerCancel: () => clearTimeout(timer.current),
      onContextMenu: (event) => event.preventDefault(),
    }),
    // A long-press only previews: the tap it ends with does not add or remove.
    unlessHeld: (action) => () => {
      if (held.current) { held.current = false; return; }
      action();
      setShown(null);
    },
  };
}

function LargePreview({ picture, onClose }) {
  const file = encodeURIComponent(picture.filename);
  return (
    <figure aria-label={`Preview of ${picture.name}`} className="relative space-y-1 rounded border border-port-border bg-port-bg p-1">
      <MediaImage src={`/data/images/${file}`} fallbackSrc={`/data/image-refs/${file}`} alt="" className="max-h-[60vh] w-full rounded bg-port-bg object-contain" />
      <figcaption className="pr-10 text-xs text-port-text">
        {picture.name}
        {picture.detail && <span className="block text-port-text-muted">{picture.detail}</span>}
      </figcaption>
      <button type="button" onClick={onClose} aria-label="Close preview"
        className="absolute bottom-1 right-1 inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded hover:bg-port-border pointer-fine:sm:min-h-[32px] pointer-fine:sm:min-w-[32px]">
        <X size={14} aria-hidden="true" />
      </button>
    </figure>
  );
}

function ReferencesHeader({ title, help, auto, autoText, reset, disabled }) {
  return (
    <div className="flex flex-wrap items-center gap-x-2 text-[11px] text-port-text-muted">
      <span className="font-medium text-port-text">{title}</span>
      {help && <InfoTooltip label={help.label} placement="below" align="start" width={300}>{help.text}</InfoTooltip>}
      {auto ? <span>{autoText}</span> : (
        <span className="inline-flex items-center">
          <button type="button" className="underline pointer-coarse:min-h-11" disabled={disabled} title={reset.help?.text} onClick={reset.onReset}>{reset.label}</button>
          {reset.help && <InfoTooltip label={reset.help.label} placement="below" align="start" width={260}>{reset.help.text}</InfoTooltip>}
        </span>
      )}
    </div>
  );
}

/**
 * `references` is `{ label, title?, help?, disabled?, auto, autoText, reset, above?, items, add?, gallery?, notices?, footnote? }`:
 * - `label` names the group and `title` is what it shows. `help` and `reset.help` are `{ label, text }`.
 * - `auto` is the automatic list, said by `autoText`. Otherwise `reset` (`{ label, onReset, help? }`) puts it back.
 * - `items` are `{ id, filename, name, note?, detail?, removeLabel?, onRemove? }`. `note` says why one is not sent.
 * - `add` offers more: `{ label, pickerLabel, hint?, title?, disabled?, offers, onAdd(offer) }`, each offer `{ id, imageId, label, role?, note? }`.
 * - `gallery` adds any saved picture: `{ moodBoardId?, disabled?, excluded, onAdd(item) }`.
 * - `above` and `notices` are `ShotNotices`, and `footnote` is `{ summary, text }`.
 * `target` moves the group into another element, such as a references column beside the form.
 */
export default function ShotReferences({ references, target = null }) {
  const { label, title = label, help, disabled = false, auto, autoText, reset, above, items, add, gallery, notices, footnote } = references;
  const [open, setOpen] = useState(null);
  const large = useLargePreview();
  const adding = open === 'add' && Boolean(add) && !add.disabled;
  const close = () => { setOpen(null); large.close(); };
  const preview = large.shown && <LargePreview picture={large.shown} onClose={large.close} />;
  const group = (
    <div role="group" aria-label={label} className="min-w-0 space-y-1">
      <ReferencesHeader title={title} help={help} auto={auto} autoText={autoText} reset={reset} disabled={disabled} />
      <ShotNotices notices={above} />
      <ul className="flex flex-wrap gap-1">
        {items.map((item) => (
          <ShotReferenceChip key={item.id} filename={item.filename} name={item.name} note={item.note} removeLabel={item.removeLabel}
            disabled={disabled} surface={large.surface(item)} onRemove={item.onRemove ? large.unlessHeld(item.onRemove) : null} />
        ))}
        {add && (
          <li>
            <button type="button" className="port-studio-btn" disabled={disabled || add.disabled} title={add.title} aria-expanded={adding}
              onClick={() => setOpen(adding ? null : 'add')}><Plus size={12} aria-hidden="true" /> {add.label}</button>
          </li>
        )}
        {gallery && <li><button type="button" className="port-studio-btn" disabled={disabled || gallery.disabled} onClick={() => setOpen('gallery')}>From gallery</button></li>}
      </ul>
      <ShotNotices notices={notices} />
      {add && (
        <ShotReferencePicker open={adding} references={add.offers} label={add.pickerLabel} hint={add.hint} onClose={close} onFilterChange={large.close}
          tileProps={(offer) => {
            const name = offer.label || offer.role || 'Reference';
            return {
              title: name, disabled, onClick: large.unlessHeld(() => { add.onAdd(offer); setOpen(null); }),
              ...large.surface({ id: offer.id, filename: offer.imageId, name, detail: offer.note }),
            };
          }}>
          {adding && preview}
        </ShotReferencePicker>
      )}
      {!adding && preview}
      {gallery && (
        <GalleryImagePicker open={open === 'gallery'} onClose={() => setOpen(null)} moodBoardId={gallery.moodBoardId} allowUpload
          excluded={gallery.excluded} onSelect={(item) => { if (item?.filename) gallery.onAdd(item); }} />
      )}
      {footnote && (
        <details className="text-[11px] text-port-text-muted">
          <summary className="cursor-pointer">{footnote.summary}</summary>
          <p className="mt-1">{footnote.text}</p>
        </details>
      )}
    </div>
  );
  return target ? createPortal(group, target) : group;
}
