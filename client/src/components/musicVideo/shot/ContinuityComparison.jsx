import { useId, useState } from 'react';
import { currentPlateEvidence, selectedPlateTake } from '../../../../../server/lib/musicVideo/musicVideoPlateEvidence.js';
import { shotActionContractProblem } from '../../../../../server/lib/musicVideo/musicVideoActionContract.js';
import { coldOpenScenes, isPreMusicShot } from '../../../../../server/lib/musicVideo/musicVideoColdOpen.js';
import { timelineShots } from '../../../lib/musicVideoTimeline.js';
import { formatTimecode } from '../../../lib/formatters.js';
import { takePreviewKey } from '../../../lib/musicVideoTakes.js';
import { inputXsShrinkClass, shotButtonClass } from '../controlClasses.js';
import ShotActionInspector from './ShotActionInspector.jsx';
import ShotFinalPreviewPlayer from './ShotFinalPreviewPlayer.jsx';
import TakeMediaImage from '../TakeMediaImage.jsx';

function comparisonShots(project) {
  const { shots, off } = timelineShots(project);
  return [
    ...coldOpenScenes(project).map((scene, index) => ({ scene, label: 'Cold open ' + (index + 1) })),
    ...shots.map(({ scene, number, startSec }) => ({ scene, label: 'Shot ' + number + ' · ' + formatTimecode(startSec), timed: true })),
    ...off.filter((scene) => !isPreMusicShot(scene)).map((scene, index) => ({ scene, label: 'Untimed ' + (index + 1) })),
  ];
}

function ShotNotes({ project, scene }) {
  const contract = scene.direction?.actionContract;
  const problem = shotActionContractProblem(contract, scene);
  const plate = selectedPlateTake(scene);
  const evidence = currentPlateEvidence(scene, plate, project);
  const reactionFirst = !problem && contract?.reactions?.some((reaction) =>
    !contract.actions?.some((action) => action.startSec < reaction.startSec));
  return (
    <div className="space-y-1.5 text-xs break-words">
      {scene.label && <p className="font-medium">{scene.label}</p>}
      {scene.referenceImageId && (
        <p className={evidence?.verdict === 'pass' ? 'text-port-text-muted' : 'text-port-warning'}>
          {evidence ? 'Start frame check · ' + evidence.verdict
            : plate?.plateEvidence ? 'Start frame check is out of date.' : 'No current start frame check.'}
        </p>
      )}
      {problem ? <p className="text-port-warning">{problem}</p>
        : contract ? <ShotActionInspector contract={contract} scene={scene} />
          : <p>No shot intent. Add one in Treatment for timed actions and continuity requirements.</p>}
      {reactionFirst && <p className="text-port-warning">A reaction has no earlier action in this shot. Check the preceding cut for its cause.</p>}
      {scene.shotSheet?.action && <p>{scene.shotSheet.action}</p>}
    </div>
  );
}

function ShotPicture({ project, shot, playback, onOpenPreview }) {
  const { scene, label, timed } = shot;
  if (playback) {
    if (!project.id || !timed) {
      return <p className="text-xs text-port-text-muted">Cached preview needs a timed shot on the song timeline.</p>;
    }
    return <ShotFinalPreviewPlayer project={project} scene={scene} readOnly />;
  }
  if (!scene.referenceImageId) return <p className="text-xs text-port-text-muted">No start frame selected.</p>;
  const take = { kind: 'image', assetId: scene.referenceImageId };
  return (
    <button type="button" className="block w-full min-h-11 min-w-11 rounded bg-black" aria-label={'Enlarge start frame for ' + label}
      onClick={() => onOpenPreview?.(takePreviewKey(take))}>
      <TakeMediaImage take={take} alt="" className="block aspect-video w-full object-contain" />
    </button>
  );
}

/** Keep the reference shot in view while comparing any return, including imports without authored intent. */
export default function ContinuityComparison({ project, onOpenPreview }) {
  const id = useId();
  const shots = comparisonShots(project);
  const [pair, setPair] = useState(() => shots.slice(0, 2).map(({ scene }) => scene.sceneId));
  const [notes, setNotes] = useState(false);
  const [playback, setPlayback] = useState(false);
  // Follow edits by scene ID. If a shot disappears, leave the surviving choice in its pane.
  const selected = pair.map((key) => shots.find(({ scene }) => scene.sceneId === key));
  for (const side of [0, 1]) selected[side] ??= shots.find((shot) => !selected.includes(shot));

  const choose = (side, key) => {
    const ids = selected.map(({ scene }) => scene.sceneId);
    if (key === ids[1 - side]) ids.reverse();
    else ids[side] = key;
    setPair(ids);
  };

  return (
    <section aria-label="Compare continuity" className="space-y-3">
      <p className="text-sm">Who is acting, what changed and what caused the reaction? Compare the same person, drawing style, prop scale and contact points across shots.</p>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={shotButtonClass} aria-pressed={playback} onClick={() => setPlayback(!playback)}>
          {playback ? 'Show start frames' : 'Play cached shots'}
        </button>
        <button type="button" className={shotButtonClass} aria-pressed={notes} onClick={() => setNotes(!notes)}>
          {notes ? 'Hide direction' : 'Show direction'}
        </button>
      </div>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,16rem),1fr))] gap-3">
        {selected.map((shot, side) => (
          <div key={side} className="min-w-0 space-y-2">
            <label className="block text-xs" htmlFor={id + side}>{side ? 'Compare with' : 'Reference shot'}</label>
            <select id={id + side} className={inputXsShrinkClass} value={shot.scene.sceneId} onChange={(event) => choose(side, event.target.value)}>
              {shots.map(({ scene, label }) => <option key={scene.sceneId} value={scene.sceneId}>{label}</option>)}
            </select>
            <ShotPicture key={shot.scene.sceneId} project={project} shot={shot}
              playback={playback} onOpenPreview={onOpenPreview} />
            {notes && <ShotNotes project={project} scene={shot.scene} />}
          </div>
        ))}
      </div>
      <p className="text-xs text-port-text-muted">All shots are available here, including decided takes. Check the transition at speed in the continuous proof before approval.</p>
    </section>
  );
}
