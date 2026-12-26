/** One lane's header: engine badge, name, color swatch, reorder, mute/solo, level, pan, live meter and removal. */

import { memo, useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, RotateCcw, Trash2 } from '../../icons';
import ConfirmButtonPair from '../../ui/ConfirmButtonPair';
import { focusGroup } from '../../../lib/a11yKeyboard';
import {
  AUTOMATION_META, AUTOMATION_TARGETS, applyManualStripEdit, automationCurveOf,
  hasActiveAutomation, hasOverriddenAutomation, LANE_KIND_LABELS, mapLane,
  setAutomationEnabled, setDawSend, setOwnerAutomation,
} from './dawArrangement.js';
import { CommitSlider } from './DawFields';
import { DawSendPopover } from './DawSendControls';

const TOGGLE = 'min-h-7 min-w-7 rounded border border-port-border px-1.5 text-xs hover:border-port-accent aria-pressed:bg-port-accent aria-pressed:text-port-on-accent pointer-coarse:min-h-11 pointer-coarse:min-w-11';
const REORDER_BTN = 'inline-flex min-h-6 min-w-6 items-center justify-center rounded border border-port-border text-port-text-muted hover:border-port-accent hover:text-port-text disabled:opacity-40 pointer-coarse:min-h-11 pointer-coarse:min-w-11';

export const LANE_COLOR_SWATCHES = [
  { id: 'red', label: 'Red', value: '#ef4444' },
  { id: 'orange', label: 'Orange', value: '#f97316' },
  { id: 'amber', label: 'Amber', value: '#eab308' },
  { id: 'green', label: 'Green', value: '#22c55e' },
  { id: 'cyan', label: 'Cyan', value: '#06b6d4' },
  { id: 'blue', label: 'Blue', value: '#3b82f6' },
  { id: 'purple', label: 'Purple', value: '#a855f7' },
  { id: 'pink', label: 'Pink', value: '#ec4899' },
];

/** Compact color swatch picker with a Reset action to restore the automatic palette color. */
export function LaneColorPicker({ laneName, value, onChange }) {
  return (
    <div role="group" aria-label={`${laneName} color swatches`} className="flex flex-wrap items-center gap-1 pt-0.5">
      {LANE_COLOR_SWATCHES.map((swatch) => {
        const active = value === swatch.value;
        return (
          <button
            key={swatch.id}
            type="button"
            aria-label={`Set ${laneName} color to ${swatch.label}`}
            aria-pressed={active}
            title={swatch.label}
            className={`h-4 w-4 rounded-full border ${active ? 'border-port-text ring-1 ring-port-accent' : 'border-port-border/80'} pointer-coarse:h-7 pointer-coarse:w-7`}
            style={{ backgroundColor: swatch.value }}
            onClick={() => onChange(swatch.value)}
          />
        );
      })}
      <button
        type="button"
        className="inline-flex min-h-5 items-center gap-0.5 rounded border border-port-border px-1 text-[10px] text-port-text-muted hover:border-port-accent hover:text-port-text disabled:opacity-40 pointer-coarse:min-h-11"
        disabled={!value}
        aria-label={`Reset ${laneName} color`}
        title="Reset to automatic palette color"
        onClick={() => onChange(undefined)}
      >
        <RotateCcw className="h-2.5 w-2.5" aria-hidden="true" /> Reset
      </button>
    </div>
  );
}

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

const DawLaneHeader = memo(function DawLaneHeader({
  lane, color, engine, playing, groups, returns, selected, onSelect, onEdit,
  canMoveUp = false, canMoveDown = false, onMoveUp = null, onMoveDown = null,
  automationMode = false, automationTarget = 'gainDb', onAutomationTargetChange = null,
}) {
  const [colorOpen, setColorOpen] = useState(false);
  const change = (fields) => onEdit((session) => mapLane(session, lane.id, (current) => applyManualStripEdit(current, fields)));
  const selectedCurve = automationCurveOf(lane, automationTarget);
  const overriddenTargets = AUTOMATION_TARGETS.lane.filter((t) => hasOverriddenAutomation(lane, t));
  const selectedOverridden = hasOverriddenAutomation(lane, automationTarget);
  const selectedActive = hasActiveAutomation(lane, automationTarget);
  return (
    <div className={`space-y-1 p-2 ${selected ? 'bg-port-accent/10' : ''}`}>
      <div className="flex min-w-0 items-center gap-1.5">
        <button
          type="button"
          className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full hover:ring-1 hover:ring-port-accent pointer-coarse:min-h-11 pointer-coarse:min-w-11 port-hit-target-24"
          aria-label={`Color for ${lane.name}`}
          aria-expanded={colorOpen}
          title="Change lane color"
          onClick={() => setColorOpen((open) => !open)}
        >
          <LaneMeter engine={engine} laneId={lane.id} color={color} playing={playing} />
        </button>
        <button type="button" className="min-w-0 flex-1 truncate text-left text-xs font-medium text-port-text hover:text-port-accent" title={lane.name} aria-pressed={selected} onClick={onSelect}>
          {lane.name}
        </button>
        <span className="shrink-0 rounded bg-port-border px-1 text-[9px] uppercase tracking-wide text-port-text-muted">{LANE_KIND_LABELS[lane.kind] ?? lane.kind}</span>
      </div>
      {colorOpen && (
        <LaneColorPicker
          laneName={lane.name}
          value={lane.color}
          onChange={(nextColor) => {
            change({ color: nextColor });
            setColorOpen(false);
          }}
        />
      )}
      <div className="flex items-center gap-1">
        <button type="button" className={TOGGLE} aria-label={`Mute ${lane.name}`} aria-pressed={lane.muted} onClick={() => change({ muted: !lane.muted })}>M</button>
        <button type="button" className={TOGGLE} aria-label={`Solo ${lane.name}`} aria-pressed={lane.solo} onClick={() => change({ solo: !lane.solo })}>S</button>
        {onMoveUp && onMoveDown && (
          <div className="flex items-center gap-0.5">
            <button type="button" className={REORDER_BTN} aria-label={`Move ${lane.name} up`} disabled={!canMoveUp} onClick={onMoveUp}>
              <ChevronUp className="h-3 w-3" aria-hidden="true" />
            </button>
            <button type="button" className={REORDER_BTN} aria-label={`Move ${lane.name} down`} disabled={!canMoveDown} onClick={onMoveDown}>
              <ChevronDown className="h-3 w-3" aria-hidden="true" />
            </button>
          </div>
        )}
        {groups.length > 0 && (
          <select aria-label={`${lane.name} mix group`} className="min-h-7 min-w-0 flex-1 rounded border border-port-border bg-port-bg px-1 text-[10px]"
            value={lane.groupId ?? ''} onChange={(event) => change({ groupId: event.target.value || null })}>
            <option value="">Master</option>
            {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
          </select>
        )}
        <RemoveLane lane={lane} className={`${TOGGLE} ml-auto`} onEdit={onEdit} />
      </div>
      <CommitSlider label={`${lane.name} level`} value={lane.gainDb} defaultValue={0} min={-60} max={12} step={0.5}
        format={(db) => `${db > 0 ? '+' : ''}${db}`} onCommit={(gainDb) => change({ gainDb })} />
      <CommitSlider label={`${lane.name} pan`} value={lane.pan} defaultValue={0} min={-1} max={1} step={0.05}
        format={(pan) => (pan === 0 ? 'C' : `${pan < 0 ? 'L' : 'R'}${Math.round(Math.abs(pan) * 100)}`)} onCommit={(pan) => change({ pan })} />
      <DawSendPopover owner={lane} returns={returns}
        onSend={(id, gain) => onEdit((session) => mapLane(session, lane.id, (current) => setDawSend(current, id, gain)))} />
      {(automationMode || overriddenTargets.length > 0) && (
        <div className="flex flex-wrap items-center gap-1 pt-0.5 text-[10px]">
          {automationMode && (
            <select
              aria-label={`${lane.name} automation parameter`}
              className="min-h-6 rounded border border-port-border bg-port-bg px-1 text-[10px] text-port-text pointer-coarse:min-h-11"
              value={automationTarget}
              onChange={(event) => onAutomationTargetChange?.(event.target.value)}
            >
              {AUTOMATION_TARGETS.lane.map((target) => (
                <option key={target} value={target}>
                  {AUTOMATION_META[target].label}{hasActiveAutomation(lane, target) ? ' •' : ''}
                </option>
              ))}
            </select>
          )}
          {selectedOverridden ? (
            <button
              type="button"
              className="min-h-6 rounded border border-port-warning/60 bg-port-warning/15 px-1.5 text-[10px] text-port-text hover:border-port-accent pointer-coarse:min-h-11"
              aria-label={`Re-enable ${lane.name} ${AUTOMATION_META[automationTarget].label} automation`}
              onClick={() => onEdit((session) => mapLane(session, lane.id, (current) => setAutomationEnabled(current, automationTarget, true)))}
            >
              Re-enable
            </button>
          ) : !automationMode && overriddenTargets.length > 0 ? (
            <button
              type="button"
              className="min-h-6 rounded border border-port-warning/60 bg-port-warning/15 px-1.5 text-[10px] text-port-text hover:border-port-accent pointer-coarse:min-h-11"
              aria-label={`Re-enable ${lane.name} ${AUTOMATION_META[overriddenTargets[0]].label} automation`}
              onClick={() => onEdit((session) => mapLane(session, lane.id, (current) => setAutomationEnabled(current, overriddenTargets[0], true)))}
            >
              Re-enable {AUTOMATION_META[overriddenTargets[0]].label}
            </button>
          ) : automationMode && selectedCurve?.points?.length > 0 ? (
            <>
              <button
                type="button"
                className="min-h-6 rounded border border-port-border px-1.5 text-[10px] hover:border-port-accent aria-pressed:bg-port-accent aria-pressed:text-port-on-accent pointer-coarse:min-h-11"
                aria-label={`Toggle ${lane.name} ${AUTOMATION_META[automationTarget].label} automation`}
                aria-pressed={selectedActive}
                onClick={() => onEdit((session) => mapLane(session, lane.id, (current) => setAutomationEnabled(current, automationTarget, !selectedActive)))}
              >
                {selectedActive ? 'On' : 'Off'}
              </button>
              <button
                type="button"
                className="min-h-6 rounded border border-port-border px-1.5 text-[10px] text-port-text-muted hover:border-port-accent hover:text-port-text pointer-coarse:min-h-11"
                aria-label={`Clear ${lane.name} ${AUTOMATION_META[automationTarget].label} automation`}
                onClick={() => onEdit((session) => mapLane(session, lane.id, (current) => setOwnerAutomation(current, automationTarget, null)))}
              >
                Clear
              </button>
            </>
          ) : null}
        </div>
      )}
    </div>
  );
});

export default DawLaneHeader;
