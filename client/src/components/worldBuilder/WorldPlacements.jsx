import { useId, useState } from 'react';
import { Move } from '../icons';
import useSwapFocus from '../../hooks/useSwapFocus';
import { focusGroup } from '../../lib/a11yKeyboard';
import { isRunActive } from '../../lib/worldBuilder.js';
import { saveWorldPlacements } from '../../services/apiWorldBuilder.js';
import { checkPlaces } from '../../../../server/lib/worldBuilder/scenePlaces.js';
import { NumberField, SceneEditBar } from './SceneParts';
import WorldPlacementsMap from './WorldPlacementsMap';
import { useSceneEdit } from './useSceneEdit.js';

const storedPlaces = (scene) => (scene?.assets ?? []).flatMap((asset) => asset.placement ?? []);
const placeIn = (places, slug) => places.find((place) => place.slug === slug) ?? null;
/** Every place as the unsaved `moves` (slug → place, or null for one that is taken out) leave it, of what is still in the scene. */
const placesOut = ({ from, moves }, { assets }) => [
  ...from.flatMap((place) => (place.slug in moves ? moves[place.slug] ?? [] : place)),
  ...Object.values(moves).filter((place) => place && !placeIn(from, place.slug)),
].filter((place) => assets.some(({ slug }) => slug === place.slug));
/** Whether the unsaved `draft` of where things stand differs from what it started from. */
export const placesEdited = (draft) => draft !== null
  && Object.entries(draft.moves).some(([slug, place]) => JSON.stringify(place) !== JSON.stringify(placeIn(draft.from, slug)));

const AXES = [['Right (m)', 0], ['Back (m)', 1], ['Up (m)', 2]];
const shown = (n) => Number(n.toFixed(2));
const isAbout = (finding, slug) => finding.target.split('+').includes(slug);
// Something a person took out of the scene is listed, and is no mistake.
const findingColor = ({ code, severity }) => (code === 'NOT_PLACED' ? 'text-port-text-muted' : severity === 'error' ? 'text-port-error' : 'text-port-warning');

function Findings({ findings, label }) {
  return findings.length > 0 && (
    <ul className="space-y-1 text-sm" aria-label={label}>{findings.map((f) => <li key={`${f.code}-${f.target}`} className={findingColor(f)}>{f.message}</li>)}</ul>
  );
}

/**
 * What is wrong with where the scene's models stand, and their places to change by hand (#28677): on a map seen from
 * above, or as numbers. The room's own model stays where it is. What is wrong with a new place shows at once and does
 * not keep it from being saved.
 *
 * `draft` holds the unsaved edits, or null: `{ from, moves }` (useSceneEdit, `placesOut`).
 */
export default function WorldPlacements({ project, scene, arranged, updateData, draft, setDraft }) {
  const help = useId();
  const [selected, setSelected] = useState(null);
  const editing = useSceneEdit({
    project, scene, updateData, draft, setDraft, stored: storedPlaces, errorMessage: 'Could not save where things stand',
    send: (edited, revision, onto) => saveWorldPlacements(project.id, placesOut(edited, onto), revision, { silent: true }),
  });
  const swapped = useSwapFocus(draft !== null);
  const room = scene?.room;
  const assets = (scene?.assets ?? []).filter((asset) => asset.slug !== room?.shell);
  const findings = scene?.findings ?? [];
  if (!room || !assets.length) return <Findings findings={findings} label="Layout problems" />;
  const locked = editing.saving || (project.runs || []).some((run) => run.kind === 'assemble' && isRunActive(run));

  if (!draft) {
    return (
      <div className="space-y-2">
        <Findings findings={findings} label="Layout problems" />
        {findings.some((f) => f.code !== 'NOT_PLACED') && <p className="text-xs text-port-text-muted">Move it here, or arrange the scene{arranged ? ' again' : ''}.</p>}
        <button ref={swapped} type="button" className="port-btn port-btn-secondary text-xs" disabled={locked} onClick={() => editing.change({ from: storedPlaces(scene), moves: {} })}>
          <Move size={12} aria-hidden="true" /> Move things by hand
        </button>
        {assets.some(({ placement }) => !placement || placement.byHand) && (
          <p className="text-xs text-port-text-muted">What you placed or took out by hand stays that way when PortOS arranges the scene, unless you ask to change it.</p>
        )}
      </div>
    );
  }

  const places = placesOut(draft, scene);
  const problems = checkPlaces({ room, assets: scene.assets, placements: places });
  const items = assets.map((asset, i) => {
    const wrong = problems.filter((f) => isAbout(f, asset.slug));
    return {
      asset, number: i + 1, place: placeIn(places, asset.slug), wrong: wrong.filter((f) => f.code !== 'NOT_PLACED'),
      severity: wrong.find((f) => f.severity === 'error')?.severity ?? wrong[0]?.severity,
    };
  });
  const setPlace = (slug, change) => editing.change((current) => ({ ...current, moves: { ...current.moves, [slug]: change(placeIn(placesOut(current, scene), slug)) } }));
  const setPosition = (slug, axis, value) => setPlace(slug, (place) => ({ ...place, position: place.position.map((n, i) => (i === axis ? value : n)) }));
  // Back in the scene, something stands where it stood last, or in the middle when nobody knows.
  const putBack = ({ slug, lastPlacement }) => placeIn(draft.from, slug) ?? lastPlacement ?? { slug, position: [0, 0, 0], rotationDeg: 0 };
  const shell = scene.assets.find((asset) => asset.slug === room.shell);
  return (
    <fieldset ref={swapped} aria-label="Move things by hand" disabled={locked} className="@container min-w-0 space-y-3">
      <p id={help} className="text-xs text-port-text-muted">
        Drag something on the map, or choose it and press the arrow keys: 5 cm at a time, 50 cm with Shift. The numbers are meters from the middle, and left and front are below zero.
        {shell && ` ${shell.name} is the ${room.outdoors ? 'place' : 'room'} itself and stays where it is.`}
      </p>
      <WorldPlacementsMap room={room} items={items.filter(({ place }) => place)} selected={selected} disabled={locked} describedBy={help} onSelect={setSelected}
        onMove={(slug, position) => setPlace(slug, (place) => ({ ...place, position }))} />
      <ol className="space-y-2" aria-label="Places">{items.map(({ asset, asset: { slug, name }, number, place, wrong }) => (
        <li key={slug} onFocus={() => setSelected(slug)}>
          <div role="group" aria-label={name}
            className={`grid grid-cols-2 items-end gap-2 rounded border p-2 text-sm @[34rem]:grid-cols-[minmax(0,1fr)_repeat(4,5rem)] ${slug === selected ? 'border-port-accent' : 'border-port-border'}`}>
            <div className="col-span-full min-w-0 space-y-1 @[34rem]:col-span-1 @[34rem]:self-center">
              <p className="break-words text-port-text"><span className="mr-2 tabular-nums text-port-text-muted">{number}</span>{name}</p>
              <label className="flex w-fit items-center gap-2 text-xs text-port-text-muted pointer-coarse:min-h-11">
                <input type="checkbox" className="accent-port-accent" checked={!place} onChange={(event) => setPlace(slug, () => (event.target.checked ? null : putBack(asset)))} /> Not placed
              </label>
            </div>
            {place && AXES.map(([label, axis]) => (
              <NumberField key={label} label={label} value={shown(place.position[axis])} min={-1000} max={1000} step={0.05} blankable={false} onCommit={(value) => setPosition(slug, axis, value)} />
            ))}
            {place && <NumberField label="Turn (°)" value={shown(place.rotationDeg)} min={-360} max={360} step={15} blankable={false} onCommit={(rotationDeg) => setPlace(slug, (now) => ({ ...now, rotationDeg }))} />}
            {Boolean(place?.position[2]) && (
              // The button goes away with the height, so the keyboard stays at this model.
              <button type="button" className="port-btn port-btn-secondary col-span-full w-fit text-xs" onClick={(event) => { focusGroup(event.currentTarget.parentElement); setPosition(slug, 2, 0); }}>
                Stand on the {room.outdoors ? 'ground' : 'floor'}
              </button>
            )}
            {wrong.length > 0 && <div className="col-span-full"><Findings findings={wrong} label={`Problems with ${name}`} /></div>}
          </div>
        </li>
      ))}</ol>
      <Findings findings={findings.filter((f) => !assets.some(({ slug }) => isAbout(f, slug)))} label="Layout problems" />
      <SceneEditBar editing={editing} what="Where things stand was" locked={locked} dirty={placesEdited(draft)} undo="Cancel" />
    </fieldset>
  );
}
