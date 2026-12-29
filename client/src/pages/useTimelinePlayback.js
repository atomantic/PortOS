import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { clamp } from '../lib/formatters';
import { findSegmentAt, audioTrackStateAt, segmentVolumeAt, playedDuration, clipSourceTimeAt } from '../lib/videoTimelineModel';
import { clipSpeedRate } from '../lib/musicVideoLayers.js';

export function useTimelinePlayback({ playSegments, playTracks, clipVolume, total, metaFor, playheadRef, visible, onFrameRef }) {
  const [t, setT] = useState(0); // project-time in seconds (committed on boundaries, pause, seek, end, clamp)
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);

  const videoRef = useRef(null);
  const lastSrcRef = useRef('');
  useEffect(() => {
    // Reloads temporarily remove the video element while the project clock stays live.
    if (!visible) lastSrcRef.current = '';
  }, [visible]);
  // The video.onloadedmetadata callback fires async after a src swap. Reading
  // `playing` directly inside it captures the value at swap time — if the
  // user pauses while metadata loads, the handler would still autoplay. A
  // ref tracks the committed play/pause state for the metadata handler.
  const playingRef = useRef(false);
  useEffect(() => { playingRef.current = playing; }, [playing]);
  const playSegmentIndexRef = useRef(-1);
  // The latest wanted source time and whether the element should stay paused, for the same late metadata handler.
  const wantRef = useRef({ time: 0, paused: false, rate: 1 });
  // One <audio> element per bed track, keyed by its client-side _key.
  const bedRefs = useRef(new Map());

  // Live playback inputs read by the rAF loop without restarting it on unrelated prop changes.
  const liveRef = useRef({ playSegments, playTracks, clipVolume, total, metaFor, visible, muted });
  useLayoutEffect(() => {
    liveRef.current = { playSegments, playTracks, clipVolume, total, metaFor, visible, muted };
  }, [playSegments, playTracks, clipVolume, total, metaFor, visible, muted]);

  // Clamp the playhead into [0, total] when the timeline duration shrinks
  // (segment removal, tighter trim, etc.). Without this, t can exceed total
  // and findSegmentAt returns a `within` past the last segment's end — the
  // preview seeks to black frames.
  useEffect(() => {
    if (playheadRef.current > total || t > total) {
      playheadRef.current = total;
      setT(total);
      setPlaying(false);
    }
  }, [total, t, playheadRef]);

  useEffect(() => {
    if (!playing) playheadRef.current = t;
  }, [t, playing, playheadRef]);

  const { index: activeIndex, within: activeWithin, startAtProj: activeStart } = useMemo(
    () => findSegmentAt(playSegments, t),
    [playSegments, t],
  );
  const activeSegment = activeIndex >= 0 ? playSegments[activeIndex] : null;
  // Inside a clip segment's held tail the element rests on its last trimmed frame.
  const holding = activeSegment?.type === 'clip' && activeSegment.holdSec > 0
    && activeWithin >= playedDuration(activeSegment);
  // Browsers cannot play backwards, so a reversed clip stays paused and is stepped by the playhead (as the Film stage does).
  const reversed = activeSegment?.type === 'clip' && activeSegment.reverse === true;

  // A clip whose record is not there has nothing to play.
  const playable = activeSegment?.type === 'clip' && !!metaFor(activeSegment.clipId);

  // Track which segment index and hold-tail state React has committed, so the rAF loop
  // only triggers a React state update when crossing a boundary or hold transition.
  const committedRef = useRef({ index: activeIndex, holding });
  useLayoutEffect(() => {
    committedRef.current = { index: activeIndex, holding };
  }, [activeIndex, holding]);

  // Playback: keep live project-time in `playheadRef.current` on every rAF tick,
  // driving media sync and DOM refs directly without 60Hz React re-renders.
  // React state `t` commits only on segment boundaries, hold-tail transitions, or timeline end.
  useEffect(() => {
    if (!playing) return;
    let lastTick = performance.now();
    const tick = (now) => {
      const dt = (now - lastTick) / 1000;
      lastTick = now;
      const {
        playSegments: segs,
        playTracks: tracks,
        clipVolume: clipVol,
        total: endSec,
        metaFor: getMeta,
        visible: isVisible,
        muted: isMuted,
      } = liveRef.current;

      const next = playheadRef.current + dt;
      if (next >= endSec) {
        playheadRef.current = endSec;
        const endInfo = findSegmentAt(segs, endSec);
        const endSeg = endInfo.index >= 0 ? segs[endInfo.index] : null;
        onFrameRef?.current?.(endSec, endInfo, endSeg);
        setT(endSec);
        setPlaying(false);
        return;
      }

      playheadRef.current = next;
      const segInfo = findSegmentAt(segs, next);
      const seg = segInfo.index >= 0 ? segs[segInfo.index] : null;
      const nextHolding = seg?.type === 'clip' && seg.holdSec > 0 && segInfo.within >= playedDuration(seg);

      if (segInfo.index !== committedRef.current.index || nextHolding !== committedRef.current.holding) {
        committedRef.current = { index: segInfo.index, holding: nextHolding };
        setT(next);
      }

      // Per-frame media sync: reversed-clip stepping, late-metadata target, and clip volume fade.
      const video = videoRef.current;
      if (isVisible && video && seg) {
        const segPlayable = seg.type === 'clip' && !!getMeta(seg.clipId);
        if (segPlayable) {
          const wantTime = clipSourceTimeAt(seg, segInfo.within);
          const segReversed = seg.reverse === true;
          wantRef.current.time = wantTime;
          wantRef.current.paused = nextHolding || segReversed;
          if (segReversed && Math.abs(video.currentTime - wantTime) > 0.001) {
            video.currentTime = wantTime;
          }
        }
        if (video.muted !== isMuted) video.muted = isMuted;
        const vol = segmentVolumeAt(seg, clipVol, segInfo.within);
        if (Math.abs(video.volume - vol) > 0.01) video.volume = vol;
      }

      // Per-frame audio bed drift and volume sync.
      for (const track of tracks) {
        const el = bedRefs.current.get(track._key);
        if (!el) continue;
        const state = audioTrackStateAt(track, next);
        if (el.muted !== isMuted) el.muted = isMuted;
        const want = clamp(state.volume, 0, 1);
        if (Math.abs(el.volume - want) > 0.01) el.volume = want;
        if (!state.active) {
          if (!el.paused) el.pause();
          continue;
        }
        if (Math.abs(el.currentTime - state.sourceTime) > 0.25) el.currentTime = state.sourceTime;
        if (el.paused) el.play().catch(() => {});
      }

      onFrameRef?.current?.(next, segInfo, seg);
      frame = requestAnimationFrame(tick);
    };
    let frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, total, playheadRef, onFrameRef]);

  // Sync the <video> element to project-time whenever the active segment or the
  // scrub position changes. A still or a missing clip has no video source — the
  // effect parks the element, or the clip before it would play on.
  useEffect(() => {
    const video = videoRef.current;
    if (!visible || !video || !activeSegment) return;
    if (!playable) {
      lastSrcRef.current = '';
      playSegmentIndexRef.current = activeIndex;
      video.pause();
      return;
    }
    const src = `/data/videos/${metaFor(activeSegment.clipId).filename}`;
    // Past the trim, a held clip keeps showing its last frame while the project clock runs on.
    const wantTime = clipSourceTimeAt(activeSegment, activeWithin);
    const rate = clipSpeedRate(activeSegment);
    wantRef.current = { time: wantTime, paused: holding || reversed, rate };
    if (video.playbackRate !== rate) video.playbackRate = rate;
    if (lastSrcRef.current !== src) {
      lastSrcRef.current = src;
      video.src = src;
      // Wait for metadata before seeking — seek-before-load silently no-ops
      // and the user sees frame 0 of the clip instead of `inSec + within`.
      video.onloadedmetadata = () => {
        // Rapid scrubbing across segment boundaries reassigns src (and this
        // handler) before the prior metadata load fires; bail if this src is
        // no longer the one we want so a stale load can't seek the new clip.
        if (videoRef.current !== video || lastSrcRef.current !== src) return;
        // A new source resets the element's rate, so set it again.
        video.playbackRate = wantRef.current.rate;
        video.currentTime = wantRef.current.time;
        if (playingRef.current && !wantRef.current.paused) video.play().catch(() => {});
      };
    } else if (activeIndex !== playSegmentIndexRef.current) {
      video.currentTime = wantTime;
    } else if ((!playing || holding || reversed) && Math.abs(video.currentTime - wantTime) > 0.001) {
      // Scrubbing while paused: the rAF loop only runs while playing, so we
      // drive the element manually. During playback the element advances on its
      // own — re-seeking every frame would cause buffering stutter.
      video.currentTime = wantTime;
    }
    playSegmentIndexRef.current = activeIndex;
  }, [activeSegment, activeIndex, activeWithin, playable, holding, reversed, metaFor, playing, visible]);

  // Pause/play the underlying element in lockstep with `playing`.
  useEffect(() => {
    const video = videoRef.current;
    if (!visible || !video) return;
    if (playing && playable && !holding && !reversed) video.play().catch(() => {});
    else video.pause();
  }, [playing, playable, holding, reversed, visible]);

  // The clip lane's own audio level — clipVolume × the segment's volume × its
  // fade ramp, the same product the export builds into each segment's chain.
  // Without this the user ducks the dialogue, hears no change while auditioning,
  // and gets a different mix out of the render.
  const activeClipVolume = segmentVolumeAt(activeSegment, clipVolume, activeWithin);
  useEffect(() => {
    const video = videoRef.current;
    if (!visible || !video) return;
    if (video.muted !== muted) video.muted = muted;
    // Only correct real drift — a media property write per frame queues a
    // `volumechange` event per frame for no audible gain.
    if (Math.abs(video.volume - activeClipVolume) > 0.01) video.volume = activeClipVolume;
  }, [muted, activeClipVolume, visible]);

  // Drive the bed <audio> elements from the same playhead the export mixes
  // against, so what the user hears while scrubbing is what amix will produce.
  useEffect(() => {
    for (const track of playTracks) {
      const el = bedRefs.current.get(track._key);
      if (!el) continue;
      const state = audioTrackStateAt(track, t);
      if (el.muted !== muted) el.muted = muted;
      // clipVolume scales the video lane's OWN audio, not the bed — the export
      // applies it inside each segment's chain, before amix.
      const want = clamp(state.volume, 0, 1);
      if (Math.abs(el.volume - want) > 0.01) el.volume = want;
      if (!state.active) {
        if (!el.paused) el.pause();
        continue;
      }
      // Re-seeking every tick causes audible stutter; only correct real drift.
      if (Math.abs(el.currentTime - state.sourceTime) > 0.25) el.currentTime = state.sourceTime;
      if (playing && el.paused) el.play().catch(() => {});
      if (!playing && !el.paused) el.pause();
    }
  }, [playTracks, t, playing, muted]);

  // Stop every bed when the editor unmounts — a detached <audio> that was
  // playing keeps producing sound in some browsers.
  useEffect(() => {
    const els = bedRefs.current;
    return () => { for (const el of els.values()) el?.pause(); };
  }, []);

  const seek = useCallback((seconds) => {
    playheadRef.current = seconds;
    setPlaying(false);
    setT(seconds);
  }, [playheadRef]);
  // At the end of the cut there is nothing left to play, so Play starts it over, as in Film.
  const togglePlaying = useCallback(() => {
    if (playing) {
      const live = clamp(playheadRef.current, 0, total);
      playheadRef.current = live;
      setT(live);
      setPlaying(false);
      return;
    }
    if (playheadRef.current >= total) {
      playheadRef.current = 0;
      setT(0);
    }
    setPlaying(true);
  }, [playing, total, playheadRef]);
  const toggleMuted = useCallback(() => setMuted((current) => !current), []);

  return {
    t, playing, muted, seek, togglePlaying, toggleMuted,
    videoRef, bedRegistry: bedRefs.current, activeSegment, playable, activeWithin, activeStart,
  };
}
