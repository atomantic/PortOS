import { useState } from 'react';
import { formatCount, clamp } from '../../lib/formatters';
import { mixSource } from './studio/studioMix';
import { composerGuidance } from './studio/composer';
import toast from '../ui/Toast';
import { writeTrackWindows } from './studio/trackWindows';
import { MUSIC_CODE_MAX } from '../../../../server/lib/musicCodeLimits.js';

const NO_DIRECTION = { pass: '', values: {}, locked: [], target: '', scopeLoop: false };

export default function useScoreStudio({ code, language, synthStudio, disabled, guidance, replaceCode, take }) {
  const { takeLength, fixedLengthSec, lengthTypedRef, limits, setSavePhase, setRecordedSec, beginRecording,
    saveContextRef, mountedRef, uploadTake, trackId, ensureTrackId, saveBlocked, lang } = take;
  // Bumped when the code changes by something other than typing (blur, an AI
  // edit, a loaded song), so the score stage recompiles and the lanes follow.
  const [scoreRefresh, setScoreRefresh] = useState(0);
  const refreshScore = () => setScoreRefresh((count) => count + 1);
  const [scorePlayback, setScorePlayback] = useState(null);
  const [direction, setDirection] = useState(NO_DIRECTION);
  const [loop, setLoop] = useState(null);
  const [variation, setVariation] = useState(null);
  const [history, setHistory] = useState([]);
  const [songKey, setSongKey] = useState(0);
  const reset = ({ clearHistory, typing }) => {
    setVariation(null);
    if (!typing) refreshScore();
    if (!clearHistory) return;
    setDirection(NO_DIRECTION);
    setHistory([]);
    setLoop(null);
    setSongKey((key) => key + 1);
  };
  const shown = variation?.active ? variation.code : code;
  const originalError = variation ? variation.originalError : scorePlayback?.error;
  const scope = variation?.scope ?? { ...direction, range: direction.scopeLoop ? loop : null };
  const constrained = synthStudio && !!(scope.range || scope.target || scope.locked.length);
  const instructions = [guidance.trim(), synthStudio && composerGuidance(scope)].filter(Boolean).join('\n');
  const canRevise = !constrained || (scorePlayback?.source === code && !scorePlayback.error && !!scorePlayback.engineScore);
  const applyStudio = (next) => {
    if (next.length > MUSIC_CODE_MAX) toast.error(`Studio edits exceed the ${formatCount(MUSIC_CODE_MAX)} character limit.`);
    else if (next !== code) replaceSong(next);
  };
  const replaceSong = (next) => {
    if (code.trim()) setHistory((prior) => [code, ...prior].slice(0, 12));
    replaceCode(next);
  };
  const audition = (mode, next) => {
    const alternates = [...(variation?.alternates ?? []), next];
    setVariation({
      ...scope, scope, mode, originalError, alternates, index: alternates.length - 1,
      code: next, original: variation ? variation.original : scorePlayback?.source === code ? scorePlayback.engineScore : null, active: true,
    });
    refreshScore();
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
      || (!lengthTypedRef.current && songLength > 0 ? clamp(songLength, limits.MIN, limits.MAX) : takeLength);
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
  const canEditWindows = (name) => !disabled && !variation && trackWindowsCode(name, scoreTrack(name)?.windows) !== null;
  const editWindows = (name, next) => {
    const updated = trackWindowsCode(name, next);
    if (updated === null || updated === code) return;
    replaceSong(updated);
  };

  return {
    reset, scoreRefresh, refreshScore, scorePlayback, setScorePlayback, direction, setDirection, loop, setLoop,
    variation, setVariation, history, setHistory, songKey, shown, originalError, constrained, instructions,
    canRevise, applyStudio, replaceSong, audition, saveScoreTake, laneNames, canEditWindows, editWindows,
  };
}
