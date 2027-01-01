import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { clamp } from '../lib/formatters';
import { findSegmentAt, audioTrackStateAt, overlayOpacityAt, segmentVolumeAt, segmentSource, playedDuration, clipSourceTimeAt } from '../lib/videoTimelineModel';
import { clipSpeedRate } from '../lib/musicVideoLayers.js';
import { hasFrame } from '../lib/videoFrame.js';
import { prepareMediaMix, setMediaLevel } from '../lib/mediaLevel.js';

export function useTimelinePlayback({ playSegments, playTracks, clipVolume, total, metaFor, playheadRef, visible, onFrameRef, selectedOverlay = null }) {
  const [t, setT] = useState(0); // project-time in seconds (committed on boundaries, pause, seek, end, clamp)
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);

  // The active clip's element. `TimelineStagePicture` gives each entry its own, so a cut changes which one this is.
  const videoRef = useRef(null);
  // Metadata can arrive after a clip became active. Reading `playing` from the
  // render that mounted it would still autoplay if the user paused meanwhile,
  // so a ref tracks the committed play/pause state for that handler.
  const playingRef = useRef(false);
  useEffect(() => { playingRef.current = playing; }, [playing]);
  // The element the sync effect below last placed, and the entry it placed it for.
  const placedRef = useRef({ video: null, index: -1 });
  // The element that has had its picture since it was placed or last sought. A reversed or held clip seeks while
  // the clock runs, and that must not stop it.
  const framedRef = useRef(null);
  // The latest wanted source time and whether the element should stay paused, for the same late metadata handler.
  const wantRef = useRef({ time: 0, paused: false, rate: 1 });
  // One <audio> element per bed track, keyed by its client-side _key.
  const bedRefs = useRef(new Map());

  // Live playback inputs read by the rAF loop without restarting it on unrelated prop changes.
  const liveRef = useRef({ playSegments, playTracks, clipVolume, total, metaFor, visible, muted, selectedOverlay });
  useLayoutEffect(() => {
    liveRef.current = { playSegments, playTracks, clipVolume, total, metaFor, visible, muted, selectedOverlay };
  }, [playSegments, playTracks, clipVolume, total, metaFor, visible, muted, selectedOverlay]);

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
  const activeSrc = activeSegment ? segmentSource(activeSegment, metaFor) : null;
  // What plays after the cut, which the picture loads ahead of it.
  const nextSegment = activeIndex >= 0 ? playSegments[activeIndex + 1] ?? null : null;
  const selectedOverlayVisible = Boolean(selectedOverlay && overlayOpacityAt(selectedOverlay, t, total) > 0);

  // Track discrete React-owned UI states (segment index, hold-tail, and whether the selected
  // overlay is visible/interactive) so the rAF loop only commits `t` on transitions.
  const committedRef = useRef({ index: activeIndex, holding, selectedOverlayVisible });
  useLayoutEffect(() => {
    if (playing && selectedOverlay) {
      const liveSec = clamp(playheadRef.current, 0, total);
      const liveVisible = overlayOpacityAt(selectedOverlay, liveSec, total) > 0;
      if (liveVisible !== selectedOverlayVisible) {
        committedRef.current = {
          index: committedRef.current.index,
          holding: committedRef.current.holding,
          selectedOverlayVisible: liveVisible,
        };
        setT(liveSec);
        return;
      }
    }
    committedRef.current = { index: activeIndex, holding, selectedOverlayVisible };
  }, [activeIndex, holding, selectedOverlayVisible, playing, selectedOverlay, total, playheadRef]);

  // Playback: keep live project-time in `playheadRef.current` on every rAF tick,
  // driving media sync and DOM refs directly without 60Hz React re-renders.
  // React state `t` commits only on segment boundaries, hold-tail transitions, selected-overlay visibility transitions, or timeline end.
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
        selectedOverlay: selOverlay,
      } = liveRef.current;

      const video = videoRef.current;
      const placed = placedRef.current;
      const onPage = (index) => Boolean(video) && placed.video === video && placed.index === index;
      const isClip = (entry) => entry?.type === 'clip' && !!getMeta(entry.clipId);

      // No time passes while the clip at the playhead has no picture. A missing or failed one never will have.
      const { index: hereIndex } = findSegmentAt(segs, playheadRef.current);
      let waiting = false;
      let loading = false;
      if (isVisible && isClip(segs[hereIndex])) {
        if (!onPage(hereIndex)) waiting = true; // The cut is not on the page yet.
        else if (framedRef.current !== video && !video.error) {
          if (hasFrame(video)) framedRef.current = video;
          else waiting = loading = true;
        }
      }

      let next = waiting ? playheadRef.current : playheadRef.current + dt;
      if (next >= endSec) {
        playheadRef.current = endSec;
        const endInfo = findSegmentAt(segs, endSec);
        const endSeg = endInfo.index >= 0 ? segs[endInfo.index] : null;
        onFrameRef?.current?.(endSec, endInfo, endSeg);
        setT(endSec);
        setPlaying(false);
        return;
      }

      let segInfo = findSegmentAt(segs, next);
      // A tick lands past a cut. The incoming clip starts on its first frame, which is where it waits.
      if (segInfo.index !== hereIndex && isClip(segs[segInfo.index])) {
        next = segInfo.startAtProj;
        segInfo = { ...segInfo, within: 0 };
      }
      playheadRef.current = next;
      const seg = segInfo.index >= 0 ? segs[segInfo.index] : null;
      const nextHolding = seg?.type === 'clip' && seg.holdSec > 0 && segInfo.within >= playedDuration(seg);
      const nextSelectedOverlayVisible = Boolean(selOverlay && overlayOpacityAt(selOverlay, next, endSec) > 0);

      if (
        segInfo.index !== committedRef.current.index
        || nextHolding !== committedRef.current.holding
        || nextSelectedOverlayVisible !== committedRef.current.selectedOverlayVisible
      ) {
        committedRef.current = {
          index: segInfo.index,
          holding: nextHolding,
          selectedOverlayVisible: nextSelectedOverlayVisible,
        };
        setT(next);
      }

      // Per-frame media sync: reversed-clip stepping, late-metadata target, and clip volume fade.
      if (isVisible && seg && onPage(segInfo.index)) {
        if (isClip(seg)) {
          const wantTime = clipSourceTimeAt(seg, segInfo.within);
          const segReversed = seg.reverse === true;
          wantRef.current.time = wantTime;
          wantRef.current.paused = nextHolding || segReversed;
          // Let each reverse seek finish. The next tick catches up.
          if (segReversed && !waiting && video.readyState >= 1
            && !video.seeking && Math.abs(video.currentTime - wantTime) > 0.001) {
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
        setMediaLevel(el, state.volume, { mix: true });
        // The sound waits with a clip that is still loading, and goes on with it.
        if (!state.active || loading) {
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

  // Sync the active <video> element to project-time whenever the active segment or
  // the scrub position changes. A still or a missing clip has no element here.
  useEffect(() => {
    const video = videoRef.current;
    if (!visible || !video || !playable) return;
    // Past the trim, a held clip keeps showing its last frame while the project clock runs on.
    // On a same-project reload while playing, seed `wantRef` from live `playheadRef.current`
    // rather than stale boundary `t` so late metadata seeks to the live frame.
    let liveWithin = activeWithin;
    if (playing) {
      const liveInfo = findSegmentAt(liveRef.current.playSegments, clamp(playheadRef.current, 0, total));
      if (liveInfo.index === activeIndex) liveWithin = liveInfo.within;
    }
    const wantTime = clipSourceTimeAt(activeSegment, liveWithin);
    const rate = clipSpeedRate(activeSegment);
    wantRef.current = { time: wantTime, paused: holding || reversed, rate };
    if (video.playbackRate !== rate) video.playbackRate = rate;
    if (placedRef.current.video !== video || placedRef.current.index !== activeIndex) {
      // A preloaded clip already stands on its first frame. One still loading is placed when its metadata arrives,
      // because a seek before that silently does nothing.
      if (video.readyState >= 1 && Math.abs(video.currentTime - wantTime) > 0.001) video.currentTime = wantTime;
    } else if ((!playing || holding) && Math.abs(video.currentTime - wantTime) > 0.001) {
      // Paused scrubs and the final held frame take priority over an in-flight seek.
      // During playback only the animation loop steps a reversed clip.
      video.currentTime = wantTime;
    }
    placedRef.current = { video, index: activeIndex };
  }, [activeSegment, activeIndex, activeSrc, activeWithin, playable, holding, reversed, playing, visible, total, playheadRef]);

  // For the active clip whose metadata arrives after it was placed.
  const placeLoadedVideo = useCallback((video) => {
    // A new source resets the element's rate, so set it again.
    video.playbackRate = wantRef.current.rate;
    video.currentTime = wantRef.current.time;
    if (playingRef.current && !wantRef.current.paused) video.play().catch(() => {});
  }, []);

  // Pause/play the active element in lockstep with `playing`. A cut brings another element, so it runs there too.
  useEffect(() => {
    const video = videoRef.current;
    if (!visible || !video) return;
    if (playing && playable && !holding && !reversed) video.play().catch(() => {});
    else video.pause();
  }, [playing, playable, holding, reversed, visible, activeIndex, activeSrc]);

  // The clip lane's own audio level — clipVolume × the segment's volume × its
  // fade ramp, the same product the export builds into each segment's chain.
  // Without this the user ducks the dialogue, hears no change while auditioning,
  // and gets a different mix out of the render.
  const activeClipVolume = segmentVolumeAt(activeSegment, clipVolume, activeWithin);
  useEffect(() => {
    const video = videoRef.current;
    if (!visible || !video) return;
    if (video.muted !== muted) video.muted = muted;
    let vol = activeClipVolume;
    if (playing && activeSegment) {
      const liveInfo = findSegmentAt(liveRef.current.playSegments, clamp(playheadRef.current, 0, total));
      if (liveInfo.index === activeIndex) vol = segmentVolumeAt(activeSegment, clipVolume, liveInfo.within);
    }
    // Only correct real drift — a media property write per frame queues a
    // `volumechange` event per frame for no audible gain.
    if (Math.abs(video.volume - vol) > 0.01) video.volume = vol;
  }, [muted, activeClipVolume, visible, playing, activeSegment, activeIndex, activeSrc, clipVolume, total, playheadRef]);

  // Drive the bed <audio> elements from the same playhead the export mixes
  // against, so what the user hears while scrubbing is what amix will produce.
  // Re-runs when `visible` flips back to true (same-project reload) so freshly
  // mounted <audio> elements immediately seek and restore volume/muted state.
  useEffect(() => {
    if (!visible) return;
    const at = playing ? clamp(playheadRef.current, 0, total) : t;
    for (const track of playTracks) {
      const el = bedRefs.current.get(track._key);
      if (!el) continue;
      const state = audioTrackStateAt(track, at);
      if (el.muted !== muted) el.muted = muted;
      // clipVolume scales the video lane's OWN audio, not the bed — the export
      // applies it inside each segment's chain, before amix.
      setMediaLevel(el, state.volume, { mix: true });
      if (!state.active) {
        if (!el.paused) el.pause();
        continue;
      }
      // Re-seeking every tick causes audible stutter; only correct real drift.
      if (Math.abs(el.currentTime - state.sourceTime) > 0.25) el.currentTime = state.sourceTime;
      if (playing && el.paused) el.play().catch(() => {});
      if (!playing && !el.paused) el.pause();
    }
  }, [playTracks, t, playing, muted, visible, total, playheadRef]);

  // Stop every bed when the editor unmounts — a detached <audio> that was
  // playing keeps producing sound in some browsers.
  useEffect(() => {
    const els = bedRefs.current;
    return () => { for (const el of els.values()) el?.pause(); };
  }, []);

  const seek = useCallback((seconds) => {
    // A seek within a clip has to show its place before Play runs the clock again.
    framedRef.current = null;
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
    if (bedRefs.current.size) prepareMediaMix();
    setPlaying(true);
  }, [playing, total, playheadRef]);
  const toggleMuted = useCallback(() => setMuted((current) => !current), []);

  return {
    t, playing, muted, seek, togglePlaying, toggleMuted,
    videoRef, bedRegistry: bedRefs.current, activeSegment, activeIndex, nextSegment, placeLoadedVideo, activeWithin, activeStart,
  };
}
