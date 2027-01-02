/**
 * Export review sources: name what a Film cut or Music Video final export was made from and the events it must show.
 *
 * Film: a Video Timeline render whose project came from Writers Room (`source.kind: 'film'`); each
 * shot's direction is an action and its dialogue, narration and sound notes are cues, anchored on the
 * shot's default take from its Start clip at for the source seconds the shot's speed plays. Music Video: a final render; each
 * shot's action contract events are anchored on its selected clip (offset by the performance edit
 * in-point the clip was generated against) and voice-over lines on the song clock. Any other Video
 * Timeline render gets the edit's own checks only. The anchors are intent: where the export actually
 * put them comes from the edit map recorded at render time, never from the current trims.
 */

import { ServerError } from '../../lib/errorHandler.js';
import { filmDefaultTake, filmScript } from '../../lib/film/filmScript.js';
import { cleanShotFinishing } from '../../lib/film/shotFinishing.js';
import { clipSpeedRate } from '../../lib/musicVideo/musicVideoLayers.js';
import { selectedPerformanceInstruction } from '../../lib/musicVideo/musicVideoShotTiming.js';
import { round3 } from '../../lib/primitives/roundNumber.js';
import { takePreviewLink } from '../../lib/video/exportReviewItems.js';
import { loadHistory } from '../videoGen/history.js';

const LABEL_MAX = 200;
const clip = (text) => {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  return flat.length > LABEL_MAX ? `${flat.slice(0, LABEL_MAX - 1)}…` : flat;
};
// A spoken line's length when only its start is authored: about 15 characters a second, 1 to 15 s.
const spokenSec = (text) => Math.min(15, Math.max(1, String(text).length / 15));

async function historyIndex() {
  const history = await loadHistory();
  const list = Array.isArray(history) ? history : [];
  return { byId: new Map(list.map((entry) => [entry.id, entry])), byFile: new Map(list.filter((entry) => entry?.filename).map((entry) => [entry.filename, entry])) };
}

async function filmIntents(project) {
  const { getWorkWithBody } = await import('../writersRoom/local.js');
  const { manifest, body } = await getWorkWithBody(project.source.workId);
  const active = manifest.drafts.find((draft) => draft.id === manifest.activeDraftVersionId);
  const plan = filmScript(body);
  // A teaser is reviewed against its own shots, in its own order.
  const { shotIds, chapterId } = project.source;
  const shots = shotIds ? shotIds.flatMap((id) => plan.scenes.find((shot) => shot.sceneId === id) ?? [])
    : chapterId ? plan.scenes.filter((shot) => shot.chapterId === chapterId) : plan.scenes;
  const { byFile } = await historyIndex();
  const intents = [];
  for (const shot of shots) {
    const take = filmDefaultTake(shot);
    if (!take) continue;
    const takeFile = take.src.split('/').at(-1);
    const takeHistoryId = take.video ? byFile.get(takeFile)?.id ?? null : null;
    const finishing = take.video ? cleanShotFinishing(active?.finishing?.shots?.[shot.sceneId]) : null;
    const startSec = finishing?.clipStartSec ?? 0;
    // A sped-up or slowed shot plays that many source seconds per shot second (filmChapterCut.js).
    const source = { takeFile, startSec: round3(startSec), endSec: round3(startSec + (shot.endSec - shot.startSec) * clipSpeedRate(finishing)) };
    const base = {
      shotId: shot.sceneId, takeFile, takeHistoryId, source,
      links: { shot: `/film/${encodeURIComponent(project.source.workId)}/shot/${encodeURIComponent(shot.sceneId)}`, take: takePreviewLink(takeHistoryId), edit: `/media/timeline/${encodeURIComponent(project.id)}` },
    };
    const action = clip(shot.direction || shot.action);
    if (action) intents.push({ ...base, id: `action:${shot.sceneId}`, kind: 'action', label: action });
    for (const [n, line] of [...shot.dialogue, ...shot.narration].entries()) {
      intents.push({ ...base, id: `cue:${shot.sceneId}:line-${n}`, kind: 'cue', label: clip(`${line.name}: ${line.text}`) });
    }
    if (shot.sound) intents.push({ ...base, id: `cue:${shot.sceneId}:sound`, kind: 'cue', label: clip(`Sound: ${shot.sound}`) });
  }
  return { subject: { kind: 'film', workId: project.source.workId, timelineProjectId: project.id, chapterId: project.source.chapterId ?? null, label: project.name }, intents };
}

async function musicVideoIntents(projectId, leadSec) {
  const { getProject } = await import('../musicVideo/projects/projects.js');
  const project = await getProject(projectId);
  if (!project) throw new ServerError('The Music Video project behind this export no longer exists.', { status: 404, code: 'NOT_FOUND' });
  const { byId } = await historyIndex();
  const intents = [];
  for (const scene of project.scenes || []) {
    const contract = scene.direction?.actionContract;
    const takeHistoryId = scene.videoHistoryId || null;
    const takeFile = takeHistoryId ? byId.get(takeHistoryId)?.filename ?? null : null;
    const editIn = selectedPerformanceInstruction(scene)?.edit?.inSec || 0;
    const links = { shot: `/music-video/${encodeURIComponent(project.id)}/scene/${encodeURIComponent(scene.sceneId)}`, take: takePreviewLink(takeHistoryId), edit: `/music-video/${encodeURIComponent(project.id)}` };
    for (const [key, word] of [['actions', 'action'], ['reactions', 'reaction']]) {
      for (const [n, event] of (contract?.[key] || []).entries()) {
        // A shot without a clip plays its picture on the song clock; a clip plays its own seconds.
        const anchor = takeFile
          ? { source: { takeFile, startSec: round3(event.startSec + editIn), endSec: round3(event.endSec + editIn) } }
          : { output: { startSec: round3(leadSec + scene.startSec + event.startSec), endSec: round3(leadSec + scene.startSec + event.endSec) } };
        intents.push({ id: `action:${scene.sceneId}:${word}-${n}`, kind: 'action', label: clip(`${event.subject} — ${event.description}`), shotId: scene.sceneId, takeFile, takeHistoryId, links, ...anchor });
      }
    }
  }
  for (const line of project.voiceOverLines || []) {
    intents.push({
      id: `cue:voice-over:${line.id}`, kind: 'cue', label: clip(`Voice-over: ${line.text}`), shotId: null,
      output: { startSec: round3(leadSec + line.startSec), endSec: round3(leadSec + line.startSec + spokenSec(line.text)) },
      links: { edit: `/music-video/${encodeURIComponent(project.id)}` },
    });
  }
  return { subject: { kind: 'musicVideo', projectId: project.id, label: project.name || 'Music video' }, intents };
}

/** The subject and required intents of the export behind a Media History entry. */
export async function exportReviewSource(entry) {
  if (entry.musicVideoProjectId) return musicVideoIntents(entry.musicVideoProjectId, entry.exportEditMap?.leadSec ?? entry.songStartSec ?? 0);
  if (entry.timelineProjectId) {
    const { getProject } = await import('../videoTimeline/local.js');
    const project = await getProject(entry.timelineProjectId);
    if (project?.source?.kind === 'film' && !project.source.adoptedTimeline) return filmIntents(project);
    return { subject: { kind: 'timeline', timelineProjectId: entry.timelineProjectId, label: project?.name || entry.prompt || 'Timeline' }, intents: [] };
  }
  throw new ServerError('Only a rendered Film cut, Video Timeline or Music Video final can be reviewed here.', { status: 422, code: 'EXPORT_REVIEW_UNSUPPORTED' });
}
