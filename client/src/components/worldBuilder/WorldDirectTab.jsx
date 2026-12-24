import { useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { Clapperboard, Plus, Save, Trash2 } from '../icons';
import DraftNumber from '../ui/DraftNumber.jsx';
import FormField from '../ui/FormField';
import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import ListLoadError from '../ui/ListLoadError';
import useAsyncAction from '../../hooks/useAsyncAction';
import { focusGroup } from '../../lib/a11yKeyboard';
import { isSceneBusy, runRoleProblem, sceneRunBlocker } from '../../lib/worldBuilder.js';
import { inputCls, labelCls } from '../musicVideo/blender/blenderStyles.js';
import { getWorldScene, saveWorldDirection, startWorldRun } from '../../services/apiWorldBuilder.js';
import RoleProblem from './RoleProblem';
import { sampleText } from './reviewSample.js';
import { useWorldScene } from './useWorldScene.js';

const BRIEF_LIMIT = 2000;
const filmPath = (filmId) => `/code-animation/production/films/${encodeURIComponent(filmId)}`;

// The mood presets and shot framings the scene kit knows (server/lib/worldBuilder/sceneDirection.js).
const PRESETS = [
  ['daylight', 'Daylight'], ['warm_desk_lamp', 'Warm desk lamp'], ['dusk', 'Dusk'], ['noir', 'Noir'], ['studio', 'Studio'],
];
const FRAMINGS = [
  ['wide', 'Wide'], ['plan', 'Plan (from above)'], ['hero', 'Hero'], ['medium', 'Medium'],
  ['close_up', 'Close-up'], ['over_shoulder', 'Over the shoulder'], ['dolly', 'Dolly (tracking)'],
];
const SUBJECT_FRAMINGS = new Set(['medium', 'close_up', 'over_shoulder', 'dolly']);
const MOVES = [['static', 'Static'], ['push_in', 'Push in'], ['pull_out', 'Pull out']];
const LEVELS = [['key', 'Key'], ['fill', 'Fill'], ['rim', 'Rim']];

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

/** A chosen asset or anchor that left the scene since, still shown as what it is. */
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
  const lastDirect = (project.runs || []).filter((run) => run.kind === 'direct').at(-1) || null;
  const directing = lastDirect?.status === 'running' || lastDirect?.status === 'queued';
  const sceneBusy = isSceneBusy(project);
  const runBlocker = sceneRunBlocker(project, scene);
  const roleBlocker = runRoleProblem(project, 'direct');
  const stored = scene?.direction ?? null;
  const { lighting, shots } = draft ?? { lighting: stored?.lighting ?? null, shots: stored?.shots ?? [] };
  const dirty = draft !== null;
  // The scene moving on under the edits (Assemble, Animate, new models) keeps them; the direction itself changing asks.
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
  }, { errorMessage: 'Could not save the direction' });
  const [direct, startingDirect] = useAsyncAction(async () => onSaved(await startWorldRun(project.id, { kind: 'direct', brief: brief.trim() }, { silent: true })),
    { errorMessage: 'Could not start directing the scene' });
  const locked = saving || startingDirect || directing;

  if (!filmId) {
    return (
      <div className="max-w-3xl space-y-3 text-sm text-port-text-muted">
        <p>{filmDeleted ? 'The scene film was deleted. ' : ''}You need a scene before you can set up shots and lighting.</p>
        <Link to={`/world-builder/${encodeURIComponent(project.id)}/scene`} className="port-btn port-btn-primary">Go to scene</Link>
      </div>
    );
  }
  if (!scene) return error ? <ListLoadError what="the scene" error={error} onRetry={refetch} /> : <p className="text-sm text-port-text-muted">Reading the scene…</p>;
  if (scene.dataValid === false) return <p role="alert" className="text-sm text-port-error">The scene's world.json is missing or not valid. Fix it in the film's Files tab.</p>;

  const placed = (scene.assets || []).filter((asset) => asset.placement);
  const cast = placed.filter((asset) => asset.type === 'character');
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
      <p className="text-xs text-port-text-muted">
        How the scene is shot and lit. Saving changes only the scene film's world.json, so no model is rebuilt; render previews on the <Link to={filmPath(filmId)} className="text-port-accent hover:underline">scene film</Link>.
      </p>

      <section aria-labelledby="world-direct-agent" className="space-y-2 rounded border border-port-border p-3">
        <h2 id="world-direct-agent" className="text-sm font-semibold text-port-text">Direct with the director</h2>
        <FormField label="Direction" labelClassName={labelCls}>
          <LimitedTextarea value={brief} limit={BRIEF_LIMIT} rows={2} onChange={(event) => setBrief(event.target.value)}
            className="w-full rounded border border-port-border bg-port-bg px-2 py-1.5 text-sm text-port-text" />
        </FormField>
        <button type="button" className="port-btn port-btn-secondary"
          disabled={startingDirect || sceneBusy || dirty || Boolean(runBlocker || roleBlocker) || !brief.trim() || isTextOverLimit(brief, BRIEF_LIMIT)} onClick={() => direct()}>
          <Clapperboard size={14} aria-hidden="true" /> Direct
        </button>
        <RoleProblem projectId={project.id} reason={roleBlocker} />
        <p className="text-xs text-port-text-muted">
          {sceneBusy && !directing ? 'The scene is being assembled or animated now. The director can start when it finishes.'
            : runBlocker || (dirty ? 'Save or undo your edits below first: the director works from the saved direction.'
            : 'The director turns what you describe into the shots and lights below, checks them, renders a contact sheet of each shot and has the reviewer check them. It needs Blender in Trusted local mode.')}
        </p>
        {lastDirect && (
          <p role="status" className={`text-xs ${lastDirect.status === 'failed' ? 'text-port-error' : 'text-port-text-muted'}`}>
            {directing ? 'Directing the scene now.'
              : lastDirect.status === 'failed' ? `The last direction failed: ${lastDirect.error}`
                : lastDirect.status === 'canceled' ? 'The last direction was stopped.'
                  : `Last directed ${lastDirect.verdict === 'pass' ? 'and passed review' : 'with review findings'}${sampleText(lastDirect.coverage)}.`}{' '}
            <Link to={`/world-builder/${encodeURIComponent(project.id)}/runs`} className="text-port-accent hover:underline">See activity</Link>
          </p>
        )}
      </section>

      {/* Locked while the director or a save is writing the direction, so its result never replaces an edit made meanwhile. */}
      <fieldset disabled={locked} className="min-w-0 space-y-4">
      <section aria-labelledby="world-direct-lighting" className="space-y-2 rounded border border-port-border p-3">
        <h2 id="world-direct-lighting" className="text-sm font-semibold text-port-text">Lighting</h2>
        <FormField label="Mood" labelClassName={labelCls}>
          <select value={lighting?.preset || ''} className={inputCls}
            onChange={(event) => edit((now) => ({ lighting: event.target.value ? { ...now.lighting, preset: event.target.value } : null }))}>
            <option value="">The scene's first lights</option>
            {PRESETS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
        </FormField>
        {lighting && (
          <>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
              {LEVELS.map(([key, label]) => (
                <NumberField key={key} label={`${label} (× preset)`} value={lighting[key]} min={0} max={4} placeholder="1" onCommit={(value) => setLight({ [key]: value })} />
              ))}
              <NumberField label="Key color (K)" value={lighting.colorTempK} min={1500} max={12000} step={100} placeholder="preset" onCommit={(value) => setLight({ colorTempK: value })} />
              <NumberField label="Sky strength" value={lighting.worldStrength} min={0} max={5} placeholder="preset" onCommit={(value) => setLight({ worldStrength: value })} />
            </div>
            <div className="space-y-1">
              <p className={labelCls}>Lamps on assets</p>
              <ul className="space-y-1" aria-label="Lamps">
                {practicals.map((lamp, index) => (
                  <li key={index} className="grid grid-cols-[1fr_1fr_auto] items-end gap-2 sm:grid-cols-[1fr_6rem_6rem_auto]">
                    <FormField label="On" className="col-span-full sm:col-span-1" labelClassName={labelCls}>
                      <select value={lamp.slug} className={inputCls}
                        onChange={(event) => setLight({ practicals: practicals.map((p, i) => (i === index ? { ...p, slug: event.target.value } : p)) })}>
                        <GoneOption value={lamp.slug} ids={slugs} />
                        {placed.map((asset) => <option key={asset.slug} value={asset.slug}>{asset.name}</option>)}
                      </select>
                    </FormField>
                    <NumberField label="Watts" value={lamp.watts} min={0} max={2000} step={5} placeholder="preset"
                      onCommit={(value) => setLight({ practicals: practicals.map((p, i) => (i === index ? { ...p, watts: value } : p)) })} />
                    <NumberField label="Color (K)" value={lamp.colorTempK} min={1500} max={12000} step={100} placeholder="preset"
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
          </>
        )}
      </section>

      <section aria-labelledby="world-direct-shots" className="space-y-2 rounded border border-port-border p-3">
        <h2 id="world-direct-shots" className="text-sm font-semibold text-port-text">Shots</h2>
        <p className="text-xs text-port-text-muted">
          {shots.length ? 'Each shot lasts until the next one begins or the scene ends. A framed subject is followed as the beats move it.'
            : 'No directed shots: the scene is shot Wide, Plan and Hero. Add shots to cut it your way.'}
        </p>
        <ol className="space-y-2" aria-label="Directed shots">
          {shots.map((shot, index) => (
            <li key={shot.id} className="grid grid-cols-2 gap-2 rounded border border-port-border p-2 sm:grid-cols-4">
              <FormField label="Name" labelClassName={labelCls}>
                <input value={shot.label} placeholder={shotName(index)} maxLength={60} className={inputCls} onChange={(event) => setShot(index, { label: event.target.value })} />
              </FormField>
              <NumberField label="Starts at (s)" value={shot.start} min={0} max={3600} step={0.25} onCommit={(value) => setShot(index, { start: value ?? 0 })} />
              <FormField label="Framing" labelClassName={labelCls}>
                <select value={shot.framing} className={inputCls} onChange={(event) => setShot(index, { framing: event.target.value })}>
                  {FRAMINGS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                </select>
              </FormField>
              <FormField label="Move" labelClassName={labelCls}>
                <select value={shot.move || 'static'} className={inputCls} onChange={(event) => setShot(index, { move: event.target.value })}>
                  {MOVES.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                </select>
              </FormField>
              {SUBJECT_FRAMINGS.has(shot.framing) && (
                <>
                  <FormField label="Subject" labelClassName={labelCls}>
                    <select value={shot.subject || ''} className={inputCls} onChange={(event) => setShot(index, { subject: event.target.value || undefined })}>
                      <option value="">None</option>
                      <GoneOption value={shot.subject} ids={slugs} />
                      {placed.map((asset) => <option key={asset.slug} value={asset.slug}>{asset.name}</option>)}
                    </select>
                  </FormField>
                  <FormField label="Or an anchor" labelClassName={labelCls}>
                    <select value={shot.anchor || ''} className={inputCls} onChange={(event) => setShot(index, { anchor: event.target.value || undefined })}>
                      <option value="">None</option>
                      <GoneOption value={shot.anchor} ids={(scene.anchors || []).map((anchor) => anchor.id)} />
                      {(scene.anchors || []).map((anchor) => <option key={anchor.id} value={anchor.id}>{anchor.label}</option>)}
                    </select>
                  </FormField>
                </>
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
              <NumberField label="Field of view (°)" value={shot.fovDeg} min={5} max={120} step={1} placeholder="framing's" onCommit={(value) => setShot(index, { fovDeg: value })} />
              <div className="flex items-end">
                <button type="button" className="port-btn port-btn-secondary text-xs" aria-label={`Remove ${shot.label || 'this shot'}`}
                  onClick={(event) => removeAt(event, () => edit((now) => ({ shots: now.shots.filter((_, i) => i !== index) })))}>
                  <Trash2 size={14} aria-hidden="true" /> Remove
                </button>
              </div>
            </li>
          ))}
        </ol>
        <button type="button" className="port-btn port-btn-secondary text-xs" disabled={shots.length >= 40}
          onClick={() => edit(({ shots: current }) => ({ shots: [...current, {
            id: nextShotId(current), label: `Shot ${current.length + 1}`, start: current.length ? current.at(-1).start + 2 : 0, framing: current.length ? 'medium' : 'wide',
          }] }))}>
          <Plus size={12} aria-hidden="true" /> Add a shot
        </button>
      </section>
      </fieldset>

      {findings.length > 0 && (
        <div role="status">
          <p className="text-xs text-port-error">Not saved:</p>
          <ul className="space-y-0.5 text-xs" aria-label="Direction problems">
            {findings.map((f) => <li key={`${f.code}-${f.target}`} className={f.severity === 'error' ? 'text-port-error' : 'text-port-warning'}>{f.message}</li>)}
          </ul>
        </div>
      )}
      {conflict && (
        <div role="alert" className="space-y-2 rounded border border-port-warning p-2 text-xs">
          <p className="text-port-warning">The scene's direction was changed somewhere else while you were editing it. Your edits are not saved yet.</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="port-btn port-btn-secondary text-xs" disabled={locked}
              onClick={() => setDraft((current) => ({ ...current, from: stored }))}>Keep my edits</button>
            <button type="button" className="port-btn port-btn-secondary text-xs" disabled={locked} onClick={discard}>Use the new direction</button>
          </div>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <button type="button" className="port-btn port-btn-primary" disabled={locked || !dirty || conflict} onClick={() => save()}>
          <Save size={14} aria-hidden="true" /> Save direction
        </button>
        <button type="button" className="port-btn port-btn-secondary" disabled={locked || !dirty} onClick={discard}>
          Undo edits
        </button>
      </div>
    </div>
  );
}
