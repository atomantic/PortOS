// Previews what a picture edit does to the overlays and sounds attached to its clip, and applies it with the user's choice for each.

import { useId, useLayoutEffect, useRef, useState } from 'react';
import { focusGroup, returnFocus } from '../../lib/a11yKeyboard';
import { formatTimecode } from '../../lib/formatters';

const refusalText = ({ reason, startSec }) => (reason === 'before-start'
  ? `Staying attached would start it ${Math.abs(startSec).toFixed(2)} s before the timeline begins.`
  : `Staying attached would start it at ${formatTimecode(startSec)}, after the timeline ends.`);

export default function VideoTimelineAttachmentConfirm({ pending, entryName, onApply, onCancel }) {
  const { label, rows, segments } = pending;
  const id = useId();
  const panelRef = useRef(null);
  const openerRef = useRef(null);
  const [picked, setPicked] = useState({});
  const choiceOf = (row) => picked[row.id] ?? (row.follow && !row.refusal ? 'follow' : null);
  const undecided = rows.filter((row) => !choiceOf(row)).length;

  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!panel.contains(document.activeElement) && document.activeElement !== document.body) openerRef.current = document.activeElement;
    panel.focus();
    return () => {
      if (!panel.contains(document.activeElement)) return;
      queueMicrotask(() => {
        if (panel.isConnected || document.activeElement !== document.body) return;
        if (openerRef.current?.isConnected) returnFocus(openerRef.current);
        // The edit took away the button that made it.
        else focusGroup(document.getElementById('timeline-lanes'));
      });
    };
  }, []);

  const optionsOf = ({ entry, follow, refusal }) => [
    ...(follow && !refusal ? [{
      value: 'follow',
      text: `Stay with clip ${follow.index + 1}, ${entryName('segment', segments[follow.index])}, starting at ${formatTimecode(follow.startSec)}`,
    }] : []),
    { value: 'detach', text: `Detach and stay at ${formatTimecode(entry.startSec)}` },
    { value: 'remove', text: 'Remove from the timeline. The file stays in the library.' },
  ];

  return (
    <div
      ref={panelRef}
      role="group"
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-about`}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }}
      className="space-y-3 rounded border border-port-warning/30 bg-port-warning/10 p-3 text-xs text-port-text focus:outline-hidden focus:ring-2 focus:ring-port-accent"
    >
      <div>
        <h2 id={`${id}-title`} className="text-sm font-medium">What should happen to the attached overlays and sounds?</h2>
        <p id={`${id}-about`} className="mt-1 text-port-text-muted">The {label} is not applied yet.</p>
      </div>
      {rows.map((row) => (
        <fieldset key={row.id} className="min-w-0">
          <legend className="font-medium break-words">{row.lane === 'audio' ? 'Audio' : 'Overlay'}: {entryName(row.lane, row.entry)}</legend>
          {row.refusal && <p className="mt-1 text-port-warning">{refusalText(row.refusal)}</p>}
          {!row.follow && <p className="mt-1 text-port-warning">The moment it is attached to is no longer in the timeline.</p>}
          {optionsOf(row).map(({ value, text }) => (
            <label key={value} htmlFor={`${id}-${row.id}-${value}`} className="flex items-center gap-2 py-1 pointer-coarse:min-h-11">
              <input
                id={`${id}-${row.id}-${value}`}
                type="radio"
                name={`${id}-${row.id}`}
                checked={choiceOf(row) === value}
                onChange={() => setPicked((prev) => ({ ...prev, [row.id]: value }))}
                className="shrink-0"
              />
              <span className="min-w-0 break-words">{text}</span>
            </label>
          ))}
        </fieldset>
      ))}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={undecided > 0}
          onClick={() => onApply(Object.fromEntries(rows.map((row) => [row.id, choiceOf(row)])))}
          className="port-btn port-btn-primary"
        >
          Apply
        </button>
        <button type="button" onClick={onCancel} className="port-btn port-btn-secondary">Cancel</button>
        {undecided > 0 && <span className="text-port-text-muted">Choose an option for each first.</span>}
      </div>
    </div>
  );
}
