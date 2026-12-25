/** Post-fader send controls shared by the mixer, inspector and lane headers. */
import { useEffect, useId, useState } from 'react';
import { createPortal } from 'react-dom';
import usePopoverPosition from '../../../hooks/usePopoverPosition';
import useDismissablePopover from '../../../hooks/useDismissablePopover';
import { sendEntries } from '../../../../../server/lib/daw/dawReturnRouting.js';
import { CommitSlider } from './DawFields';

const percent = (value) => `${Math.round(value * 100)}%`;

export function DawSendControls({ owner, returns, onSend }) {
  if (!returns?.length) return null;
  return (
    <fieldset className="min-w-0 space-y-1">
      <legend className="text-[11px] font-medium text-port-text-muted">{owner.name} sends</legend>
      {returns.map((bus) => (
        <div key={bus.id} className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-[11px]" title={bus.name}>{bus.name}</span>
          <CommitSlider label={`${owner.name} send to ${bus.name}`}
            value={Object.hasOwn(owner.sends ?? {}, bus.id) ? owner.sends[bus.id] : 0}
            className="flex-1" min={0} max={1} step={0.01} defaultValue={0} format={percent} onCommit={(gain) => onSend(bus.id, gain)} />
        </div>
      ))}
    </fieldset>
  );
}

export function DawSendPopover({ owner, returns, onSend }) {
  const [expanded, setExpanded] = useState(false);
  const open = expanded && Boolean(returns?.length);
  const panel = useId();
  const { triggerRef, popoverRef, style } = usePopoverPosition({
    open, width: 192, minWidth: 0, align: 'start', position: 'below', constrainHeight: true,
    contentDeps: [returns?.length],
  });
  const ready = open && Boolean(style);
  useDismissablePopover(open, () => setExpanded(false), { triggerRef, ref: [triggerRef, popoverRef] });
  useEffect(() => {
    if (ready) popoverRef.current?.querySelector('input')?.focus({ preventScroll: true });
  }, [ready, popoverRef]);
  if (!returns?.length) return null;
  const sends = new Map(sendEntries(owner));
  const active = returns.filter(({ id }) => sends.has(id));
  const summary = active.map(({ id, name }) => `${name} ${percent(sends.get(id))}`).join(', ');
  return (
    <div className="min-w-0">
      <button ref={triggerRef} type="button" aria-label={`${owner.name} sends${summary ? `, ${summary}` : ''}`}
        aria-expanded={open} aria-controls={open ? panel : undefined}
        title={summary || 'Edit sends'} onClick={() => setExpanded(!open)}
        className="min-h-6 max-w-full truncate rounded border border-port-border bg-port-card px-1 text-[10px] hover:border-port-accent pointer-coarse:min-h-11">
        Sends{active.length ? ` · ${active.length}` : ''}
      </button>
      {open && createPortal(
        <div ref={popoverRef} id={panel} style={style ?? { visibility: 'hidden' }}
          className="port-scroll fixed z-[60] max-w-[calc(100vw-1rem)] overflow-y-auto rounded border border-port-border bg-port-card p-2 shadow-lg">
          <DawSendControls owner={owner} returns={returns} onSend={onSend} />
        </div>,
        document.body,
      )}
    </div>
  );
}
