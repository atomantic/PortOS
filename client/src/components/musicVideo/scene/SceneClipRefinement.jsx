import { useId, useState } from 'react';
import MediaImage from '../../MediaImage.jsx';
import toast from '../../ui/Toast';
import ClipRefinementDrawer from '../../media/ClipRefinementDrawer.jsx';
import ClipRefinementForm from '../../media/ClipRefinementForm.jsx';
import { getClipRefinementOptions, previewMusicVideoClipRefinement, refineMusicVideoClip } from '../../../services/apiMusicVideo.js';
import { SECONDARY_BUTTON } from './sceneCardProps.js';
import ShotReferencePicker from '../../shotStudio/ShotReferencePicker.jsx';

function RefinementReferences({ options, selected, limit, onChange, disabled }) {
  const [adding, setAdding] = useState(false);
  const available = options.filter((ref) => !selected.includes(ref.id));
  const open = adding && selected.length < limit && !disabled;
  return (
    <div className="space-y-2" role="group" aria-label="Image references">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">Image references ({selected.length}/{limit})</span>
        <button type="button" className={SECONDARY_BUTTON} disabled={disabled || selected.length >= limit || !available.length}
          onClick={() => setAdding(true)}>Add reference images</button>
      </div>
      {!options.length && <p className="text-xs text-port-text-muted">No saved shot or project reference images are available.</p>}
      <ol className="flex flex-wrap gap-2">
        {selected.map((id, index) => {
          const ref = options.find((item) => item.id === id);
          if (!ref) return null;
          const label = ref.label || ref.role || 'Reference';
          return (
            <li key={id} className="flex max-w-full items-center gap-1 rounded border border-port-border p-1 text-xs">
              <MediaImage thumbnail src={`/data/images/${encodeURIComponent(ref.imageId)}`} fallbackSrc={`/data/image-refs/${encodeURIComponent(ref.imageId)}`}
                alt="" className="h-8 w-8 shrink-0 rounded object-cover" />
              <span className="min-w-0 break-words">Image {index + 1}: {label}</span>
              <button type="button" className={SECONDARY_BUTTON} disabled={disabled} aria-label={`Remove ${label}`}
                onClick={() => onChange(selected.filter((entry) => entry !== id))}>Remove</button>
            </li>
          );
        })}
      </ol>
      <ShotReferencePicker open={open} references={available} label="Refinement references to add"
        hint="Only images you select here are sent." onClose={() => setAdding(false)}
        tileProps={(ref) => ({ onClick: () => { onChange([...selected, ref.id]); setAdding(false); } })} />
    </div>
  );
}

function RefineForm({ data, projectId, sceneId, sourceId, onClose }) {
  const [confirmedGuide, setConfirmedGuide] = useState(false);
  const guideId = useId();
  return (
    <ClipRefinementForm data={data} sourceReady={!data.source.motionReference || confirmedGuide}
      onPreview={(body) => previewMusicVideoClipRefinement(projectId, sceneId, sourceId, body, { silent: true })}
      onSubmit={(body) => refineMusicVideoClip(projectId, sceneId, sourceId, body, { silent: true })}
      onQueued={() => { toast.success('Clip refinement queued. The result will appear as a new take.'); onClose(); }}
      renderReferences={(props) => <RefinementReferences options={data.references} {...props} />}>
      {data.source.motionReference && <label htmlFor={guideId} className="flex min-h-11 items-center gap-2">
        <input id={guideId} type="checkbox" checked={confirmedGuide} onChange={(event) => setConfirmedGuide(event.target.checked)} />
        Use this motion guide as the source clip for refinement
      </label>}
    </ClipRefinementForm>
  );
}

export default function SceneClipRefinement({ projectId, sceneId, sourceId, onClose }) {
  return (
    <ClipRefinementDrawer loadKey={JSON.stringify([projectId, sceneId, sourceId])} onClose={onClose}
      load={() => getClipRefinementOptions(projectId, sceneId, sourceId, { silent: true })}>
      {(data) => <RefineForm data={data} projectId={projectId} sceneId={sceneId} sourceId={sourceId} onClose={onClose} />}
    </ClipRefinementDrawer>
  );
}
