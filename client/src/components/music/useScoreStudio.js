import { useState } from 'react';
import { formatCount } from '../../lib/formatters';
import { mixSource } from './studio/studioMix';
import toast from '../ui/Toast';
import { writeTrackWindows } from './studio/trackWindows';
import { MUSIC_CODE_MAX } from '../../../../server/lib/musicCodeLimits.js';

export default function useScoreStudio({ code, language, disabled, replaceCode, take }) {
  const { takeLength, fixedLengthSec, lengthTypedRef, setSavePhase, setRecordedSec, beginRecording,
    saveContextRef, mountedRef, uploadTake, trackId, ensureTrackId, saveBlocked, lang } = take;
  // Bumped when the code changes by something other than typing (blur, an AI
  // edit, a loaded song), so the score stage recompiles and the lanes follow.
  const [scoreRefresh, setScoreRefresh] = useState(0);
  const refreshScore = () => setScoreRefresh((count) => count + 1);
  const [scorePlayback, setScorePlayback] = useState(null);
  const [songKey, setSongKey] = useState(0);
  const reset = ({ newSong, typing }) => {
    if (!typing) refreshScore();
    if (newSong) setSongKey((key) => key + 1);
  };

  // A score language saves from the page's player, not the compile iframe. The source stored
  // on the take is the last accepted module, so a broken edit is never saved.
  const saveScoreTake = async () => {
    if (saveBlocked) return;
    const playback = scorePlayback;
    if (!playback?.score || playback.error || !playback.source?.trim()) {
      if (!playback?.score || !playback?.source?.trim()) toast.error('Play the song before saving a take.');
      else if (playback.error) toast.error('Fix the compile error before saving. The broken edit is not recorded.');
      return;
    }
    const source = mixSource(playback.source, playback.controls.mix(), playback.score.tracks);
    if (source.length > MUSIC_CODE_MAX) {
      toast.error(`Shorten the source to fit the mix in the ${formatCount(MUSIC_CODE_MAX)} character limit.`);
      return;
    }
    // An untouched length field shows the song's length rounded up; the take itself is the
    // exact length, because rendering past the end would wrap into the opening bars.
    const songLength = Number(playback.score.seconds);
    const seconds = fixedLengthSec
      || (!lengthTypedRef.current && songLength > 0 ? songLength : takeLength);
    beginRecording(seconds);
    // Capture the player in the same turn as mixSource. Resolving a new
    // track first would let fader changes reach only the WAV.
    const wav = await playback.controls.record(seconds, (sec) => {
      if (mountedRef.current) setRecordedSec(sec);
    }).catch((err) => {
      toast.error(err?.message || `Could not record the ${lang.label} take`);
      return null;
    });
    if (!mountedRef.current) return;
    if (!(wav instanceof ArrayBuffer)) {
      setSavePhase(null);
      return;
    }
    const targetTrackId = trackId || await ensureTrackId();
    if (!mountedRef.current) return;
    if (!targetTrackId || targetTrackId !== saveContextRef.current.trackId) {
      setSavePhase(null);
      return;
    }
    const score = playback.score;
    await uploadTake(targetTrackId, wav, seconds, {
      codeLanguage: language,
      codeSource: source,
      runtimeVersion: lang.version,
      ...(Number.isInteger(score.seed) ? { seed: score.seed } : {}),
      ...(Number.isFinite(score.bpm) ? { tempoBpm: Math.round(score.bpm) } : {}),
    });
  };
  const laneNames = language === 'synth' && scorePlayback?.score?.tracks
    ? scorePlayback.score.tracks.map((track) => track?.name ?? '')
    : null;
  // Lane drags rewrite one track's `.during("…")`; a track whose code has no certain place for it is not draggable.
  const scoreTrack = (name) => scorePlayback?.score?.tracks?.find((track) => track?.name === name);
  const trackWindowsCode = (name, next) => {
    const track = scoreTrack(name);
    return track?.windows ? writeTrackWindows(code, name, track.windows, next, scorePlayback.score.bars) : null;
  };
  const canEditWindows = (name) => !disabled && trackWindowsCode(name, scoreTrack(name)?.windows) !== null;
  const editWindows = (name, next) => {
    const updated = trackWindowsCode(name, next);
    if (updated === null || updated === code) return;
    replaceCode(updated);
  };

  return {
    reset, scoreRefresh, refreshScore, scorePlayback, setScorePlayback, songKey, saveScoreTake, laneNames,
    canEditWindows, editWindows,
  };
}
