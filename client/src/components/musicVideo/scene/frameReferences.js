import { isCatalogMediaReferenceId, musicVideoReferenceCapacity, musicVideoCastGuideReferences, musicVideoCatalogPickPlans, musicVideoConditioningReferences, musicVideoLinkedCastReferences, musicVideoMissingFrameLinkedPicks, musicVideoOfferedReferences, musicVideoPanelArtReferences, musicVideoReferenceChoices, musicVideoResearchReferences, resolvedFramePickIds, musicVideoSceneCastIds, MUSIC_VIDEO_MAX_REFERENCE_CHOICES } from '../../../../../server/lib/musicVideo/musicVideoConditioning.js';
import { musicVideoGreyboxReferences } from '../../../../../server/lib/musicVideo/musicVideoGreybox.js';
import { MUSIC_VIDEO_OTHER_REFERENCES_NOTE } from '../../../../../server/lib/musicVideo/musicVideoShotPrompt.js';
import { musicVideoCameoReferences } from '../../../../../server/lib/musicVideo/musicVideoCameos.js';
import { isIncludedShotReference } from '../../../../../server/lib/musicVideo/musicVideoCastSelection.js';
import { castGuidesNotice } from '../cast/castGuidesNotice.js';

const nameOf = (ref) => ref.label || ref.role || 'Reference';
const BACK_TO_AUTO_HINT = 'Drops your hand-picked list and goes back to the automatic one (the main character, the section\'s set and anyone the prompt names). Nothing renders and no images are deleted; you can pick again any time.';
const PICKER_HINT = 'Each render sends the shot\'s references in order, up to its renderer\'s limit (Codex 5).';
const localCapacity = (localModel) => musicVideoReferenceCapacity('local', { localModel });
const RENDERER_CAPACITIES = `Codex ${musicVideoReferenceCapacity('codex')}, Qwen Image 2.1 ${localCapacity({ pipelineClass: 'QwenImage21Pipeline' })}, FLUX.3 ${localCapacity({ runner: 'flux3' })}, FLUX.2 ${localCapacity({ runner: 'flux2' })}, MiniMax H3-Image ${localCapacity({ runner: 'minimax-h3-image' })}`;

/**
 * The character and set references sent with this shot's frame renders (start,
 * end and both refines), as `ShotReferences` takes them, or null when there is
 * nothing to show. Until the director changes them it is
 * the automatic set (the main character, the section's set and anyone the
 * prompt names); a change is kept on the shot (`frameReferenceIds`), and Auto
 * puts the automatic set back. Add offers the approved assets (sheets per age
 * or look, portraits, guides) of every character linked from the catalog. An
 * older shot that saved a Casting cast member (`characterVariant`, #12763) still
 * leads with that member's guides, from `castMedia`; no picker sets it any more.
 */
export function frameReferences({ project, scene, castMedia = null, onReloadCastMedia = null, greybox = null, onEditLocal, onSave, showEmpty = false }) {
  const choices = [...musicVideoGreyboxReferences(greybox), ...musicVideoResearchReferences(scene), ...musicVideoCameoReferences(project, scene), ...musicVideoCastGuideReferences(project, scene, castMedia), ...musicVideoPanelArtReferences(scene), ...musicVideoReferenceChoices(project), ...musicVideoLinkedCastReferences(project, castMedia)];
  const failedCastIds = castMedia ? musicVideoSceneCastIds(project, scene).filter((id) => castMedia[id] === null) : [];
  if (!showEmpty && !choices.length && !failedCastIds.length) return null;
  // The selected greybox is added separately and is not one of the saved picks.
  const chosen = musicVideoConditioningReferences(project, scene, castMedia, greybox, { limit: MUSIC_VIDEO_MAX_REFERENCE_CHOICES + musicVideoGreyboxReferences(greybox).length });
  const chosenIds = chosen.map((ref) => ref.id);
  const ids = chosen.filter((ref) => !ref.greybox).map((ref) => ref.id);
  const others = musicVideoOfferedReferences(choices).filter((ref) => !chosenIds.includes(ref.id) && isIncludedShotReference(project, scene, ref));
  const auto = !Array.isArray(scene.frameReferenceIds);
  // Unresolved saved guides still occupy slots and must survive an edit.
  // Compared as resolved: a saved id that moved to a listed reference is that chip, not an unresolved guide.
  const unresolvedGuides = resolvedFramePickIds(project, scene, castMedia).filter((refId) => !ids.includes(refId)
    && (isCatalogMediaReferenceId(refId) || choices.some(ref => ref.id === refId && !isIncludedShotReference(project, scene, ref))));
  const full = ids.length + unresolvedGuides.length >= MUSIC_VIDEO_MAX_REFERENCE_CHOICES;
  const notOffered = auto ? [] : musicVideoCatalogPickPlans(project, [scene])[0]?.unmappedFrame || [];
  // Until the cast member's guides load, an edit would save the row without them.
  const locked = Boolean(castMedia && musicVideoSceneCastIds(project, scene).some((id) => castMedia[id] === undefined));
  const set = (picked) => {
    const next = picked && [...picked, ...unresolvedGuides].slice(0, MUSIC_VIDEO_MAX_REFERENCE_CHOICES);
    onEditLocal(scene.sceneId, { frameReferenceIds: next });
    onSave(scene.sceneId, { frameReferenceIds: next });
  };
  return {
    label: 'References selected for the frames', title: 'References', disabled: locked, auto, autoText: 'Auto: from the prompt',
    help: {
      label: 'How references are sent',
      text: `In this order, each render attaches as many references as its image renderer takes (${RENDERER_CAPACITIES}). A refine or end frame counts its frame first; automatic storyboard art keeps a spare slot. Codex attachments do not confirm that its image tool received them.`,
    },
    reset: { label: 'Back to auto', onReset: () => set(null), help: { label: 'What Back to auto does', text: BACK_TO_AUTO_HINT } },
    items: chosen.map((ref) => ({
      id: ref.id, filename: ref.imageId, name: nameOf(ref), detail: ref.note, removeLabel: `Don't send ${nameOf(ref)}`,
      onRemove: ref.greybox ? null : () => set(ids.filter((id) => id !== ref.id)),
    })),
    add: others.length > 0 ? {
      label: 'Add', pickerLabel: 'References to add', hint: PICKER_HINT, offers: others, disabled: full,
      title: full ? `Up to ${MUSIC_VIDEO_MAX_REFERENCE_CHOICES} references` : 'Send another reference', onAdd: (ref) => set([...ids, ref.id]),
    } : null,
    notices: [
      failedCastIds.length > 0 && onReloadCastMedia && castGuidesNotice(onReloadCastMedia, 'frames'),
      !locked && musicVideoMissingFrameLinkedPicks(project, scene, castMedia).length > 0 && {
        id: 'missing', tone: 'warning', text: 'A picked cast reference is unavailable, so frames will not render. Reload to try again, or use Back to auto.',
      },
      notOffered.length > 0 && {
        id: 'not-offered', tone: 'warning',
        text: `Left out of new renders because the catalog check-in does not offer ${notOffered.map(nameOf).join(', ')}. Offer ${notOffered.length === 1 ? 'it' : 'them'} on the catalog record, add a replacement here, or use Back to auto.`,
      },
      chosen.length === 0 && { id: 'none', text: 'No shot references selected. Mood-board images may fill available slots.' },
    ],
    footnote: chosen.length > 0 ? { summary: 'Note sent with refines and end frames', text: MUSIC_VIDEO_OTHER_REFERENCES_NOTE } : null,
  };
}
