/** One lane's header: engine badge, name, mute/solo, level, pan, live meter and removal. */

import { useEffect, useRef, useState } from 'react';
import { Trash2 } from '../../icons';
import ConfirmButtonPair from '../../ui/ConfirmButtonPair';
import { focusGroup } from '../../../lib/a11yKeyboard';
import { LANE_KIND_LABELS, mapLane } from './dawArrangement.js';
import { CommitSlider } from './DawFields';

const TOGGLE = 'min-h-7 min-w-7 rounded border border-port-border px-1.5 text-xs hover:border-port-accent aria-pressed:bg-port-accent aria-pressed:text-port-on-accent pointer-coarse:min-h-11 pointer-coarse:min-w-11';

function LaneMeter({ engine, laneId, color, playing }) {
  const ref = useRef(null);
  useEffect(() => {
    const dot = ref.current;
    if (!dot) return undefined;
    dot.style.transform = 'scale(1)';
    if (!playing || !engine) return undefined;
    let frame = requestAnimationFrame(function tick() {
      dot.style.transform = `scale(${1 + Math.min(1, Math.sqrt(engine.lanePeak(laneId)) * 1.4)})`;
      frame = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(frame);
  }, [engine, laneId, playing]);
  return <span ref={ref} aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: color }} />;
}

const laneRow = (element) => (element?.matches('[data-daw-lane]') ? element : null);

/** The Remove button of a lane and its confirmation. Focus moves to the lane that takes its place. */
export function RemoveLane({ lane, className, onEdit }) {
  const [confirming, setConfirming] = useState(false);
  if (!confirming) {
    return (
      <button type="button" className={className} aria-label={`Remove ${lane.name}`} onClick={() => setConfirming(true)}>
        <Trash2 className="h-3 w-3" />
      </button>
    );
  }
  return (
    <ConfirmButtonPair prompt="" confirmText="Remove" tone="error" ariaLabel={`Confirm remove ${lane.name}`}
      onConfirm={(event) => {
        const row = event.currentTarget.closest('[data-daw-lane]');
        focusGroup(laneRow(row?.nextElementSibling) ?? laneRow(row?.previousElementSibling) ?? row?.closest('[role="tabpanel"]'));
        setConfirming(false);
        onEdit((session) => ({
          ...session,
          // A lane that sidechained from this one stops ducking rather than pointing at nothing.
          lanes: session.lanes.filter((other) => other.id !== lane.id)
            .map((other) => (other.duckByLaneId === lane.id ? { ...other, duckByLaneId: null, duckAmount: 0 } : other)),
        }));
      }}
      onCancel={() => setConfirming(false)} />
  );
}

export default function DawLaneHeader({ lane, color, engine, playing, groups, selected, onSelect, onEdit }) {
  const change = (fields) => onEdit((session) => mapLane(session, lane.id, () => fields));
  return (
    <div className={`space-y-1 p-2 ${selected ? 'bg-port-accent/10' : ''}`}>
      <div className="flex min-w-0 items-center gap-1.5">
        <LaneMeter engine={engine} laneId={lane.id} color={color} playing={playing} />
        <button type="button" className="min-w-0 flex-1 truncate text-left text-xs font-medium text-gray-100 hover:text-port-accent" title={lane.name} aria-pressed={selected} onClick={onSelect}>
          {lane.name}
        </button>
        <span className="shrink-0 rounded bg-port-border px-1 text-[9px] uppercase tracking-wide text-gray-300">{LANE_KIND_LABELS[lane.kind] ?? lane.kind}</span>
      </div>
      <div className="flex items-center gap-1">
        <button type="button" className={TOGGLE} aria-label={`Mute ${lane.name}`} aria-pressed={lane.muted} onClick={() => change({ muted: !lane.muted })}>M</button>
        <button type="button" className={TOGGLE} aria-label={`Solo ${lane.name}`} aria-pressed={lane.solo} onClick={() => change({ solo: !lane.solo })}>S</button>
        {groups.length > 0 && (
          <select aria-label={`${lane.name} mix group`} className="min-h-7 min-w-0 flex-1 rounded border border-port-border bg-port-bg px-1 text-[10px]"
            value={lane.groupId ?? ''} onChange={(event) => change({ groupId: event.target.value || null })}>
            <option value="">Master</option>
            {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
          </select>
        )}
        <RemoveLane lane={lane} className={`${TOGGLE} ml-auto`} onEdit={onEdit} />
      </div>
      <CommitSlider label={`${lane.name} level`} value={lane.gainDb} min={-60} max={12} step={0.5}
        format={(db) => `${db > 0 ? '+' : ''}${db}`} onCommit={(gainDb) => change({ gainDb })} />
      <CommitSlider label={`${lane.name} pan`} value={lane.pan} min={-1} max={1} step={0.05}
        format={(pan) => (pan === 0 ? 'C' : `${pan < 0 ? 'L' : 'R'}${Math.round(Math.abs(pan) * 100)}`)} onCommit={(pan) => change({ pan })} />
    </div>
  );
}
