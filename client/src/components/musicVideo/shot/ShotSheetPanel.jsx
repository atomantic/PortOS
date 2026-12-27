import LimitedTextarea from '../../ui/LimitedTextarea.jsx';
import { inputXsShrinkClass as inputCls } from '../controlClasses.js';
import { useMemo, useState } from 'react';
import useCommitOnUnmount from '../../../hooks/useCommitOnUnmount.js';
import { Plus, Trash2 } from '../../icons';
import ColorMatchBoard from './ColorMatchBoard.jsx';
import StageSection from '../StageSection.jsx';
import ShotSheetAi from './ShotSheetAi.jsx';
import ScenePoster from '../scene/ScenePoster.jsx';
import { musicVideoImageSrc, scenePosterSrc } from '../../../lib/musicVideoPreview.js';
import { formatTimecode } from '../../../lib/formatters.js';
import { uuidv4 } from '../../../lib/uuid.js';
import { useSingleFlight } from '../../../hooks/useSingleFlight.js';
import useShotSheetMapFilter from '../../../hooks/useShotSheetMapFilter.js';
import { SHOT_SHEET_ANCHOR } from '../../../lib/musicVideoStages.js';
import {
  SHOT_CAMERA_MAX, SHOT_CAMERA_SET_DOWN, SHOT_SHEET_MAP_BARS, normalizeShotSheet, shotSheetBulkEdits, shotSheetCast, shotSheetMapRows, shotSheetMarkDoneEdits, shotSheetMediaEdits, shotSheetOptions, shotSheetProblems, shotSheetRows, shotSheetStretches,
} from '../../../../../server/lib/musicVideo/musicVideoShotSheet.js';
import { MUSIC_VIDEO_CAMERA_FRAME_ASPECTS } from '../../../../../server/lib/musicVideo/musicVideoFilmLook.js';
import { sceneClipIsFinal, sceneFinalApproved, selectedVideoTake } from '../../../../../server/lib/musicVideo/musicVideoFinalApproval.js';
import { FILM_LOOK_PRESETS, filmLookPreset } from '../../../lib/filmLook.js';
import FilmLookPresetOptions from '../../media/FilmLookPresetOptions.jsx';
import {
  MUSIC_VIDEO_TRANSITIONS, MUSIC_VIDEO_TRANSITION_GROUPS, MUSIC_VIDEO_TRANSITION_GROUP_LABELS, MUSIC_VIDEO_TRANSITION_LABELS,
} from '../../../../../server/lib/musicVideo/musicVideoTransitions.js';

/** A text box that grows to fit its text and commits on blur, only when its text changed. */
function SheetText({ label, value = '', rows = 2, disabled, onCommit, maxLength }) {
  const [draft, setDraft] = useState(value);
  const [saved, setSaved] = useState(value);
  // A save or an AI fill elsewhere replaces what's shown.
  if (value !== saved) { setSaved(value); setDraft(value); }
  const commit = useCommitOnUnmount(disabled ? null : draft, value, onCommit);
  return (
    <LimitedTextarea autoSize aria-label={label} rows={rows} value={draft} disabled={disabled} limit={maxLength}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => commit(draft)}
      className={inputCls} />
  );
}

/** A column you can pick from or type into: one list per column on the page, shared by every row. */
function SheetPick({ label, field, value = '', disabled, onCommit, maxLength }) {
  // The input is uncontrolled, so what is typed is tracked here for the unmount commit.
  const [typed, setTyped] = useState(null);
  const commit = useCommitOnUnmount(disabled ? null : typed, value, onCommit);
  return (
    <input key={value} aria-label={label} list={`mv-sheet-${field}`} defaultValue={value} disabled={disabled} maxLength={maxLength}
      onChange={(event) => setTyped(event.target.value)}
      onBlur={(event) => { commit(event.target.value); setTyped(null); }}
      className={inputCls} />
  );
}

// A value keeps its color wherever it comes back along its bar.
const MAP_TICK_SEC = 30;
const MAP_COLORS = ['bg-port-accent/30', 'bg-port-success/30', 'bg-port-warning/30', 'bg-port-error/30', 'bg-port-accent/60', 'bg-port-success/60', 'bg-port-warning/60', 'bg-port-error/60'];

/** The video's map: a bar each for location, camera and time of day, each stretch sized by its length in the song. Tapping one lists only its shots. */
function ShotSheetMap({ rows, active, onPick }) {
  const timed = rows.filter(({ scene }) => Number.isFinite(scene.startSec) && Number.isFinite(scene.endSec));
  const startSec = timed.length ? Math.min(...timed.map(({ scene }) => scene.startSec)) : 0;
  const span = timed.length ? Math.max(...timed.map(({ scene }) => scene.endSec)) - startSec : 0;
  const ticks = [];
  if (span > 0) for (let at = Math.ceil(startSec / MAP_TICK_SEC) * MAP_TICK_SEC; at < startSec + span; at += MAP_TICK_SEC) ticks.push(at);
  return (
    <div role="group" aria-label="Video map" className="min-w-0 space-y-1">
      {ticks.length > 0 && (
        <div aria-hidden="true" className="grid min-w-0 grid-cols-[5rem_minmax(0,1fr)] gap-1.5">
          <span />
          <div data-testid="map-ruler" className="relative h-4 min-w-0 overflow-hidden text-xs tabular-nums text-port-text-muted">
            {ticks.map((at) => (
              <span key={at} className="absolute top-0 border-l border-port-border pl-1" style={{ left: `${((at - startSec) / span) * 100}%` }}>{`${Math.floor(at / 60)}:${String(Math.round(at % 60)).padStart(2, '0')}`}</span>
            ))}
          </div>
        </div>
      )}
      {SHOT_SHEET_MAP_BARS.map(([bar, label, readValue]) => {
        const stretches = shotSheetStretches(rows, readValue);
        // A camera keeps one color whoever has it; the label says who.
        const colorKey = (value) => value.split(' · ')[0];
        const values = [...new Set(stretches.map((stretch) => stretch.value).filter(Boolean).map(colorKey))];
        return (
          <div key={bar} className="grid min-w-0 grid-cols-[5rem_minmax(0,1fr)] items-stretch gap-1.5">
            <span className="self-center text-xs text-port-text-muted">{label}</span>
            <div role="group" aria-label={label} className="flex min-h-[44px] min-w-0 overflow-hidden rounded border border-port-border">
              {stretches.map((stretch, index) => {
                const name = stretch.value || 'Not set';
                const color = stretch.value ? MAP_COLORS[values.indexOf(colorKey(stretch.value)) % MAP_COLORS.length] : 'bg-port-bg';
                const on = active?.bar === bar && active.value === stretch.value;
                const detail = `${formatTimecode(stretch.startSec)}, ${stretch.shots} shot${stretch.shots === 1 ? '' : 's'}`;
                return (
                  <button key={`${bar}-${stretch.startSec}-${index}`} type="button" aria-pressed={on} onClick={() => onPick(on ? null : { bar, value: stretch.value })}
                    aria-label={`${label} ${name}, ${detail}`} title={`${name}, ${detail}`}
                    style={{ flex: `${Math.max(stretch.endSec - stretch.startSec, 0.1)} 1 0` }}
                    className={`min-w-0 overflow-hidden border-r border-port-border px-1 py-1 text-left text-xs last:border-r-0 ${color} ${on ? 'ring-2 ring-inset ring-port-accent' : ''}`}>
                    <span className="block truncate font-medium">{name}</span>
                    <span className="block truncate tabular-nums text-port-text-muted">{formatTimecode(stretch.startSec)}</span>
                  </button>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}

const BULK_FIELDS = [['location', 'Location'], ['timeOfDay', 'Time of day'], ['light', 'Light'], ['emotion', 'Emotion'], ['view', 'View']];

/** Set one column across the shots listed, so a stretch of the video can be planned in one go. */
function BulkFill({ rows, disabled, onApply }) {
  const [field, setField] = useState('location');
  const [value, setValue] = useState('');
  const [onlyEmpty, setOnlyEmpty] = useState(true);
  const edits = shotSheetBulkEdits(rows, field, value, { onlyEmpty });
  const apply = async () => {
    const patches = edits.map(({ sceneId, shotSheet }) => ({ sceneId, patch: { shotSheetFields: { [field]: shotSheet[field] } } }));
    if (await onApply(patches)) setValue('');
  };
  return (
    <fieldset disabled={disabled} className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
      <legend className="sr-only">Set a column across the shots listed</legend>
      <select aria-label="Column to set" value={field} onChange={(event) => setField(event.target.value)} className={`${inputCls} max-w-[9rem]`}>
        {BULK_FIELDS.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
      </select>
      <input aria-label="Value to set" list={`mv-sheet-${field}`} value={value} onChange={(event) => setValue(event.target.value)} className={`${inputCls} max-w-xs`} placeholder="Value" />
      <label className="inline-flex min-h-[44px] items-center gap-1 pointer-fine:sm:min-h-0">
        <input type="checkbox" checked={onlyEmpty} onChange={(event) => setOnlyEmpty(event.target.checked)} /> Only empty
      </label>
      <button type="button" disabled={!value.trim() || !edits.length} onClick={apply} className="min-h-[44px] rounded border border-port-border px-2 py-1 disabled:opacity-50 pointer-fine:sm:min-h-0">
        Set on {edits.length} listed shot{edits.length === 1 ? '' : 's'}
      </button>
    </fieldset>
  );
}

function nextCuts(camera, change) {
  const transitionIn = 'transitionIn' in change ? change.transitionIn : camera.cuts?.transitionIn;
  const transitionOut = 'transitionOut' in change ? change.transitionOut : camera.cuts?.transitionOut;
  const glitches = 'glitches' in change ? change.glitches : camera.cuts?.glitches;
  const cuts = {
    ...(MUSIC_VIDEO_TRANSITIONS.includes(transitionIn) ? { transitionIn } : {}),
    ...(MUSIC_VIDEO_TRANSITIONS.includes(transitionOut) ? { transitionOut } : {}),
    ...(Array.isArray(glitches) && glitches.length ? { glitches } : {}),
  };
  return Object.keys(cuts).length ? cuts : null;
}

function nextOsd(camera, change) {
  const record = 'record' in change ? change.record === true : camera.osd?.record === true;
  const date = 'date' in change ? String(change.date || '').trim().slice(0, 24) : (camera.osd?.date || '');
  const osd = { ...(record ? { record: true } : {}), ...(date ? { date } : {}) };
  return Object.keys(osd).length ? osd : null;
}

/** Grouped `<optgroup>` entries for Music Video transition and glitch styles. */
function TransitionOptionGroups() {
  return Object.entries(MUSIC_VIDEO_TRANSITION_GROUPS).map(([group, styles]) => (
    <optgroup key={group} label={MUSIC_VIDEO_TRANSITION_GROUP_LABELS[group]}>
      {styles.map((style) => <option key={style} value={style}>{MUSIC_VIDEO_TRANSITION_LABELS[style]}</option>)}
    </optgroup>
  ));
}

/** Look, frame, cut defaults and the camcorder display for one camera. Absent follows the video. */
function CameraFinish({ camera, onPatch }) {
  const preset = FILM_LOOK_PRESETS.some((entry) => entry.id === camera.filmLook?.preset)
    ? camera.filmLook.preset
    : (camera.filmLook ? 'custom' : '');
  const aspect = MUSIC_VIDEO_CAMERA_FRAME_ASPECTS.includes(camera.frame?.aspect) ? camera.frame.aspect : '';
  const glitch = MUSIC_VIDEO_TRANSITIONS.includes(camera.cuts?.glitches?.[0]?.style) ? camera.cuts.glitches[0].style : '';
  const matte = /^#[0-9a-f]{6}$/i.test(camera.frame?.matte || '') ? camera.frame.matte : '#000000';
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      <select aria-label={`${camera.name} film look`} value={preset} className={`${inputCls} max-w-[10rem]`}
        onChange={(event) => {
          const value = event.target.value;
          if (value === 'custom') return;
          onPatch({ filmLook: value ? filmLookPreset(value) : null });
        }}>
        <option value="">Video&apos;s look</option>
        {preset === 'custom' && <option value="custom">Custom</option>}
        <FilmLookPresetOptions />
      </select>
      <select aria-label={`${camera.name} frame`} value={aspect} className={`${inputCls} max-w-[7rem]`}
        onChange={(event) => {
          const next = event.target.value;
          onPatch({ frame: next ? { aspect: next, ...(camera.frame?.matte ? { matte: camera.frame.matte } : {}) } : null });
        }}>
        <option value="">Video frame</option>
        {MUSIC_VIDEO_CAMERA_FRAME_ASPECTS.map((entry) => <option key={entry} value={entry}>{entry}</option>)}
      </select>
      {aspect && (
        <input aria-label={`${camera.name} matte`} type="color" value={matte}
          onChange={(event) => onPatch({ frame: { aspect, matte: event.target.value } })}
          className="h-8 w-8 rounded border border-port-border bg-port-bg" />
      )}
      <select aria-label={`${camera.name} effect in`} value={MUSIC_VIDEO_TRANSITIONS.includes(camera.cuts?.transitionIn) ? camera.cuts.transitionIn : ''} className={`${inputCls} max-w-[9rem]`}
        onChange={(event) => onPatch({ cuts: nextCuts(camera, { transitionIn: event.target.value || null }) })}>
        <option value="">No default in</option>
        <TransitionOptionGroups />
      </select>
      <select aria-label={`${camera.name} effect out`} value={MUSIC_VIDEO_TRANSITIONS.includes(camera.cuts?.transitionOut) ? camera.cuts.transitionOut : ''} className={`${inputCls} max-w-[9rem]`}
        onChange={(event) => onPatch({ cuts: nextCuts(camera, { transitionOut: event.target.value || null }) })}>
        <option value="">No default out</option>
        <TransitionOptionGroups />
      </select>
      <select aria-label={`${camera.name} default glitch`} value={glitch} className={`${inputCls} max-w-[9rem]`}
        onChange={(event) => onPatch({ cuts: nextCuts(camera, { glitches: event.target.value ? [{ atSec: 0, style: event.target.value }] : null }) })}>
        <option value="">No default glitch</option>
        <TransitionOptionGroups />
      </select>
      <label className="inline-flex min-h-[44px] items-center gap-1 pointer-fine:sm:min-h-0">
        <input type="checkbox" aria-label={`${camera.name} record mark`} checked={camera.osd?.record === true}
          onChange={(event) => onPatch({ osd: nextOsd(camera, { record: event.target.checked }) })} />
        REC
      </label>
      <input key={`d-${camera.osd?.date || ''}`} aria-label={`${camera.name} on-screen date`} placeholder="On-screen date" defaultValue={camera.osd?.date || ''} maxLength={24} className={`${inputCls} max-w-[9rem]`}
        onBlur={(event) => {
          const date = event.target.value.trim();
          if (date !== (camera.osd?.date || '')) onPatch({ osd: nextOsd(camera, { date }) });
        }} />
    </div>
  );
}

/** The cameras that exist in this video: each shot on the sheet picks one. */
function CameraList({ project, disabled, onChange }) {
  const cameras = project.cameras || [];
  const patch = (id, change) => onChange(cameras.map((camera) => (camera.id === id ? { ...camera, ...change } : camera)));
  const add = () => onChange([...cameras, { id: `cam-${uuidv4().slice(0, 8)}`, name: `Camera ${cameras.length + 1}`, kind: 'in-world' }]);
  return (
    <fieldset disabled={disabled} className="min-w-0 space-y-1.5">
      <legend className="text-xs font-medium">Cameras in this video</legend>
      {cameras.map((camera) => (
        <div key={camera.id} className="space-y-1">
          <div className="grid min-w-0 gap-1.5 sm:grid-cols-[10rem_7.5rem_7rem_8rem_minmax(0,1fr)_2.75rem]">
            <div className="min-w-0">
              <input key={`n-${camera.name}`} aria-label="Camera name" defaultValue={camera.name} maxLength={120} className={inputCls}
                onBlur={(event) => { const name = event.target.value.trim(); if (name && name !== camera.name) patch(camera.id, { name }); }} />
              <label className="mt-1 flex min-h-[44px] items-center gap-1 text-xs pointer-fine:sm:min-h-0">
                <input type="checkbox" aria-label={`${camera.name}: do not match`} checked={!!camera.doNotMatch}
                  onChange={(event) => patch(camera.id, { doNotMatch: event.target.checked })} />
                Do not match
              </label>
            </div>
            <select aria-label={`${camera.name} kind`} value={camera.kind} className={inputCls} onChange={(event) => patch(camera.id, { kind: event.target.value })}>
              <option value="in-world">In world</option>
              <option value="observer">Observer</option>
            </select>
            <select aria-label={`${camera.name} shoots`} value={camera.output || ''} className={inputCls} onChange={(event) => patch(camera.id, { output: event.target.value || null })}>
              <option value="">Photo/Video</option>
              <option value="video">Video</option>
              <option value="image">Photo</option>
            </select>
            <input key={`o-${camera.owner || ''}`} aria-label={`${camera.name} owner`} placeholder="Owner" defaultValue={camera.owner || ''} maxLength={120} className={inputCls}
              onBlur={(event) => { if (event.target.value.trim() !== (camera.owner || '')) patch(camera.id, { owner: event.target.value.trim() }); }} />
            <input key={`r-${camera.rule || ''}`} aria-label={`${camera.name} rule`} placeholder="How it behaves in the story" defaultValue={camera.rule || ''} maxLength={1000} className={inputCls}
              onBlur={(event) => { if (event.target.value.trim() !== (camera.rule || '')) patch(camera.id, { rule: event.target.value.trim() }); }} />
            <button type="button" aria-label={`Remove ${camera.name}`} onClick={() => onChange(cameras.filter((entry) => entry.id !== camera.id))}
              className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded border border-port-border text-port-text-muted">
              <Trash2 size={14} aria-hidden="true" />
            </button>
          </div>
          <label className="block text-xs text-port-text-muted">
            Picture style
            <input key={`s-${camera.style || ''}`} aria-label={`${camera.name} picture style`} placeholder="Replaces the project style for this camera's shots" defaultValue={camera.style || ''} maxLength={500} className={`${inputCls} mt-0.5`}
              onBlur={(event) => { if (event.target.value.trim() !== (camera.style || '')) patch(camera.id, { style: event.target.value.trim() }); }} />
            <span className="block">Replaces the project style for this camera's shots</span>
          </label>
          <CameraFinish camera={camera} onPatch={(change) => patch(camera.id, change)} />
        </div>
      ))}
      {cameras.length < SHOT_CAMERA_MAX && (
        <button type="button" onClick={add} className="inline-flex min-h-[44px] items-center gap-1 rounded border border-port-border px-2 py-1 text-xs pointer-fine:sm:min-h-0">
          <Plus size={12} aria-hidden="true" /> Add camera
        </button>
      )}
    </fieldset>
  );
}

/** One shot's row. Each column is the director's own plan; the prompts it sits beside are shown on request. */
function SheetRow({ project, row, cast, showPrompts, disabled, onEdit, onOpen, onApproveFinal = null }) {
  const { scene, sheet, lyric, camera, frameOutdated, problems, output } = row;
  const setField = (field, value) => onEdit(scene.sceneId, { ...sheet, [field]: value });
  const label = scene.label || 'Shot';
  const toggleCharacter = (name) => {
    const current = sheet.characters || [];
    setField('characters', current.includes(name) ? current.filter((entry) => entry !== name) : [...current, name]);
  };
  const onCamera = (cameraId) => {
    const next = project.cameras?.find((entry) => entry.id === cameraId);
    // An observer has nobody behind it, so changing to one clears the holder.
    onEdit(scene.sceneId, { ...sheet, cameraId: cameraId || null, holder: next?.kind === 'observer' ? null : sheet.holder });
  };
  return (
    <tr className="align-top">
      <td className="whitespace-nowrap p-1.5 text-xs tabular-nums">
        <button type="button" onClick={() => onOpen(scene.sceneId)} aria-label={`Open ${label}`} className="block min-h-[44px] font-medium text-port-accent pointer-fine:sm:min-h-0">{label}</button>
        {Number.isFinite(scene.startSec) ? formatTimecode(scene.startSec) : 'Untimed'}
        {Number.isFinite(scene.startSec) && Number.isFinite(scene.endSec) && <span className="block text-port-text-muted">{(scene.endSec - scene.startSec).toFixed(1)}s</span>}
        <label className="mt-1 flex min-h-[44px] items-center gap-1 pointer-fine:sm:min-h-0">
          {/* Done is stored as `checked`, the box's first name. */}
          <input type="checkbox" aria-label={`${label} done`} checked={!!sheet.checked} disabled={disabled} onChange={(event) => setField('checked', event.target.checked)} /> Done
        </label>
        {/* #16136: the shot card's Approve for final, for a selected draft clip. */}
        {onApproveFinal && selectedVideoTake(scene) && (sceneClipIsFinal(scene)
          ? <span className="mt-1 block text-port-success">Final</span>
          : (
            <label className="mt-1 flex min-h-[44px] items-center gap-1 pointer-fine:sm:min-h-0">
              <input type="checkbox" aria-label={`${label} approved for final`} checked={sceneFinalApproved(scene)} disabled={disabled}
                onChange={(event) => onApproveFinal([scene.sceneId], event.target.checked)} /> Final
            </label>
          ))}
      </td>
      <td className="w-28 p-1.5">
        <button type="button" onClick={() => onOpen(scene.sceneId)} aria-label={`Open ${label} from preview`} className="block min-h-[44px] min-w-[44px] rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-port-accent">
          <ScenePoster scene={scene} src={scenePosterSrc(scene, project.scenes) || musicVideoImageSrc(scene.panelArt)} className="aspect-video w-24 rounded" iconSize={14} />
        </button>
        {frameOutdated && <span className="mt-0.5 block text-xs text-port-warning">{row.frameOutdatedReasons?.length ? row.frameOutdatedReasons.join(' · ') : 'Details changed since this frame'}</span>}
      </td>
      <td className="w-32 p-1.5 text-xs italic">{lyric || <span className="not-italic text-port-text-muted">Instrumental</span>}</td>
      <td className="w-40 space-y-1 p-1.5">
        <select aria-label={`${label} camera`} value={sheet.cameraId || ''} disabled={disabled} className={inputCls} onChange={(event) => onCamera(event.target.value)}>
          <option value="">No camera set</option>
          {(project.cameras || []).map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
        </select>
        <span className="block text-xs text-port-text-muted">{output === 'image' ? 'Photo' : 'Video'}</span>
        {camera?.kind !== 'observer' && (
          <select aria-label={`${label} held by`} value={sheet.holder || ''} disabled={disabled || !camera} className={inputCls} onChange={(event) => setField('holder', event.target.value || null)}>
            <option value="">Held by</option>
            {cast.map((name) => <option key={name} value={name}>{name}</option>)}
            <option value={SHOT_CAMERA_SET_DOWN}>Set down, nobody holding</option>
          </select>
        )}
      </td>
      <td className="w-44 p-1.5"><SheetText label={`${label} view`} value={sheet.view} rows={1} maxLength={1000} disabled={disabled} onCommit={(value) => setField('view', value)} /></td>
      <td className="w-36 space-y-1 p-1.5">
        <SheetPick label={`${label} location`} field="location" value={sheet.location} maxLength={200} disabled={disabled} onCommit={(value) => setField('location', value)} />
        <SheetPick label={`${label} time of day`} field="timeOfDay" value={sheet.timeOfDay} maxLength={100} disabled={disabled} onCommit={(value) => setField('timeOfDay', value)} />
        <SheetPick label={`${label} light`} field="light" value={sheet.light} maxLength={300} disabled={disabled} onCommit={(value) => setField('light', value)} />
      </td>
      <td className="w-28 p-1.5">
        <div role="group" aria-label={`${label} characters`} className="flex flex-wrap gap-1">
          {cast.map((name) => {
            const on = (sheet.characters || []).includes(name);
            return (
              <button key={name} type="button" aria-pressed={on} disabled={disabled} onClick={() => toggleCharacter(name)}
                className={`min-h-[44px] rounded-full border px-2 py-0.5 text-xs pointer-fine:sm:min-h-0 ${on ? 'border-port-accent bg-port-accent/10 text-port-accent' : 'border-port-border text-port-text-muted'}`}>{name}</button>
            );
          })}
        </div>
      </td>
      <td className="min-w-[14rem] p-1.5"><SheetText label={`${label} action`} value={sheet.action} rows={3} maxLength={2000} disabled={disabled} onCommit={(value) => setField('action', value)} /></td>
      <td className="w-36 p-1.5"><SheetPick label={`${label} emotion`} field="emotion" value={sheet.emotion} maxLength={300} disabled={disabled} onCommit={(value) => setField('emotion', value)} /></td>
      <td className="w-44 p-1.5">
        <SheetText label={`${label} notes`} value={sheet.notes} maxLength={2000} disabled={disabled} onCommit={(value) => setField('notes', value)} />
        {problems.map((text) => <span key={text} className="mt-0.5 block text-xs text-port-warning">{text}</span>)}
      </td>
      {showPrompts && (
        <td className="min-w-[24rem] p-1.5 text-xs text-port-text-muted">
          <p><span className="font-medium text-port-text">Frame: </span>{scene.framePrompt || 'None'}</p>
          <p className="mt-1"><span className="font-medium text-port-text">Motion: </span>{scene.prompt || 'None'}</p>
        </td>
      )}
    </tr>
  );
}

/**
 * The shot sheet on Shots: the whole video on one screen, to read the story
 * through and plan each shot without rendering a frame. Filled columns save
 * as you leave them, to the same record the shot editor's Shot details edit. A
 * shot set to use its details sends these columns with its frame and motion
 * prompts; any other shot sends its own prompts alone (shown with Show prompts).
 */
export default function ShotSheetPanel({ board }) {
  const { project, locked, editSceneLocal, saveScene, editProjectLocal, saveProjectFields, onEditShot, treatment, approveFinal = null } = board;
  const [query, setQuery] = useState('');
  const [cameraFilter, setCameraFilter] = useState('');
  const [outdatedOnly, setOutdatedOnly] = useState(false);
  const [mapFilter, setMapFilter] = useShotSheetMapFilter();
  const [notDoneOnly, setNotDoneOnly] = useState(false);
  const [problemsOnly, setProblemsOnly] = useState(false);
  const [showPrompts, setShowPrompts] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [aiApplying, setAiApplying] = useState(false);
  const [bulkSaving, setBulkSaving] = useState(false);
  const sheetLocked = locked || aiApplying || bulkSaving;
  const rows = useMemo(() => shotSheetRows(project).map((row, at, all) => ({ ...row, problems: shotSheetProblems(row, all[at - 1]) })), [project]);
  const options = useMemo(() => ['view', 'location', 'timeOfDay', 'light', 'emotion'].map((field) => [field, shotSheetOptions(project, field)]), [project]);
  const cast = useMemo(() => shotSheetCast(project), [project]);
  const outdated = rows.filter((row) => row.frameOutdated).length;
  const done = rows.filter((row) => row.sheet.checked).length;
  const withProblems = rows.filter((row) => row.problems.length).length;
  const needle = query.trim().toLowerCase();
  const listed = shotSheetMapRows(rows, mapFilter).filter((row) => {
    if (outdatedOnly && !row.frameOutdated) return false;
    if (notDoneOnly && row.sheet.checked) return false;
    if (problemsOnly && !row.problems.length) return false;
    if (cameraFilter && row.sheet.cameraId !== cameraFilter) return false;
    if (!needle) return true;
    const { characters = [], view, location, timeOfDay, light, action, emotion, notes } = row.sheet;
    return [row.scene.label, row.lyric, row.scene.framePrompt, row.scene.prompt, ...characters, view, location, timeOfDay, light, action, emotion, notes]
      .some((text) => typeof text === 'string' && text.toLowerCase().includes(needle));
  });
  const editSheet = (sceneId, sheet) => {
    const shotSheet = normalizeShotSheet(sheet);
    editSceneLocal(sceneId, { shotSheet });
    saveScene(sceneId, { shotSheet });
  };
  const saveSheets = useSingleFlight(async (edits) => {
    if (sheetLocked) return false;
    setBulkSaving(true);
    try {
      // The save response updates the board. Failed rows keep their saved values
      // so the same action can retry them.
      let allSaved = true;
      for (const { sceneId, patch } of edits) {
        if (!(await saveScene(sceneId, patch))) allSaved = false;
      }
      return allSaved;
    } finally {
      setBulkSaving(false);
    }
  });
  // Filtered, it marks only the shots listed, so a filter never ticks shots out of sight.
  const markDoneEdits = shotSheetMarkDoneEdits(listed);
  const mediaEdits = shotSheetMediaEdits(rows);
  const matchMedia = async () => {
    const shotDirections = mediaEdits.filter((edit) => edit.medium).map(({ sceneId, medium }) => ({ sceneId, medium, mediumPinned: true }));
    if (shotDirections.length && !(await treatment.save({ shotDirections }))) return;
    for (const { sceneId, visualLayer } of mediaEdits) {
      if (visualLayer) { editSceneLocal(sceneId, { visualLayer }); saveScene(sceneId, { visualLayer }); }
    }
  };
  const editCameras = (cameras) => {
    editProjectLocal({ cameras });
    saveProjectFields({ cameras });
  };
  const summary = `${done} of ${rows.length} shots done${withProblems ? ` · ${withProblems} incomplete` : ''}${outdated ? ` · ${outdated} frame${outdated === 1 ? '' : 's'} older than ${outdated === 1 ? 'its prompt' : 'their prompts'}` : ''}`;
  return (
    <StageSection id={SHOT_SHEET_ANCHOR} title="Shot sheet" summary={summary}>
      <ShotSheetMap rows={rows} active={mapFilter} onPick={setMapFilter} />
      <CameraList project={project} disabled={locked} onChange={editCameras} />
      <ColorMatchBoard project={project} disabled={locked} onProject={editProjectLocal} />
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <input type="search" aria-label="Search shots" placeholder="Search shots" value={query} onChange={(event) => setQuery(event.target.value)} className={`${inputCls} max-w-xs`} />
        <select aria-label="Filter by camera" value={cameraFilter} onChange={(event) => setCameraFilter(event.target.value)} className={`${inputCls} max-w-[12rem]`}>
          <option value="">All cameras</option>
          {(project.cameras || []).map((camera) => <option key={camera.id} value={camera.id}>{camera.name}</option>)}
        </select>
        <label className="inline-flex min-h-[44px] items-center gap-1 pointer-fine:sm:min-h-0">
          <input type="checkbox" checked={notDoneOnly} onChange={(event) => setNotDoneOnly(event.target.checked)} /> Only not done
        </label>
        <label className="inline-flex min-h-[44px] items-center gap-1 pointer-fine:sm:min-h-0">
          <input type="checkbox" checked={problemsOnly} onChange={(event) => setProblemsOnly(event.target.checked)} /> Only incomplete
        </label>
        <label className="inline-flex min-h-[44px] items-center gap-1 pointer-fine:sm:min-h-0">
          <input type="checkbox" checked={outdatedOnly} onChange={(event) => setOutdatedOnly(event.target.checked)} /> Only frames older than their prompt
        </label>
        <label className="inline-flex min-h-[44px] items-center gap-1 pointer-fine:sm:min-h-0">
          <input type="checkbox" checked={showPrompts} onChange={(event) => setShowPrompts(event.target.checked)} /> Show prompts
        </label>
        <span className="text-port-text-muted">{listed.length} shown</span>
      </div>
      {mediaEdits.length > 0 && (
        <button type="button" disabled={locked} onClick={matchMedia} className="min-h-[44px] rounded border border-port-warning px-2 py-1 text-xs text-port-warning pointer-fine:sm:min-h-0">
          Match {mediaEdits.length} shot{mediaEdits.length === 1 ? '' : 's'} to {mediaEdits.length === 1 ? 'its camera' : 'their cameras'}
        </button>
      )}
      <BulkFill rows={listed} disabled={sheetLocked} onApply={saveSheets} />
      {options.map(([field, values]) => (
        <datalist key={field} id={`mv-sheet-${field}`}>{values.map((value) => <option key={value} value={value} />)}</datalist>
      ))}
      <div className="flex flex-wrap gap-2">
        <button type="button" aria-expanded={aiOpen} onClick={() => setAiOpen((open) => !open)} className="min-h-[44px] rounded border border-port-border px-2 py-1 text-xs pointer-fine:sm:min-h-0">
          {aiOpen ? 'Hide AI help' : 'AI help'}
        </button>
        {markDoneEdits.length > 0 && (
          <button type="button" disabled={sheetLocked} onClick={() => saveSheets(markDoneEdits.map(({ sceneId }) => ({
            sceneId, patch: { shotSheet: { checked: true } },
          })))} className="min-h-[44px] rounded border border-port-success px-2 py-1 text-xs text-port-success pointer-fine:sm:min-h-0">
            {listed.length === rows.length ? 'Mark all done' : `Mark ${markDoneEdits.length} shown done`}
          </button>
        )}
      </div>
      {aiOpen && (
        <ShotSheetAi project={project} rows={listed} disabled={locked || bulkSaving}
          onApplyingChange={setAiApplying}
          // Saved before it shows, so a failed shot stays a pending proposal that Apply can retry.
          onApply={async (sceneId, patch) => {
            const saved = await saveScene(sceneId, patch);
            if (saved) editSceneLocal(sceneId, patch);
            return saved;
          }} />
      )}
      <div className="max-h-[85vh] overflow-auto rounded border border-port-border [--port-sticky-top-offset:2.5rem]">
        <table className="w-full min-w-[78rem] border-collapse text-left">
          <thead className="sticky top-0 z-10 bg-port-card text-xs text-port-text-muted">
            <tr>
              {['Shot', 'Frame', 'Lyric', 'Camera', 'View', 'Where, time, light', 'Who', 'Action', 'Emotion', 'Notes', ...(showPrompts ? ['Prompts'] : [])]
                .map((heading) => <th key={heading} scope="col" className="border-b border-port-border p-1.5 font-medium">{heading}</th>)}
            </tr>
          </thead>
          <tbody className="divide-y divide-port-border">
            {listed.map((row) => (
              <SheetRow key={row.scene.sceneId} project={project} row={row} cast={cast} showPrompts={showPrompts} disabled={sheetLocked} onEdit={editSheet} onOpen={onEditShot} onApproveFinal={approveFinal} />
            ))}
          </tbody>
        </table>
      </div>
    </StageSection>
  );
}
