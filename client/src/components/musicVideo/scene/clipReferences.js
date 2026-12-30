import {
  MUSIC_VIDEO_CLIP_REFERENCE_REQUEST_LIMIT, clipStartFrameIsGuide, musicVideoClipConditioningReferences, musicVideoClipReferenceCapacity, musicVideoClipReferenceChoices, musicVideoOfferedReferences, musicVideoSceneCastIds, resolvedFramePickIds,
} from '../../../../../server/lib/musicVideo/musicVideoConditioning.js';
import { isIncludedShotReference } from '../../../../../server/lib/musicVideo/musicVideoCastSelection.js';
import { formatCount } from '../../../lib/formatters.js';
import { localModelTakesSongAudio } from '../../../../../server/lib/musicVideo/musicVideoLocalModels.js';
import { isPerformanceScene } from '../../../../../server/lib/musicVideo/musicVideoShotTiming.js';

const nameOf = (ref) => ref.label || ref.role || 'Reference';

/** The extra images this model will receive alongside the shot's frame, as `ShotReferences` takes them. */
export function clipReferences({ project, scene, castMedia, backend, model, capacityOverride, songAudio = false, endFrameBlocksReferences = false, ltxReferencesOff = false, startFrameLayout = false, editStoredPicks = false, onEditLocal, onSave, onSaveState, saveState }) {
  const allChoices = musicVideoClipReferenceChoices(project, scene, castMedia);
  const choices = musicVideoOfferedReferences(allChoices).filter((ref) => ref.imageId !== scene.referenceImageId);
  const chosen = musicVideoClipConditioningReferences(project, scene, castMedia);
  const chosenIds = chosen.map((ref) => ref.id);
  const unresolved = (scene.clipReferenceIds || []).filter((id) => !allChoices.some((ref) => ref.id === id));
  // Resolved, so a saved id that moved to a chosen reference is not kept and saved back after its removal.
  const retained = Array.isArray(scene.clipReferenceIds) ? resolvedFramePickIds(project, { ...scene, frameReferenceIds: scene.clipReferenceIds }, castMedia).filter((id) => !chosenIds.includes(id)) : [];
  const others = choices.filter((ref) => !chosenIds.includes(ref.id) && isIncludedShotReference(project, scene, ref));
  const auto = !Array.isArray(scene.clipReferenceIds);
  const capacity = capacityOverride ?? musicVideoClipReferenceCapacity(backend, model, { startFrameLayout });
  const availableSlots = editStoredPicks
    ? MUSIC_VIDEO_CLIP_REFERENCE_REQUEST_LIMIT - chosen.length - retained.length : capacity - chosen.length;
  const unknownModel = !backend || (['local', 'fal', 'runway', 'higgsfield', 'google', 'vivix'].includes(backend) && !model);
  const locked = saveState === 'saving' || Boolean(castMedia && musicVideoSceneCastIds(project, scene).some((id) => castMedia[id] === undefined));
  // Most Runway models pin the start frame unless references go with it: their keyframe and reference modes cannot mix.
  const runwayUnpinsStart = backend === 'runway' && capacity > 0 && !!model?.referenceImages && !model.referenceImages.keepsFrames;
  // Higgsfield and Vivix send the start frame as reference 1 once references or song audio go with it.
  const frameAsReference = backend === 'higgsfield' || (backend === 'vivix' && capacity > 0);
  const looseStart = clipStartFrameIsGuide({ backend, model, references: chosen.length, songAudio, startFrameLayout, capacity });
  // The server renders these without the song window (submitJob.js) rather than refusing.
  const songUnheard = backend === 'local' && model && !localModelTakesSongAudio(model)
    && project?.videoSettings?.generationMode === 'suppliedAudio' && !isPerformanceScene(scene);
  const capacityNote = backend === 'remote' ? 'Peer render pools cannot receive extra clip references.'
    : unknownModel ? 'Select a model to see its reference support.'
      : endFrameBlocksReferences ? 'Runway cannot combine an end frame with image references, so these are not sent while the end frame is on.'
        : capacity ? `PortOS can send up to ${formatCount(capacity)} additional image ${capacity === 1 ? 'reference' : 'references'} with this model.`
          : ltxReferencesOff ? 'Turn on Use LTX reference images to send them.'
            : 'This model does not use additional image references.';
  // Listed references that stay behind must be hard to miss: the clip renders without them.
  const notSent = chosen.length > 0 && !capacity && !unknownModel;
  const save = (next) => {
    onEditLocal(scene.sceneId, { clipReferenceIds: next });
    onSaveState('saving');
    Promise.resolve(onSave(scene.sceneId, { clipReferenceIds: next }))
      .then((saved) => onSaveState(saved === false ? 'failed' : 'saved'), () => onSaveState('failed'));
  };
  const update = (ids) => save(ids && [...ids, ...retained].slice(0, MUSIC_VIDEO_CLIP_REFERENCE_REQUEST_LIMIT));

  const startNote = !scene.referenceImageId ? 'Select a start frame before rendering.'
    : frameAsReference && looseStart ? 'The reference route sends the selected references instead of the start frame.'
      : looseStart ? 'The selected start frame is a guide; this model does not pin the opening frame.' : 'The selected start frame is sent with the clip.';
  return {
    label: 'Clip references', disabled: locked, auto, autoText: 'Auto: cast from Frames',
    reset: { label: 'Back to auto', onReset: () => save(null) },
    above: [
      {
        id: 'start', text: [startNote, !notSent && capacityNote, songUnheard && 'This model does not hear the song, so the clip renders without song audio.'].filter(Boolean).join(' '),
      },
      notSent && { id: 'not-sent', role: 'status', tone: 'warning', boxed: true, text: `These references are not sent with this clip. ${capacityNote}` },
      backend === 'fal' && capacity > 0 && { id: 'charge', text: 'Reference inputs may add to the provider charge.' },
      runwayUnpinsStart && { id: 'unpins', text: 'Remove every reference to pin the opening frame.' },
    ],
    items: chosen.map((ref, index) => ({
      id: ref.id, filename: ref.imageId, name: nameOf(ref), detail: ref.note, note: index >= capacity ? 'not sent' : '',
      removeLabel: `Remove clip reference ${nameOf(ref)}`, onRemove: () => update(chosenIds.filter((id) => id !== ref.id)),
    })),
    add: others.length > 0 && availableSlots > 0 ? {
      label: 'Add', pickerLabel: 'Clip references to add', offers: others, onAdd: (ref) => update([...chosenIds, ref.id]),
      hint: editStoredPicks ? `Save up to ${formatCount(availableSlots)} more for this shot.` : `This model takes ${formatCount(availableSlots)} more.`,
    } : null,
    notices: [
      capacity > 0 && !locked && unresolved.length > 0 && {
        id: 'unavailable', tone: 'warning', text: 'Some saved references are unavailable. Restore them or return to auto before rendering.',
      },
      saveState === 'failed' && { id: 'unsaved', action: { label: 'Retry saving clip references', onClick: () => save(scene.clipReferenceIds ?? null) } },
    ],
  };
}
