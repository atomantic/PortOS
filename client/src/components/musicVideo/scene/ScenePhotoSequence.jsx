import { PHOTO_SEQUENCE_DEFAULT_FRAMES } from '../../../../../server/lib/musicVideo/musicVideoImageEffects.js';
import PhotoSequenceForm from '../../shotStudio/PhotoSequenceForm.jsx';

export default function ScenePhotoSequence({ scene, fieldId, onChange, disabled = false, beats = [], fps = 24 }) {
  const sequence = scene.photoSequence || { enabled: false, imageIds: [], intervalFrames: PHOTO_SEQUENCE_DEFAULT_FRAMES, rate: 'frames' };
  const enabled = !!scene.photoSequence && sequence.enabled !== false;
  const save = patch => onChange({ photoSequence: { ...sequence, ...patch } });
  return (
    <div className="space-y-2" data-testid="scene-photo-sequence">
      <label htmlFor={fieldId('photo-sequence')} className="flex min-h-[44px] items-center gap-2 text-xs">
        <input id={fieldId('photo-sequence')} type="checkbox" disabled={disabled} checked={enabled}
          onChange={e => save({ enabled: e.target.checked,
            imageIds: !scene.photoSequence && scene.referenceImageId ? [scene.referenceImageId] : sequence.imageIds })} />
        Photo sequence
      </label>
      {enabled && <PhotoSequenceForm sequence={sequence} fieldId={fieldId} onChange={save} disabled={disabled} beats={beats} fps={fps} />}
    </div>
  );
}
