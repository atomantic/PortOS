import RefineForm from '../../shotStudio/RefineForm.jsx';
import { ShotNotices } from '../../shotStudio/ShotFormParts.jsx';
import ShotRequest from '../../shotStudio/ShotRequest.jsx';
import { frameReferenceLimitNotice } from './frameReferenceLimit.js';
import { useFrameRequest } from './useFrameRequest.js';
import { FAL_FEATURED_EDIT_MODEL_IDS, FAL_IMAGE_MODEL_OPTIONS } from '../../../lib/imageGenBackends';
import { framePrimaryButtonClass as PRIMARY_BUTTON, selectXsShrinkClass as SELECT } from '../controlClasses.js';

const REFINE_EDIT_MODELS = FAL_FEATURED_EDIT_MODEL_IDS
  .map((id) => FAL_IMAGE_MODEL_OPTIONS.find((row) => row.id === id))
  .filter(Boolean);

export default function SceneFrameRefineForm({
  project, scene, which, id, shown, castMedia, greybox, sourceImageId, imageTarget, refineBlocked, greyboxBlocked,
  onGenerate, refine, children,
}) {
  const { instruction, setInstruction, includeReferences, setIncludeReferences, editWith, setEditWith, refineInputRef, finish } = refine;
  const refineLocked = refineBlocked || (includeReferences && greyboxBlocked);
  // A fal Render on already leads its model list with these edit endpoints.
  const offerEditModel = (imageTarget?.mode || project?.imageMode) !== 'fal';
  const refineTarget = offerEditModel && editWith ? { mode: 'fal', cloudModel: editWith } : imageTarget;
  const request = useFrameRequest({ project, scene, slot: which, referenceImageId: sourceImageId, instruction, includeReferences, enabled: shown, imageTarget: refineTarget });

  const submit = () => {
    onGenerate?.(scene, {
      referenceImageId: sourceImageId,
      refine: instruction,
      ...(includeReferences ? {} : { includeReferences: false }),
      ...(refineTarget ? { imageTarget: refineTarget } : {}),
    });
    finish();
  };

  return (
    <>
      <RefineForm which={which} id={id} instruction={instruction} onInstructionChange={setInstruction} inputRef={refineInputRef}
        includeReferences={includeReferences} onIncludeReferencesChange={setIncludeReferences}
        referencesNote={includeReferences ? 'Sends this image plus the shot’s references, including mood-board and greybox images.' : 'Sends only the image to refine with your instruction.'}
        disabled={refineLocked} onSubmit={submit} submitClassName={PRIMARY_BUTTON}
        extra={(
          <>
            {offerEditModel && (
              <div className="flex min-w-0 items-center gap-2">
                <label htmlFor={id(`${which}-edit-with`)} className="shrink-0 text-xs text-port-text-muted">Edit with</label>
                <select id={id(`${which}-edit-with`)} value={editWith} onChange={(e) => setEditWith(e.target.value)}
                  disabled={refineLocked} className={`${SELECT} min-w-0 flex-1`} title="Featured fal.ai edit models for this refine. Current image render keeps the shot's renderer.">
                  <option value="">Current image render</option>
                  {REFINE_EDIT_MODELS.map((model) => <option key={model.id} value={model.id}>{model.label}</option>)}
                </select>
              </div>
            )}
            {project && <ShotRequest request={request} />}
          </>
        )}>
        {children}
      </RefineForm>
      {project && includeReferences && <ShotNotices notices={[frameReferenceLimitNotice({ project, scene, castMedia, greybox, sourceImageId })]} />}
    </>
  );
}
