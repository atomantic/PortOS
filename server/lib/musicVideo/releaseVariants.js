// Shared native-video choices for one Film/Timeline release. A native binding is
// an exact existing render, never a crop/pad instruction or a derived kit file.
export const NATIVE_VERTICAL_TARGETS = ['shorts', 'tiktok', 'instagram', 'substackNotes'];
export const NATIVE_VIDEO_TARGETS = ['youtube', ...NATIVE_VERTICAL_TARGETS, 'x', 'facebook', 'linkedin', 'reddit', 'substack'];

export function nativeOrientation(media) {
  if (!Number.isSafeInteger(media?.width) || !Number.isSafeInteger(media?.height) || media.width <= 0 || media.height <= 0) return null;
  if (media.width === media.height) return 'square';
  return media.width > media.height ? 'horizontal' : 'vertical';
}

export function releaseNativeRenders(project) {
  if (!project?.source?.timelineId) return [];
  const master = { renderHistoryId: project.renderHistoryId, source: project.source, ...project.renderMedia, kind: 'master' };
  return [master, ...(project.nativeRenders || [])];
}

export function nativeRenderLabel(render) {
  const orientation = nativeOrientation(render);
  return `${orientation ? orientation[0].toUpperCase() + orientation.slice(1) : 'Unknown frame'} · ${render.width ?? '?'} × ${render.height ?? '?'} · ${render.kind === 'master' ? 'Original master' : 'Attached native edit'}`;
}

export function nativeTargetUsesVideo(target, options = {}) {
  if (!NATIVE_VIDEO_TARGETS.includes(target)) return false;
  if (target === 'linkedin' || target === 'facebook') return options.socialFormat === 'native';
  if (target === 'reddit') return !options.kind || options.kind === 'video';
  if (target === 'substack') return options.substackFormat !== 'article';
  if (target === 'substackNotes') return options.substackNotesFormat !== 'link';
  return true;
}
