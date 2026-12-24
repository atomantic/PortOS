import { useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { Clapperboard, Download, LayoutGrid, Mountain, Plus, RefreshCw, Send } from '../icons';
import FormField from '../ui/FormField';
import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import ListLoadError from '../ui/ListLoadError';
import useAsyncAction from '../../hooks/useAsyncAction';
import useProviderCatalog from '../../hooks/useProviderCatalog';
import { isSceneBusy, runRoleProblem, sceneRunBlocker } from '../../lib/worldBuilder.js';
import {
  addNewWorldSceneModels, createWorldScene, refreshWorldSceneStarter, startWorldRun, updateWorldSceneModel,
} from '../../services/apiWorldBuilder.js';
import { codeAnimationFilmApi, promoteFilm } from '../../services/apiCodeAnimation.js';
import { listTrackSummaries } from '../../services/apiTracks.js';
import AlbumTrackPicker from '../music/AlbumTrackPicker';
import RoleProblem from './RoleProblem';
import { sampleText } from './reviewSample.js';
import { useWorldScene } from './useWorldScene.js';

const filmPath = (filmId) => `/code-animation/production/films/${encodeURIComponent(filmId)}`;
const meters = (n) => `${Number(n.toFixed(2))} m`;
const sizeText = (s) => `${meters(s.x)} × ${meters(s.y)} × ${meters(s.z)}`;
const count = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`;
const plainShell = (room) => {
  const openings = room.openings || [];
  const doors = openings.filter((o) => o.kind === 'door').length;
  const parts = [doors && count(doors, 'door'), openings.length - doors && count(openings.length - doors, 'window'), room.ceiling && 'a ceiling'].filter(Boolean);
  return parts.length ? ` with ${parts.join(', ')}` : '';
};
const BRIEF_LIMIT = 2000;
// A review of a long scene sees a sample of its beats; say which.
const placeText = (p) => (p ? `at ${p.position.map((n) => Number(n.toFixed(2))).join(', ')}${p.rotationDeg ? `, turned ${p.rotationDeg}°` : ''}` : 'not placed');

/**
 * The world's scene (#25621): a Code Animation film made from the world
 * starter, holding each built concept's model, the room and the named anchors
 * in its world.json. Renders, Blender and the files live on the film's page.
 */
export default function WorldSceneTab({ project, brief, setBrief, onSaved }) {
  const { data: scene, filmId, filmDeleted, error, refetch, updateData } = useWorldScene(project);
  const builtCount = (project.concepts || []).filter((c) => c.blenderModelId).length;

  const [act, busy] = useAsyncAction(async (call) => updateData(await call(), { reconcilePending: true }), { errorMessage: 'Could not change the scene' });
  const [make, making] = useAsyncAction(async () => onSaved(await createWorldScene(project.id, { silent: true })), { errorMessage: 'Could not make the scene' });
  const [assemble, starting] = useAsyncAction(async () => onSaved(await startWorldRun(project.id, { kind: 'assemble' }, { silent: true })),
    { errorMessage: 'Could not start assembling the scene' });
  const lastAssemble = (project.runs || []).filter((run) => run.kind === 'assemble').at(-1) || null;
  const [animate, startingAnimate] = useAsyncAction(async () => onSaved(await startWorldRun(project.id, { kind: 'animate', brief: brief.trim() }, { silent: true })),
    { errorMessage: 'Could not start animating the scene' });
  const lastAnimate = (project.runs || []).filter((run) => run.kind === 'animate').at(-1) || null;
  const animating = lastAnimate?.status === 'running' || lastAnimate?.status === 'queued';
  const assembling = lastAssemble?.status === 'running' || lastAssemble?.status === 'queued';
  const sceneBusy = isSceneBusy(project);
  const sceneReady = scene?.dataValid === true;
  const runBlocker = sceneRunBlocker(project, scene);
  const catalog = useProviderCatalog(true);
  const assembleRole = runRoleProblem(project, 'assemble', catalog);
  const animateRole = runRoleProblem(project, 'animate', catalog);
  const runsPath = `/world-builder/${encodeURIComponent(project.id)}/runs`;
  const names = new Map((scene?.assets || []).map((a) => [a.slug, a.name]));

  if (!filmId) {
    return (
      <div className="max-w-3xl space-y-3">
        {filmDeleted && <p role="status" className="text-sm text-port-warning">The scene film was deleted. Make the scene again to go on.</p>}
        <p className="text-sm text-port-text-muted">
          The scene is a Blender film of the whole world: the room from the environment concept, every built model standing in it, and named anchors that later stages aim at. It starts with each model on the floor, and its layout lives in the film's world.json.
        </p>
        <button type="button" className="port-btn port-btn-primary" disabled={making || builtCount === 0} onClick={() => make()}>
          <Mountain size={14} aria-hidden="true" /> Make scene
        </button>
        {builtCount === 0 && <p className="text-xs text-port-text-muted">Build a model for at least one concept on the <Link to={`/world-builder/${encodeURIComponent(project.id)}/concepts`} className="text-port-accent hover:underline">Concepts tab</Link> first.</p>}
      </div>
    );
  }

  const assets = scene?.assets || [];
  return (
    <div className="max-w-4xl min-w-0 space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Link to={filmPath(filmId)} className="port-btn port-btn-primary">Open the scene film</Link>
        <button type="button" className="port-btn port-btn-secondary" disabled={starting || sceneBusy || !sceneReady || Boolean(runBlocker || assembleRole)} title={runBlocker || assembleRole || undefined}
          onClick={() => assemble()}>
          <LayoutGrid size={14} aria-hidden="true" /> Assemble
        </button>
        <button type="button" className="port-btn port-btn-secondary" disabled={busy || sceneBusy || !sceneReady}
          onClick={() => act(() => addNewWorldSceneModels(project.id, { silent: true }))}>
          <Plus size={14} aria-hidden="true" /> Update from concepts
        </button>
      </div>
      <RoleProblem projectId={project.id} reason={assembleRole} />
      <p className="text-xs text-port-text-muted">
        Update from concepts adds newly built models and takes out assets whose concept left the world.
      </p>
      <p className="text-xs text-port-text-muted">
        Assemble has the assembler lay out the room and name its anchors from the environment's views, checks the layout, renders it, and has the reviewer compare the renders with the environment. It needs Blender in Trusted local mode.
      </p>
      {scene?.starter?.edited?.length > 0 && (
        <div role="status" className="space-y-1 rounded border border-port-warning p-2 text-xs">
          <p className="text-port-warning">
            The scene film's own code was edited ({scene.starter.edited.join(', ')}), so it may not build everything in world.json, such as doors, windows and the ceiling. Assemble, Animate and Direct wait until the starter is refreshed, which discards those edits.
          </p>
          <button type="button" className="port-btn port-btn-secondary text-xs" disabled={busy || sceneBusy}
            onClick={() => act(() => refreshWorldSceneStarter(project.id, { silent: true }))}>
            Replace the edited files with the current starter
          </button>
        </div>
      )}
      {sceneBusy && !assembling && !animating && (
        <p role="status" className="text-xs text-port-text-muted">
          The director is working on the scene now.{' '}
          <Link to={runsPath} className="text-port-accent hover:underline">See it on the Runs tab</Link>
        </p>
      )}
      {lastAssemble && (
        <p role="status" className={`text-xs ${lastAssemble.status === 'failed' ? 'text-port-error' : 'text-port-text-muted'}`}>
          {assembling ? 'Assembling the scene now.'
            : lastAssemble.status === 'failed' ? `The last assembly failed: ${lastAssemble.error}`
              : lastAssemble.status === 'canceled' ? 'The last assembly was stopped.'
                : `Last assembled ${lastAssemble.verdict === 'pass' ? 'and passed review' : 'with review findings'}.`}{' '}
          <Link to={runsPath} className="text-port-accent hover:underline">See it on the Runs tab</Link>
        </p>
      )}
      {(scene?.renders || []).length > 0 && (
        <section aria-labelledby="world-scene-renders" className="space-y-1">
          <h2 id="world-scene-renders" className="text-sm font-semibold text-port-text">Renders</h2>
          <ul className="grid grid-cols-1 gap-2 sm:grid-cols-3" aria-label="Scene renders">
            {scene.renders.map((still) => (
              <li key={still.shotId} className="space-y-1">
                <img src={codeAnimationFilmApi.musicVideoBlenderMediaUrl(filmId, still.path)} alt={`${still.label} render of the scene`} className="w-full rounded border border-port-border" loading="lazy" />
                <p className="text-xs text-port-text-muted">{still.label}</p>
              </li>
            ))}
          </ul>
        </section>
      )}
      {error && <ListLoadError what="the scene" error={error} onRetry={refetch} />}
      {scene?.dataValid === false && (
        <p role="alert" className="text-sm text-port-error">The scene's world.json is missing or not valid. Fix it in the film's Files tab.</p>
      )}
      {scene?.room && (
        <p className="text-xs text-port-text-muted">
          Room {meters(scene.room.widthM)} wide, {meters(scene.room.depthM)} deep, {meters(scene.room.heightM)} high{scene.room.shell ? ', using the environment model' : `, plain walls${plainShell(scene.room)}`}. Wide camera at {meters(scene.room.cameraHeightM)}, {scene.room.fovDeg}° field of view.
        </p>
      )}
      {scene?.dataValid && (
        <section aria-labelledby="world-scene-checks" className="space-y-1">
          <h2 id="world-scene-checks" className="text-sm font-semibold text-port-text">Layout checks</h2>
          {scene.findings.length === 0
            ? <p className="text-xs text-port-success">Every asset is placed, grounded, inside the room and clear of the others.</p>
            : <div role="status"><ul className="space-y-1 text-xs" aria-label="Layout problems">{scene.findings.map((f) => (
                <li key={`${f.code}-${f.target}`} className={f.severity === 'error' ? 'text-port-error' : 'text-port-warning'}>{f.message}</li>
              ))}</ul>
              <p className="text-xs text-port-text-muted">Assemble again, or fix the layout in world.json from the film's Files tab.</p></div>}
        </section>
      )}
      <section aria-labelledby="world-scene-assets" className="space-y-1">
        <h2 id="world-scene-assets" className="text-sm font-semibold text-port-text">Assets</h2>
        {assets.some((a) => a.inWorld === false) && (
          <p role="status" className="text-xs text-port-warning">Update from concepts above takes assets that are no longer in this world out of the scene.</p>
        )}
        {assets.length === 0 ? <p className="text-xs text-port-text-muted">No assets yet.</p> : (
          <ul className="space-y-1" aria-label="Scene assets">
            {assets.map((asset) => (
              <li key={asset.slug} className="flex flex-wrap items-center justify-between gap-2 rounded border border-port-border p-2 text-sm">
                <div className="min-w-0">
                  <p className="text-port-text">{asset.name}</p>
                  <p className="text-xs text-port-text-muted">{sizeText(asset.sizeMeters)} · {placeText(asset.placement)}{asset.sourceMissing ? ' · its model is gone from the library' : ''}{asset.inWorld === false ? <span className="text-port-warning"> · no longer in this world</span> : ''}</p>
                </div>
                {asset.updateAvailable && (
                  <button type="button" className="port-btn port-btn-secondary text-xs" disabled={busy || sceneBusy}
                    onClick={() => act(() => updateWorldSceneModel(project.id, asset.slug, { silent: true }))}>
                    <RefreshCw size={12} aria-hidden="true" /> Update model
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
      <section aria-labelledby="world-scene-anchors" className="space-y-1">
        <h2 id="world-scene-anchors" className="text-sm font-semibold text-port-text">Anchors</h2>
        {(scene?.anchors || []).length === 0
          ? <p className="text-xs text-port-text-muted">No named positions yet. Assemble names them, such as a chair a figure sits in or the spot in front of a shelf, or add them to world.json.</p>
          : <ul className="space-y-0.5 text-xs" aria-label="Scene anchors">{scene.anchors.map((a) => (
              <li key={a.id}><span className="font-mono text-port-text">{a.id}</span> · {a.label} · {placeText({ position: a.position, rotationDeg: 0 })}, facing {a.facingDeg}°</li>
            ))}</ul>}
      </section>
      <section aria-labelledby="world-scene-beats" className="space-y-1">
        <h2 id="world-scene-beats" className="text-sm font-semibold text-port-text">Beats</h2>
        {(scene?.beats || []).length === 0
          ? <p className="text-xs text-port-text-muted">Nothing happens yet. Beats say what the cast and props do over time (walk to an anchor, pick up, sit, read, put down); rig them on the Concepts tab first, then describe what happens below, or add beats to world.json.</p>
          : <ul className="space-y-0.5 text-xs" aria-label="Scene beats">{scene.beats.map((b) => (
              <li key={b.index}><span className="font-mono text-port-text-muted">{b.start.toFixed(1)}–{b.end.toFixed(1)} s</span> · {beatText(b, names)}</li>
            ))}</ul>}
        <FormField label="What happens" labelClassName="block text-xs text-port-text-muted mb-1">
          <LimitedTextarea value={brief} limit={BRIEF_LIMIT} rows={2} onChange={(event) => setBrief(event.target.value)}
            className="w-full rounded border border-port-border bg-port-bg px-2 py-1.5 text-sm text-port-text" />
        </FormField>
        <button type="button" className="port-btn port-btn-secondary"
          disabled={startingAnimate || sceneBusy || !brief.trim() || isTextOverLimit(brief, BRIEF_LIMIT) || !sceneReady || Boolean(runBlocker || animateRole)} title={runBlocker || animateRole || undefined}
          onClick={() => animate()}>
          <Clapperboard size={14} aria-hidden="true" /> Animate
        </button>
        <RoleProblem projectId={project.id} reason={animateRole} />
        <p className="text-xs text-port-text-muted">
          Animate has the animator write the beats from what you describe, checks that they play, renders a contact sheet of each beat (its start, middle and end), and has the reviewer check them. It replaces the beats above and needs Blender in Trusted local mode.
        </p>
        {lastAnimate && (
          <p role="status" className={`text-xs ${lastAnimate.status === 'failed' ? 'text-port-error' : 'text-port-text-muted'}`}>
            {animating ? 'Animating the scene now.'
              : lastAnimate.status === 'failed' ? `The last animation failed: ${lastAnimate.error}`
                : lastAnimate.status === 'canceled' ? 'The last animation was stopped.'
                  : `Last animated ${lastAnimate.verdict === 'pass' ? 'and passed review' : 'with review findings'}${sampleText(lastAnimate.coverage)}.`}{' '}
            <Link to={runsPath} className="text-port-accent hover:underline">See it on the Runs tab</Link>
          </p>
        )}
      </section>

      <ShareScene project={project} filmId={filmId} sceneReady={sceneReady} />
    </div>
  );
}

/**
 * Take the scene elsewhere (#25624): a game / asset pack, the film's own bundle, or a Music Video
 * made from the scene film with a chosen song. The film itself is already a Code Animation film.
 */
function ShareScene({ project, filmId, sceneReady }) {
  const [tracks, setTracks] = useState(null);
  const [promotion, setPromotion] = useState(null);
  const [pickTrack, picking] = useAsyncAction(async () => {
    const rows = await listTrackSummaries({ silent: true });
    setTracks((Array.isArray(rows) ? rows : rows?.tracks || []).filter((track) => track.audioFilename));
  }, { errorMessage: 'Could not list the songs' });
  const [promote, promoting] = useAsyncAction(async (trackId) => {
    setTracks(null);
    setPromotion(await promoteFilm(filmId, { trackId }, { silent: true }));
  }, { errorMessage: 'Could not send the scene to Music Video' });
  return (
    <section aria-labelledby="world-scene-share" className="space-y-2 rounded border border-port-border p-3">
      <h2 id="world-scene-share" className="text-sm font-semibold text-port-text">Share and export</h2>
      <div className="flex flex-wrap items-center gap-2">
        <a href={sceneReady ? `/api/world-builder/projects/${encodeURIComponent(project.id)}/scene/asset-pack` : undefined} aria-disabled={!sceneReady} download className="port-btn port-btn-secondary">
          <Download size={14} aria-hidden="true" /> Asset pack
        </a>
        <a href={`/api/code-animation/films/${encodeURIComponent(filmId)}/bundle-stream`} download className="port-btn port-btn-secondary">
          <Download size={14} aria-hidden="true" /> Film bundle
        </a>
        <button type="button" className="port-btn port-btn-secondary" disabled={picking || promoting} onClick={() => pickTrack()}>
          <Send size={14} aria-hidden="true" /> Send to Music Video
        </button>
      </div>
      <p className="text-xs text-port-text-muted">
        The asset pack is world-manifest.json (the room, each model's size and actions, placements, anchors, beats, shots and lights, in meters with +Z up) and each model as a GLB, for a game engine or another 3D tool.
      </p>
      {promotion && (
        <p role="status" className="text-xs text-port-text-muted">
          Sent. <Link to={`/music-video/${encodeURIComponent(promotion.project.id)}`} className="text-port-accent hover:underline">Open {promotion.project.name} in Music Video</Link>, then analyze the song and sync the shots.
        </p>
      )}
      <AlbumTrackPicker open={Boolean(tracks)} tracks={tracks || []} single title="Send to Music Video"
        onClose={() => setTracks(null)} onAdd={(selected) => promote(selected[0].id)} />
    </section>
  );
}

const BEAT_VERBS = { walk_to: 'walks to', sit: 'sits', stand: 'stands up', pick_up: 'picks up', place_on: 'puts down', read: 'reads', use: 'plays' };

/** One beat in a sentence, with each asset's name. */
function beatText(beat, names) {
  const who = names.get(beat.actor ?? beat.prop) || beat.actor || beat.prop;
  const what = beat.kind === 'use' ? `${beat.action}${beat.reverse ? ' backward' : ''}`
    : beat.prop ? names.get(beat.prop) || beat.prop : '';
  const where = beat.anchor ? `${beat.kind === 'walk_to' ? '' : 'at '}${beat.anchor}` : '';
  return [who, BEAT_VERBS[beat.kind], what, where].filter(Boolean).join(' ');
}
