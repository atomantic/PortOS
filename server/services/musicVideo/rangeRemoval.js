/** Moves a Music Video's shots, lyrics, sound layers, cues, song map and storyboard rows over a range removed from its song (pure). */
import { audioLayerSpanSec, AUDIO_LAYER_MIN_SPAN_SEC } from '../../lib/musicVideo/musicVideoAudioLayerTrim.js';
import { isPreMusicShot } from '../../lib/musicVideo/musicVideoColdOpen.js';
import { CLIP_OFFSET_FRAMES_RANGE, CLIP_TIMING_FPS, clipSpeedRate, sceneUsesAuthoredTiming } from '../../lib/musicVideo/musicVideoLayers.js';
import { sungLyricTextWithin } from '../../lib/musicVideo/musicVideoLyricAnchors.js';
import { remapScenesToSections } from '../../lib/musicVideo/musicVideoSections.js';
import { selectedPerformanceInstruction } from '../../lib/musicVideo/musicVideoShotTiming.js';
import { resolveSourceTake } from '../../lib/musicVideo/musicVideoSourceTake.js';
import { remapLyricMarkers } from '../../lib/lyricMarkers.js';
import { round3 } from '../../lib/primitives/roundNumber.js';
import { normalizeAudioLayers, splitAudioLayer } from './audioLayers.js';
import { remapStoryboardShots } from './songRemap.js';
import { ensureSceneTakes } from './takes.js';

const isTime = (value) => typeof value === 'number' && Number.isFinite(value);
// The render's shortest shot (musicVideoClipTrim.js); what a trim leaves below it joins the shot beside it.
const MIN_SHOT_SEC = 0.4;
const MIN_LINE_SEC = 0.2;
const MIN_SECTION_SEC = 0.5;
const EPS = 0.001;

/** `item` on the new song: moved, trimmed at a range edge it crosses, or null when under `minSec` of it is left. Untimed items stay. */
function moveSpan(item, cut, minSec = EPS) {
  if (!isTime(item.startSec)) return item;
  if (!isTime(item.endSec)) return cut.contains(item.startSec) ? null : { ...item, startSec: cut.map(item.startSec) };
  const startSec = cut.map(item.startSec);
  const endSec = cut.map(item.endSec);
  const cutInto = endSec - startSec < item.endSec - item.startSec - EPS;
  return cutInto && endSec - startSec < minSec ? null : { ...item, startSec, endSec };
}
const moveSpans = (items, cut, minSec) => (items || []).map((item) => moveSpan(item, cut, minSec)).filter(Boolean);

/** A line keeps the words sung outside the range; `kept` lists their old indices. Null when none are left. */
function moveCue(cue, cut) {
  if (!cue.words?.length) {
    const moved = moveSpan(cue, cut, MIN_LINE_SEC);
    return moved && { cue: moved, kept: null };
  }
  const kept = cue.words.flatMap((word, index) => (cut.contains((word.startSec + word.endSec) / 2) ? [] : [index]));
  if (!kept.length) return null;
  const words = kept.map((index) => ({ ...cue.words[index], startSec: cut.map(cue.words[index].startSec), endSec: cut.map(cue.words[index].endSec) }));
  return { kept, cue: { ...moveSpan(cue, cut, 0), words,
    ...(kept.length < cue.words.length ? { text: words.map(({ w }) => w).join(' ') } : {}),
    ...(cue.silentWords ? { silentWords: cue.silentWords.map((index) => kept.indexOf(index)).filter((index) => index >= 0) } : {}) } };
}

/** Clip offset once `sec` seconds of the shot are cut off its front; a held first frame is used up before the clip moves. */
function advanceOffset(scene, sec) {
  const inFrames = (selectedPerformanceInstruction(scene)?.edit.inSec ?? 0) * CLIP_TIMING_FPS;
  const playsFrom = inFrames + (scene.offsetFrames || 0);
  const frames = sec * CLIP_TIMING_FPS;
  const held = Math.min(frames, Math.max(0, -playsFrom));
  const next = playsFrom + held + (frames - held) * clipSpeedRate(scene) - inFrames;
  return Math.max(CLIP_OFFSET_FRAMES_RANGE.min, Math.min(CLIP_OFFSET_FRAMES_RANGE.max, Math.round(next)));
}

// A word anchor follows its words to their new places in the line, and goes when one of them was cut.
function moveAnchor(anchor, kept) {
  if (!kept.has(anchor.cueId)) return null;
  const indices = kept.get(anchor.cueId);
  const wordIndex = indices ? indices.indexOf(anchor.wordIndex) : anchor.wordIndex;
  return wordIndex >= 0 && (!indices || indices[wordIndex + (anchor.wordCount || 1) - 1] === anchor.wordIndex + (anchor.wordCount || 1) - 1)
    ? { ...anchor, wordIndex } : null;
}

function moveShot(scene, cut, { oldCues, cues, kept }) {
  if (isPreMusicShot(scene) || !isTime(scene.startSec) || !isTime(scene.endSec)) return scene;
  const moved = moveSpan(scene, cut);
  if (!moved) return null;
  const trimmed = moved.endSec - moved.startSec < scene.endSec - scene.startSec - EPS;
  const frontSec = cut.contains(scene.startSec) ? cut.endSec - scene.startSec : 0;
  const lyricText = sungLyricTextWithin(cues, moved.startSec, moved.endSec);
  const anchor = scene.lyricAnchor && moveAnchor(scene.lyricAnchor, kept);
  const { lyricAnchor: _anchor, ...shot } = moved;
  return { ...shot,
    ...(anchor ? { lyricAnchor: anchor } : {}),
    ...(lyricText !== sungLyricTextWithin(oldCues, scene.startSec, scene.endSec) ? { lyricText } : {}),
    ...(frontSec > EPS && !scene.sourceTake ? { offsetFrames: advanceOffset(scene, frontSec) } : {}),
    // A shot the render would run for its whole clip has to end at the new cut.
    ...(trimmed && !sceneUsesAuthoredTiming({ ...shot, lyricAnchor: anchor }) ? { pacingCut: true } : {}),
    // Moments inside the shot count from its start.
    ...(scene.glitches?.length ? { glitches: scene.glitches.filter(({ atSec }) => !cut.contains(scene.startSec + atSec))
      .map((glitch) => ({ ...glitch, atSec: round3(cut.map(scene.startSec + glitch.atSec) - moved.startSec) })) } : {}) };
}

/** A shot returning to another shot's clip keeps the part it played, and takes the clip over when that shot is gone. */
function moveReturn(scene, before, after, cut, now) {
  const old = before.find(({ sceneId }) => sceneId === scene.sceneId);
  const played = scene.sourceTake && resolveSourceTake(old, before);
  if (!played) return scene;
  const frontSec = cut.contains(old.startSec) ? cut.endSec - old.startSec : 0;
  const offsetSec = round3(played.offsetSec + frontSec * clipSpeedRate(old));
  const { sourceTake: _link, ...own } = scene;
  if (!after.some(({ sceneId }) => sceneId === played.source.sceneId)) {
    const shot = { ...own, videoHistoryId: played.videoHistoryId,
      offsetFrames: Math.min(CLIP_OFFSET_FRAMES_RANGE.max, Math.round((scene.offsetFrames || 0) + offsetSec * CLIP_TIMING_FPS)) };
    const take = (played.source.takes || []).find(({ kind, assetId }) => kind === 'video' && assetId === shot.videoHistoryId);
    return { ...shot, takes: ensureSceneTakes({ ...shot, takes: [...(scene.takes || []), ...(take ? [take] : [])] }, now) };
  }
  const same = Math.abs((resolveSourceTake(scene, after)?.offsetSec ?? -1) - offsetSec) < EPS;
  return same ? scene : { ...scene, sourceTake: { sceneId: played.source.sceneId, offsetSec } };
}

/** What a trim left of a shot, too short to render, joins the shot it touches; one with no neighbour stays. */
function joinRemnants(scenes, wasTrimmed) {
  const out = [];
  for (const [index, scene] of scenes.entries()) {
    const short = wasTrimmed(scene) && scene.endSec - scene.startSec < MIN_SHOT_SEC - EPS;
    const previous = out.at(-1);
    const next = scenes[index + 1];
    if (short && isTime(previous?.endSec) && Math.abs(previous.endSec - scene.startSec) < 0.01) out[out.length - 1] = { ...previous, endSec: scene.endSec };
    else if (short && isTime(next?.startSec) && Math.abs(next.startSec - scene.endSec) < 0.01) {
      scenes[index + 1] = { ...next, startSec: scene.startSec, ...(next.sourceTake ? {} : { offsetFrames: advanceOffset(next, scene.startSec - next.startSec) }) };
    } else out.push(scene);
  }
  return out;
}

/** The layers with the range cut out: a layer across it becomes two pieces, one at an edge is trimmed there. */
function moveLayers(stored, cut) {
  let layers = normalizeAudioLayers(stored);
  const counts = { moved: 0, removed: 0, split: 0 };
  for (const layer of layers) {
    const end = layer.startSec + (audioLayerSpanSec(layer) ?? 0);
    // The song's end already cuts a layer that runs past it.
    if (end <= cut.startSec + AUDIO_LAYER_MIN_SPAN_SEC || (cut.tail && layer.startSec < cut.startSec)) continue;
    if (layer.startSec >= cut.endSec - AUDIO_LAYER_MIN_SPAN_SEC) {
      layers = layers.map((item) => (item.id === layer.id ? { ...item, startSec: cut.map(layer.startSec) } : item));
      counts.moved += 1;
      continue;
    }
    let inner = layer.id;
    const head = cut.startSec - layer.startSec >= AUDIO_LAYER_MIN_SPAN_SEC;
    if (head) {
      const split = splitAudioLayer(layers, inner, cut.startSec);
      layers = split.layers;
      inner = split.added.id;
    }
    const rest = !cut.tail && end - cut.endSec >= AUDIO_LAYER_MIN_SPAN_SEC ? splitAudioLayer(layers, inner, cut.endSec) : null;
    if (rest) layers = rest.layers.map((item) => (item.id === rest.added.id ? { ...item, startSec: cut.startSec } : item));
    layers = layers.filter((item) => item.id !== inner);
    if (head && rest) counts.split += 1;
    else if (rest) counts.moved += 1;
    else if (!head) counts.removed += 1;
  }
  return { layers, counts };
}

// Sections meet: one too short to keep gives its time to the section before it (the first one, to the next).
function moveSections(sections, cut) {
  const moved = moveSpans(sections, cut, MIN_SECTION_SEC);
  const [first, last] = [sections[0], sections.at(-1)];
  return moved.map((section, index) => ({ ...section,
    startSec: index === 0 ? Math.min(section.startSec, cut.map(first.startSec)) : section.startSec,
    endSec: moved[index + 1]?.startSec ?? Math.max(section.endSec, cut.map(last.endSec)) }));
}

/** The song map of the shorter song: the tempo and section names stay, and every time and curve loses the range. */
function moveAnalysis(analysis, cut, masterFilename) {
  const times = (list) => list.filter((t) => !cut.contains(t)).map(cut.map);
  const splice = (perSec) => (values) => values.filter((_, index) => index < Math.round(cut.startSec * perSec) || index >= Math.round(cut.endSec * perSec));
  const spread = (values) => splice(values.length / analysis.durationSec)(values);
  const { features } = analysis;
  return { ...analysis, masterFilename, durationSec: cut.durationSec,
    beats: times(analysis.beats), downbeats: times(analysis.downbeats), sections: moveSections(analysis.sections, cut),
    ...(analysis.chords ? { chords: moveSpans(analysis.chords, cut) } : {}),
    ...(analysis.tempoWindow ? { tempoWindow: moveSpan(analysis.tempoWindow, cut) } : {}),
    ...(analysis.waveform ? { waveform: spread(analysis.waveform) } : {}),
    ...(analysis.waveformPeaks ? { waveformPeaks: analysis.waveformPeaks.map(({ min, max }) => ({ min: spread(min), max: spread(max) })) } : {}),
    ...(features ? { features: { ...features,
      envelopes: Object.fromEntries(Object.entries(features.envelopes).map(([key, value]) => [key, key === 'fps' ? value : splice(features.envelopes.fps)(value)])),
      onsets: Object.fromEntries(Object.entries(features.onsets).map(([band, list]) => [band, times(list)])) } } : {}) };
}

// The card keeps its opening window unless the range moves it; its second showing follows the end of the song.
function moveTitleCard(card, cut) {
  // A shorter ending brings it forward whole.
  const outro = isTime(card.outroStartSec) && isTime(card.outroEndSec) && (cut.tail
    ? { startSec: Math.max(0, round3(card.outroStartSec - cut.lengthSec)), endSec: Math.max(0, round3(card.outroEndSec - cut.lengthSec)) }
    : moveSpan({ startSec: card.outroStartSec, endSec: card.outroEndSec }, cut));
  return { ...card, ...moveSpan({ startSec: card.startSec, endSec: card.endSec }, cut),
    ...(outro ? { outroStartSec: outro.startSec, outroEndSec: outro.endSec } : {}) };
}

function movePreviz(previz, cut, sceneIds) {
  return { ...previz,
    cuts: moveSpans(previz.cuts.filter(({ sceneId }) => !sceneId || sceneIds.has(sceneId)), cut),
    tracks: previz.tracks.map((track) => {
      const keys = track.keys.filter(({ timeSec }) => !cut.contains(timeSec));
      return { ...track, keys: (keys.length ? keys : track.keys.slice(0, 1)).map((key) => ({ ...key, timeSec: cut.map(key.timeSec) })) };
    }) };
}

// A shot whose selected clip was made to the song's sound: a lip-sync performance or a clip that heard the song.
const followsSong = (scene) => Boolean(selectedPerformanceInstruction(scene)
  || scene.takes?.some((take) => take.kind === 'video' && take.assetId === scene.videoHistoryId && take.shotInstruction?.audioConditioning));

/**
 * `project`'s timeline with `cut` (songRangeCut) taken out of its song: `{ fields, changes }`, the record
 * fields to write and what happened to its shots, lines and layers. Picks, prompts and takes stay. A shot with the
 * range inside it gets shorter and its clip plays on; `newTakes` lists those whose clip sang through the range.
 */
export function removeRangeFromProject(project, cut, { masterFilename, now = new Date().toISOString() }) {
  const oldCues = project.lyricCues || [];
  const lines = oldCues.map((cue) => ({ old: cue, ...moveCue(cue, cut) }));
  const cues = lines.flatMap(({ cue }) => (cue ? [cue] : []));
  const kept = new Map(lines.flatMap((line) => (line.cue ? [[line.old.id, line.kept]] : [])));

  const before = project.scenes || [];
  const oldShot = new Map(before.map((scene) => [scene.sceneId, scene]));
  const spanOf = (scene) => scene.endSec - scene.startSec;
  const isTrimmed = (scene) => isTime(scene.startSec) && Math.abs(spanOf(scene) - spanOf(oldShot.get(scene.sceneId))) > EPS;
  const placed = joinRemnants(before.map((scene) => moveShot(scene, cut, { oldCues, cues, kept })).filter(Boolean), isTrimmed);
  const audioAnalysis = moveAnalysis(project.audioAnalysis, cut, masterFilename);
  const returned = placed.map((scene, order) => ({ ...moveReturn(scene, before, placed, cut, now), order }));
  const scenes = audioAnalysis.sections.length ? remapScenesToSections(returned, audioAnalysis.sections) : returned;
  const sceneIds = new Set(scenes.map(({ sceneId }) => sceneId));

  const { composition, productionReview: review } = project;
  const rows = review?.draft?.storyboardSource === 'document' ? null : review?.draft?.storyboard;
  const { layers, counts } = moveLayers(project.audioLayers, cut);
  const shotChange = (scene) => (!sceneIds.has(scene.sceneId) ? 'removed'
    : isTrimmed(scenes.find(({ sceneId }) => sceneId === scene.sceneId)) ? 'trimmed'
      : isTime(scene.startSec) && scene.startSec >= cut.endSec - EPS ? 'moved' : null);
  return {
    fields: {
      scenes, audioAnalysis, lyricCues: cues, phrases: moveSpans(project.phrases, cut),
      ...(project.lyricMarkers ? { lyricMarkers: remapLyricMarkers(project.lyricMarkers, oldCues, cues) } : {}),
      ...(project.audioLayers ? { audioLayers: layers } : {}),
      ...(composition ? { composition: { ...composition,
        ...(composition.textCues ? { textCues: composition.textCues.map((cue) => moveSpan(cue, cut, MIN_LINE_SEC)).filter(Boolean).map((cue) => (cue.words
          ? { ...cue, words: cue.words.filter(({ atSec }) => !cut.contains(atSec)).map((word) => ({ ...word, atSec: cut.map(word.atSec) })) } : cue)) } : {}),
        ...(isTime(composition.posterSec) ? { posterSec: Math.min(cut.map(composition.posterSec), Math.max(0, round3(cut.durationSec - 0.05))) } : {}) } } : {}),
      ...(project.voiceOverLines ? { voiceOverLines: moveSpans(project.voiceOverLines, cut) } : {}),
      ...(project.titleCard ? { titleCard: moveTitleCard(project.titleCard, cut) } : {}),
      ...(project.previz ? { previz: movePreviz(project.previz, cut, sceneIds) } : {}),
      ...(Array.isArray(rows) ? { productionReview: { ...review, draft: { ...review.draft,
        storyboard: remapStoryboardShots(rows.filter((row) => (row.sceneId ? sceneIds.has(row.sceneId) || !oldShot.has(row.sceneId) : moveSpan(row, cut))),
          { scenes, cues, map: (t) => (isTime(t) ? cut.map(t) : null) }) } } } : {}),
    },
    changes: {
      shots: before.flatMap((scene, index) => (shotChange(scene) ? [{ sceneId: scene.sceneId, label: scene.label || `Shot ${index + 1}`, change: shotChange(scene) }] : [])),
      lines: { removed: lines.filter(({ cue }) => !cue).length, trimmed: lines.filter(({ old, cue }) => cue && cue.text !== old.text).length },
      layers: counts,
      newTakes: cut.tail ? [] : before.filter((scene) => scene.startSec < cut.startSec - EPS && scene.endSec > cut.endSec + EPS && followsSong(scene)).map(({ sceneId }) => sceneId),
    },
  };
}
