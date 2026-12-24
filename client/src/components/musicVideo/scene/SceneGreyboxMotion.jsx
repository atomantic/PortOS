import { Suspense, useId, useState } from 'react';
import { lazyWithReload } from '../../../lib/lazyWithReload';
import { MOTION_GUIDE_FPS, MOTION_GUIDE_MAX_DURATION, MOTION_GUIDE_MIN_DURATION, MOTION_GUIDE_PRIMITIVES_ONLY, motionGuideAspect, motionGuideFrames, motionGuidePlan, sampleMotionGuide } from '../../../../../server/lib/musicVideo/musicVideoGreyboxMotion.js';
import { sortByLabel } from '../../../lib/sortByLabel.js';
import useSseJobSlot from '../../../hooks/useSseJobSlot.js';
import { cancelMusicVideoGreyboxMotion, getMusicVideoGreyboxMotion, musicVideoGreyboxMotionEventsUrl, startMusicVideoGreyboxMotion } from '../../../services/apiMusicVideo.js';
import JobProgress from '../../ui/JobProgress.jsx';

const GreyboxViewer = lazyWithReload(() => import('../../catalog/GreyboxViewer.jsx'));
const FIELD = 'min-h-11 max-w-full rounded border border-port-border bg-port-bg px-2 text-xs';
const BUTTON = 'min-h-11 rounded border border-port-border px-3 text-xs hover:bg-port-border disabled:opacity-50';
const COORDINATES = ['End X (m)', 'End Y (m)', 'End Z (m)', 'End facing (°)'];

function GuideField({ name, children }) {
  const id = useId();
  return <div className="flex min-w-0 flex-col gap-1 text-xs"><label htmlFor={id}>{name}</label>{children(id)}</div>;
}

function FigureTrackFields({ figures, anchorId, pose, setTrack, setPose }) {
  const anchor = figures.find((entry) => entry.id === anchorId);
  return <>
    <GuideField name="Moving figure">{(id) => <select className={FIELD} id={id} value={anchor?.id || ''} onChange={(event) => {
      const selected = figures.find((entry) => entry.id === event.target.value);
      setTrack(selected?.id || '');
      setPose(selected ? [...selected.position, selected.facingDegrees ?? 0].map(String) : []);
    }}>
      <option value="">None</option>
      {figures.map((entry) => <option key={entry.id} value={entry.id}>{entry.label}</option>)}
    </select>}</GuideField>
    {anchor && <>
      <p className="text-xs text-port-text-muted">Starts at the figure’s saved position and facing.</p>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {COORDINATES.map((label, index) => <GuideField key={label} name={label}>{(id) => <input
          id={id} type="number" className={FIELD} step="any" min={index === 3 ? -360 : -1000} max={index === 3 ? 360 : 1000}
          value={pose[index]} onChange={(event) => setPose(pose.map((value, i) => i === index ? event.target.value : value))}
        />}</GuideField>)}
      </div>
    </>}
  </>;
}

function GuideDraft({ layout, initialCamera, initialDuration, aspect, onStart, disabled, shown }) {
  const cameras = layout.shots || [];
  const defaultCamera = cameras.find((shot) => shot.id === initialCamera) || cameras[0];
  const [startShotId, setStart] = useState(defaultCamera?.id || '');
  const [endShotId, setEnd] = useState((cameras.find((shot) => shot.id !== defaultCamera?.id) || defaultCamera)?.id || '');
  const [anchorId, setTrack] = useState('');
  const [pose, setPose] = useState([]);
  const [duration, setDuration] = useState(String(initialDuration));
  const [index, setIndex] = useState(0);
  const [preview, setPreview] = useState(false);
  const figures = (layout.anchors || []).filter((entry) => entry.kind === 'figure');
  const [x, y, z, facing] = pose.map(Number);
  const poseValid = !anchorId || (pose.every((value) => value !== '') && [x, y, z].every((value) => Math.abs(value) <= 1000) && Math.abs(facing) <= 360);
  const input = { startShotId, endShotId, durationSec: Number(duration),
    ...(anchorId && { anchorTrack: { anchorId, endPosition: [x, y, z], endFacingDegrees: facing } }) };
  const plan = poseValid ? motionGuidePlan(layout, input, aspect) : null;
  const frames = plan ? motionGuideFrames(plan) : [];
  const frameIndex = Math.min(index, frames.length - 1);
  let sample;
  let previewError;
  if (plan) {
    try { sample = sampleMotionGuide(plan, frames[frameIndex]); } catch (error) { previewError = error.message; }
  }
  if (!cameras.length) return <p className="text-xs">Save at least one camera in the Place’s Greybox tab.</p>;
  return <>
    <fieldset disabled={disabled} className="space-y-2">
      <div className="flex flex-wrap gap-2">
        {[['Start camera', startShotId, setStart], ['End camera', endShotId, setEnd]].map(([label, value, change]) =>
          <GuideField key={label} name={label}>{(id) => <select className={FIELD} id={id} value={value} onChange={(event) => change(event.target.value)}>
            {cameras.map((shot) => <option key={shot.id} value={shot.id}>{shot.label}</option>)}
          </select>}</GuideField>)}
        <GuideField name="Duration (s)">{(id) => <input className={`${FIELD} w-24`} id={id} type="number" step="any"
          min={MOTION_GUIDE_MIN_DURATION} max={MOTION_GUIDE_MAX_DURATION} value={duration} onChange={(event) => setDuration(event.target.value)} />}</GuideField>
      </div>
      {figures.length > 0 && <FigureTrackFields figures={figures} anchorId={anchorId} pose={pose} setTrack={setTrack} setPose={setPose} />}
      <p className="text-xs text-port-text-muted">{aspect} · {MOTION_GUIDE_FPS} fps{plan && ` · ${plan.sequence.durationSec.toFixed(2)} s export`}</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={BUTTON} disabled={!plan} aria-expanded={preview} onClick={() => setPreview(!preview)}>
          {preview ? 'Hide motion preview' : 'Preview motion'}
        </button>
        <button type="button" className={BUTTON} disabled={!plan || !!previewError} onClick={() => onStart(input)}>Render motion guide</button>
      </div>
    </fieldset>
    {preview && shown && plan && <div className="space-y-2">
      {sample && <Suspense fallback={<p className="text-xs">Loading greybox preview…</p>}>
        <GreyboxViewer scene={sample.scene} shotView={sample.shot} activeShot={sample.shot}
          aspect={sample.shot.aspect} focalLengthMm={sample.shot.focalLengthMm} fixedFrame />
      </Suspense>}
      <GuideField name={`Preview frame · ${frameIndex + 1} of ${frames.length}`}>{(id) => <input
        id={id} type="range" min="0" max={frames.length - 1} value={frameIndex} onChange={(event) => setIndex(Number(event.target.value))} />}</GuideField>
    </div>}
    {previewError && <p role="alert" className="text-xs text-port-error">{previewError}</p>}
  </>;
}

export default function SceneGreyboxMotion({ project, scene, places, disabled, shown }) {
  const placeInputId = useId();
  const [choice, setChoice] = useState(null);
  const [notice, setNotice] = useState('');
  const { id } = project;
  const { sceneId } = scene;
  const sets = sortByLabel((project.concept?.subjects || []).filter((subject) => subject.kind === 'place' && subject.ingredientId));
  const selected = sets.find((subject) => subject.id === (choice ?? scene.setReference?.subjectId));
  const entry = selected && places?.[selected.ingredientId];
  const layout = entry?.ingredient?.payload?.greybox;
  const placeRevision = entry?.ingredient?.greyboxRevision;
  const aspect = motionGuideAspect(project);
  const sceneDuration = Number((scene.endSec - scene.startSec).toFixed(3));
  const duration = sceneDuration > 0 ? Math.min(MOTION_GUIDE_MAX_DURATION, Math.max(MOTION_GUIDE_MIN_DURATION, sceneDuration)) : 3;
  const job = useSseJobSlot({
    findActive: () => getMusicVideoGreyboxMotion(id, sceneId, { silent: true, hostControlOptional: true }),
    startRequest: (input) => startMusicVideoGreyboxMotion(id, sceneId, { ...input, subjectId: selected.id, placeRevision, aspect }, { silent: true })
      .then((result) => { if (result.refusal) throw new Error(result.refusal); return result; }),
    eventsUrl: (jobId) => musicVideoGreyboxMotionEventsUrl(id, sceneId, jobId),
    cancelRequest: (jobId, options) => cancelMusicVideoGreyboxMotion(id, sceneId, jobId, options),
    onKickoffError: (error) => { setNotice(error.message); return true; },
    onErrorFrame: (frame) => { setNotice(frame.error); return true; },
    onComplete: () => setNotice('Motion guide and stills saved. Open Clip to review the guide.'),
    canceledMessage: 'Motion guide canceled',
  });
  if (!sets.length && !job.active) return null;

  return (
    <section aria-label="Motion guide" className="space-y-2 rounded border border-port-border p-2">
      <p className="text-xs font-medium">Motion guide</p>
      <label htmlFor={placeInputId} className="flex min-w-0 flex-col gap-1 text-xs">
        <span>Motion guide Place</span>
        <select className={FIELD} id={placeInputId} value={selected?.id || ''} disabled={disabled || job.active}
          onChange={(event) => { setNotice(''); setChoice(event.target.value); }}>
          <option value="">Choose a Catalog Place</option>
          {sets.map((subject) => <option key={subject.id} value={subject.id}>{subject.name}</option>)}
        </select>
      </label>
      {selected && (!layout || (!placeRevision && layout.source !== 'glb')) && <p className="text-xs" role="status">{entry === undefined ? 'Loading Place layout…' : 'This Place needs a saved greybox layout.'}</p>}
      {layout?.source === 'glb' && <p className="text-xs" role="status">{MOTION_GUIDE_PRIMITIVES_ONLY}</p>}
      {layout && layout.source !== 'glb' && placeRevision && <GuideDraft key={selected.ingredientId} layout={layout}
        initialCamera={selected.id === scene.setReference?.subjectId ? scene.setReference.greyboxShotId : null}
        initialDuration={duration} aspect={aspect} disabled={disabled || job.active} shown={shown}
        onStart={(input) => { setNotice(''); job.start(input); }} />}
      {job.active && <div className="flex flex-wrap items-center gap-2">
        <JobProgress className="text-xs" icon={null} label={job.stage || 'Preparing motion guide'} percent={job.percent} barLabel="Motion guide progress"
          onCancel={job.cancel} cancelLabel="Cancel motion guide" cancelClassName={BUTTON} cancelDisabled={job.pending || job.stage === 'Filing guide and stills'} />
      </div>}
      {notice && <p className="text-xs" role="status">{notice}</p>}
    </section>
  );
}
