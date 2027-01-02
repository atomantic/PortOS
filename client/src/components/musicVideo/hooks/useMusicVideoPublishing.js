/**
 * Music Video posting (#9282): per-platform drafts filled in the PortOS Browser.
 */

import { defaultMediaReleaseSkippedTargets, includedPublishTargets } from '../../../../../server/lib/musicVideo/musicVideoPublishExports.js';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import useBrowserDrafts from '../../../hooks/useBrowserDrafts.js';
import {
  getMusicVideoPublishDrafts,
  prepareMusicVideoPublishDraft,
  previewMusicVideoPublishPost,
  discardMusicVideoPublishDraft,
  getMusicVideoPublishPlatforms,
  updateMusicVideoPublishPlatforms,
  recordMusicVideoPublishPost,
  updateMusicVideoPublishCopy,
  uploadMusicVideoVertical,
  removeMusicVideoPublishPost,
  setMusicVideoPublishCrossLinks,
  prepareMusicVideoCrossLinkEdit,
} from '../../../services/apiMusicVideo.js';

const PUBLISH_DRAFTS = {
  event: 'music-video:publish-draft',
  slotKey: 'target',
  list: getMusicVideoPublishDrafts,
  prepare: prepareMusicVideoPublishDraft,
  discard: discardMusicVideoPublishDraft,
  failMessage: 'Failed',
};

/**
 * Music Video posting (#9282). `prepare` fills the post in the PortOS Browser
 * and returns what it filled (a summary and a screenshot) for the director to
 * review. Manual posting is handled outside this hook. Errors are kept per
 * platform so a sign-in prompt stays beside the platform that needs it.
 *
 * Platforms are opt-in (#9287): `platforms` is the director's saved choice of
 * where they post (with an optional account each), `history` their posts and
 * ratings per platform across projects. `recordPost` saves a post made by hand
 * (a link, or `{ posted: true }` to mark it done without one) or rates one;
 * `removePost` undoes the done mark. `preview` reads what Fill draft would
 * post, without opening anything.
 */
export default function useMusicVideoPublishing({ project, replaceProject } = {}) {
  const projectId = project?.id || null;
  const binding = project?.filmVersion ? { headers: { 'x-portos-release-render': project.renderHistoryId } } : {};
  const withBinding = (options = {}) => ({ ...options, ...binding });
  // The draft hook accepts per-run body fields; its adapter receives the
  // expected version separately so it is not part of posting options.
  const filmRenderId = project?.filmVersion ? project.renderHistoryId : null;
  const boundDrafts = useMemo(() => filmRenderId ? { ...PUBLISH_DRAFTS, prepare: (id, target, options, reqOptions) =>
    prepareMusicVideoPublishDraft(id, target, options, { ...reqOptions, headers: { 'x-portos-release-render': filmRenderId } }) } : PUBLISH_DRAFTS, [filmRenderId]);
  // `null` = not loaded yet or the read failed (`platformsError` says which);
  // `{}` = loaded with nothing turned on. A failed read must not read as "none on".
  const [platforms, setPlatforms] = useState(null);
  const [platformsError, setPlatformsError] = useState(null);
  const [history, setHistory] = useState({});
  // Draft events and queued skip writes outlive renders; they read the latest callback.
  const replaceProjectRef = useRef(replaceProject);
  replaceProjectRef.current = replaceProject;

  // A failed refresh keeps the last good answer; only a never-loaded list surfaces the error.
  const loadPlatforms = useCallback(() => getMusicVideoPublishPlatforms({ silent: true })
    .then((res) => { setPlatforms(res?.platforms || {}); setHistory(res?.history || {}); setPlatformsError(null); })
    .catch((err) => setPlatformsError(err || new Error('Failed'))), []);
  useEffect(() => { loadPlatforms(); }, [loadPlatforms]);

  // A post the director made from a filled tab: the server has already recorded its link.
  const { drafts, busy, errors, progress, draftsError, retryDrafts, prepare, discard, selection, scope } = useBrowserDrafts(projectId, boundDrafts, {
    onPosted: (e) => { if (e.project) replaceProjectRef.current?.(e.project); loadPlatforms(); },
  });

  // What Fill draft would post with these options; null when the preview itself failed.
  const preview = (target, options = {}) => previewMusicVideoPublishPost(projectId, target, options, withBinding({ silent: true })).catch(() => null);

  const setPlatform = (target, change) => {
    // Optimistic: the toggle flips at once and settles to the server's answer.
    // `defaults` merges per answer (null forgets one), as the server does.
    setPlatforms((prev) => {
      const current = prev?.[target] || {};
      const next = { ...current, ...change };
      if (change.defaults) {
        next.defaults = { ...(current.defaults || {}) };
        for (const [k, v] of Object.entries(change.defaults)) { if (v == null || v === '') delete next.defaults[k]; else next.defaults[k] = v; }
      }
      return { ...(prev || {}), [target]: next };
    });
    return updateMusicVideoPublishPlatforms({ [target]: change })
      .then((res) => { if (res?.platforms) setPlatforms(res.platforms); return res?.platforms || null; })
      .catch(() => { loadPlatforms(); return null; });
  };

  // Save what the director typed or picked on a platform's row, so a reload or
  // another tab shows it again. `forProjectId` is the row's project: a row that
  // flushes as it unmounts on a project switch still saves to its own project.
  const savePostOptions = (id, target, answers) => saveDestinations(id, { [target]: answers });

  const uploadVertical = file => uploadMusicVideoVertical(projectId, file, ...(project?.filmVersion ? [binding] : [])).then(res => {
    if (res?.project?.id !== selection.current.projectId) return null;
    replaceProjectRef.current?.(res.project);
    return res.cutId;
  }).catch(() => null);

  const saveDestinations = (forProjectId, postOptions) => updateMusicVideoPublishCopy(forProjectId, { postOptions }, ...(project?.filmVersion ? [binding] : []))
    .then((res) => { if (res?.project?.id && res.project.id === selection.current.projectId) replaceProject?.(res.project); return true; })
    .catch(() => false);

  const recordPost = (target, body) => recordMusicVideoPublishPost(projectId, target, body, ...(project?.filmVersion ? [binding] : []))
    .then((res) => { if (res?.project) replaceProject?.(res.project); loadPlatforms(); return res?.post || null; })
    .catch(() => null);

  const removePost = (target) => removeMusicVideoPublishPost(projectId, target, ...(project?.filmVersion ? [binding] : []))
    .then((res) => { if (res?.project) replaceProject?.(res.project); loadPlatforms(); return true; })
    .catch(() => false);

  // Cross-links: whether new drafts list the release's other posts.
  const setCrossLinks = (enabled) => setMusicVideoPublishCrossLinks(projectId, enabled, ...(project?.filmVersion ? [binding] : []))
    .then((res) => { if (res?.project) replaceProject?.(res.project); return true; })
    .catch(() => false);
  // Fill a posted platform's edit (or a reply under it) with the links it lacks; errors stay with the caller.
  const prepareCrossLinks = (target) => prepareMusicVideoCrossLinkEdit(projectId, target, withBinding({ silent: true }));

  // Until a release is initialized, platform toggles can change its default
  // choices. Once saved, never re-derive or hide a director's explicit choices.
  const skippedTargets = project?.unprepared === true && project?.source?.timelineId && platforms !== null
    ? defaultMediaReleaseSkippedTargets(platforms)
    : Array.isArray(project?.publishKit?.skippedTargets) ? project.publishKit.skippedTargets : [];
  // Each request replaces the list, so compose rapid row changes from the last
  // saved answer instead of the render that both clicks happened to retain.
  scope.skipWrites ||= { tail: Promise.resolve(), pending: 0, targets: skippedTargets };
  const skipWrites = scope.skipWrites;
  if (!skipWrites.pending) skipWrites.targets = skippedTargets;

  const setTargetSkipped = (target, skip) => {
    if (!projectId) return Promise.resolve(false);
    skipWrites.pending += 1;
    const run = skipWrites.tail.then(() => {
      const current = skipWrites.targets;
      const next = skip ? [...new Set([...current, target])] : current.filter((t) => t !== target);
      return updateMusicVideoPublishCopy(projectId, { skippedTargets: next }, ...(project?.filmVersion ? [binding] : [])).then((res) => {
        skipWrites.targets = Array.isArray(res?.project?.publishKit?.skippedTargets) ? res.project.publishKit.skippedTargets : next;
        if (res?.project?.id === projectId && selection.current === scope) replaceProjectRef.current?.(res.project);
        return true;
      }).catch(() => false);
    });
    skipWrites.tail = run;
    return run.finally(() => { skipWrites.pending -= 1; });
  };

  // null until the saved choice is known, so consumers never treat "unknown" as "none on".
  const enabledTargets = includedPublishTargets(platforms, { skippedTargets });

  return { drafts, progress, draftsError, retryDrafts, busy, errors, prepare, preview, discard, platforms, platformsError, retryPlatforms: loadPlatforms, history, enabledTargets, skippedTargets, setTargetSkipped, setPlatform, saveDestinations, uploadVertical, savePostOptions, recordPost, removePost, setCrossLinks, prepareCrossLinks };
}
