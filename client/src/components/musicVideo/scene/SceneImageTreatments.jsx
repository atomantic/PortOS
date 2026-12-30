import { useId, useState } from 'react';
import { isImageTreatmentDate, shotImageTreatment, shotTreatmentImages } from '../../../../../server/lib/musicVideo/musicVideoImageTreatments.js';
import ImageTreatmentForm from '../../shotStudio/ImageTreatmentForm.jsx';
import ShotEditorGroup from '../shot/ShotEditorGroup.jsx';
import FormAlert from '../../ui/FormAlert';
import { shotTreatmentUrl } from './sceneImageTreatmentUrls.js';

const control = 'min-w-0 w-full rounded border border-port-border bg-port-bg px-2 py-1 text-xs min-h-[44px] pointer-fine:sm:min-h-0';

function TreatmentEditor({ projectId, scene, imageId, onSave }) {
  const errorId = useId();
  const saved = shotImageTreatment(scene, imageId);
  const [draft, setDraft] = useState(undefined);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const value = draft === undefined ? saved : draft;
  const changed = JSON.stringify(value) !== JSON.stringify(saved);
  const save = async () => {
    setSaving(true);
    setError(false);
    try {
      const rest = (scene.imageTreatments || []).filter(item => item.imageId !== imageId);
      const result = await onSave(scene.sceneId, { imageTreatments: value ? [...rest, value] : rest });
      if (result === false) setError(true);
      else setDraft(undefined);
    } catch { setError(true); }
    finally { setSaving(false); }
  };
  return (
    <fieldset className="min-w-0 space-y-2" disabled={saving} aria-describedby={error ? errorId : undefined}>
      <ImageTreatmentForm value={value} imageId={imageId} onChange={setDraft}
        previewUrl={(treatment) => shotTreatmentUrl(projectId, scene.sceneId, imageId, treatment)} />
      <div className="flex flex-wrap gap-2">
        <button type="button" className="port-btn port-btn-primary min-h-[44px] pointer-fine:sm:min-h-0"
          disabled={!changed || (value && !isImageTreatmentDate(value.date))} onClick={save}>{saving ? 'Saving…' : 'Save treatment'}</button>
        {changed && <button type="button" className="rounded border border-port-border px-2 py-1.5" onClick={() => { setDraft(undefined); setError(false); }}>Discard edits</button>}
        {error && <FormAlert as="p" id={errorId} className="text-port-error">Treatment wasn’t saved. Try again.</FormAlert>}
      </div>
    </fieldset>
  );
}

export default function SceneImageTreatments({ project, scene, onSave }) {
  const images = shotTreatmentImages(scene);
  const [picked, setPicked] = useState(null);
  if (!project?.id || !images.length || !onSave) return null;
  const id = images.some(image => image.id === picked) ? picked : images[0].id;
  const count = images.filter(image => shotImageTreatment(scene, image.id)).length;
  return (
    <ShotEditorGroup title="Image Treatments" summary={count ? `${count} treated` : 'none'} defaultOpen={false} testId="shot-group-image-treatments">
      <div className="space-y-2 text-xs">
        <label className="block">Image
          <select className={control} value={id} onChange={e => setPicked(e.target.value)}>
            {images.map(image => <option key={image.id} value={image.id}>{image.label} · {image.id}</option>)}
          </select>
        </label>
        <p className="text-port-text-muted">Only this shot’s use of this image is treated. The original stays intact. Still renders update; existing clips need a new take.</p>
        <TreatmentEditor key={id} projectId={project.id} scene={scene} imageId={id} onSave={onSave} />
      </div>
    </ShotEditorGroup>
  );
}
