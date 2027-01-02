// Film Blocking panel: build cuts, repair stale shots, manage cast instances and key the current shot's people and camera at the playhead.

import { useEffect, useMemo, useRef, useState } from 'react';
import useFieldDraft from '../../hooks/useFieldDraft.js';
import { plural } from '../../lib/formatters.js';
import InlineConfirmRow from '../ui/InlineConfirmRow.jsx';
import { PREVIZ_PAWN_COLORS } from '../../../../server/lib/musicVideo/musicVideoPrevizLimits.js';
import { FILM_PREVIZ_HAND_SIDES, FILM_PREVIZ_LIMITS, FILM_PREVIZ_POSES, FILM_PREVIZ_SETS } from '../../../../server/lib/film/filmPrevizVocabulary.js';
import FilmCopyBlocking from './apply/FilmCopyBlocking.jsx';
import FilmBlockingSave from './FilmBlockingSave.jsx';
import FilmSaveError from './FilmSaveError.jsx';
import { filmShotLabel } from './filmShotLabel.js';
import { cameraKeysFull, marksFull } from './stage/stageBlocking.js';
import {
  FILM_PREVIZ_BUILTIN_SETS, buildFilmPreviz, copyFilmPrevizShot, defaultFilmPrevizShot, filmPrevizCopyRefusal, filmPrevizInstanceNames, filmPrevizSet, keyFilmBlocking, keyFilmCamera,
  KEY_EPSILON, newFilmPrevizInstanceId, pruneFilmPrevizShots, relinkFilmPrevizShot, removeFilmBlockingKey, removeFilmCameraKey, sampleFilmBlocking, sampleFilmCamera,
} from '../../../../server/lib/film/filmPreviz.js';

const field = 'min-h-7 rounded border border-port-border bg-port-bg px-1.5 text-xs pointer-coarse:min-h-11';
const label = 'text-[11px] text-port-text-muted';
const POSE_LABELS = { stand: 'Standing', walk: 'Walking', run: 'Running', crouch: 'Crouching', sit: 'Seated', 'lie-left': 'Lying on left side', 'lie-right': 'Lying on right side' };
const fixed = (value, digits = 2) => (Number.isFinite(value) ? Number(value.toFixed(digits)) : 0);

// A shot without one instance: their blocking and every pick that named them (point of view, aim, in frame).
// A shot that never named the instance comes back as the same object: the server's retained-shot check
// compares shapes, so adding null keys to an unrelated shot would reject the save.
const namesInstance = (shot, id) => shot.holderId === id || shot.aimId === id
  || (Array.isArray(shot.visibleIds) && shot.visibleIds.includes(id))
  || (shot.blocking || []).some((track) => track.instanceId === id);
const withoutInstance = (shot, id) => (namesInstance(shot, id) ? {
  ...shot,
  holderId: shot.holderId === id ? null : shot.holderId ?? null,
  aimId: shot.aimId === id ? null : shot.aimId ?? null,
  visibleIds: Array.isArray(shot.visibleIds) ? shot.visibleIds.filter((item) => item !== id) : shot.visibleIds ?? null,
  blocking: (shot.blocking || []).filter((track) => track.instanceId !== id),
} : shot);

/** A labeled number that commits on blur or Enter, so typing never saves half a value. */
function NumberField({ id, text: name, value, onCommit, min, max, step = 0.1 }) {
  const draft = useFieldDraft(value, (text) => {
    const next = Number(text);
    if (text.trim() === '' || !Number.isFinite(next)) return;
    const bounded = Math.min(max, Math.max(min, next));
    if (bounded !== value) onCommit(bounded);
  });
  return (
    <span className="inline-flex items-center gap-1">
      <label className={label} htmlFor={id}>{name}</label>
      <input
        id={id}
        type="number"
        inputMode="decimal"
        className={`${field} w-16`}
        value={draft.value}
        min={min}
        max={max}
        step={step}
        onChange={draft.onChange}
        onBlur={draft.onBlur}
        onKeyDown={(event) => { if (event.key === 'Enter') draft.onBlur(); }}
      />
    </span>
  );
}

function DiscardUnassignedBlocking({ ids, onDiscard }) {
  const [source, setSource] = useState('');
  const [confirming, setConfirming] = useState(null);
  const selected = ids.includes(source) ? source : '';
  const discard = () => {
    onDiscard(confirming);
    setConfirming(null);
    setSource('');
  };
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <label className={label} htmlFor="film-previz-discard">Unassigned blocking</label>
        <select id="film-previz-discard" className={field} value={selected} onChange={(event) => {
          setSource(event.target.value);
          setConfirming(null);
        }}>
          <option value="">Choose a saved shot</option>
          {ids.map((id) => <option key={id} value={id}>{id}</option>)}
        </select>
        <button type="button" className="port-studio-btn" disabled={!selected} onClick={() => setConfirming(selected)}>Discard selected blocking</button>
      </div>
      {confirming && ids.includes(confirming) && (
        <InlineConfirmRow question={`Discard saved blocking for ${confirming}?`} description="Other shots and cast instances are kept."
          confirmText="Discard blocking" onConfirm={discard} onCancel={() => setConfirming(null)} dismissOnEscape />
      )}
    </div>
  );
}

// Removing, discarding and relinking blocking here gives `commit` no label, so these are no Undo steps: the server takes no
// blocking back for a shot that the saved script does not have.
function Problems({ problems, catalog, scenes, commit }) {
  const lines = [];
  if (problems.removedShotIds.length) {
    lines.push(
      <li key="removed" className="flex flex-wrap items-center gap-1.5">
        <span>Blocking for shots no longer in this draft: {problems.removedShotIds.join(', ')}.</span>
        <button type="button" className="port-studio-btn" onClick={() => commit((previz) => pruneFilmPrevizShots(previz, scenes))}>Remove it</button>
      </li>,
    );
  }
  if (problems.provisionalShotIds.length) {
    lines.push(<li key="provisional">Before blocking these shots, add a unique note such as <code>[[SHOT sidewalk 8s]]</code> in Script: {problems.provisionalShotIds.join(', ')}.</li>);
  }
  if (problems.unresolvedShotIds.length) {
    lines.push(
      <li key="unresolved" className="space-y-1.5">
        <p>Saved blocking is kept off the Stage until you relink it to an unblocked shot: {problems.unresolvedShotIds.join(', ')}.</p>
        <DiscardUnassignedBlocking ids={problems.unresolvedShotIds} onDiscard={(id) => commit((previz) => {
          if (!Object.hasOwn(previz.shots, id)) return previz;
          const { [id]: _discarded, ...shots } = previz.shots;
          return { ...previz, shots };
        })} />
      </li>,
    );
  }
  for (const set of problems.missingSets) {
    lines.push(<li key={`set-${set.shotId}`}>Shot {set.shotId}: {set.name} {set.status === 'unlinked' ? 'is not linked in Cast' : set.status === 'missing' ? 'could not be found' : 'has no greybox'}; the neutral floor stands in.</li>);
  }
  for (const view of problems.missingViews) lines.push(<li key={`view-${view.shotId}`}>Shot {view.shotId}: its saved camera {view.viewShotId} was removed.</li>);
  if (problems.unresolvedCast.length) {
    lines.push(<li key="cast">Not linked in Cast: {problems.unresolvedCast.map((instance) => instance.name).join(', ')}.</li>);
  }
  if (catalog.status === 'error') {
    lines.push(
      <li key="catalog" className="flex flex-wrap items-center gap-1.5">
        <span>The linked Catalog cast could not be read.</span>
        <button type="button" className="port-studio-btn" onClick={catalog.reload}>Retry</button>
      </li>,
    );
  }
  if (!lines.length) return null;
  return <ul aria-label="Blocking repairs" className="space-y-1 rounded border border-port-warning/40 bg-port-warning/10 p-2 text-[11px] text-port-warning">{lines}</ul>;
}

function CastList({ cast, names, catalog, commit, retainedCastIds }) {
  const [pick, setPick] = useState('');
  const [name, setName] = useState('');
  const add = () => {
    const character = catalog.characters.find((item) => item.id === pick);
    const instanceName = character ? character.name : name.trim();
    if (!instanceName) return;
    commit((previz) => ({
      ...previz,
      cast: [...previz.cast, { id: newFilmPrevizInstanceId(previz.cast, instanceName), name: instanceName, ...(character ? { ingredientId: character.id } : {}) }],
    }), { label: `Add ${instanceName} to the cast` });
    setName('');
  };
  const patch = (id, change) => commit((previz) => ({ ...previz, cast: previz.cast.map((item) => (item.id === id ? { ...item, ...change } : item)) }),
    { label: `Change ${Object.hasOwn(change, 'scale') ? 'scale' : 'color'} of ${names[id]}` });
  const remove = (id) => commit((previz) => ({
    cast: previz.cast.filter((item) => item.id !== id),
    shots: Object.fromEntries(Object.entries(previz.shots).map(([shotId, shot]) => [shotId, withoutInstance(shot, id)])),
  }), { label: `Remove ${names[id]}`, announce: true });
  return (
    <section aria-label="Cast instances" className="space-y-1.5">
      <h4 className="text-xs font-semibold text-port-text">Cast</h4>
      <ul className="space-y-1">
        {cast.map((instance) => (
          <li key={instance.id} className="flex flex-wrap items-center gap-1.5 text-xs">
            <span className="min-w-0 flex-1 truncate font-medium" title={instance.id}>{names[instance.id]}</span>
            <label className="sr-only" htmlFor={`film-cast-color-${instance.id}`}>{`${names[instance.id]} color`}</label>
            <select id={`film-cast-color-${instance.id}`} className={field} value={instance.color || ''} onChange={(event) => patch(instance.id, { color: event.target.value || null })}>
              <option value="">Auto color</option>
              {PREVIZ_PAWN_COLORS.map((color) => <option key={color.id} value={color.id}>{color.label}</option>)}
            </select>
            <NumberField id={`film-cast-scale-${instance.id}`} text="Scale" value={instance.scale ?? 1} min={FILM_PREVIZ_LIMITS.scale.min} max={FILM_PREVIZ_LIMITS.scale.max} onCommit={(scale) => patch(instance.id, { scale })} />
            <button type="button" className="port-studio-btn" disabled={retainedCastIds.has(instance.id)} title={retainedCastIds.has(instance.id) ? 'Relink this actor’s saved blocking before removing them.' : undefined} onClick={() => remove(instance.id)}>{`Remove ${names[instance.id]}`}</button>
          </li>
        ))}
      </ul>
      {cast.length < FILM_PREVIZ_LIMITS.cast && (
        <div className="flex flex-wrap items-end gap-1.5">
          <div className="flex flex-col">
            <label className={label} htmlFor="film-cast-add">Add from Cast</label>
            <select id="film-cast-add" className={field} value={pick} onChange={(event) => setPick(event.target.value)}>
              <option value="">Stand-in…</option>
              {catalog.characters.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </div>
          {!pick && (
            <div className="flex flex-col">
              <label className={label} htmlFor="film-cast-name">Stand-in name</label>
              <input id="film-cast-name" className={`${field} w-32`} maxLength={80} value={name} onChange={(event) => setName(event.target.value)} />
            </div>
          )}
          <button type="button" className="port-studio-btn" disabled={!pick && !name.trim()} onClick={add}>Add instance</button>
        </div>
      )}
    </section>
  );
}

const vectorFields = (prefix, vector, onCommit, limit = FILM_PREVIZ_LIMITS.coordinate) => ['x', 'y', 'z'].map((axis, i) => (
  <NumberField key={axis} id={`${prefix}-${axis}`} text={axis} value={fixed(vector[i])} min={-limit} max={limit}
    onCommit={(value) => onCommit(vector.map((v, j) => (j === i ? value : fixed(v))))} />
));

function FullNotice({ reason }) {
  return reason && <p role="status" className="text-[11px] text-port-warning">{reason}</p>;
}

function KeyStrip({ keys, at, label: subject, onSeek, onRemove }) {
  if (!keys.length) return null;
  return (
    <ul aria-label={`${subject} keyframes`} className="flex flex-wrap items-center gap-1">
      {keys.map((key) => {
        const percent = `${Math.round(key.at * 100)}%`;
        const active = Math.abs(key.at - at) < KEY_EPSILON;
        return (
          <li key={key.at} className={`inline-flex items-center overflow-hidden rounded border text-[11px] ${active ? 'border-port-accent text-port-accent' : 'border-port-border'}`}>
            <button type="button" className="px-1.5 py-0.5" aria-pressed={active} aria-label={`Seek ${subject} to ${percent}`} onClick={() => onSeek?.(key.at)}>{percent}</button>
            {onRemove && <button type="button" className="px-1 py-0.5" aria-label={`Remove ${subject} key at ${percent}`} onClick={() => onRemove(key.at)}>×</button>}
          </li>
        );
      })}
    </ul>
  );
}

const HAND_RAISED = [0.25, 1.2, 0.35];

// One hand per side: Rest, or a wrist target in the actor's frame (x toward their left, y up, z ahead; meters). The arm clamps it to its reach.
function HandsEditor({ id, hands, name, onKey }) {
  return (
    <div className="space-y-1">
      {FILM_PREVIZ_HAND_SIDES.map((side) => {
        const target = hands[side];
        // Dropping a side (null) rests that hand; the other side keeps its target.
        const change = (next) => {
          const { [side]: _dropped, ...others } = hands;
          onKey({ hands: next ? { ...others, [side]: next } : others });
        };
        return (
          <div key={side} className="flex flex-wrap items-center gap-1.5">
            <label className="inline-flex items-center gap-1 text-[11px]">
              <input type="checkbox" checked={!!target} aria-label={`${name} ${side} hand raised`}
                onChange={(event) => change(event.target.checked ? HAND_RAISED.map((v, i) => (side === 'right' && i === 0 ? -v : v)) : null)} />
              {`${side === 'left' ? 'Left' : 'Right'} hand`}
            </label>
            {target && vectorFields(`${id}-hand-${side}`, target, change, FILM_PREVIZ_LIMITS.handCoordinate)}
          </div>
        );
      })}
    </div>
  );
}

// What keying a person or the camera is called on Undo, by the field it changes.
const PERSON_STEPS = { position: 'Move', facingDegrees: 'Turn', pose: 'Change pose of', head: 'Turn head of', hands: 'Move hands of' };
const CAMERA_STEPS = { position: 'Move camera', target: 'Aim camera', focalLengthMm: 'Change focal length' };

function PersonEditor({ instance, name, track, at, shot, selected, patchShot, onSeek }) {
  const card = useRef(null);
  // Whoever is picked in the 3D view is brought into view here. Only the panel scrolls: `scrollIntoView` would also shift the page's clipped boxes.
  useEffect(() => {
    const panel = selected && card.current.closest('.overflow-y-auto');
    if (!panel) return;
    const [box, rect] = [panel, card.current].map((element) => element.getBoundingClientRect());
    if (rect.top < box.top || rect.bottom > box.bottom) panel.scrollTop += rect.top - box.top;
  }, [selected]);
  const sample = sampleFilmBlocking(track, at);
  const id = `film-person-${instance.id}`;
  const key = (change) => patchShot((current) => keyFilmBlocking(current, instance.id, at, change), { label: `${PERSON_STEPS[Object.keys(change)[0]]} ${name}` });
  const head = sample.head || { yaw: 0, pitch: 0, roll: 0 };
  const shown = !Array.isArray(shot.visibleIds) || shot.visibleIds.includes(instance.id);
  return (
    <li ref={card} aria-current={selected ? true : undefined} className={`space-y-1 rounded border border-port-border/70 p-1.5 ${selected ? 'ring-2 ring-port-accent' : ''}`}>
      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        <strong className="min-w-0 flex-1 truncate">{name}</strong>
        <label className="inline-flex items-center gap-1 text-[11px]">
          <input type="checkbox" checked={shown} onChange={(event) => patchShot((current) => {
            const ids = Array.isArray(current.visibleIds) ? current.visibleIds : (current.blocking || []).map((entry) => entry.instanceId).filter((item) => item !== current.holderId);
            return { ...current, visibleIds: event.target.checked ? [...new Set([...ids, instance.id])] : ids.filter((item) => item !== instance.id) };
          }, { label: `${event.target.checked ? 'Show' : 'Hide'} ${name}` })} />
          In frame
        </label>
        <label className="inline-flex items-center gap-1 text-[11px]">
          <input type="checkbox" checked={!!track.gaze} onChange={(event) => patchShot((current) => ({
            ...current, blocking: current.blocking.map((entry) => (entry.instanceId === instance.id ? { ...entry, gaze: event.target.checked } : entry)),
          }), { label: `Change eyeline of ${name}` })} />
          Eyeline
        </label>
        <button type="button" className="port-studio-btn" onClick={() => patchShot((current) => withoutInstance(current, instance.id), { label: `Leave ${name} out`, announce: true })}>
          {`Leave ${name} out`}
        </button>
      </div>
      <KeyStrip keys={track.keys} at={at} label={name} onSeek={onSeek}
        onRemove={track.keys.length > 1 ? (when) => patchShot((current) => removeFilmBlockingKey(current, instance.id, when), { label: `Remove a key of ${name}` }) : null} />
      <FullNotice reason={marksFull(track, at)} />
      <div className="flex flex-wrap items-center gap-1.5">{vectorFields(`${id}-pos`, sample.position, (position) => key({ position }))}</div>
      <div className="flex flex-wrap items-center gap-1.5">
        <NumberField id={`${id}-facing`} text="Body facing°" value={fixed(sample.facingDegrees, 1)} min={-720} max={720} step={5} onCommit={(facingDegrees) => key({ facingDegrees })} />
        <label className={label} htmlFor={`${id}-pose`}>Pose</label>
        <select id={`${id}-pose`} className={field} value={sample.pose} onChange={(event) => key({ pose: event.target.value })}>
          {FILM_PREVIZ_POSES.map((pose) => <option key={pose} value={pose}>{POSE_LABELS[pose]}</option>)}
        </select>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {[['yaw', 'Head turn°'], ['pitch', 'Head tilt°'], ['roll', 'Head roll°']].map(([axis, text]) => (
          <NumberField key={axis} id={`${id}-head-${axis}`} text={text} value={fixed(head[axis], 1)} min={-FILM_PREVIZ_LIMITS.head[axis]} max={FILM_PREVIZ_LIMITS.head[axis]} step={5}
            onCommit={(value) => key({ head: { ...head, [axis]: value } })} />
        ))}
      </div>
      <HandsEditor id={id} name={name} hands={sample.hands || {}} onKey={key} />
    </li>
  );
}

// The server rejects a camera whose position and aim are the same point (filmPrevizValidation), so the editor
// keeps that edit local and says why instead of sending a request that is sure to fail.
const samePoint = (a, b) => a.every((value, i) => Math.round(value * 1000) === Math.round(b[i] * 1000));

function CameraEditor({ shot, at, frameCamera, patchShot, onSeek }) {
  const [warning, setWarning] = useState('');
  const keyed = sampleFilmCamera(shot, at);
  const camera = keyed || frameCamera || { position: [0, 1.6, 6], target: [0, 1.2, 0], focalLengthMm: 35 };
  const key = (change) => {
    const next = { ...camera, ...change };
    if (samePoint(next.position, next.target)) {
      setWarning('Camera position and aim must be different points.');
      return;
    }
    setWarning('');
    patchShot((current) => keyFilmCamera(current, at, next), { label: CAMERA_STEPS[Object.keys(change)[0]] ?? 'Key camera' });
  };
  return (
    <section aria-label="Shot camera" className="space-y-1">
      <div className="flex flex-wrap items-center gap-1.5">
        <h5 className="text-[11px] font-semibold text-port-text">Camera {keyed ? `(${plural(shot.camera.length, 'key')})` : '(from the set)'}</h5>
        <button type="button" className="port-studio-btn" disabled={Boolean(shot.holderId)} onClick={() => key({})}>Key camera here</button>
        {keyed && <button type="button" className="port-studio-btn" onClick={() => patchShot((current) => ({ ...current, camera: [] }), { label: 'Clear camera keys', announce: true })}>Clear camera keys</button>}
      </div>
      {keyed && <KeyStrip keys={shot.camera} at={at} label="Camera" onSeek={onSeek} onRemove={(when) => patchShot((current) => removeFilmCameraKey(current, when), { label: 'Remove a camera key' })} />}
      {shot.holderId ? <p className={label}>A point-of-view rides its holder’s eyes.</p> : (
        <>
          <FullNotice reason={cameraKeysFull(shot, at)} />
          <div className="flex flex-wrap items-center gap-1.5"><span className={label}>Position</span>{vectorFields('film-camera-pos', camera.position, (position) => key({ position }))}</div>
          <div className="flex flex-wrap items-center gap-1.5"><span className={label}>Aim</span>{vectorFields('film-camera-aim', camera.target, (target) => key({ target }))}</div>
          {warning && <p role="alert" className="text-[11px] text-port-warning">{warning}</p>}
          <div className="flex items-center gap-1.5">
            <NumberField id="film-camera-lens" text="Focal length mm" value={fixed(camera.focalLengthMm, 0)} step={1} min={FILM_PREVIZ_LIMITS.focalLengthMm.min} max={FILM_PREVIZ_LIMITS.focalLengthMm.max} onCommit={(focalLengthMm) => key({ focalLengthMm })} />
          </div>
        </>
      )}
    </section>
  );
}

function ShotEditor({ scene, shot, previz, names, catalog, at, selected, frameCamera, commit, onSeek }) {
  const patchShot = (transform, step) => commit((current) => {
    const existing = current.shots[scene.sceneId];
    return existing ? { ...current, shots: { ...current.shots, [scene.sceneId]: transform(existing) } } : current;
  }, step);
  const shotName = `shot ${filmShotLabel(scene)}`;
  const set = filmPrevizSet(shot, catalog);
  const setValue = shot.set?.kind === 'catalog' ? `catalog:${shot.set.ingredientId}` : `builtin:${shot.set?.id || 'floor'}`;
  const views = set.fallback ? [] : set.greybox?.shots || [];
  const byId = new Map(previz.cast.map((instance) => [instance.id, instance]));
  const blocked = (shot.blocking || []).filter((track) => byId.has(track.instanceId));
  const absent = previz.cast.filter((instance) => !blocked.some((track) => track.instanceId === instance.id));
  const pick = (id, key, text) => (
    <div className="flex flex-col">
      <label className={label} htmlFor={id}>{text}</label>
      <select id={id} className={field} value={shot[key] || ''} onChange={(event) => patchShot((current) => ({ ...current, [key]: event.target.value || null }), { label: `Change ${text.toLowerCase()} of ${shotName}` })}>
        <option value="">None</option>
        {blocked.map((track) => <option key={track.instanceId} value={track.instanceId}>{names[track.instanceId]}</option>)}
      </select>
    </div>
  );
  return (
    <section aria-label={`Shot ${scene.sceneId} blocking`} className="space-y-2">
      <div className="flex flex-wrap items-end gap-1.5">
        <div className="flex flex-col">
          <label className={label} htmlFor="film-previz-set">Set</label>
          <select id="film-previz-set" className={field} value={setValue} onChange={(event) => {
            const [kind, value] = event.target.value.split(/:(.*)/s);
            patchShot((current) => ({ ...current, viewShotId: null, set: kind === 'catalog' ? { kind, ingredientId: value } : { kind, id: value } }), { label: `Change set of ${shotName}` });
          }}>
            {FILM_PREVIZ_SETS.map((id) => <option key={id} value={`builtin:${id}`}>{FILM_PREVIZ_BUILTIN_SETS[id].label}</option>)}
            {catalog.placeIds.map((id) => <option key={id} value={`catalog:${id}`}>{catalog.placeNames[id] || id}</option>)}
            {shot.set?.kind === 'catalog' && !catalog.placeIds.includes(shot.set.ingredientId) && <option value={setValue}>{set.label} (not linked)</option>}
          </select>
        </div>
        <div className="flex flex-col">
          <label className={label} htmlFor="film-previz-view">Saved camera</label>
          <select id="film-previz-view" className={field} value={shot.viewShotId || ''} onChange={(event) => patchShot((current) => ({ ...current, viewShotId: event.target.value || null }), { label: `Change saved camera of ${shotName}` })}>
            <option value="">Default</option>
            {views.map((view) => <option key={view.id} value={view.id}>{view.label || view.id}</option>)}
          </select>
        </div>
        {pick('film-previz-holder', 'holderId', 'Point of view')}
        {pick('film-previz-aim', 'aimId', 'Keep in frame')}
      </div>
      {/* Keyed by shot: a half-typed number never moves to the next shot's camera or people. */}
      <CameraEditor key={scene.sceneId} shot={shot} at={at} frameCamera={frameCamera} patchShot={patchShot} onSeek={onSeek} />
      <section aria-label="People in this shot" className="space-y-1">
        <h5 className="text-[11px] font-semibold text-port-text">People (keyed at the playhead)</h5>
        <ul className="space-y-1.5">
          {blocked.map((track) => <PersonEditor key={`${scene.sceneId}:${track.instanceId}`} instance={byId.get(track.instanceId)} name={names[track.instanceId]} track={track} at={at} shot={shot} selected={selected?.id === track.instanceId ? selected : null} patchShot={patchShot} onSeek={onSeek} />)}
        </ul>
        {absent.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {absent.map((instance) => (
              <button key={instance.id} type="button" className="port-studio-btn" onClick={() => patchShot((current) => keyFilmBlocking(current, instance.id, 0, { position: [0, 0, 0], facingDegrees: 0, pose: 'stand' }), { label: `Bring in ${names[instance.id]}` })}>
                {`Bring in ${names[instance.id]}`}
              </button>
            ))}
          </div>
        )}
      </section>
    </section>
  );
}

/**
 * The Blocking panel for the shot at the playhead. `at` is the playhead as a fraction of that
 * shot; every edit keys there. `frameCamera` is the camera the 3D view draws now, the start
 * point for a new camera key.
 */
function RelinkBlocking({ ids, onRelink }) {
  const [source, setSource] = useState('');
  const selected = ids.includes(source) ? source : '';
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <label className={label} htmlFor="film-previz-relink">Saved blocking</label>
      <select id="film-previz-relink" className={field} value={selected} onChange={(event) => setSource(event.target.value)}>
        <option value="">Choose a saved shot</option>
        {ids.map((id) => <option key={id} value={id}>{id}</option>)}
      </select>
      <button type="button" className="port-studio-btn" disabled={!selected} onClick={() => onRelink(selected)}>Relink to this shot</button>
    </div>
  );
}

// The next shot of the same moment: the same set and people, each where they ended up.
const CONTINUE = Object.freeze({ people: true, hold: true });

// Takes blocking from the shot before, or gives the open shot's to others. `listScenes` are the shots of the whole film.
function CopyBlocking({ scene, listScenes, stableIds, previz, commit }) {
  const [sourceId, setSourceId] = useState(null);
  const at = listScenes.findIndex((item) => item.sceneId === scene.sceneId);
  const previous = at > 0 ? listScenes[at - 1] : null;
  const from = previous && stableIds.has(previous.sceneId) && Object.hasOwn(previz.shots, previous.sceneId) ? previous.sceneId : null;
  // Memoized: it counts every key of the version, and the panel renders as the playhead moves.
  const refusal = useMemo(() => (from ? filmPrevizCopyRefusal(previz, from, [scene.sceneId], CONTINUE) : null), [previz, from, scene.sceneId]);
  const blockedBy = previous && !from ? `Shot ${filmShotLabel(previous)} has no blocking to continue from.` : refusal;
  const source = listScenes.find((item) => item.sceneId === sourceId);
  const others = useMemo(() => listScenes.filter((item) => item.sceneId !== sourceId && stableIds.has(item.sceneId)), [listScenes, sourceId, stableIds]);
  const replaced = Object.hasOwn(previz.shots, scene.sceneId);
  return (
    <>
      {previous && (
        <button type="button" className="port-studio-btn" disabled={Boolean(blockedBy)} title="Take the set and the people of the previous shot, each where they end up"
          onClick={() => commit((current) => copyFilmPrevizShot(current, from, [scene.sceneId], CONTINUE), { label: `Continue shot ${filmShotLabel(scene)} from the previous shot`, announce: replaced })}>
          Continue from previous shot
        </button>
      )}
      {replaced && (
        <button type="button" className="port-studio-btn" disabled={!listScenes.some((item) => item.sceneId !== scene.sceneId && stableIds.has(item.sceneId))} onClick={() => setSourceId(scene.sceneId)}>
          Copy to other shots…
        </button>
      )}
      {blockedBy && <p className={`w-full ${label}`}>{blockedBy}</p>}
      {source && Object.hasOwn(previz.shots, sourceId) && (
        <FilmCopyBlocking key={sourceId} source={source} others={others} previz={previz} onClose={() => setSourceId(null)}
          onCopy={(ids, what) => commit((current) => copyFilmPrevizShot(current, sourceId, ids, what),
            { label: `Copy blocking of shot ${filmShotLabel(source)} to ${plural(ids.length, 'shot')}`, announce: true })} />
      )}
    </>
  );
}

export default function FilmPrevizPanel({ scenes, listScenes = scenes, stableIds, scene, previz, catalog, problems, at, selected = null, frameCamera, commit, available, busy, error, onRetry, loop, onToggleLoop, onSeek, save = null }) {
  if (!available) return <p className="text-xs text-port-text-muted">Save the screenplay to block its shots in 3D.</p>;
  const blockedCount = [...stableIds].filter((id) => Object.hasOwn(previz.shots, id)).length;
  const names = filmPrevizInstanceNames(previz.cast);
  const stable = scene && stableIds.has(scene.sceneId);
  const shot = stable ? previz.shots[scene.sceneId] : null;
  const retainedCastIds = new Set(problems.unresolvedShotIds.flatMap((id) => {
    const entry = previz.shots[id];
    return [entry.holderId, entry.aimId, ...(entry.visibleIds || []), ...(entry.blocking || []).map(({ instanceId }) => instanceId)];
  }));
  const build = () => commit((current) => buildFilmPreviz(current, scenes, catalog).previz, { label: 'Build all cuts' });
  const resetShot = () => commit((current) => ({ ...current, shots: { ...current.shots, [scene.sceneId]: defaultFilmPrevizShot(scene, current.cast) } }),
    { label: `${shot ? 'Reset blocking of' : 'Block'} shot ${filmShotLabel(scene)}`, announce: !!shot });
  return (
    <div className="space-y-3" aria-busy={busy || undefined}>
      <div className="flex flex-wrap items-center gap-1.5">
        <span role="status" className="text-[11px] tabular-nums text-port-text-muted">{blockedCount} of {plural(scenes.length, 'shot')} blocked</span>
        <button type="button" className="port-studio-btn" disabled={!stableIds.size || (blockedCount === stableIds.size && previz.cast.length > 0)} onClick={build}>Build all cuts</button>
        <button type="button" className={`port-studio-btn ${loop ? 'port-studio-btn-primary' : ''}`} aria-pressed={loop} onClick={onToggleLoop}>Loop shot</button>
        {catalog.status === 'loading' && <span className={label}>Reading the linked cast…</span>}
      </div>
      <FilmSaveError label="Blocking" error={error} onRetry={onRetry} />
      <Problems problems={problems} catalog={catalog} scenes={scenes} commit={commit} />
      <CastList cast={previz.cast} names={names} catalog={catalog} commit={commit} retainedCastIds={retainedCastIds} />
      {scene && (
        <div className="space-y-2 border-t border-port-border/60 pt-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <h4 className="text-xs font-semibold text-port-text">Shot {scene.sceneId} · {Math.round(at * 100)}% through</h4>
            {stable && (
              <button type="button" className="port-studio-btn" onClick={resetShot}>
                {shot ? 'Reset shot' : 'Block this shot'}
              </button>
            )}
            {stable && <CopyBlocking scene={scene} listScenes={listScenes} stableIds={stableIds} previz={previz} commit={commit} />}
          </div>
          {shot && save && <FilmBlockingSave key={`${save.revision.id}:${scene.sceneId}`} {...save} shot={scene} at={at} waiting={busy} />}
          {stable && !shot && problems.unresolvedShotIds.length > 0 && (
            <RelinkBlocking key={scene.sceneId} ids={problems.unresolvedShotIds}
              onRelink={(from) => commit((current) => relinkFilmPrevizShot(current, scenes, from, scene.sceneId))} />
          )}
          {shot && <ShotEditor scene={scene} shot={shot} previz={previz} names={names} catalog={catalog} at={at} selected={selected} frameCamera={frameCamera} commit={commit} onSeek={onSeek} />}
        </div>
      )}
    </div>
  );
}
