import { useEffect, useId, useRef, useState } from 'react';
import { Camera, Loader2, Plus, Trash2 } from '../icons';
import { captureForShot } from '../../lib/greybox';
import { formatCount } from '../../lib/formatters';
import { GREYBOX_SHOT_ROLE_PREFIX } from '../../../../server/lib/greybox/greyboxVocabulary.js';
import MediaImage from '../MediaImage';
import ConfirmButtonPair from '../ui/ConfirmButtonPair';
import CollapsibleListItem from '../ui/CollapsibleListItem';

const iconActionButton = 'min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-lg border border-port-border text-sm text-port-text hover:border-port-accent/60 disabled:opacity-40';

// Reveal the selected row within its own scroller without moving the page/canvas.
function revealSelected(list, button) {
  if (!list || !button) return;
  const outer = list.getBoundingClientRect();
  const row = button.getBoundingClientRect();
  if (row.top < outer.top) list.scrollTop -= outer.top - row.top;
  else if (row.bottom > outer.bottom) list.scrollTop += row.bottom - outer.bottom;
}

// Reveal again only when the selected item's location becomes known or its scroll box reflows.
// A user scrolling the unchanged list is never pulled back to the selection by unrelated renders.
function useRevealSelection(listRef, selectedRef, selectionKey, selectedIndex, visible = true) {
  useEffect(() => {
    const list = listRef.current;
    if (!visible || !list || selectedIndex < 0) return undefined;
    const reveal = () => revealSelected(list, selectedRef.current);
    reveal();
    if (typeof ResizeObserver !== 'function') return undefined;
    let width = list.clientWidth;
    let height = list.clientHeight;
    const observer = new ResizeObserver(() => {
      const nextWidth = list.clientWidth;
      const nextHeight = list.clientHeight;
      if (nextWidth === width && nextHeight === height) return;
      width = nextWidth;
      height = nextHeight;
      reveal();
    });
    observer.observe(list);
    return () => observer.disconnect();
  }, [listRef, selectedRef, selectionKey, selectedIndex, visible]);
}

function ShotRemoval({ label, blocked, deleting, onRemove }) {
  const [confirm, setConfirm] = useState(false);

  return confirm
    ? <ConfirmButtonPair className="flex-wrap" prompt={`Delete shot “${label}”?`} confirmText="Delete shot"
      onConfirm={onRemove} onCancel={() => setConfirm(false)} busy={blocked} busyText={deleting ? 'Deleting…' : undefined} />
    : <button type="button" className={iconActionButton} onClick={() => setConfirm(true)} disabled={blocked} aria-label={`Delete shot ${label}`}>
      <Trash2 size={14} aria-hidden="true" />
    </button>;
}

export default function GreyboxShotsSidebar({
  shots, shot, saved, media, canEdit, blocked, busy, actionButton, selectShot,
  saveNewShot, updateShotView, captureShot, recaptureAll, removeShot, setPlate,
}) {
  const nameId = `${useId()}-new-shot`;
  const [newShotName, setNewShotName] = useState('');
  const shotList = useRef(null);
  const selectedShot = useRef(null);
  const plateList = useRef(null);
  const selectedPlate = useRef(null);
  const [confirmRecapture, setConfirmRecapture] = useState(false);
  const [exitingShots, setExitingShots] = useState([]);
  const selectedCapture = shot ? captureForShot(media, shot.id) : null;
  // A finished photo of the place from this camera: music video shots that pick the camera send it.
  const plateChoices = (media || []).filter((m) => !m.deleted && m.kind === 'reference' && !m.role?.startsWith(GREYBOX_SHOT_ROLE_PREFIX)
    && /^[^/\\]+\.(png|jpe?g|webp)$/i.test(m.mediaKey));

  const selectedShotIndex = shots.findIndex(item => item.id === shot?.id);
  const selectedPlateIndex = !shot?.plate ? 0 : plateChoices.findIndex(item => item.mediaKey === shot.plate) + 1;
  const plateAvailable = Boolean(shot && (!shot.plate || selectedPlateIndex > 0));
  useRevealSelection(shotList, selectedShot, shot?.id, selectedShotIndex);
  useRevealSelection(plateList, selectedPlate, `${shot?.id ?? ''}:${shot?.plate ?? ''}`, plateAvailable ? selectedPlateIndex : -1, canEdit && Boolean(shot) && (plateChoices.length > 0 || Boolean(shot?.plate)));

  const saveView = async () => {
    if (await saveNewShot(newShotName)) setNewShotName('');
  };

  const confirmRecaptureAll = async () => {
    await recaptureAll();
    setConfirmRecapture(false);
  };

  const deleteSelectedShot = async () => {
    const index = shots.findIndex((item) => item.id === shot.id);
    if (await removeShot()) setExitingShots((previous) => [...previous, { shot, index }]);
  };
  const visibleShots = [...shots];
  for (const exiting of exitingShots) {
    if (!shots.some((item) => item.id === exiting.shot.id)) visibleShots.splice(exiting.index, 0, exiting.shot);
  }

  return (
    <div className="space-y-3 min-w-0">
      <div className="flex items-baseline justify-between gap-2"><h3 className="text-sm font-medium text-port-text">Shots</h3><span className="text-xs text-port-text-muted">{formatCount(shots.length)} saved</span></div>
      {visibleShots.length === 0 && <p className="text-xs text-port-text-muted">No shots yet. Frame the view, name it, and save.</p>}
      <div ref={shotList} role="list" aria-label="Saved shots" className="max-h-72 min-w-0 overflow-y-auto overflow-x-hidden p-0.5">
        {visibleShots.map((s) => {
          const capture = captureForShot(media, s.id);
          return (
            <CollapsibleListItem key={s.id} role="listitem" spacing="0.25rem"
              removing={exitingShots.some((item) => item.shot.id === s.id)}
              onExited={() => setExitingShots((previous) => previous.filter((item) => item.shot.id !== s.id))}>
              <button type="button" ref={s.id === shot?.id ? selectedShot : null} aria-pressed={s.id === shot?.id} onClick={() => selectShot(s.id)} title={s.label}
                className={`w-full min-w-0 min-h-[44px] flex items-center gap-2 rounded-lg border px-2 text-left text-sm focus-visible:outline-2 focus-visible:-outline-offset-2! focus-visible:outline-port-accent ${s.id === shot?.id ? 'border-port-accent text-port-text bg-port-accent/10' : 'border-port-border text-port-text hover:border-port-accent/60'}`}>
                {capture
                  ? <MediaImage thumbnail src={`/data/images/${encodeURIComponent(capture.mediaKey)}`} alt="" loading="lazy" decoding="async" className="h-8 w-12 shrink-0 object-cover rounded" />
                  : <span className="h-8 w-12 shrink-0 rounded bg-port-bg border border-port-border flex items-center justify-center text-port-text-muted"><Camera size={14} aria-hidden="true" /></span>}
                <span className="min-w-0 flex-1 truncate">{s.label}</span>
                <span className="shrink-0 text-[11px] text-port-text-muted">{s.focalLengthMm}mm · {s.aspect}</span>
              </button>
            </CollapsibleListItem>
          );
        })}
      </div>

      {shot && <button type="button" className={actionButton} onClick={() => selectShot('')}>Free view — show all anchors</button>}
      {canEdit && (
        <div className="space-y-2">
          {saved?.source === 'spec' && saved.shots.length > 0 && (confirmRecapture
            ? <div className="space-y-2">
              <p className="text-xs text-port-text-muted">Saved shots: {formatCount(saved.shots.length)}. Existing reference images to replace: {formatCount(saved.shots.filter((s) => captureForShot(media, s.id)).length)}. Saved camera angles will be used.</p>
              <ConfirmButtonPair confirmText="Re-capture all shots" onConfirm={confirmRecaptureAll} onCancel={() => setConfirmRecapture(false)}
                busy={blocked} busyText={busy === 'recapture' ? 'Capturing…' : undefined} tone="warning" className="flex-wrap" />
            </div>
            : <button type="button" className={actionButton} disabled={blocked} onClick={() => setConfirmRecapture(true)}>
              <Camera size={14} aria-hidden="true" />Re-capture all shots ({formatCount(saved.shots.length)})
            </button>)}
          <label htmlFor={nameId} className="block text-xs text-port-text-muted">New shot name</label>
          <div className="flex min-w-0 flex-wrap gap-2">
            <input id={nameId} value={newShotName} onChange={(e) => setNewShotName(e.target.value)} maxLength={120} placeholder="e.g. DJ booth, low angle"
              className="min-w-0 flex-1 basis-28 min-h-[40px] rounded-lg bg-port-bg border border-port-border px-2 text-sm text-port-text" />
            <button type="button" className={actionButton} onClick={saveView} disabled={blocked}>
              {busy === 'shot' ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <Plus size={14} aria-hidden="true" />} Save view
            </button>
          </div>
          {shot && (
            <div className="flex flex-wrap gap-2">
              <button type="button" className={actionButton} onClick={updateShotView} disabled={blocked}>Update “{shot.label}” to this view</button>
              <button type="button" className={actionButton} onClick={captureShot} disabled={blocked}>
                {busy === 'capture' ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <Camera size={14} aria-hidden="true" />}
                {selectedCapture ? 'Replace reference image' : 'Capture reference image'}
              </button>
              <ShotRemoval key={shot.id} label={shot.label} blocked={blocked} deleting={busy === 'removeShot'} onRemove={deleteSelectedShot} />
            </div>
          )}
          {shot && <p className="text-[11px] text-port-text-muted">Captures attach to this environment as a reference image tagged for this shot, ready to pick as an input to shot image generation.</p>}
          {shot && (plateChoices.length > 0 || shot.plate) && (
            // aria-disabled, not disabled: disabling the pressed plate while it saves drops keyboard focus.
            // `setPlate` ignores presses while another action runs.
            <fieldset className="min-w-0 max-w-full space-y-2">
              <legend className="max-w-full text-xs text-port-text-muted [overflow-wrap:anywhere]">Photo plate for “{shot.label}”</legend>
              <p className="text-xs text-port-text-muted">The selected plate replaces the flat capture when a shot uses this camera.</p>
              {shot.plate && !plateChoices.some(m => m.mediaKey === shot.plate) && <p role="status" className="text-xs text-port-warning">The selected plate is unavailable. Choose another or clear it.</p>}
              <ul ref={plateList} className="grid max-h-80 min-w-0 max-w-full grid-cols-[repeat(auto-fill,minmax(min(6rem,100%),1fr))] gap-2 overflow-y-auto overflow-x-hidden p-0.5" aria-label="Photo plate choices">
                <li className="min-w-0">
                  <button type="button" ref={!shot.plate ? selectedPlate : null} aria-pressed={!shot.plate} aria-disabled={blocked || undefined} onClick={() => setPlate(null)}
                    className={`aria-disabled:opacity-40 flex h-full min-h-[44px] w-full items-center justify-center rounded border p-2 text-xs focus-visible:outline-2 focus-visible:-outline-offset-2! focus-visible:outline-port-accent ${!shot.plate ? 'border-port-accent bg-port-accent/10 text-port-text' : 'border-port-border text-port-text-muted'}`}>None</button>
                </li>
                {plateChoices.map((m) => {
                  const chosen = shot.plate === m.mediaKey;
                  const label = m.caption || m.mediaKey;
                  return <li key={m.mediaKey} className="min-w-0">
                    <button type="button" ref={chosen ? selectedPlate : null} aria-pressed={chosen} aria-label={label} title={label} aria-disabled={blocked || undefined} onClick={() => setPlate(m.mediaKey)}
                      className={`aria-disabled:opacity-40 block min-w-0 w-full rounded border p-1 text-left focus-visible:outline-2 focus-visible:-outline-offset-2! focus-visible:outline-port-accent ${chosen ? 'border-port-accent bg-port-accent/10' : 'border-port-border'}`}>
                      {/* A broken image ignores its own aspect ratio and grows. The fixed box keeps a failing thumbnail from moving the revealed plate. */}
                      <span className="block aspect-video w-full overflow-hidden rounded">
                        <MediaImage thumbnail src={`/data/images/${encodeURIComponent(m.mediaKey)}`} alt="" loading="lazy" decoding="async" className="h-full w-full object-cover" />
                      </span>
                      <span className="mt-1 block truncate px-0.5 text-[11px] text-port-text">{label}</span>
                      {chosen && <span className="block px-0.5 text-[10px] font-medium text-port-accent">Selected</span>}
                    </button>
                  </li>;
                })}
              </ul>
            </fieldset>
          )}
        </div>
      )}
    </div>
  );
}
