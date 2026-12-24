import { useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { Clapperboard, Plus, Save, Trash2 } from '../icons';
import CollapsibleSection from '../ui/CollapsibleSection';
import DraftNumber from '../ui/DraftNumber.jsx';
import FormField from '../ui/FormField';
import ListLoadError from '../ui/ListLoadError';
import useAsyncAction from '../../hooks/useAsyncAction';
import { focusGroup } from '../../lib/a11yKeyboard';
import { LIGHT_MOODS, isRunActive, sceneFilmPath, worldProjectPath } from '../../lib/worldBuilder.js';
import { inputCls, labelCls } from '../musicVideo/blender/blenderStyles.js';
import { getWorldScene, saveWorldDirection } from '../../services/apiWorldBuilder.js';
import { SceneAsk, SceneSection } from './SceneParts';
import { useWorldScene } from './useWorldScene.js';

// The shot framings the scene kit knows (server/lib/worldBuilder/sceneDirection.js).
const FRAMINGS = [
  ['establishing', 'The whole place, from afar'], ['wide', 'Wide'], ['plan', 'From above'], ['hero', 'Closer, at an angle'], ['full', 'All of it'], ['medium', 'Medium'],
  ['close_up', 'Close-up'], ['over_shoulder', 'Over the shoulder'], ['dolly', 'Moving alongside'],
];
const SUBJECT_FRAMINGS = new Set(['full', 'medium', 'close_up', 'over_shoulder', 'dolly']);
const MOVES = [['static', 'Stays still'], ['push_in', 'Moves in'], ['pull_out', 'Moves out']];
const MAX_SHOTS = 40;
const LEVELS = [['key', 'Main light (×)'], ['fill', 'Soft light (×)'], ['rim', 'Edge light (×)']];
// A shot looks at an item, or else at a named spot. No item's slug holds a space.
const SPOT = 'at ';
const looksAt = ({ subject, anchor }) => subject || (anchor ? `${SPOT}${anchor}` : '');
const lookedAt = (value) => ({
  subject: value && !value.startsWith(SPOT) ? value : undefined, anchor: value.startsWith(SPOT) ? value.slice(SPOT.length) : undefined,
});

/** A shot id that is not taken yet. */
const nextShotId = (shots) => {
  let n = shots.length + 1;
  while (shots.some((shot) => shot.id === `shot-${n}`)) n += 1;
  return `shot-${n}`;
};
const shotName = (index) => `Shot ${index + 1}`;
/** What a shot frames, without the fields its framing does not show. */
const framed = ({ subject, anchor, over, ...shot }) => ({
  ...shot, ...(SUBJECT_FRAMINGS.has(shot.framing) ? { subject, anchor } : {}), ...(shot.framing === 'over_shoulder' ? { over } : {}),
});
/** The film's own shots as ones to edit. */
const asEdited = (shots) => shots.slice(0, MAX_SHOTS)
  .map(({ label, framing, subject, start }, i) => ({ id: `shot-${i + 1}`, label: label.slice(0, 60), start: Number(start.toFixed(2)), framing, subject: subject ?? undefined }));
// Drop fields left blank, so the saved direction holds only what was set.
const clean = (entry) => Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined && value !== ''));

function directionOut(lighting, shots) {
  const out = {};
  if (lighting) out.lighting = { ...clean(lighting), practicals: (lighting.practicals || []).map(clean) };
  if (shots.length) out.shots = shots.map((shot, index) => clean({ ...framed(shot), label: shot.label.trim() || shotName(index) }));
  return Object.keys(out).length ? out : null;
}

// Two reads of world.json's direction hold the same one: the server writes its fields in one order.
const sameDirection = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

function NumberField({ label, value, onCommit, min, max, step = 0.1, placeholder }) {
  return (
    <DraftNumber value={value} min={min} max={max} blankable onCommit={onCommit}>
      {(field) => (
        <FormField label={label} labelClassName={labelCls}>
          <input type="number" step={step} placeholder={placeholder} className={inputCls} {...field} />
        </FormField>
      )}
    </DraftNumber>
  );
}

/** A chosen item or spot that left the scene since, still shown as what it is. */
function GoneOption({ value, ids }) {
  return value && !ids.includes(value) ? <option value={value}>{value} (no longer in the scene)</option> : null;
}

/**
 * The scene's direction (#25623): how it is shot (directed shots, each framed
 * around a subject it follows) and lit (a mood preset, its key, fill and rim,
 * lamps on assets), saved in world.json's `direction`. Nothing here rebuilds a
 * model; the scene film renders the result.
 *
 * `draft` holds the unsaved edits, or null: `{ from, lighting, shots }`, `from`
 * the stored direction they started from.
 */
export default function WorldDirectTab({ project, draft, setDraft, brief, setBrief, onSaved }) {
  const { data: scene, filmId, filmDeleted, error, refetch, updateData } = useWorldScene(project);
  const [findings, setFindings] = useState([]);
  const directing = (project.runs || []).some((run) => run.kind === 'direct' && isRunActive(run));
  const stored = scene?.direction ?? null;
  const { lighting, shots } = draft ?? { lighting: stored?.lighting ?? null, shots: stored?.shots ?? [] };
  const dirty = draft !== null;
  // The scene moving on under the edits (arranged, animated, new models) keeps them; the direction itself changing asks.
  const conflict = dirty && !sameDirection(draft.from, stored);

  const [save, saving] = useAsyncAction(async () => {
    const send = (revision) => saveWorldDirection(project.id, directionOut(lighting, shots), revision, { silent: true });
    const result = await send(scene.revision).catch(async (refusal) => {
      if (refusal?.code !== 'WORLD_SCENE_CHANGED') throw refusal;
      const now = await getWorldScene(project.id, { silent: true });
      updateData(now, { reconcilePending: true });
      return sameDirection(draft.from, now.direction) ? send(now.revision) : null;
    });
    if (!result) return;
    setFindings(result.findings || []);
    updateData(result.scene, { reconcilePending: true });
    // Edits made since on a tab opened again meanwhile stay, now started from what was saved.
    if (result.saved) setDraft((current) => (current === draft ? null : current && { ...current, from: result.scene.direction }));
  }, { errorMessage: 'Could not save camera and light' });
  const locked = saving || directing;

  if (!filmId) {
    return (
      <div className="max-w-3xl space-y-3 text-sm text-port-text-muted">
        <p>{filmDeleted ? 'The scene film was deleted. ' : ''}Camera and light need a scene first.</p>
        <Link to={worldProjectPath(project.id, 'scene')} className="port-btn port-btn-primary">Go to scene</Link>
      </div>
    );
  }
  if (!scene) return error ? <ListLoadError what="the scene" error={error} onRetry={refetch} /> : <p className="text-sm text-port-text-muted">Reading the scene…</p>;
  if (scene.dataValid === false) return <p role="alert" className="text-sm text-port-error">The scene's world.json is missing or not valid. Fix it in <Link to={sceneFilmPath(filmId)} className="underline">the film's files</Link>.</p>;

  const placed = (scene.assets || []).filter((asset) => asset.placement);
  const ownShots = scene.shots || [];
  const cast = placed.filter((asset) => asset.type === 'character');
  const star = cast[0] || placed.find((asset) => asset.slug !== scene.room?.shell);
  const slugs = placed.map((asset) => asset.slug);
  const discard = () => { setDraft(null); setFindings([]); };
  // `change` gets the edits so far and returns the fields it sets.
  const edit = (change) => {
    if (locked) return;
    setDraft((current) => {
      const now = current ?? { from: stored, lighting, shots };
      return { ...now, ...change(now) };
    });
    setFindings([]);
  };
  const setLight = (patch) => edit((now) => ({ lighting: { ...now.lighting, ...patch } }));
  const setShot = (index, patch) => edit((now) => ({ shots: now.shots.map((shot, i) => (i === index ? { ...shot, ...patch } : shot)) }));
  // The pressed button goes away with its row, so the keyboard stays at the list.
  const removeAt = (event, remove) => { focusGroup(event.currentTarget.closest('ol, ul')); remove(); };
  const practicals = lighting?.practicals || [];

  return (
    <div className="max-w-4xl min-w-0 space-y-4">
      {error && <ListLoadError what="the latest scene. What is shown may be out of date" error={error} onRetry={refetch} />}
      <SceneSection id="world-direct-ask" title="Describe the look">
        <SceneAsk project={project} scene={scene} kind="direct" icon={Clapperboard} brief={brief} setBrief={setBrief} onSaved={onSaved}
          label="How should it be filmed and lit?" example={`Warm light at dusk. Start wide, then move in slowly${star ? ` on ${star.name}` : ''}.`} button="Set camera and light"
          hold={dirty ? 'Save or undo your changes below first. This starts from what is saved.' : null} />
        <p className="text-xs text-port-text-muted">
          Or set it yourself below. Watch the result on <Link to={worldProjectPath(project.id, 'scene')} className="text-port-accent hover:underline">the Scene page</Link>.
        </p>
      </SceneSection>

      {/* Locked while a run or a save is writing the direction, so its result never replaces an edit made meanwhile. */}
      <fieldset disabled={locked} className="min-w-0 space-y-4">
      <SceneSection id="world-direct-lighting" title="Light">
        <FormField label="Mood" labelClassName={labelCls} className="sm:max-w-xs">
          <select value={lighting?.preset || ''} className={inputCls}
            onChange={(event) => edit((now) => ({ lighting: event.target.value ? { ...now.lighting, preset: event.target.value } : null }))}>
            <option value="">Plain light</option>
            {LIGHT_MOODS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
        </FormField>
        {lighting && (
          <>
            <div className="space-y-2">
              {practicals.length > 0 && <p className={labelCls}>These items give light too:</p>}
              <ul className="space-y-1" aria-label="Lamps">
                {practicals.map((lamp, index) => (
                  <li key={index} className="grid grid-cols-[1fr_1fr_auto] items-end gap-2 sm:grid-cols-[1fr_6rem_6rem_auto]">
                    <FormField label="Item" className="col-span-full sm:col-span-1" labelClassName={labelCls}>
                      <select value={lamp.slug} className={inputCls}
                        onChange={(event) => setLight({ practicals: practicals.map((p, i) => (i === index ? { ...p, slug: event.target.value } : p)) })}>
                        <GoneOption value={lamp.slug} ids={slugs} />
                        {placed.map((asset) => <option key={asset.slug} value={asset.slug}>{asset.name}</option>)}
                      </select>
                    </FormField>
                    <NumberField label="Watts" value={lamp.watts} min={0} max={2000} step={5} placeholder="auto"
                      onCommit={(value) => setLight({ practicals: practicals.map((p, i) => (i === index ? { ...p, watts: value } : p)) })} />
                    <NumberField label="Color (K)" value={lamp.colorTempK} min={1500} max={12000} step={100} placeholder="auto"
                      onCommit={(value) => setLight({ practicals: practicals.map((p, i) => (i === index ? { ...p, colorTempK: value } : p)) })} />
                    <button type="button" className="port-btn port-btn-secondary text-xs min-w-11 pointer-fine:sm:min-w-0 pointer-coarse:min-h-11 pointer-coarse:min-w-11" aria-label={`Remove the lamp on ${placed.find((asset) => asset.slug === lamp.slug)?.name || lamp.slug}`}
                      onClick={(event) => removeAt(event, () => setLight({ practicals: practicals.filter((_, i) => i !== index) }))}>
                      <Trash2 size={14} aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
              <button type="button" className="port-btn port-btn-secondary text-xs" disabled={!placed.length || practicals.length >= 16}
                onClick={() => setLight({ practicals: [...practicals, { slug: placed[0].slug }] })}>
                <Plus size={12} aria-hidden="true" /> Add a lamp
              </button>
            </div>
            <CollapsibleSection label="Fine-tune the light" size="lg" bodyClassName="grid grid-cols-2 gap-2 pt-2 sm:grid-cols-5"
              defaultOpen={LEVELS.some(([key]) => lighting[key] !== undefined) || lighting.colorTempK !== undefined || lighting.worldStrength !== undefined}>
              {LEVELS.map(([key, label]) => (
                <NumberField key={key} label={label} value={lighting[key]} min={0} max={4} placeholder="1" onCommit={(value) => setLight({ [key]: value })} />
              ))}
              <NumberField label="Main color (K)" value={lighting.colorTempK} min={1500} max={12000} step={100} placeholder="auto" onCommit={(value) => setLight({ colorTempK: value })} />
              <NumberField label="Sky (0 to 5)" value={lighting.worldStrength} min={0} max={5} placeholder="auto" onCommit={(value) => setLight({ worldStrength: value })} />
            </CollapsibleSection>
          </>
        )}
      </SceneSection>

      <SceneSection id="world-direct-shots" title="Shots">
        <p className="text-sm text-port-text-muted">
          {shots.length ? 'Each shot lasts until the next one starts. The camera follows what it looks at.'
            : scene.beats?.length ? 'The film makes its own shots, which follow what happens:' : 'The film shows the whole scene from three sides until something happens in it:'}
        </p>
        {!shots.length && <ul className="space-y-1 text-sm" aria-label="The film's own shots">{ownShots.map((shot) => (
          <li key={shot.start} className="grid grid-cols-[6rem_1fr] gap-2">
            <span className="tabular-nums text-port-text-muted">{shot.start.toFixed(1)}–{shot.end.toFixed(1)} s</span>{' '}
            <span className="min-w-0 break-words">{shot.label}</span>
          </li>
        ))}</ul>}
        <ol className="space-y-2" aria-label="Shots">
          {shots.map((shot, index) => (
            <li key={shot.id} className="grid grid-cols-2 gap-2 rounded border border-port-border p-2 sm:grid-cols-4">
              <FormField label="Name" labelClassName={labelCls}>
                <input value={shot.label} placeholder={shotName(index)} maxLength={60} className={inputCls} onChange={(event) => setShot(index, { label: event.target.value })} />
              </FormField>
              <NumberField label="Starts at (s)" value={shot.start} min={0} max={3600} step={0.25} onCommit={(value) => setShot(index, { start: value ?? 0 })} />
              <FormField label="Camera" labelClassName={labelCls}>
                <select value={shot.framing} className={inputCls} onChange={(event) => setShot(index, { framing: event.target.value })}>
                  {FRAMINGS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                </select>
              </FormField>
              <FormField label="Movement" labelClassName={labelCls}>
                <select value={shot.move || 'static'} className={inputCls} onChange={(event) => setShot(index, { move: event.target.value })}>
                  {MOVES.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                </select>
              </FormField>
              {SUBJECT_FRAMINGS.has(shot.framing) && (
                <FormField label="Looks at" labelClassName={labelCls}>
                  <select value={looksAt(shot)} className={inputCls} onChange={(event) => setShot(index, lookedAt(event.target.value))}>
                    <option value="">Choose</option>
                    <GoneOption value={looksAt(shot)} ids={[...slugs, ...(scene.anchors || []).map((anchor) => `${SPOT}${anchor.id}`)]} />
                    <optgroup label="Items">{placed.map((asset) => <option key={asset.slug} value={asset.slug}>{asset.name}</option>)}</optgroup>
                    {scene.anchors?.length > 0 && <optgroup label="Spots">{scene.anchors.map((anchor) => <option key={anchor.id} value={`${SPOT}${anchor.id}`}>{anchor.label}</option>)}</optgroup>}
                  </select>
                </FormField>
              )}
              {shot.framing === 'over_shoulder' && (
                <FormField label="Over the shoulder of" labelClassName={labelCls}>
                  <select value={shot.over || ''} className={inputCls} onChange={(event) => setShot(index, { over: event.target.value || undefined })}>
                    <option value="">Choose</option>
                    <GoneOption value={shot.over} ids={cast.map((asset) => asset.slug)} />
                    {cast.map((asset) => <option key={asset.slug} value={asset.slug}>{asset.name}</option>)}
                  </select>
                </FormField>
              )}
              <NumberField label="Field of view (°)" value={shot.fovDeg} min={5} max={120} step={1} placeholder="auto" onCommit={(value) => setShot(index, { fovDeg: value })} />
              <div className="flex items-end">
                <button type="button" className="port-btn port-btn-secondary text-xs" aria-label={`Remove ${shot.label || 'this shot'}`}
                  onClick={(event) => removeAt(event, () => edit((now) => ({ shots: now.shots.filter((_, i) => i !== index) })))}>
                  <Trash2 size={14} aria-hidden="true" /> Remove
                </button>
              </div>
            </li>
          ))}
        </ol>
        {shots.length ? (
          <div className="flex flex-wrap gap-2">
            <button type="button" className="port-btn port-btn-secondary text-xs" disabled={shots.length >= MAX_SHOTS}
              onClick={() => edit(({ shots: current }) => ({ shots: [...current, {
                id: nextShotId(current), label: `Shot ${current.length + 1}`, start: current.at(-1).start + 2, framing: 'medium',
              }] }))}>
              <Plus size={12} aria-hidden="true" /> Add a shot
            </button>
            <button type="button" className="port-btn port-btn-secondary text-xs" onClick={() => edit(() => ({ shots: [] }))}>Go back to the film's own shots</button>
          </div>
        ) : (
          <button type="button" className="port-btn port-btn-secondary text-xs" onClick={() => edit(() => ({ shots: asEdited(ownShots) }))}>Change these shots</button>
        )}
      </SceneSection>
      </fieldset>

      {findings.length > 0 && (
        <div role="status">
          <p className="text-sm text-port-error">Not saved yet. Fix this first:</p>
          <ul className="space-y-0.5 text-sm" aria-label="Problems">
            {findings.map((f) => <li key={`${f.code}-${f.target}`} className={f.severity === 'error' ? 'text-port-error' : 'text-port-warning'}>{f.message}</li>)}
          </ul>
        </div>
      )}
      {conflict && (
        <div role="alert" className="space-y-2 rounded border border-port-warning p-2 text-sm">
          <p className="text-port-warning">Camera and light were changed somewhere else while you were editing. Your changes are not saved yet.</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="port-btn port-btn-secondary text-xs" disabled={locked}
              onClick={() => setDraft((current) => ({ ...current, from: stored }))}>Keep my changes</button>
            <button type="button" className="port-btn port-btn-secondary text-xs" disabled={locked} onClick={discard}>Use the newer version</button>
          </div>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <button type="button" className="port-btn port-btn-primary" disabled={locked || !dirty || conflict} onClick={() => save()}>
          <Save size={14} aria-hidden="true" /> Save
        </button>
        <button type="button" className="port-btn port-btn-secondary" disabled={locked || !dirty} onClick={discard}>
          Undo changes
        </button>
      </div>
    </div>
  );
}
