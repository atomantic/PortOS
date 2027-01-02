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
  return `${render.kind === 'master' ? 'Original master' : render.kind === 'designed-portrait' ? 'Designed portrait' : 'Attached native edit'} · ${render.width ?? '?'} × ${render.height ?? '?'} · no crop`;
}

export function nativeTargetUsesVideo(target, options = {}) {
  if (!NATIVE_VIDEO_TARGETS.includes(target)) return false;
  if (target === 'linkedin' || target === 'facebook') return options.socialFormat === 'native';
  if (target === 'reddit') return !options.kind || options.kind === 'video';
  if (target === 'substack') return options.substackFormat !== 'article';
  if (target === 'substackNotes') return options.substackNotesFormat !== 'link';
  return true;
}

export function nativeRenderCurrent(project, render) {
  if (!project.filmVersion) return true;
  const attached = releaseNativeRenders(project).some(item => item.renderHistoryId === render.renderHistoryId
    && item.source?.timelineId === render.source?.timelineId && item.source?.filename === render.source?.filename
    && item.source?.timelineCutHash === render.source?.timelineCutHash && item.width === render.width && item.height === render.height);
  return attached && !!project.filmVersion.canPublish && (project.filmVersion.currentRenders || []).some(item =>
    item.renderHistoryId === render.renderHistoryId && item.filename === render.source?.filename && item.timelineId === render.source?.timelineId
    && item.width === render.width && item.height === render.height
    && (!render.source?.timelineCutHash || item.timelineCutHash === render.source.timelineCutHash)
    && (!render.source?.renderedAt || !item.renderedAt || item.renderedAt === render.source.renderedAt));
}

export function nativeTargetAcceptsRender(target, render) {
  const orientation = nativeOrientation(render);
  if (!orientation || !(render.durationSec > 0)) return false;
  if (target === 'youtube') return orientation !== 'vertical';
  if (target === 'shorts') return orientation !== 'horizontal' && render.durationSec <= 180;
  if (NATIVE_VERTICAL_TARGETS.includes(target)) return orientation === 'vertical';
  return true;
}

export function nativeRenderForTarget(project, target, options = {}) {
  if (!nativeTargetUsesVideo(target, options)) return null;
  const renders = releaseNativeRenders(project);
  const chosen = options.releaseRenderId ? renders.find(render => render.renderHistoryId === options.releaseRenderId) : project.filmVersion ? renders[0] : null;
  if (!chosen || !nativeRenderCurrent(project, chosen) || !nativeTargetAcceptsRender(target, chosen)) return null;
  return chosen;
}
