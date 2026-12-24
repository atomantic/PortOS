import { useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { Box, Clapperboard, Download, LayoutGrid, Mountain, RefreshCw, Send, Square } from '../icons';
import ListLoadError from '../ui/ListLoadError';
import useAsyncAction from '../../hooks/useAsyncAction';
import { plural } from '../../lib/formatters';
import { LIGHT_MOODS, actionList, actionWords, isSceneBusy, runRoleProblem, sceneFilmPath, worldProjectPath } from '../../lib/worldBuilder.js';
import { addNewWorldSceneModels, cancelWorldRun, createWorldScene, refreshWorldSceneStarter, setWorldSceneOutdoors, startWorldRun, updateWorldSceneModel } from '../../services/apiWorldBuilder.js';
import { codeAnimationFilmApi, promoteFilm } from '../../services/apiCodeAnimation.js';
import { listTrackSummaries } from '../../services/apiTracks.js';
import AlbumTrackPicker from '../music/AlbumTrackPicker';
import RoleProblem from './RoleProblem';
import { SceneAsk, SceneRunStatus, SceneSection } from './SceneParts';
import { useWorldScene } from './useWorldScene.js';

const fixed = (n) => Number(n.toFixed(2));
const list = (words) => new Intl.ListFormat('en').format(words);
const sizeText = (s) => `${fixed(s.x)} × ${fixed(s.y)} × ${fixed(s.z)} m`;
const tipText = ({ toward, deg }) => (deg > 170 ? 'upside down' : deg > 80 && deg < 100 ? `lying on its ${toward}` : `tipped ${fixed(deg)}° toward its ${toward}`);

/**
 * The world's scene (#25621): its pictures, how the models are arranged and what happens. It is a
 * Code Animation film made from the world starter; its page renders it and holds its files.
 * `layout` and `action` hold the words typed for each (`{ brief, setBrief }`).
 */
export default function WorldSceneTab({ project, layout, action, onSaved }) {
  const { data: scene, filmId, filmDeleted, error, refetch, updateData } = useWorldScene(project);
  const [act, busy] = useAsyncAction(async (call) => updateData(await call(), { reconcilePending: true }), { errorMessage: 'Could not change the scene' });
  const [make, making] = useAsyncAction(async () => onSaved(await createWorldScene(project.id, { silent: true })), { errorMessage: 'Could not make the scene' });

  const items = project.conceptItems || [];
  if (!filmId) {
    const ready = items.some((c) => c.item?.model);
    return (
      <div className="max-w-3xl space-y-3">
        {filmDeleted && <p role="status" className="text-sm text-port-warning">The scene film was deleted. Make the scene again to go on.</p>}
        <p className="text-sm text-port-text-muted">
          {ready ? 'Bring the models together in a scene. You can arrange them and decide what happens next.'
            : 'A scene needs at least one finished model. Start with a cast member, object or place.'}
        </p>
        {ready ? <button type="button" className="port-btn port-btn-primary" disabled={making} onClick={() => make()}>
          <Mountain size={14} aria-hidden="true" /> Make scene
        </button> : <Link to={worldProjectPath(project.id, 'assets')} className="port-btn port-btn-primary">Go to assets</Link>}
      </div>
    );
  }

  const assets = scene?.assets || [];
  const renders = scene?.renders || [];
  const findings = scene?.findings || [];
  const beats = scene?.beats || [];
  const names = new Map([...assets.map((a) => [a.slug, a.name]), ...(scene?.anchors || []).map((a) => [`at ${a.id}`, a.label])]);
  const arranged = (scene?.anchors || []).length > 0;
  const added = scene?.dataValid ? items.filter((c) => c.item?.model && !assets.some((a) => a.catalogId === c.catalogId)).map((c) => c.item.name) : [];
  const removed = assets.filter((a) => a.inWorld === false).map((a) => a.name);
  const moving = assets.filter((a) => a.actions?.length);
  // Cast whose model has no movement: a new model that has some waits above, under Use the new model.
  const still = assets.filter((a) => a.type === 'character' && !a.actions?.length)
    .flatMap((a) => items.find((c) => c.catalogId === a.catalogId && c.item?.model && !c.rigActions?.length) || []);
  // The examples in the empty fields speak of this scene's own items.
  const placeable = assets.filter((a) => a.slug !== scene.room?.shell);
  const cast = placeable.filter((a) => a.type === 'character');
  const star = cast.find((a) => a.actions?.includes('walk')) || cast[0];
  const other = placeable.find((a) => a !== star);
  const editedFiles = scene?.starter?.edited || [];
  const locked = isSceneBusy(project) || scene?.dataValid !== true;
  const ask = { project, scene, onSaved };

  return (
    <div className="max-w-4xl min-w-0 space-y-4">
      {error && <ListLoadError what="the scene" error={error} onRetry={refetch} />}
      {scene?.dataValid === false && (
        <p role="alert" className="text-sm text-port-error">The scene's world.json is missing or not valid. Fix it in <Link to={sceneFilmPath(filmId)} className="underline">the film's files</Link>.</p>
      )}
      {editedFiles.length > 0 && (
        <div role="status" className="space-y-2 rounded border border-port-warning p-3 text-sm">
          <p className="text-port-warning">
            Someone edited this scene's own code ({editedFiles.join(', ')}), so it may leave out parts of your scene. Go on with PortOS's version to arrange, animate or light it. That discards the edits.
          </p>
          <button type="button" className="port-btn port-btn-secondary" disabled={busy || isSceneBusy(project)}
            onClick={() => act(() => refreshWorldSceneStarter(project.id, { silent: true }))}>
            Use PortOS's version
          </button>
        </div>
      )}

      <section aria-label="Pictures of the scene" className="space-y-3">
        {renders.length > 0 ? (
          <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {renders.map((still) => (
              <li key={still.shotId} className="min-w-0 space-y-1">
                <img src={codeAnimationFilmApi.musicVideoBlenderMediaUrl(filmId, still.path)} alt={`${still.label} render of the scene`} className="w-full rounded border border-port-border" loading="lazy" />
                <p className="break-words text-xs text-port-text-muted">{still.label}</p>
              </li>
            ))}
          </ul>
        ) : <p className="text-sm text-port-text-muted">{arranged ? 'Render the scene to see it here.' : 'Pictures of the scene appear here once it is arranged.'}</p>}
        {renders.some((still) => still.stale) && <p className="text-sm text-port-text-muted">The scene has changed since these pictures. Render it to see how it looks now.</p>}
        <Link to={sceneFilmPath(filmId)} className={`port-btn port-btn-${arranged ? 'primary' : 'secondary'}`}>Watch and render</Link>
      </section>

      <SceneSection id="world-scene-layout" title="Where everything is">
        {!arranged && <p className="text-sm text-port-text-muted">The models only stand side by side for now. PortOS can arrange them the way your pictures show, look at the result and correct it.</p>}
        <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,13rem),1fr))] gap-2" aria-label="In the scene">
          {assets.map((asset) => {
            const picture = items.find((c) => c.catalogId === asset.catalogId)?.item?.model?.renders?.['three-quarter'];
            return (
              <li key={asset.slug} className="flex min-w-0 items-center gap-3 rounded border border-port-border p-2 text-sm">
                {picture ? <img src={picture} alt="" className="h-12 w-12 shrink-0 object-contain" loading="lazy" /> : <Box size={24} aria-hidden="true" className="mx-3 shrink-0 text-port-text-muted" />}
                <div className="min-w-0 space-y-1">
                  <p className="break-words text-port-text">{asset.name}</p>
                  {asset.sourceMissing && <p className="text-xs text-port-warning">Its model is gone from the library.</p>}
                  {asset.updateAvailable && (
                    <button type="button" className="port-btn port-btn-secondary text-xs" disabled={busy || isSceneBusy(project)}
                      onClick={() => act(() => updateWorldSceneModel(project.id, asset.slug, { silent: true }))}>
                      <RefreshCw size={12} aria-hidden="true" /> Use the new model
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
        {(added.length > 0 || removed.length > 0) && (
          <div role="status" className="flex flex-wrap items-center gap-3 text-sm">
            <p>{[added.length && `Not in the scene yet: ${list(added)}.`, removed.length && `No longer in this world: ${list(removed)}.`].filter(Boolean).join(' ')}</p>
            <button type="button" className="port-btn port-btn-secondary" disabled={busy || locked}
              onClick={() => act(() => addNewWorldSceneModels(project.id, { silent: true }))}>Update the scene</button>
          </div>
        )}
        <label className="flex w-fit items-start gap-2 text-sm">
          <input type="checkbox" className="mt-1 accent-port-accent" checked={scene?.room?.outdoors === true} disabled={busy || locked || editedFiles.length > 0}
            onChange={(event) => act(() => setWorldSceneOutdoors(project.id, event.target.checked, { silent: true }))} />
          <span><span className="text-port-text">Outdoors</span>{' '}
            <span className="text-port-text-muted">Open sky and land out to the horizon, instead of walls and a ceiling.</span></span>
        </label>
        {findings.length > 0 && (
          <div className="space-y-1 text-sm">
            <ul className="space-y-1" aria-label="Layout problems">{findings.map((f) => (
              <li key={`${f.code}-${f.target}`} className={f.severity === 'error' ? 'text-port-error' : 'text-port-warning'}>{f.message}</li>
            ))}</ul>
            <p className="text-xs text-port-text-muted">Arrange the scene{arranged ? ' again' : ''} to fix this.</p>
          </div>
        )}
        <SceneAsk {...ask} {...layout} kind="assemble" icon={LayoutGrid} optional tone={arranged ? 'secondary' : 'primary'}
          label={arranged ? 'What should change? (optional)' : 'Where should things be? (optional)'} example={star && other ? `${star.name} is next to ${other.name} and faces the camera.` : placeable.length > 1 ? `${placeable[0].name} is next to ${placeable[1].name}.` : 'In the middle, facing the camera.'}
          button={arranged ? 'Arrange again' : 'Arrange the scene'} />
      </SceneSection>

      <SceneSection id="world-scene-action" title="What happens">
        {beats.length > 0 && (
          <ol className="space-y-1 text-sm" aria-label="What happens, in order">{beats.map((b) => (
            <li key={b.index} className="grid grid-cols-[1.5rem_6rem_1fr] gap-2">
              <span className="tabular-nums text-port-text-muted">{b.index + 1}</span>{' '}
              <span className="tabular-nums text-port-text-muted">{b.start.toFixed(1)}–{b.end.toFixed(1)} s</span>{' '}
              <span className="min-w-0 break-words">{beatText(b, names)}</span>
            </li>
          ))}</ol>
        )}
        <p className="text-sm text-port-text-muted">
          {moving.length ? moving.map((a) => `${a.name} can ${actionList(a.actions)}.`).join(' ') : 'Nothing in the scene can move yet.'}
          {!moving.length && !still.length && <>{' '}Open <Link to={worldProjectPath(project.id, 'assets')} className="text-port-accent hover:underline">Assets</Link>, choose More on an item, then Make it move.</>}
        </p>
        {still.length > 0 && <CastMovement project={project} cast={still} onSaved={onSaved} />}
        <SceneAsk {...ask} {...action} kind="animate" icon={Clapperboard} label={beats.length ? 'What should change?' : 'What should happen?'}
          hold={moving.length ? null : 'Animate works once something in the scene can move.'}
          example={star && other ? `${star.name} waits a moment, then goes to ${other.name}.` : 'She walks to the desk, sits down and opens the book.'} button="Animate" />
      </SceneSection>

      <SceneSection id="world-scene-look" title="Camera and light">
        <p className="text-sm text-port-text-muted">{lookText(scene?.direction, beats)}</p>
        <Link to={worldProjectPath(project.id, 'direct')} className="port-btn port-btn-secondary">Set camera and light</Link>
        <SceneRunStatus project={project} kind="direct" />
      </SceneSection>

      <ShareScene project={project} filmId={filmId} sceneReady={scene?.dataValid === true} />
      {scene?.room && <Measurements scene={scene} />}
    </div>
  );
}

/** Movement for cast that has none, one member at a time: PortOS adds joints and actions to the model, and the scene takes it in. */
function CastMovement({ project, cast, onSaved }) {
  const [act, busy] = useAsyncAction(async (call) => onSaved(await call()), { errorMessage: 'Could not do that' });
  const problem = runRoleProblem(project, 'rig');
  return (
    <div className="space-y-2 text-sm">
      <p className="text-port-text-muted">PortOS can add joints to a model and actions such as walk, sit or talk. That takes some minutes.</p>
      <ul className="flex flex-wrap gap-x-6 gap-y-2" aria-label="Cast that cannot move yet">{cast.map(({ catalogId, item }) => {
        const failed = !item.path.activeId && (project.runs || []).findLast((run) => run.kind === 'rig' && run.target?.catalogId === catalogId);
        return (
          <li key={catalogId} className="flex min-w-0 flex-wrap items-center gap-2">
            {item.path.activeId ? <>
              <span role="status">{item.name}: {item.path.status}</span>
              <button type="button" className="port-btn port-btn-secondary" disabled={busy} onClick={() => act(() => cancelWorldRun(project.id, item.path.activeId, { silent: true }))}>
                <Square size={12} aria-hidden="true" /> Stop
              </button>
            </> : (
              <button type="button" className="port-btn port-btn-secondary" disabled={busy || !project.tool?.ready || Boolean(problem)}
                onClick={() => act(() => startWorldRun(project.id, { kind: 'rig', target: { type: 'concept', catalogId } }, { silent: true }))}>
                Make {item.name} move
              </button>
            )}
            {failed?.status === 'failed' && <span className="min-w-0 break-words text-xs text-port-error">{failed.error}</span>}
          </li>
        );
      })}</ul>
      <RoleProblem projectId={project.id} reason={problem} />
    </div>
  );
}

const lookText = (direction, beats) => {
  const shots = direction?.shots?.length;
  const mood = LIGHT_MOODS.find(([id]) => id === direction?.lighting?.preset)?.[1];
  const own = beats.length ? 'The camera follows what happens' : 'Three standard shots: wide, from above and at an angle';
  return `${shots ? plural(shots, 'shot') : own}. ${mood ? `Light: ${mood}` : 'Plain light'}.`;
};

/** Where things stand in numbers, for someone who edits world.json or checks a size. */
function Measurements({ scene: { room, assets, anchors } }) {
  const openings = room.openings || [];
  const doors = openings.filter((o) => o.kind === 'door').length;
  const plain = [doors && plural(doors, 'door'), openings.length - doors && plural(openings.length - doors, 'window'), room.ceiling && 'a ceiling'].filter(Boolean);
  const place = room.outdoors
    ? `The scene is outdoors, ${room.shell ? `on the place model, ${fixed(room.widthM)} m wide and ${fixed(room.depthM)} m deep` : 'on plain ground'}`
    : `The room is ${fixed(room.widthM)} m wide, ${fixed(room.depthM)} m deep and ${fixed(room.heightM)} m high, ${room.shell ? 'made from the place model' : `with plain walls${plain.length ? `, ${list(plain)}` : ''}`}`;
  const spot = (position) => position.map(fixed).join(', ');
  return (
    <details className="text-xs text-port-text-muted">
      <summary className="cursor-pointer py-1">Measurements</summary>
      <div className="space-y-2 py-1">
        <p>
          {place}. The wide camera is {fixed(room.cameraHeightM)} m up and sees {room.fovDeg}°.
        </p>
        <ul className="space-y-0.5" aria-label="Sizes and positions">{assets.map((a) => (
          <li key={a.slug}>{a.name}: {sizeText(a.sizeMeters)}, {a.placement ? `at ${spot(a.placement.position)}${a.placement.rotationDeg ? `, turned ${a.placement.rotationDeg}°` : ''}${a.placement.tip ? `, ${tipText(a.placement.tip)}` : ''}` : 'not placed'}</li>
        ))}</ul>
        {anchors.length > 0 && <ul className="space-y-0.5" aria-label="Named spots">{anchors.map((a) => (
          <li key={a.id}>{a.label} ({a.id}): at {spot(a.position)}, facing {a.facingDeg}°</li>
        ))}</ul>}
        <p>These numbers are in world.json among the film's files. Meters: right and back from the center, and up from the {room.outdoors ? 'ground' : 'floor'}.</p>
      </div>
    </details>
  );
}

/**
 * Take the scene elsewhere (#25624): a Music Video made from the scene film with a chosen song, a
 * game / asset pack, or the film's own bundle. The film itself is already a Code Animation film.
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
    <SceneSection id="world-scene-share" title="Use the scene elsewhere">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="port-btn port-btn-secondary" disabled={picking || promoting} onClick={() => pickTrack()}>
          <Send size={14} aria-hidden="true" /> Send to Music Video
        </button>
        <a href={sceneReady ? `/api/world-builder/projects/${encodeURIComponent(project.id)}/scene/asset-pack` : undefined} aria-disabled={!sceneReady} download className="port-btn port-btn-secondary">
          <Download size={14} aria-hidden="true" /> Models and layout
        </a>
        <a href={`/api/code-animation/films/${encodeURIComponent(filmId)}/bundle-stream`} download className="port-btn port-btn-secondary">
          <Download size={14} aria-hidden="true" /> Film project
        </a>
      </div>
      <p className="text-xs text-port-text-muted">
        Models and layout is for a game engine or another 3D tool: each model as a GLB file, and world-manifest.json with where it stands and what it does.
      </p>
      {promotion && (
        <p role="status" className="text-xs text-port-text-muted">
          Sent. <Link to={`/music-video/${encodeURIComponent(promotion.project.id)}`} className="text-port-accent hover:underline">Open {promotion.project.name} in Music Video</Link>, then analyze the song and sync the shots.
        </p>
      )}
      <AlbumTrackPicker open={Boolean(tracks)} tracks={tracks || []} single title="Send to Music Video"
        onClose={() => setTracks(null)} onAdd={(selected) => promote(selected[0].id)} />
    </SceneSection>
  );
}

const BEAT_VERBS = { walk_to: 'goes to', sit: 'sits', lie: 'lies down', stand: 'stands up', pick_up: 'picks up', place_on: 'puts down', read: 'reads' };

/** One beat in a sentence, with each asset's name and each spot's label (`names` holds a spot as "at <id>"). */
function beatText(beat, names) {
  const who = names.get(beat.actor ?? beat.prop) || beat.actor || beat.prop;
  if (beat.kind === 'use' || beat.kind === 'act') {
    return `${who}: ${actionWords(beat.action)}${beat.repeat > 1 ? `, ${beat.repeat} times` : ''}${beat.reverse ? ', backward' : ''}`;
  }
  const what = beat.prop ? names.get(beat.prop) || beat.prop : '';
  const spot = beat.anchor && (names.get(`at ${beat.anchor}`) || beat.anchor);
  return [who, BEAT_VERBS[beat.kind], what, beat.kind !== 'walk_to' && spot ? `at ${spot}` : spot].filter(Boolean).join(' ');
}
