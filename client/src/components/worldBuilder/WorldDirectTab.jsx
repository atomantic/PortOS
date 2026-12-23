import { useEffect, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { Clapperboard, Plus, Save, Trash2 } from '../icons';
import DraftNumber from '../ui/DraftNumber.jsx';
import FormField from '../ui/FormField';
import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import useAsyncAction from '../../hooks/useAsyncAction';
import { inputCls, labelCls } from '../musicVideo/blender/blenderStyles.js';
import { getWorldScene, saveWorldDirection, startWorldRun } from '../../services/apiWorldBuilder.js';
import { sampleText } from './reviewSample.js';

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
// Drop fields left blank, so the saved direction holds only what was set.
const clean = (entry) => Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined && value !== ''));

function directionOut(lighting, shots) {
  const out = {};
  if (lighting) out.lighting = { ...clean(lighting), practicals: (lighting.practicals || []).map(clean) };
  if (shots.length) out.shots = shots.map(clean);
  return Object.keys(out).length ? out : null;
}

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

/**
 * The scene's direction (#25623): how it is shot (directed shots, each framed
 * around a subject it follows) and lit (a mood preset, its key, fill and rim,
 * lamps on assets), saved in world.json's `direction`. Nothing here rebuilds a
 * model; the scene film renders the result.
 */
export default function WorldDirectTab({ project, onSaved }) {
  const filmId = project.scene?.filmId || null;
  const [scene, setScene] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [lighting, setLighting] = useState(null);
  const [shots, setShots] = useState([]);
  const [findings, setFindings] = useState([]);
  const [dirty, setDirty] = useState(false);
  const [brief, setBrief] = useState('');
  const lastDirect = (project.runs || []).filter((run) => run.kind === 'direct').at(-1) || null;
  const directing = lastDirect?.status === 'running' || lastDirect?.status === 'queued';
  // Assemble, Animate and Direct each rewrite world.json and render the film, one at a time.
  const sceneBusy = (project.runs || []).some((run) => ['assemble', 'animate', 'direct'].includes(run.kind) && (run.status === 'running' || run.status === 'queued'));

  const adopt = (next) => {
    setScene(next);
    setLighting(next.direction?.lighting ?? null);
    setShots(next.direction?.shots ?? []);
    setDirty(false);
  };
  // Read again when a direction run finishes: it rewrote the direction.
  useEffect(() => {
    if (!filmId) return undefined;
    let current = true;
    setLoadError(null);
    getWorldScene(project.id, { silent: true })
      .then((next) => { if (current) adopt(next); })
      .catch((error) => { if (current) setLoadError(error?.message || 'Could not read the scene'); });
    return () => { current = false; };
  }, [project.id, filmId, lastDirect?.finishedAt]);

  const [save, saving] = useAsyncAction(async () => {
    const result = await saveWorldDirection(project.id, directionOut(lighting, shots), scene?.revision, { silent: true });
    setFindings(result.findings || []);
    if (result.saved) adopt(result.scene);
  }, { errorMessage: 'Could not save the direction' });
  const [direct, startingDirect] = useAsyncAction(async () => onSaved(await startWorldRun(project.id, { kind: 'direct', brief: brief.trim() }, { silent: true })),
    { errorMessage: 'Could not start directing the scene' });
  const locked = saving || startingDirect || directing;

  if (!filmId) {
    return (
      <p className="max-w-3xl text-sm text-port-text-muted">
        Direction shoots and lights the world's scene. Make the scene on the <Link to={`/world-builder/${encodeURIComponent(project.id)}/scene`} className="text-port-accent hover:underline">Scene tab</Link> first.
      </p>
    );
  }
  if (loadError) return <p role="alert" className="text-sm text-port-error">{loadError}</p>;
  if (!scene) return <p className="text-sm text-port-text-muted">Reading the scene…</p>;
  if (scene.dataValid === false) return <p role="alert" className="text-sm text-port-error">The scene's world.json is missing or not valid. Fix it in the film's Files tab.</p>;

  const placed = (scene.assets || []).filter((asset) => asset.placement);
  const cast = placed.filter((asset) => asset.type === 'character');
  const edit = (apply) => { if (locked) return; apply(); setDirty(true); setFindings([]); };
  const setLight = (patch) => edit(() => setLighting((current) => ({ ...current, ...patch })));
  const setShot = (index, patch) => edit(() => setShots((current) => current.map((shot, i) => (i === index ? { ...shot, ...patch } : shot))));
  const practicals = lighting?.practicals || [];

  return (
    <div className="max-w-4xl min-w-0 space-y-4">
      <p className="text-xs text-port-text-muted">
        How the scene is shot and lit. Saving changes only the scene film's world.json, so no model is rebuilt; render previews on the <Link to={filmPath(filmId)} className="text-port-accent hover:underline">scene film</Link>.
      </p>

      <section aria-labelledby="world-direct-agent" className="space-y-2 rounded border border-port-border p-3">
        <h2 id="world-direct-agent" className="text-sm font-semibold text-port-text">Direct with the director</h2>
        <FormField label="Direction" labelClassName={labelCls}>
          <LimitedTextarea value={brief} limit={BRIEF_LIMIT} rows={2} onChange={(event) => setBrief(event.target.value)}
            className="w-full rounded border border-port-border bg-port-bg px-2 py-1.5 text-sm text-port-text" />
        </FormField>
        <button type="button" className="port-btn-secondary text-sm inline-flex items-center gap-1"
          disabled={startingDirect || sceneBusy || dirty || !brief.trim() || isTextOverLimit(brief, BRIEF_LIMIT)} onClick={() => direct()}>
          <Clapperboard size={14} aria-hidden="true" /> Direct
        </button>
        <p className="text-xs text-port-text-muted">
          {dirty ? 'Save or undo your edits below first: the director works from the saved direction.'
            : 'The director turns what you describe into the shots and lights below, checks them, renders a contact sheet of each shot and has the reviewer check them. It needs Blender in Trusted local mode.'}
        </p>
        {lastDirect && (
          <p role="status" className={`text-xs ${lastDirect.status === 'failed' ? 'text-port-error' : 'text-port-text-muted'}`}>
            {directing ? 'Directing the scene now.'
              : lastDirect.status === 'failed' ? `The last direction failed: ${lastDirect.error}`
                : lastDirect.status === 'canceled' ? 'The last direction was stopped.'
                  : `Last directed ${lastDirect.verdict === 'pass' ? 'and passed review' : 'with review findings'}${sampleText(lastDirect.coverage)}.`}{' '}
            <Link to={`/world-builder/${encodeURIComponent(project.id)}/runs`} className="text-port-accent hover:underline">See it on the Runs tab</Link>
          </p>
        )}
      </section>

      {/* Locked while the director or a save is writing the direction, so its result never replaces an edit made meanwhile. */}
      <fieldset disabled={locked} className="min-w-0 space-y-4">
      <section aria-labelledby="world-direct-lighting" className="space-y-2 rounded border border-port-border p-3">
        <h2 id="world-direct-lighting" className="text-sm font-semibold text-port-text">Lighting</h2>
        <FormField label="Mood" labelClassName={labelCls}>
          <select value={lighting?.preset || ''} className={inputCls}
            onChange={(event) => edit(() => setLighting(event.target.value ? { ...(lighting || {}), preset: event.target.value } : null))}>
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
                  <li key={`${lamp.slug}-${index}`} className="grid grid-cols-[1fr_6rem_6rem_auto] items-end gap-2">
                    <FormField label="On" labelClassName={labelCls}>
                      <select value={lamp.slug} className={inputCls}
                        onChange={(event) => setLight({ practicals: practicals.map((p, i) => (i === index ? { ...p, slug: event.target.value } : p)) })}>
                        {placed.map((asset) => <option key={asset.slug} value={asset.slug}>{asset.name}</option>)}
                      </select>
                    </FormField>
                    <NumberField label="Watts" value={lamp.watts} min={0} max={2000} step={5} placeholder="preset"
                      onCommit={(value) => setLight({ practicals: practicals.map((p, i) => (i === index ? { ...p, watts: value } : p)) })} />
                    <NumberField label="Color (K)" value={lamp.colorTempK} min={1500} max={12000} step={100} placeholder="preset"
                      onCommit={(value) => setLight({ practicals: practicals.map((p, i) => (i === index ? { ...p, colorTempK: value } : p)) })} />
                    <button type="button" className="port-btn-secondary text-xs min-h-11 min-w-11 pointer-fine:sm:min-h-0 pointer-fine:sm:min-w-0" aria-label={`Remove the lamp on ${lamp.slug}`}
                      onClick={() => setLight({ practicals: practicals.filter((_, i) => i !== index) })}>
                      <Trash2 size={14} aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
              <button type="button" className="port-btn-secondary text-xs inline-flex items-center gap-1" disabled={!placed.length || practicals.length >= 16}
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
          {shots.length ? 'Each shot runs from its start to the next one\'s; the last to the end of the scene. A framed subject is followed as the beats move it.'
            : 'No directed shots: the scene is shot Wide, Plan and Hero. Add shots to cut it your way.'}
        </p>
        <ol className="space-y-2" aria-label="Directed shots">
          {shots.map((shot, index) => (
            <li key={shot.id} className="grid grid-cols-2 gap-2 rounded border border-port-border p-2 sm:grid-cols-4">
              <FormField label="Name" labelClassName={labelCls}>
                <input value={shot.label} maxLength={60} className={inputCls} onChange={(event) => setShot(index, { label: event.target.value })} />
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
                      {placed.map((asset) => <option key={asset.slug} value={asset.slug}>{asset.name}</option>)}
                    </select>
                  </FormField>
                  <FormField label="Or an anchor" labelClassName={labelCls}>
                    <select value={shot.anchor || ''} className={inputCls} onChange={(event) => setShot(index, { anchor: event.target.value || undefined })}>
                      <option value="">None</option>
                      {(scene.anchors || []).map((anchor) => <option key={anchor.id} value={anchor.id}>{anchor.label}</option>)}
                    </select>
                  </FormField>
                </>
              )}
              {shot.framing === 'over_shoulder' && (
                <FormField label="Over the shoulder of" labelClassName={labelCls}>
                  <select value={shot.over || ''} className={inputCls} onChange={(event) => setShot(index, { over: event.target.value || undefined })}>
                    <option value="">Choose</option>
                    {cast.map((asset) => <option key={asset.slug} value={asset.slug}>{asset.name}</option>)}
                  </select>
                </FormField>
              )}
              <NumberField label="Field of view (°)" value={shot.fovDeg} min={5} max={120} step={1} placeholder="framing's" onCommit={(value) => setShot(index, { fovDeg: value })} />
              <div className="flex items-end">
                <button type="button" className="port-btn-secondary text-xs min-h-11 pointer-fine:sm:min-h-0 inline-flex items-center gap-1" aria-label={`Remove ${shot.label || 'this shot'}`}
                  onClick={() => edit(() => setShots((current) => current.filter((_, i) => i !== index)))}>
                  <Trash2 size={14} aria-hidden="true" /> Remove
                </button>
              </div>
            </li>
          ))}
        </ol>
        <button type="button" className="port-btn-secondary text-xs inline-flex items-center gap-1" disabled={shots.length >= 40}
          onClick={() => edit(() => setShots((current) => [...current, {
            id: nextShotId(current), label: `Shot ${current.length + 1}`, start: current.length ? current.at(-1).start + 2 : 0, framing: current.length ? 'medium' : 'wide',
          }]))}>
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
      <div className="flex flex-wrap gap-2">
        <button type="button" className="port-btn-primary text-sm inline-flex items-center gap-1" disabled={locked || !dirty} onClick={() => save()}>
          <Save size={14} aria-hidden="true" /> Save direction
        </button>
        <button type="button" className="port-btn-secondary text-sm" disabled={locked || !dirty} onClick={() => { adopt(scene); setFindings([]); }}>
          Undo edits
        </button>
      </div>
    </div>
  );
}
