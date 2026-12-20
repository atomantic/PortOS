/**
 * Music Video — the song's audio mix for a final render: master, optional sound bed and a shot's own clip sound, as ffmpeg inputs and filters.
 *
 * Music Video — the song's audio mix for a final render: the master, an
 * optional sound-design bed under it (soundBed.js) and any song shot's own
 * clip sound over it (lib/musicVideo/musicVideoClipSound.js), with the song
 * dipped to the shot's `musicLevel` while that sound plays.
 *
 * Pure: returns ffmpeg inputs and filter strings for the shared bed chain
 * (videoTimeline/audioBedMix.js), so footage and document renders mix the
 * same way. Callers own their input numbering.
 */

import { AUDIO_NORM, buildAudioBedMix, fmtSec } from '../videoTimeline/audioBedMix.js';

// A short ramp on each end of a clip's sound so the cut into it never clicks.
const EDGE_FADE_SEC = 0.03;

// A shot's own fade (clipSound.fadeInSec / fadeOutSec), never shorter than the click-free edge,
// and the two together never longer than the sound itself.
const voiceFade = (wanted, durationSec) => Math.min(Math.max(EDGE_FADE_SEC, wanted || 0), durationSec / 2);

export function clipSoundVoice({ sceneId, assetPath, offsetSec, startSec, durationSec, rate, clipSound }) {
  const edge = Math.min(EDGE_FADE_SEC, durationSec / 4);
  const fadeInSec = clipSound.fadeInSec > 0 ? voiceFade(clipSound.fadeInSec, durationSec) : edge;
  const fadeOutSec = clipSound.fadeOutSec > 0 ? voiceFade(clipSound.fadeOutSec, durationSec) : edge;
  return { sceneId, assetPath, offsetSec, startSec, durationSec, ...(rate != null ? { rate } : {}),
    volume: clipSound.volume, musicLevel: clipSound.musicLevel, fadeInSec, fadeOutSec,
    // The song's dip ramps with a real fade; with only the edge it steps, as before fades existed.
    ...(clipSound.fadeInSec > 0 || clipSound.fadeOutSec > 0 ? { duckRamps: true } : {}) };
}

/**
 * The song's dip under one clip sound as a `volume` filter: a step to
 * `musicLevel` for the sound's span, or, when the shot fades its sound, a ramp
 * down over the fade in and back up over the fade out.
 */
export function clipSoundDuck(voice) {
  const start = voice.startSec;
  const end = voice.startSec + voice.durationSec;
  if (!voice.duckRamps) return `volume=enable='between(t,${fmtSec(start)},${fmtSec(end)})':volume=${fmtSec(voice.musicLevel)}`;
  const depth = fmtSec(1 - voice.musicLevel);
  const rise = `(t-${fmtSec(start)})/${fmtSec(voice.fadeInSec)}`;
  const fall = `(${fmtSec(end)}-t)/${fmtSec(voice.fadeOutSec)}`;
  return `volume=enable='between(t,${fmtSec(start)},${fmtSec(end)})':eval=frame:volume='1-${depth}*clip(min(${rise},${fall}),0,1)'`;
}

/**
 * The clip sounds a cut plays, from its laid-out sections (`{ c, startSec,
 * endSec }`, buildMusicVideoFfmpegArgs's plan) on the output timeline. A clip
 * carries `clipSound` only when its shot asks for it and its file has sound.
 * A reversed or re-timed clip, or footage another shot re-cuts (intercut),
 * plays silent: its sound would not line up with the picture.
 */
export function clipSoundVoices(plan) {
  return (plan || []).flatMap(({ c, startSec, endSec }) => {
    if (!c?.clipSound || !c.videoPath || c.intercutOf || c.reverse || (c.rate && c.rate !== 1)) return [];
    const start = startSec + (c.leadSec || 0);
    const durationSec = endSec - start;
    if (!(durationSec > 0)) return [];
    return [clipSoundVoice({
      sceneId: c.sceneId, assetPath: c.videoPath, offsetSec: c.inSec || 0, startSec: start, durationSec, clipSound: c.clipSound,
    })];
  });
}

/**
 * The timeline's audio layers (`soundBed.layers`, audioLayers.js) on song time,
 * each cut at the song's end; a layer starting at or after it drops out.
 */
export function songAudioLayerBeds(layers, durationSec) {
  return (layers || []).flatMap((layer) => {
    const length = durationSec != null ? Math.min(layer.durationSec, durationSec - layer.startSec) : layer.durationSec;
    return length > 0 ? [{ ...layer, durationSec: length }] : [];
  });
}

/**
 * The master (`mainLabel`) mixed with the bed, the timeline's audio layers and
 * the clip sounds into `outLabel`, or null when there is nothing to mix (the
 * master plays as is). `durationSec` bounds the bed and the layers to the song.
 */
export function buildSongAudioMix({ mainLabel, soundBed = null, voices = [], firstInputIdx, durationSec, outLabel }) {
  const layers = songAudioLayerBeds(soundBed?.layers, durationSec);
  if (!soundBed?.path && !layers.length && !voices.length) return null;
  const ducks = voices.filter((v) => v.musicLevel < 1).map(clipSoundDuck);
  const filters = [`${mainLabel}${[AUDIO_NORM, ...ducks].join(',')}[master]`];
  const beds = [
    ...(soundBed?.path ? [{ assetPath: soundBed.path, offsetSec: 0, durationSec, volume: soundBed.volume }] : []),
    ...layers,
    ...voices,
  ];
  const bed = buildAudioBedMix({ beds, firstInputIdx, mainLabel: '[master]', outLabel, limitPeak: true });
  return { inputs: bed.inputs, filters: [...filters, ...bed.filters] };
}

/**
 * `soundBed` as the mixer a film join applies to its master (film/assemble.js stays free of Music Video
 * code): `({ mainLabel, firstInputIdx, durationSec, outLabel })` -> `{ inputs, filters }`, or null when
 * there is nothing to mix. Undefined (not a function) when the project has no bed and no layers.
 */
export const songBedMixer = (soundBed) => (soundBed ? (labels) => buildSongAudioMix({ ...labels, soundBed }) : undefined);

/**
 * The song as audio input 1 of a mux (video is input 0), cut to
 * `[startSec, startSec + durationSec)`. With a bed or audio layers the mix is
 * built on song time first, so a window starting inside a layer hears the
 * same point as the final; with neither the master is trimmed as is. Returns
 * ffmpeg pieces for the caller to place: `inputArgs` after the video input,
 * `mapArgs` for the audio, and `filterArgs` (a simple `-af`) for the bare path.
 * `fade` is a trailing `,afade...` chain from `edgeFadeFilter`.
 */
export function songWindowMux({ audioPath, startSec = 0, durationSec, songDurationSec, soundBed = null, voices = [], fade = '' }) {
  const mix = buildSongAudioMix({ mainLabel: '[1:a]', soundBed, voices, firstInputIdx: 2, durationSec: songDurationSec, outLabel: '[mixa]' });
  if (!mix) {
    return {
      inputArgs: [...(startSec > 0 ? ['-ss', String(startSec)] : []), '-i', audioPath],
      mapArgs: ['-map', '1:a:0'],
      filterArgs: ['-af', `atrim=duration=${durationSec},apad=whole_dur=${durationSec},asetpts=PTS-STARTPTS${fade}`],
    };
  }
  const filters = [...mix.filters,
    `[mixa]atrim=start=${startSec}:end=${startSec + durationSec},asetpts=PTS-STARTPTS,apad=whole_dur=${durationSec}${fade}[outa]`];
  return { inputArgs: ['-i', audioPath, ...mix.inputs, '-filter_complex', filters.join(';')], mapArgs: ['-map', '[outa]'], filterArgs: [] };
}
