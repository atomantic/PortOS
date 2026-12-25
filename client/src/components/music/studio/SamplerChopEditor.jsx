import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  CHOP_DEFAULT_ROOT, equalSampleCuts, isChoppedSample, MAX_SYNTH_SAMPLE_CHOPS, sampleChopCount, SYNTH_SAMPLE_RATE,
} from '../../../../../server/lib/songSynth/songSynthSample.js';
import { acquireAudioSession, getAudioContext, resumeAudioContext } from '../../../lib/audioContext.js';
import { midiNoteName } from '../../../lib/pianoKeyboard';
import { fitCanvas } from './studioCanvas';
import { loadSamplePcm } from './sampleBank';

const ATTACK_WINDOW_FRAMES = 800;
const EDGE_FADE_FRAMES = Math.round(SYNTH_SAMPLE_RATE * 0.001);
const SINGLE_SLICE_CUTS = Object.freeze([0, 1]);
const DIVIDE_PRESETS = [1, 4, 8, 16, 32];
const ZOOM_PRESETS = [
  ['full', 'Full'],
  ['slice', 'Slice'],
  ['attack', 'Attack'],
];

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const roundCut = (value) => Number(value.toFixed(6));

const themeColor = (element, name, fallback) => {
  const value = globalThis.getComputedStyle?.(element)?.getPropertyValue(name)?.trim();
  return value ? `rgb(${value})` : fallback;
};

const minCutGap = (totalFrames) => (totalFrames > 0 ? Math.min(1e-4, Math.max(1e-6, 1 / totalFrames)) : 1e-4);

export function effectiveCuts(sample) {
  return Array.isArray(sample?.cuts) && sample.cuts.length >= 2 ? sample.cuts : SINGLE_SLICE_CUTS;
}

export function maxRootForChops(sliceCount) {
  return Math.max(0, 128 - Math.max(1, sliceCount));
}

function nextChopRoot(sample, sliceCount) {
  const entering = !isChoppedSample(sample);
  const base = entering && (sample?.root === undefined || sample.root === 60)
    ? CHOP_DEFAULT_ROOT
    : Math.round(sample?.root ?? CHOP_DEFAULT_ROOT);
  return clamp(base, 0, maxRootForChops(sliceCount));
}

export function divideSample(sample, count) {
  if (count <= 1) {
    const next = { ...sample, start: 0, end: 1 };
    delete next.cuts;
    return next;
  }
  const cuts = equalSampleCuts(count);
  return { ...sample, cuts, root: nextChopRoot(sample, count), start: 0, end: 1 };
}

export function splitCutsAt(cuts, position, totalFrames = 0) {
  const sliceCount = cuts.length - 1;
  if (sliceCount >= MAX_SYNTH_SAMPLE_CHOPS) return null;
  const gap = minCutGap(totalFrames);
  const at = roundCut(clamp(position, gap, 1 - gap));
  let index = 0;
  while (index < cuts.length - 1 && cuts[index + 1] <= at) index += 1;
  if (at <= cuts[index] + gap || at >= cuts[index + 1] - gap) return null;
  const next = [...cuts.slice(0, index + 1), at, ...cuts.slice(index + 1)];
  return { cuts: next, focused: index + 1 };
}

export function moveCutAt(cuts, markerIndex, position, totalFrames = 0) {
  if (markerIndex <= 0 || markerIndex >= cuts.length - 1) return null;
  const gap = minCutGap(totalFrames);
  const low = cuts[markerIndex - 1] + gap;
  const high = cuts[markerIndex + 1] - gap;
  if (low >= high) return null;
  let moved = roundCut(clamp(position, low, high));
  if (!(moved > cuts[markerIndex - 1] && moved < cuts[markerIndex + 1])) {
    moved = clamp(position, low, high);
    if (!(moved > cuts[markerIndex - 1] && moved < cuts[markerIndex + 1])) return null;
  }
  if (moved === cuts[markerIndex]) return cuts;
  const next = cuts.slice();
  next[markerIndex] = moved;
  return next;
}

export function mergeCutAt(cuts, markerIndex) {
  if (markerIndex <= 0 || markerIndex >= cuts.length - 1) return cuts;
  const next = [...cuts.slice(0, markerIndex), ...cuts.slice(markerIndex + 1)];
  return next.length <= 2 ? undefined : next;
}

export function computeZoomWindow(mode, cuts, focused, totalFrames) {
  const count = Math.max(1, cuts.length - 1);
  const index = clamp(focused, 0, count - 1);
  if (mode === 'full') return { start: 0, end: 1 };
  const sliceStart = cuts[index] ?? 0;
  const sliceEnd = cuts[index + 1] ?? 1;
  if (mode === 'slice') {
    const span = Math.max(1e-4, sliceEnd - sliceStart);
    const pad = span * 0.04;
    return { start: Math.max(0, sliceStart - pad), end: Math.min(1, sliceEnd + pad) };
  }
  const frames = totalFrames > 0 ? totalFrames : SYNTH_SAMPLE_RATE;
  const attackSpan = Math.min(1, ATTACK_WINDOW_FRAMES / frames);
  const pre = sliceStart > 0 ? Math.min(sliceStart, attackSpan * 0.12) : 0;
  const start = Math.max(0, sliceStart - pre);
  const end = Math.min(1, Math.max(start + Math.min(1e-4, attackSpan), sliceStart + attackSpan));
  return { start, end };
}

export function drawChopWaveform(ctx, pcm, { viewStart, viewEnd, cuts, focused, displayGain, colors }) {
  const { width, height } = ctx.canvas;
  ctx.clearRect(0, 0, width, height);
  const span = Math.max(1e-6, viewEnd - viewStart);
  const mid = height / 2;

  // Shade alternating slices and highlight the focused chop.
  const sliceCount = Math.max(1, cuts.length - 1);
  for (let i = 0; i < sliceCount; i += 1) {
    const s = cuts[i];
    const e = cuts[i + 1];
    if (e <= viewStart || s >= viewEnd) continue;
    const x0 = Math.max(0, ((s - viewStart) / span) * width);
    const x1 = Math.min(width, ((e - viewStart) / span) * width);
    if (i === focused) {
      ctx.fillStyle = colors.focus;
      ctx.globalAlpha = 0.16;
      ctx.fillRect(x0, 0, x1 - x0, height);
    } else if (i % 2 === 1) {
      ctx.fillStyle = colors.muted;
      ctx.globalAlpha = 0.08;
      ctx.fillRect(x0, 0, x1 - x0, height);
    }
  }
  ctx.globalAlpha = 1;

  // Zero-crossing axis.
  ctx.fillStyle = colors.border;
  ctx.globalAlpha = 0.7;
  ctx.fillRect(0, Math.round(mid), width, 1);
  ctx.globalAlpha = 1;

  if (!pcm?.length) return;
  const ampScale = (mid - 2) * displayGain;
  const totalFrames = pcm.length;
  const visibleFrames = span * totalFrames;

  ctx.fillStyle = colors.wave;
  ctx.strokeStyle = colors.wave;

  if (visibleFrames <= width * 1.5) {
    // Sample-accurate waveform curve when zoomed into the attack for zero-crossing alignment.
    const startFrame = Math.max(0, Math.floor(viewStart * totalFrames) - 1);
    const endFrame = Math.min(totalFrames - 1, Math.ceil(viewEnd * totalFrames) + 1);
    ctx.beginPath();
    ctx.lineWidth = Math.max(1, Math.round(width / 500));
    let started = false;
    for (let f = startFrame; f <= endFrame; f += 1) {
      const norm = f / totalFrames;
      const x = ((norm - viewStart) / span) * width;
      const y = mid - clamp(pcm[f] * displayGain, -1, 1) * (mid - 2);
      if (!started) { ctx.moveTo(x, y); started = true; }
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  } else {
    // Min/max peak extrema per pixel column.
    for (let x = 0; x < width; x += 1) {
      const from = Math.floor((viewStart + (x / width) * span) * totalFrames);
      const to = Math.max(from + 1, Math.floor((viewStart + ((x + 1) / width) * span) * totalFrames));
      let lo = Infinity;
      let hi = -Infinity;
      const limit = Math.min(totalFrames, to);
      for (let f = Math.max(0, from); f < limit; f += 1) {
        const value = pcm[f];
        if (value < lo) lo = value;
        if (value > hi) hi = value;
      }
      if (lo === Infinity) continue;
      const y0 = mid - clamp(hi * ampScale, -(mid - 2), mid - 2);
      const y1 = mid - clamp(lo * ampScale, -(mid - 2), mid - 2);
      ctx.fillRect(x, y0, 1, Math.max(1, y1 - y0));
    }
  }
}

export function sampleIdentity(sample) {
  if (!sample) return '';
  if (sample.origin === 'library') return `library:${sample.filename}:${sample.sha256 ?? ''}`;
  if (sample.origin === 'chimera') return `chimera:${JSON.stringify(sample.phrase)}`;
  return `${sample.origin}:${sample.id}`;
}

export default function SamplerChopEditor({ sample, onChange, pcm: providedPcm = null, lastMidiNote = null, active = true, onAudition }) {
  const idPrefix = useId();
  const [loadedPcm, setLoadedPcm] = useState(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [retryCount, setRetryCount] = useState(0);
  const [focused, setFocused] = useState(0);
  const [zoomMode, setZoomMode] = useState('full');
  const [view, setView] = useState({ start: 0, end: 1 });
  const [displayGain, setDisplayGain] = useState(1);
  const [localMidiNote, setLocalMidiNote] = useState(null);
  const [dragState, setDragState] = useState(null); // { index, cuts }

  const containerRef = useRef(null);
  const canvasRef = useRef(null);
  const auditionRef = useRef(null);
  const touchPinchRef = useRef(null);
  const dragRef = useRef(null);
  const [chimeraRequested, setChimeraRequested] = useState(0);

  const key = sampleIdentity(sample);
  const pcm = providedPcm ?? loadedPcm;
  const cuts = dragState?.cuts ?? effectiveCuts(sample);
  const chopped = isChoppedSample({ ...sample, cuts });
  const sliceCount = Math.max(1, cuts.length - 1);
  const safeFocused = clamp(focused, 0, sliceCount - 1);
  const root = Math.round(sample?.root ?? (chopped ? CHOP_DEFAULT_ROOT : 60));
  const maxRoot = maxRootForChops(sliceCount);
  const effectiveLastMidi = localMidiNote ?? lastMidiNote;

  // Sync external MidiCapture note updates when newer.
  useEffect(() => {
    if (Number.isInteger(lastMidiNote)) setLocalMidiNote(lastMidiNote);
  }, [lastMidiNote]);

  // Passive Web MIDI listener so "Use last key" works even without playback capture armed.
  useEffect(() => {
    if (!active || typeof navigator === 'undefined' || typeof navigator.requestMIDIAccess !== 'function') return undefined;
    let listening = true;
    const listeners = [];
    const onMessage = (event) => {
      const data = event.data;
      if (!data || data.length < 3) return;
      const [status, noteNumber, velocity] = data;
      if ((status & 240) === 144 && velocity > 0 && noteNumber >= 0 && noteNumber <= 127) {
        setLocalMidiNote(noteNumber);
      }
    };
    const bindInputs = (access) => {
      for (const input of listeners) input.removeEventListener('midimessage', onMessage);
      listeners.length = 0;
      for (const input of access.inputs.values()) {
        input.addEventListener('midimessage', onMessage);
        listeners.push(input);
      }
    };
    let midiAccess = null;
    navigator.requestMIDIAccess({ sysex: false }).then((access) => {
      if (!listening) return;
      midiAccess = access;
      bindInputs(access);
      access.onstatechange = () => { if (listening) bindInputs(access); };
    }).catch(() => {});
    return () => {
      listening = false;
      if (midiAccess) midiAccess.onstatechange = null;
      for (const input of listeners) input.removeEventListener('midimessage', onMessage);
    };
  }, [active]);

  // Load decoded PCM for the attached sample, discarding stale responses on identity change.
  // Wait until the panel is active; for Chimera phrases wait for an explicit Load click rather than rendering on every keystroke.
  const isChimera = sample?.origin === 'chimera';
  useEffect(() => {
    setChimeraRequested(0);
  }, [key]);
  useEffect(() => {
    if (providedPcm) {
      setLoading(false);
      setLoadError('');
      return undefined;
    }
    if (!active || !key || typeof loadSamplePcm !== 'function' || (isChimera && chimeraRequested === 0)) {
      setLoadedPcm(null);
      setLoading(false);
      setLoadError('');
      return undefined;
    }
    let cancelled = false;
    setLoading(true);
    setLoadError('');
    loadSamplePcm(sample).then((decoded) => {
      if (cancelled) return;
      setLoadedPcm(decoded);
      setLoading(false);
    }).catch((error) => {
      if (cancelled) return;
      setLoadedPcm(null);
      setLoading(false);
      setLoadError(error?.message || 'Could not load sample waveform.');
    });
    return () => { cancelled = true; };
  }, [active, key, providedPcm, retryCount, isChimera, chimeraRequested]);

  // Stop any playing audition when unmounting or swapping sample.
  const stopAudition = useCallback(() => {
    const active = auditionRef.current;
    if (!active) return;
    auditionRef.current = null;
    try { active.source.stop(); } catch { /* already stopped */ }
    active.source.disconnect?.();
    active.gain?.disconnect?.();
    active.releaseSession?.();
  }, []);

  useEffect(() => () => stopAudition(), [key, stopAudition]);

  // Keep preset zoom window aligned with focused slice and sample length.
  useEffect(() => {
    if (zoomMode === 'custom') return;
    const next = computeZoomWindow(zoomMode, cuts, safeFocused, pcm?.length ?? 0);
    setView((prev) => (prev.start === next.start && prev.end === next.end ? prev : next));
  }, [zoomMode, cuts, safeFocused, pcm]);

  const applySample = useCallback((nextSample) => {
    onChange(nextSample);
  }, [onChange]);

  const auditionSlice = useCallback(async (index) => {
    const sliceCuts = effectiveCuts(sample);
    const clampedIndex = clamp(index, 0, Math.max(0, sliceCuts.length - 2));
    const isChopMode = sliceCuts.length > 2;
    const startFrac = isChopMode ? sliceCuts[clampedIndex] : (sample.start ?? 0);
    const endFrac = isChopMode ? sliceCuts[clampedIndex + 1] : (sample.end ?? 1);
    const midi = isChopMode ? root + clampedIndex : root;
    onAudition?.({ index: clampedIndex, start: startFrac, end: endFrac, midi });
    if (!pcm?.length) return;
    const startFrame = Math.floor(startFrac * pcm.length);
    const endFrame = Math.min(pcm.length, Math.ceil(endFrac * pcm.length));
    const length = endFrame - startFrame;
    if (length <= 0) return;
    const Ctor = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!Ctor) return;
    stopAudition();
    const releaseSession = acquireAudioSession('playback');
    try {
      const ctx = getAudioContext();
      await resumeAudioContext(ctx);
      const buffer = ctx.createBuffer(1, length, SYNTH_SAMPLE_RATE);
      const channel = buffer.getChannelData(0);
      const fade = isChopMode ? Math.min(EDGE_FADE_FRAMES, Math.floor(length / 2)) : 0;
      for (let i = 0; i < length; i += 1) {
        const src = sample.reverse ? endFrame - 1 - i : startFrame + i;
        let value = pcm[src] ?? 0;
        if (fade > 0) value *= Math.min(1, i / fade, (length - i) / fade);
        channel[i] = value;
      }
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      const gain = ctx.createGain();
      gain.gain.value = 0.85;
      source.connect(gain);
      gain.connect(ctx.destination);
      const handle = { source, gain, releaseSession };
      auditionRef.current = handle;
      source.onended = () => {
        if (auditionRef.current === handle) auditionRef.current = null;
        source.disconnect?.();
        gain.disconnect?.();
        releaseSession?.();
      };
      source.start();
    } catch {
      releaseSession?.();
    }
  }, [onAudition, pcm, root, sample, stopAudition]);

  const zoomAt = useCallback((anchorNorm, factor) => {
    setZoomMode('custom');
    setView((prev) => {
      const oldSpan = prev.end - prev.start;
      const minSpan = pcm?.length ? Math.min(0.002, Math.max(1e-5, 64 / pcm.length)) : 0.002;
      const nextSpan = clamp(oldSpan * factor, minSpan, 1);
      const rel = oldSpan > 0 ? (anchorNorm - prev.start) / oldSpan : 0.5;
      const start = clamp(anchorNorm - rel * nextSpan, 0, 1 - nextSpan);
      return { start, end: start + nextSpan };
    });
  }, [pcm]);

  const panBy = useCallback((deltaFraction) => {
    setZoomMode('custom');
    setView((prev) => {
      const span = prev.end - prev.start;
      if (span >= 1) return prev;
      const start = clamp(prev.start + deltaFraction, 0, 1 - span);
      return { start, end: start + span };
    });
  }, []);

  // Non-passive wheel listener for smooth trackpad zoom, pinch-zoom (ctrlKey), and horizontal pan.
  useEffect(() => {
    const element = containerRef.current;
    if (!element) return undefined;
    const onWheel = (event) => {
      const rect = element.getBoundingClientRect();
      if (!rect.width) return;
      event.preventDefault();
      const relX = clamp((event.clientX - rect.left) / rect.width, 0, 1);
      const horizontal = !event.ctrlKey && (event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY));
      if (horizontal) {
        const delta = event.deltaX !== 0 ? event.deltaX : event.deltaY;
        setZoomMode('custom');
        setView((prev) => {
          const span = prev.end - prev.start;
          if (span >= 1) return prev;
          const start = clamp(prev.start + (delta / rect.width) * span, 0, 1 - span);
          return { start, end: start + span };
        });
      } else {
        const scale = Math.exp(event.deltaY * (event.ctrlKey ? 0.01 : 0.002));
        setZoomMode('custom');
        setView((prev) => {
          const oldSpan = prev.end - prev.start;
          const minSpan = pcm?.length ? Math.min(0.002, Math.max(1e-5, 64 / pcm.length)) : 0.002;
          const nextSpan = clamp(oldSpan * scale, minSpan, 1);
          const anchor = prev.start + relX * oldSpan;
          const start = clamp(anchor - relX * nextSpan, 0, 1 - nextSpan);
          return { start, end: start + nextSpan };
        });
      }
    };
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => element.removeEventListener('wheel', onWheel);
  }, [pcm]);

  // Draw waveform whenever PCM, viewport, cuts, focus, or display gain changes.
  useEffect(() => {
    const canvas = canvasRef.current;
    const draw = () => {
      const ctx = fitCanvas(canvas);
      if (!ctx) return;
      const colors = {
        wave: themeColor(canvas, '--port-accent', '#60a5fa'),
        focus: themeColor(canvas, '--port-success', '#34d399'),
        muted: themeColor(canvas, '--port-text-muted', '#94a3b8'),
        border: themeColor(canvas, '--port-border', '#334155'),
      };
      drawChopWaveform(ctx, pcm, {
        viewStart: view.start, viewEnd: view.end, cuts, focused: safeFocused, displayGain, colors,
      });
    };
    draw();
    if (typeof ResizeObserver !== 'function' || !canvas) return undefined;
    const observer = new ResizeObserver(draw);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [pcm, view, cuts, safeFocused, displayGain]);

  const positionFromClientX = useCallback((clientX) => {
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect?.width) return 0.5;
    const rel = clamp((clientX - rect.left) / rect.width, 0, 1);
    return view.start + rel * (view.end - view.start);
  }, [view]);

  const handleSurfaceClick = (event) => {
    const norm = positionFromClientX(event.clientX);
    if (event.altKey) {
      const baseCuts = effectiveCuts(sample);
      const split = splitCutsAt(baseCuts, norm, pcm?.length ?? 0);
      if (!split) return;
      const nextCount = split.cuts.length - 1;
      applySample({ ...sample, cuts: split.cuts, root: nextChopRoot(sample, nextCount), start: 0, end: 1 });
      setFocused(split.focused);
      return;
    }
    let sliceIndex = 0;
    for (let i = 0; i < cuts.length - 1; i += 1) {
      if (norm >= cuts[i] && norm < cuts[i + 1]) { sliceIndex = i; break; }
      if (i === cuts.length - 2) sliceIndex = i;
    }
    setFocused(sliceIndex);
    void auditionSlice(sliceIndex);
  };

  const handleSurfaceKeyDown = (event) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      setFocused((prev) => Math.max(0, prev - 1));
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      setFocused((prev) => Math.min(sliceCount - 1, prev + 1));
    }
  };

  const handleDivide = (count) => {
    const next = divideSample(sample, count);
    applySample(next);
    setFocused(0);
    if (count === 1) setZoomMode('full');
  };

  const handleMarkerPointerDown = (markerIndex) => (event) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const next = { index: markerIndex, cuts: effectiveCuts(sample) };
    dragRef.current = next;
    setDragState(next);
  };

  const handleMarkerPointerMove = (markerIndex) => (event) => {
    const active = dragRef.current;
    if (!active || active.index !== markerIndex) return;
    const nextCuts = moveCutAt(active.cuts, markerIndex, positionFromClientX(event.clientX), pcm?.length ?? 0);
    if (!nextCuts) return;
    const next = { index: markerIndex, cuts: nextCuts };
    dragRef.current = next;
    setDragState(next);
  };

  const finishMarkerDrag = (markerIndex) => (event) => {
    const active = dragRef.current;
    if (!active || active.index !== markerIndex) return;
    event.stopPropagation();
    dragRef.current = null;
    setDragState(null);
    applySample({ ...sample, cuts: active.cuts, start: 0, end: 1 });
  };

  const handleMarkerMerge = (markerIndex) => (event) => {
    event.preventDefault();
    event.stopPropagation();
    const merged = mergeCutAt(effectiveCuts(sample), markerIndex);
    const next = { ...sample, start: 0, end: 1 };
    if (merged) next.cuts = merged;
    else delete next.cuts;
    applySample(next);
    setFocused((prev) => clamp(Math.min(prev, markerIndex - 1), 0, Math.max(0, (merged?.length ?? 2) - 2)));
  };

  const handleMarkerKeyDown = (markerIndex) => (event) => {
    if (event.key === 'Delete' || event.key === 'Backspace') {
      handleMarkerMerge(markerIndex)(event);
      return;
    }
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const step = (view.end - view.start) * (event.shiftKey ? 0.05 : 0.01);
    const delta = event.key === 'ArrowRight' ? step : -step;
    const moved = moveCutAt(effectiveCuts(sample), markerIndex, cuts[markerIndex] + delta, pcm?.length ?? 0);
    if (moved) applySample({ ...sample, cuts: moved, start: 0, end: 1 });
  };

  const handleTouchStart = (event) => {
    if (event.touches.length !== 2) return;
    const [a, b] = event.touches;
    const dist = Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY);
    const midX = (a.clientX + b.clientX) / 2;
    touchPinchRef.current = { dist, midX };
  };

  const handleTouchMove = (event) => {
    if (event.touches.length !== 2 || !touchPinchRef.current) return;
    const [a, b] = event.touches;
    const dist = Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY);
    const midX = (a.clientX + b.clientX) / 2;
    const prev = touchPinchRef.current;
    if (prev.dist > 8 && dist > 8) {
      const rect = containerRef.current?.getBoundingClientRect();
      if (rect?.width) {
        const anchor = positionFromClientX(midX);
        zoomAt(anchor, prev.dist / dist);
        panBy(-((midX - prev.midX) / rect.width) * (view.end - view.start));
      }
    }
    touchPinchRef.current = { dist, midX };
  };

  const handleTouchEnd = () => {
    touchPinchRef.current = null;
  };

  const viewSpan = Math.max(1e-6, view.end - view.start);
  const canPan = viewSpan < 0.999;
  const maxPanStart = Math.max(0, 1 - viewSpan);

  const keyOptions = useMemo(
    () => Array.from({ length: maxRoot + 1 }, (_, n) => ({ value: n, label: `${midiNoteName(n)} (${n})` })),
    [maxRoot],
  );

  const activeSliceCount = sampleChopCount({ cuts });
  const mappedSummary = chopped
    ? `${activeSliceCount} chops · ${midiNoteName(root)}–${midiNoteName(root + activeSliceCount - 1)}`
    : 'Single slice (pitched)';

  return (
    <div className="space-y-2 rounded border border-port-border bg-port-card/50 p-2 text-xs text-port-text">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-port-text">Waveform &amp; chops</span>
        <span className="tabular-nums text-port-text-muted">{mappedSummary}</span>
      </div>

      {/* Zoom presets and display gain */}
      <div className="flex flex-wrap items-center gap-2">
        <div role="group" aria-label="Waveform zoom" className="flex flex-wrap gap-1">
          {ZOOM_PRESETS.map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              aria-pressed={zoomMode === mode}
              className={`port-btn px-2 py-1 text-xs ${zoomMode === mode ? 'port-btn-tint' : 'port-btn-secondary'}`}
              onClick={() => {
                setZoomMode(mode);
                setView(computeZoomWindow(mode, cuts, safeFocused, pcm?.length ?? 0));
              }}
            >
              {label}
            </button>
          ))}
        </div>
        <label htmlFor={`${idPrefix}-gain`} className="flex min-w-0 flex-1 items-center gap-2 text-port-text-muted">
          <span className="shrink-0">Waveform gain</span>
          <input
            id={`${idPrefix}-gain`}
            type="range"
            min="1"
            max="8"
            step="0.1"
            value={displayGain}
            onChange={(event) => setDisplayGain(Number(event.target.value))}
            className="min-w-16 flex-1 accent-port-accent"
          />
          <span className="w-8 shrink-0 text-right tabular-nums text-port-text">{displayGain.toFixed(1)}×</span>
        </label>
      </div>

      {/* Interactive waveform viewport */}
      <div
        ref={containerRef}
        className="relative h-28 min-w-0 overflow-hidden rounded border border-port-border bg-port-bg select-none"
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
      >
        <canvas ref={canvasRef} role="presentation" className="pointer-events-none block h-full w-full" />
        <button
          type="button"
          aria-label="Sample waveform: click to audition chop, Option-click to split"
          className="absolute inset-0 h-full w-full cursor-crosshair bg-transparent p-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-port-accent"
          onClick={handleSurfaceClick}
          onKeyDown={handleSurfaceKeyDown}
        />

        {/* Chop number & MIDI key badges */}
        <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 h-5 overflow-hidden">
          {Array.from({ length: sliceCount }, (_, index) => {
            const s = cuts[index];
            const e = cuts[index + 1];
            if (e <= view.start || s >= view.end) return null;
            const leftPct = Math.max(0, ((s - view.start) / viewSpan) * 100);
            const rightPct = Math.min(100, ((e - view.start) / viewSpan) * 100);
            const widthPct = rightPct - leftPct;
            if (widthPct < 3) return null;
            const label = chopped ? `${index + 1} · ${midiNoteName(root + index)}` : 'Full';
            return (
              <span
                key={index}
                style={{ left: `${leftPct}%`, maxWidth: `${widthPct}%` }}
                className={`absolute top-0.5 truncate rounded-sm px-1 text-[10px] tabular-nums ${
                  index === safeFocused ? 'bg-port-accent/80 text-port-on-accent' : 'bg-port-bg/80 text-port-text-muted'
                }`}
              >
                {label}
              </span>
            );
          })}
        </div>

        {/* Draggable / right-click-mergeable interior cut markers */}
        {cuts.slice(1, -1).map((cut, idx) => {
          const markerIndex = idx + 1;
          if (cut < view.start || cut > view.end) return null;
          const leftPct = ((cut - view.start) / viewSpan) * 100;
          return (
            <button
              key={markerIndex}
              type="button"
              aria-label={`Cut marker ${markerIndex}`}
              title="Drag to move · Right-click to merge"
              style={{ left: `${leftPct}%` }}
              className="touch-none absolute inset-y-0 z-10 w-3 -translate-x-1/2 cursor-ew-resize bg-transparent p-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-port-accent"
              onPointerDown={handleMarkerPointerDown(markerIndex)}
              onPointerMove={handleMarkerPointerMove(markerIndex)}
              onPointerUp={finishMarkerDrag(markerIndex)}
              onPointerCancel={finishMarkerDrag(markerIndex)}
              onContextMenu={handleMarkerMerge(markerIndex)}
              onKeyDown={handleMarkerKeyDown(markerIndex)}
            >
              <span aria-hidden="true" className="mx-auto block h-full w-0.5 bg-port-warning" />
            </button>
          );
        })}

        {isChimera && !pcm && !loading && !loadError && (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center">
            <button
              type="button"
              className="pointer-events-auto port-btn port-btn-secondary px-2 py-1 text-xs"
              onClick={() => setChimeraRequested((n) => n + 1)}
            >
              Load Chimera waveform
            </button>
          </div>
        )}
        {loading && (
          <p role="status" className="pointer-events-none absolute inset-0 flex items-center justify-center bg-port-bg/70 text-port-text-muted">
            Loading waveform…
          </p>
        )}
        {loadError && !loading && (
          <div role="alert" className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-1 bg-port-bg/85 p-2 text-center text-port-error">
            <span>{loadError}</span>
            <button type="button" className="port-btn port-btn-secondary px-2 py-1 text-xs" onClick={() => setRetryCount((n) => n + 1)}>
              Retry waveform
            </button>
          </div>
        )}
      </div>

      {canPan && (
        <label htmlFor={`${idPrefix}-pan`} className="flex items-center gap-2 text-port-text-muted">
          <span className="shrink-0">Pan</span>
          <input
            id={`${idPrefix}-pan`}
            aria-label="Pan waveform"
            type="range"
            min="0"
            max={maxPanStart}
            step={Math.max(1e-5, maxPanStart / 500)}
            value={clamp(view.start, 0, maxPanStart)}
            onChange={(event) => {
              const start = Number(event.target.value);
              setZoomMode('custom');
              setView({ start, end: Math.min(1, start + viewSpan) });
            }}
            className="min-w-0 flex-1 accent-port-accent"
          />
        </label>
      )}

      {/* Equal division presets */}
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-port-text-muted">Divide:</span>
        {DIVIDE_PRESETS.map((count) => {
          const active = count === 1 ? !chopped : chopped && sliceCount === count;
          return (
            <button
              key={count}
              type="button"
              aria-pressed={active}
              className={`port-btn px-2 py-1 text-xs tabular-nums ${active ? 'port-btn-tint' : 'port-btn-secondary'}`}
              onClick={() => handleDivide(count)}
            >
              {count === 1 ? 'Reset (1)' : String(count)}
            </button>
          );
        })}
      </div>

      {/* First key, Use last key, Choke toggle */}
      <div className="flex flex-wrap items-end gap-2">
        <label htmlFor={`${idPrefix}-root`} className="min-w-0">
          <span className="block text-port-text-muted">First key</span>
          <select
            id={`${idPrefix}-root`}
            className="rounded border border-port-border bg-port-bg px-2 py-1.5 text-xs text-port-text"
            value={clamp(root, 0, maxRoot)}
            onChange={(event) => applySample({ ...sample, root: clamp(Number(event.target.value), 0, maxRoot) })}
          >
            {keyOptions.map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="port-btn port-btn-secondary px-2.5 py-1.5 text-xs"
          disabled={effectiveLastMidi === null}
          title={effectiveLastMidi === null ? 'Send a Web MIDI note-on first' : `Set First key to ${midiNoteName(Math.min(effectiveLastMidi, maxRoot))}`}
          onClick={() => {
            if (effectiveLastMidi === null) return;
            applySample({ ...sample, root: clamp(effectiveLastMidi, 0, maxRoot) });
          }}
        >
          {effectiveLastMidi === null ? 'Use last key' : `Use last key (${midiNoteName(effectiveLastMidi)})`}
        </button>
        <label htmlFor={`${idPrefix}-choke`} className="inline-flex min-h-[32px] cursor-pointer items-center gap-1.5 text-port-text">
          <input
            id={`${idPrefix}-choke`}
            type="checkbox"
            checked={!!sample?.choke}
            onChange={(event) => {
              const next = { ...sample };
              if (event.target.checked) next.choke = true;
              else delete next.choke;
              applySample(next);
            }}
          />
          Choke
        </label>
      </div>

      <p className="text-port-text-muted">
        Click a chop to audition · Option-click to split · Drag markers to move · Right-click a marker to merge · Scroll/pinch to zoom.
      </p>
    </div>
  );
}
