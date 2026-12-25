// A single transport for the original, current edited selection and saved WAVs.

import { useEffect, useMemo, useRef, useState } from 'react';
import useFileObjectUrl from '../../../hooks/useFileObjectUrl';
import { sampleUrl, sampleWav } from './sampleAudio';

function usePcmUrl(pcm) {
  const file = useMemo(() => pcm ? new File([sampleWav(pcm)], 'preview.wav', { type: 'audio/wav' }) : null, [pcm]);
  return useFileObjectUrl(file);
}

function disposeAudio(player) {
  player.onended = player.onerror = player.ontimeupdate = player.onloadedmetadata = null;
  player.pause();
  player.removeAttribute('src');
}

export default function useVoicePlayback({ take, render }, profile, sessionKey) {
  const { samples, range: { start, end } } = take;
  const source = useMemo(() => samples?.subarray(start, end), [samples, start, end]);
  const original = usePcmUrl(source);
  const [side, setSide] = useState('edit');
  const [loop, setLoop] = useState(false);
  const [playing, setPlaying] = useState(false);
  // While dragging a slider, keep playing the prior render until its replacement is ready.
  const edited = usePcmUrl(playing && render.pending ? render.previous : render.current?.samples);
  const [position, setPosition] = useState(0);
  const [error, setError] = useState('');
  const audio = useRef(null);
  const progress = useRef(0);
  const prevSessionKey = useRef(sessionKey);
  useEffect(() => {
    if (prevSessionKey.current === sessionKey) return;
    prevSessionKey.current = sessionKey;
    const activePlayer = audio.current;
    if (activePlayer) {
      audio.current = null;
      disposeAudio(activePlayer);
    }
    progress.current = 0;
    setPlaying(false);
    setSide('edit');
    setLoop(false);
    setPosition(0);
    setError('');
  }, [sessionKey]);
  const saved = profile?.sample?.outputs?.find(item => item.id === side);
  const url = saved ? sampleUrl(profile.id, `${saved.id}.wav`) : side === 'base' ? original : edited;
  const seek = fraction => {
    progress.current = fraction;
    setPosition(fraction);
    const player = audio.current;
    if (player?.duration) player.currentTime = fraction * player.duration;
  };
  const choose = (mode, play = playing) => {
    setError('');
    if (saved || (mode !== 'edit' && mode !== 'base')) seek(0);
    setSide(mode);
    setPlaying(play);
  };
  useEffect(() => {
    if (!playing || !url) return undefined;
    const player = new Audio(url);
    audio.current = player;
    const failed = () => {
      if (audio.current !== player) return;
      setPlaying(false);
      setError('Playback failed. Try playing the clip again.');
    };
    player.loop = loop;
    player.onloadedmetadata = () => { player.currentTime = progress.current * player.duration; };
    player.ontimeupdate = () => {
      if (!player.duration) return;
      progress.current = player.currentTime / player.duration;
      setPosition(progress.current);
    };
    player.onended = () => { setPlaying(false); seek(0); };
    player.onerror = failed;
    player.play().catch(failed);
    return () => {
      if (audio.current === player) {
        if (player.duration && !player.ended) progress.current = player.currentTime / player.duration;
        audio.current = null;
      }
      disposeAudio(player);
    };
  }, [playing, url]);
  useEffect(() => { if (audio.current) audio.current.loop = loop; }, [loop]);
  useEffect(() => {
    if (side !== 'edit' && side !== 'base' && !saved) choose('edit', false);
    if (render.current?.error && side === 'edit') setPlaying(false);
  }, [side, saved, render.current?.error]);
  return {
    side, saved, choose, seek, playing, loop, setLoop, position, error,
    toggle: () => { setError(''); setPlaying(!playing); },
    playSaved: id => choose(id, id !== side || !playing),
  };
}
