import {
  MUSIC_VIDEO_MAX_REFERENCE_CHOICES, musicVideoConditioningReferences, musicVideoFrameReferenceFiles,
  musicVideoLimitReferenceFiles, musicVideoReferenceCapacity, musicVideoStyleImages,
} from '../../../../../server/lib/musicVideo/musicVideoConditioning.js';
import { musicVideoGreyboxReferences } from '../../../../../server/lib/musicVideo/musicVideoGreybox.js';

/** What a Codex frame render leaves out, or null. A conditional preview: the server still resolves the actual renderer at submission. */
export function frameReferenceLimitNotice({ project, scene, castMedia, greybox, sourceImageId = null }) {
  const auto = !Array.isArray(scene.frameReferenceIds);
  const greyboxFiles = musicVideoGreyboxReferences(greybox).map((ref) => ref.imageId);
  const choices = musicVideoConditioningReferences(project, scene, castMedia, greybox, { limit: MUSIC_VIDEO_MAX_REFERENCE_CHOICES + greyboxFiles.length });
  const requested = musicVideoFrameReferenceFiles(sourceImageId,
    musicVideoConditioningReferences(project, scene, castMedia, greybox), MUSIC_VIDEO_MAX_REFERENCE_CHOICES, { reservePanel: auto });
  const greyboxIndex = Math.max(-1, ...greyboxFiles.map((file) => requested.indexOf(file)));
  const capacity = musicVideoReferenceCapacity('codex');
  const retained = musicVideoLimitReferenceFiles(requested, capacity, {
    panelImageId: auto ? scene.panelArt : null,
    protectedCount: Math.max(sourceImageId && requested.length ? 1 : 0, greyboxIndex + 1),
  });
  // Compare occurrences, not just filenames: different selected chips can
  // legitimately point at the same image. Every chip matching the source is
  // covered by the single leading frame, which the renderer does not repeat.
  const remaining = [...retained];
  const omitted = choices.filter((ref) => {
    if (sourceImageId && ref.imageId === sourceImageId && retained.includes(sourceImageId)) return false;
    const index = remaining.indexOf(ref.imageId);
    if (index < 0) return true;
    remaining.splice(index, 1);
    return false;
  });
  const styleInputs = musicVideoStyleImages(project, retained, capacity);
  const known = new Set([...retained, ...styleInputs, ...omitted.map((ref) => ref.imageId)]);
  const omittedStyles = (project.styleReferences || []).filter((ref) => {
    if (!ref?.imageId || known.has(ref.imageId)) return false;
    known.add(ref.imageId);
    return true;
  });
  const labels = [...omitted.map((ref) => ref.label || ref.role || ref.imageId),
    ...omittedStyles.map((ref) => `mood-board image ${ref.imageId}`)];
  if (!labels.length) return null;
  return {
    id: 'codex-limit', role: 'status', tone: 'warning',
    text: `If this frame uses Codex, its ${capacity}-image limit leaves out: ${labels.join(', ')}.`,
  };
}
