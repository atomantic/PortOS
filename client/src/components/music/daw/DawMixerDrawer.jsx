/**
 * DawMixerDrawer — the console below the timeline: the master strip (level,
 * 3-band EQ, true-peak limiter and a loudness target for bounces) and the mix
 * group buses lanes can route into, and the loudness and true-peak comparison
 * (`TakeComparison`) of the session's output track: the track it was opened
 * from or last bounced to. Lane strips live in the lane headers and
 * the lane inspector; this drawer holds what is shared between lanes.
 */

import { useState } from 'react';
import { DAW_DELAY_BEATS, DAW_MAX_RETURNS, DAW_RETURN_PARAMETERS } from '../../../../../server/lib/daw/dawReturnEffects.js';
import { orderDawReturns } from '../../../../../server/lib/daw/dawReturnRouting.js';
import { Plus, Trash2 } from '../../icons';
import ConfirmButtonPair from '../../ui/ConfirmButtonPair';
import useSwapFocus from '../../../hooks/useSwapFocus';
import { focusGroup } from '../../../lib/a11yKeyboard';
import {
  AUTOMATION_META, AUTOMATION_TARGETS, applyManualStripEdit,
  hasOverriddenAutomation, newDawId, removeDawReturn, setAutomationEnabled, setDawSend,
} from './dawArrangement.js';
import { CommitNumber, CommitSlider, CommitText } from './DawFields';
import { DawSendControls } from './DawSendControls';
import StudioButton from '../studio/StudioButton';
import TakeComparison from '../studio/TakeComparison';

const MAX_GROUPS = 8;
const TOGGLE = 'min-h-7 min-w-7 rounded border border-port-border px-1.5 text-xs hover:border-port-accent aria-pressed:bg-port-accent aria-pressed:text-port-on-accent pointer-coarse:min-h-11 pointer-coarse:min-w-11';
const LUFS_TARGETS = [['', 'Off'], ['-14', '−14 LUFS (streaming)'], ['-16', '−16 LUFS'], ['-23', '−23 LUFS (broadcast)']];
const signedDb = (db) => `${db > 0 ? '+' : ''}${db}`;

function EqBands({ name, eq, onCommit }) {
  return (
    <div className="flex flex-wrap gap-2">
      {[['lowDb', 'Low'], ['midDb', 'Mid'], ['highDb', 'High']].map(([key, label]) => (
        <CommitSlider key={key} label={`${name} ${label}`} value={eq[key]} min={-24} max={12} step={0.5} defaultValue={0} className="min-w-36 flex-1"
          format={(db) => `${label[0]} ${signedDb(db)}`} onCommit={(db) => onCommit({ ...eq, [key]: db })} />
      ))}
    </div>
  );
}

function BusStrip({ group, onChange, onReenable, onRemove, returns, onSend, children }) {
  const [confirming, setConfirming] = useState(false);
  const overridden = AUTOMATION_TARGETS.group.filter((target) => hasOverriddenAutomation(group, target));
  return (
    <li className="space-y-1 rounded border border-port-border p-2">
      <div className="flex flex-wrap items-end gap-2">
        <CommitText id={`daw-${group.effect ? 'return' : 'group'}-${group.id}`} label={group.effect ? 'Return' : 'Bus'} value={group.name} maxLength={200} onCommit={(name) => onChange({ name })} className="min-w-32 flex-1" />
        <button type="button" className={TOGGLE} aria-label={`Mute ${group.name}`} aria-pressed={group.muted} onClick={() => onChange({ muted: !group.muted })}>M</button>
        <button type="button" className={TOGGLE} aria-label={`Solo ${group.name}`} aria-pressed={group.solo} onClick={() => onChange({ solo: !group.solo })}>S</button>
        {confirming ? (
          <ConfirmButtonPair prompt="" confirmText="Remove" tone="error" ariaLabel={`Confirm remove ${group.name}`}
            onConfirm={(event) => { focusGroup(event.currentTarget.closest('[role="tabpanel"]')); onRemove(); }} onCancel={() => setConfirming(false)} />
        ) : (
          <button type="button" className={TOGGLE} aria-label={`Remove ${group.name}`} onClick={() => setConfirming(true)}><Trash2 className="h-3 w-3" /></button>
        )}
      </div>
      <div className="grid gap-1 sm:grid-cols-2">
        <CommitSlider label={`${group.name} level`} value={group.gainDb} min={-24} max={12} step={0.5} defaultValue={0} format={signedDb} onCommit={(gainDb) => onChange({ gainDb })} />
        <CommitSlider label={`${group.name} pan`} value={group.pan} min={-1} max={1} step={0.05} defaultValue={0}
          format={(pan) => (pan === 0 ? 'C' : `${pan < 0 ? 'L' : 'R'}${Math.round(Math.abs(pan) * 100)}`)} onCommit={(pan) => onChange({ pan })} />
      </div>
      {overridden.length > 0 && (
        <div className="flex flex-wrap items-center gap-1 pt-0.5 text-[10px]">
          {overridden.map((target) => (
            <button
              key={target}
              type="button"
              className="min-h-6 rounded border border-port-warning/60 bg-port-warning/15 px-1.5 text-[10px] text-port-text hover:border-port-accent pointer-coarse:min-h-11"
              aria-label={`Re-enable ${group.name} ${AUTOMATION_META[target].label} automation`}
              onClick={() => onReenable(target)}
            >
              Re-enable {AUTOMATION_META[target].label}
            </button>
          ))}
        </div>
      )}
      <EqBands name={group.name} eq={group.eq} onCommit={(eq) => onChange({ eq })} />
      {children}
      <DawSendControls owner={group} returns={returns} onSend={onSend} />
    </li>
  );
}

const EFFECT_NAMES = { reverb: 'Reverb', delay: 'Delay' };
const BEAT_NAMES = ['1/32', '1/16', '1/8', 'Dotted 1/8', '1/4'];

function ReturnEffectFields({ bus, onChange }) {
  const { effect } = bus;
  const delay = effect.kind === 'delay';
  return (
    <fieldset className="grid min-w-0 grid-cols-2 gap-2">
      <legend className="text-[11px] font-medium text-port-text-muted">{EFFECT_NAMES[effect.kind]}</legend>
      {delay && (
        <>
          <label className="flex flex-wrap items-center gap-1 text-[11px]">
            Delay timing
            <select className="min-h-8 rounded border border-port-border bg-port-bg px-1" value={effect.beats ?? ''}
              onChange={(event) => {
                const { beats: _beats, ...free } = effect;
                onChange({ effect: event.target.value ? { ...free, beats: Number(event.target.value) } : free });
              }}>
              <option value="">Seconds</option>
              {DAW_DELAY_BEATS.map((beats, index) => <option key={beats} value={beats}>{BEAT_NAMES[index]}</option>)}
            </select>
          </label>
          <label className="flex min-h-8 items-center gap-1 text-[11px]">
            <input type="checkbox" checked={effect.pingPong} onChange={(event) => onChange({ effect: { ...effect, pingPong: event.target.checked } })} />
            Ping-pong
          </label>
        </>
      )}
      {Object.entries(DAW_RETURN_PARAMETERS[effect.kind]).map(([key, { label, min, max, step }]) => {
        if (key === 'timeSec' && effect.beats) return null;
        return <CommitNumber key={key} id={`daw-return-${bus.id}-${key}`} label={label} min={min} max={max} step={step}
          value={effect[key]} onCommit={(value) => onChange({ effect: { ...effect, [key]: value } })} />;
      })}
    </fieldset>
  );
}

function returnSendTargets(session, bus) {
  return session.returns.filter(({ id }) => id !== bus.id && orderDawReturns({
    ...session,
    returns: session.returns.map((item) => item.id === bus.id ? { ...item, ...setDawSend(item, id, 1) } : item),
  }));
}

export default function DawMixerDrawer({ session, onEdit, controls = null, playing = false, flush = false }) {
  const [open, setOpen] = useState(true);
  const { master, groups, returns = [] } = session;
  // An undo can remove the bus that has the keyboard: the mixer takes over.
  const mixerRef = useSwapFocus(groups.length + returns.length);
  const setMaster = (fields) => onEdit((current) => ({
    ...current,
    master: { ...current.master, ...applyManualStripEdit(current.master, fields) },
  }));
  const reenableMaster = (target) => onEdit((current) => ({
    ...current,
    master: { ...current.master, ...setAutomationEnabled(current.master, target, true) },
  }));
  const setGroup = (id, fields) => onEdit((current) => ({
    ...current,
    groups: current.groups.map((group) => (group.id === id ? { ...group, ...applyManualStripEdit(group, fields) } : group)),
  }));
  const reenableGroup = (id, target) => onEdit((current) => ({
    ...current,
    groups: current.groups.map((group) => (group.id === id ? { ...group, ...setAutomationEnabled(group, target, true) } : group)),
  }));
  const masterOverridden = AUTOMATION_TARGETS.master.filter((target) => hasOverriddenAutomation(master, target));
  const addGroup = () => onEdit((current) => ({
    ...current,
    groups: [...current.groups, {
      id: newDawId('group'), name: `Bus ${current.groups.length + 1}`, gainDb: 0, pan: 0,
      eq: { lowDb: 0, midDb: 0, highDb: 0 }, muted: false, solo: false,
    }],
  }));
  // Removing a bus sends its lanes straight to the master.
  const removeGroup = (id) => onEdit((current) => ({
    ...current,
    groups: current.groups.filter((group) => group.id !== id),
    lanes: current.lanes.map((lane) => (lane.groupId === id ? { ...lane, groupId: null } : lane)),
  }));

  const addReturn = (kind) => onEdit((current) => {
    const buses = current.returns ?? [];
    if (buses.length >= DAW_MAX_RETURNS) return current;
    const effect = Object.fromEntries(Object.entries(DAW_RETURN_PARAMETERS[kind]).map(([key, { initial }]) => [key, initial]));
    const name = EFFECT_NAMES[kind];
    let suffix = 1;
    while (buses.some((item) => item.name === (suffix === 1 ? name : `${name} ${suffix}`))) suffix += 1;
    return { ...current, returns: [...buses, {
      id: newDawId('return'), name: suffix === 1 ? name : `${name} ${suffix}`, gainDb: 0, pan: 0,
      eq: { lowDb: 0, midDb: 0, highDb: 0 }, muted: false, solo: false,
      effect: { ...effect, kind, ...(kind === 'delay' ? { pingPong: false } : {}) },
    }] };
  });
  const setSend = (field, sourceId, targetId, gain) => onEdit((current) => {
    const next = {
      ...current,
      [field]: current[field].map((item) => item.id === sourceId ? { ...item, ...setDawSend(item, targetId, gain) } : item),
    };
    return orderDawReturns(next) ? next : current;
  });
  const setReturn = (id, fields) => onEdit((current) => ({
    ...current,
    returns: current.returns.map((item) => item.id === id ? { ...item, ...fields } : item),
  }));

  const bodyVisible = flush || open;

  return (
    <section ref={mixerRef} aria-label="Mixer" className={flush ? '@container' : 'rounded-lg border border-port-border bg-port-card'}>
      {!flush && (
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
          className="flex min-h-10 w-full items-center justify-between px-3 text-left text-xs font-semibold uppercase tracking-wider text-port-text-muted hover:text-port-text">
          Mixer <span aria-hidden="true">{open ? '−' : '+'}</span>
        </button>
      )}
      {bodyVisible && (
        <div className={flush ? 'grid gap-3 @2xl:grid-cols-2' : 'grid gap-3 border-t border-port-border p-3 @3xl:grid-cols-2'}>
          <div className="space-y-2">
            <h2 className="text-xs font-semibold text-port-text">Master</h2>
            <CommitSlider label="Master level" value={master.gainDb} min={-24} max={12} step={0.5} defaultValue={0} format={signedDb} onCommit={(gainDb) => setMaster({ gainDb })} />
            {masterOverridden.length > 0 && (
              <div className="flex flex-wrap items-center gap-1 text-[10px]">
                {masterOverridden.map((target) => (
                  <button
                    key={target}
                    type="button"
                    className="min-h-6 rounded border border-port-warning/60 bg-port-warning/15 px-1.5 text-[10px] text-port-text hover:border-port-accent pointer-coarse:min-h-11"
                    aria-label={`Re-enable Master ${AUTOMATION_META[target].label} automation`}
                    onClick={() => reenableMaster(target)}
                  >
                    Re-enable {AUTOMATION_META[target].label}
                  </button>
                ))}
              </div>
            )}
            <EqBands name="Master" eq={master.eq} onCommit={(eq) => setMaster({ eq })} />
            <div className="flex flex-wrap items-center gap-3 text-xs text-port-text">
              <label className="flex min-h-9 items-center gap-1.5">
                <input type="checkbox" checked={master.limiterTruePeak} onChange={(event) => setMaster({ limiterTruePeak: event.target.checked })} />
                True-peak limiter
              </label>
              <label className="flex items-center gap-1.5">
                Bounce loudness
                <select className="min-h-9 rounded border border-port-border bg-port-bg px-1" value={master.targetLufs === null ? '' : String(master.targetLufs)}
                  onChange={(event) => setMaster({ targetLufs: event.target.value === '' ? null : Number(event.target.value) })}>
                  {LUFS_TARGETS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                  {master.targetLufs !== null && !LUFS_TARGETS.some(([value]) => value === String(master.targetLufs))
                    && <option value={String(master.targetLufs)}>{master.targetLufs} LUFS</option>}
                </select>
              </label>
              {master.targetLufs !== null && (
                <label className="flex min-h-9 items-center gap-1.5">
                  <input type="checkbox" checked={master.preserveDynamics} onChange={(event) => setMaster({ preserveDynamics: event.target.checked })} />
                  Preserve dynamics
                </label>
              )}
            </div>
            <p className="text-[11px] text-port-text-muted">The loudness target is applied when you bounce; playback here is not normalized.</p>
          </div>
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-xs font-semibold text-port-text">Mix buses</h2>
              <StudioButton off={groups.length >= MAX_GROUPS} onClick={addGroup}><Plus className="h-4 w-4" /> Bus</StudioButton>
            </div>
            {groups.length ? (
              <ul className="space-y-2">
                {groups.map((group) => (
                  <BusStrip key={group.id} group={group} returns={returns}
                    onSend={(id, gain) => setSend('groups', group.id, id, gain)}
                    onChange={(fields) => setGroup(group.id, fields)} onReenable={(target) => reenableGroup(group.id, target)} onRemove={() => removeGroup(group.id)} />
                ))}
              </ul>
            ) : <p className="text-xs text-port-text-muted">No buses. Add one, then route lanes to it from their headers.</p>}
          </div>
          <section className={`space-y-2 ${flush ? '@2xl:col-span-2' : '@3xl:col-span-2'}`} aria-label="Return buses">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-xs font-semibold text-port-text">Return buses</h2>
              <div className="flex flex-wrap gap-1">
                {Object.entries(EFFECT_NAMES).map(([kind, name]) => (
                  <StudioButton key={kind} off={returns.length >= DAW_MAX_RETURNS} onClick={() => addReturn(kind)}>
                    <Plus className="h-4 w-4" /> {name}
                  </StudioButton>
                ))}
              </div>
            </div>
            <ul className="grid gap-2 @2xl:grid-cols-2">
              {returns.map((bus) => (
                <BusStrip key={bus.id} group={bus} returns={returnSendTargets(session, bus)}
                  onChange={(fields) => setReturn(bus.id, fields)}
                  onSend={(id, gain) => setSend('returns', bus.id, id, gain)}
                  onRemove={() => onEdit((current) => removeDawReturn(current, bus.id))}>
                  <ReturnEffectFields bus={bus} onChange={(fields) => setReturn(bus.id, fields)} />
                </BusStrip>
              ))}
            </ul>
          </section>
          <div className="space-y-2 @3xl:col-span-2">
            <h2 className="text-xs font-semibold text-port-text">Output track</h2>
            {session.trackId ? (
              <TakeComparison key={session.trackId} trackId={session.trackId} controls={controls} transportPlaying={playing} />
            ) : <p className="text-xs text-port-text-muted">Bounce to a track to compare its takes here at matched loudness.</p>}
          </div>
        </div>
      )}
    </section>
  );
}
