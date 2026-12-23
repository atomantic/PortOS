/**
 * DawVisualizer — a full-screen, recordable picture of the session as it plays.
 *
 * Drawn on one 1920×1080 canvas from what the DAW already has: the master
 * analyser (spectrum ring), the transport position (beat grid and clock) and
 * each Synth track's offline peaks (one pulse bar per track). Every Synth
 * track that sings through Chimera gets a head whose mouth opens with that
 * track's level. Record captures the canvas with the master output into a
 * WebM file, so the video and its sound come from the same playback.
 */

import { useEffect, useRef, useState } from 'react';
import { Circle, Pause, Play, Square, X } from '../../icons';
import toast from '../../ui/Toast';
import { synthBufferKey } from './dawAudioEngine.js';
import { barBeatAt, envelopeAt, hueOf, recorderMimeType, visualizerTracks } from './visualizerScene.js';

const W = 1920;
const H = 1080;
const HORIZON = H * 0.56;

const fmtTime = (sec) => {
  const s = Math.max(0, sec);
  return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
};

function drawBackdrop(g, t, pulse) {
  const sky = g.createLinearGradient(0, 0, 0, HORIZON);
  sky.addColorStop(0, '#05030d');
  sky.addColorStop(1, '#1a0b2e');
  g.fillStyle = sky;
  g.fillRect(0, 0, W, HORIZON);
  const ground = g.createLinearGradient(0, HORIZON, 0, H);
  ground.addColorStop(0, '#120720');
  ground.addColorStop(1, '#030208');
  g.fillStyle = ground;
  g.fillRect(0, HORIZON, W, H - HORIZON);
  // A floor grid that travels one cell per beat.
  g.save();
  g.strokeStyle = `rgba(90, 200, 255, ${0.18 + pulse * 0.25})`;
  g.lineWidth = 1.5;
  for (let i = 0; i < 14; i += 1) {
    const z = (i + (1 - t)) / 14;
    const y = HORIZON + (H - HORIZON) * z * z;
    g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.stroke();
  }
  for (let i = -16; i <= 16; i += 1) {
    g.beginPath(); g.moveTo(W / 2 + i * 22, HORIZON); g.lineTo(W / 2 + i * 260, H); g.stroke();
  }
  g.restore();
  g.fillStyle = `rgba(120, 220, 255, ${0.35 + pulse * 0.4})`;
  g.fillRect(0, HORIZON - 1, W, 2);
}

function drawSpectrum(g, freq, cx, cy, radius, hueShift) {
  const n = 96;
  const usable = Math.floor(freq.length * 0.7);
  g.save();
  g.translate(cx, cy);
  for (let i = 0; i < n; i += 1) {
    // Log-spaced bins so the bass does not take the whole ring.
    const bin = Math.min(usable - 1, Math.floor(Math.pow(usable, i / n)));
    const v = freq[bin] / 255;
    const len = 12 + v * radius * 0.9;
    const a = (i / n) * Math.PI * 2 - Math.PI / 2;
    g.strokeStyle = `hsla(${(hueShift + i * 3) % 360}, 90%, ${45 + v * 25}%, ${0.35 + v * 0.65})`;
    g.lineWidth = 7;
    g.lineCap = 'round';
    g.beginPath();
    g.moveTo(Math.cos(a) * radius, Math.sin(a) * radius);
    g.lineTo(Math.cos(a) * (radius + len), Math.sin(a) * (radius + len));
    g.stroke();
  }
  g.restore();
}

/** A singing head: a rounded screen-face with an antenna, eyes that blink and a mouth that opens with its level. */
function drawHead(g, x, y, size, level, hue, voice, name, now, seed) {
  const s = size;
  g.save();
  g.translate(x, y + Math.sin(now / 420 + seed) * 6 - level * 10);
  g.rotate(Math.sin(now / 900 + seed) * 0.04 + (level - 0.3) * 0.05);
  g.shadowColor = `hsla(${hue}, 100%, 60%, ${0.3 + level * 0.7})`;
  g.shadowBlur = 20 + level * 50;
  // Antenna
  g.strokeStyle = `hsl(${hue}, 70%, 70%)`;
  g.lineWidth = 4;
  g.beginPath(); g.moveTo(0, -s * 0.62); g.lineTo(0, -s * 0.82); g.stroke();
  g.fillStyle = `hsl(${hue}, 100%, ${55 + level * 30}%)`;
  g.beginPath(); g.arc(0, -s * 0.86, 7 + level * 6, 0, Math.PI * 2); g.fill();
  // Face
  const fw = voice === 'high' ? s * 0.9 : s;
  const fh = voice === 'high' ? s * 1.15 : s * 1.1;
  g.fillStyle = `hsl(${hue}, 45%, 16%)`;
  g.strokeStyle = `hsl(${hue}, 85%, ${55 + level * 20}%)`;
  g.lineWidth = 5;
  g.beginPath();
  g.roundRect(-fw / 2, -fh * 0.55, fw, fh, voice === 'high' ? fw * 0.45 : fw * 0.22);
  g.fill(); g.stroke();
  g.shadowBlur = 0;
  // Eyes
  const blink = ((now / 1000 + seed * 1.7) % 4.2) < 0.12 ? 0.12 : 1;
  g.fillStyle = `hsl(${hue}, 100%, 85%)`;
  for (const side of [-1, 1]) {
    g.beginPath();
    g.ellipse(side * fw * 0.2, -fh * 0.15, fw * 0.07, fw * 0.09 * blink, 0, 0, Math.PI * 2);
    g.fill();
  }
  // Mouth
  const open = Math.min(1, level * 1.6);
  const mw = fw * (0.34 - open * 0.08);
  const mh = 4 + open * fh * 0.28;
  g.fillStyle = '#05030a';
  g.strokeStyle = `hsl(${hue}, 90%, 70%)`;
  g.lineWidth = 3;
  g.beginPath();
  g.ellipse(0, fh * 0.2, mw / 2, mh / 2, 0, 0, Math.PI * 2);
  g.fill(); g.stroke();
  if (open > 0.2) {
    g.fillStyle = `hsla(${(hue + 330) % 360}, 80%, 60%, ${open})`;
    g.beginPath(); g.ellipse(0, fh * 0.2 + mh * 0.22, mw * 0.28, mh * 0.18, 0, 0, Math.PI * 2); g.fill();
  }
  g.restore();
  g.fillStyle = `hsla(${hue}, 80%, 80%, 0.85)`;
  g.font = '600 26px ui-monospace, SFMono-Regular, Menlo, monospace';
  g.textAlign = 'center';
  g.fillText(name, x, y + s * 0.95);
}

function drawTrackBars(g, tracks, position) {
  const others = tracks.filter((track) => !track.voice);
  if (!others.length) return;
  const gap = 10;
  const left = 80;
  const bw = Math.min(70, (W - left * 2 - gap * (others.length - 1)) / others.length);
  const total = bw * others.length + gap * (others.length - 1);
  const x0 = (W - total) / 2;
  const base = H - 70;
  g.textAlign = 'center';
  g.font = '500 15px ui-monospace, SFMono-Regular, Menlo, monospace';
  others.forEach((track, i) => {
    const level = envelopeAt(track.peaks, position, track.seconds);
    const hue = hueOf(track.name);
    const h = 8 + level * 240;
    const x = x0 + i * (bw + gap);
    const grad = g.createLinearGradient(0, base - h, 0, base);
    grad.addColorStop(0, `hsla(${hue}, 100%, 70%, ${0.4 + level * 0.6})`);
    grad.addColorStop(1, `hsla(${hue}, 90%, 40%, 0.25)`);
    g.fillStyle = grad;
    g.fillRect(x, base - h, bw, h);
    g.fillStyle = `hsla(${hue}, 70%, 80%, ${0.45 + level * 0.5})`;
    g.fillText(track.name.slice(0, 9), x + bw / 2, base + 26);
  });
}

export default function DawVisualizer({ session, engine, controls, transport, live, sources, onClose }) {
  const canvasRef = useRef(null);
  const recorderRef = useRef(null);
  const [recording, setRecording] = useState(false);
  const stateRef = useRef({});
  stateRef.current = { session, engine, live, sources };

  useEffect(() => {
    const canvas = canvasRef.current;
    const g = canvas.getContext('2d');
    let freq = new Uint8Array(1024);
    let frame = 0;
    let smoothed = new Map();
    const draw = () => {
      const { session: s, engine: e, live: l, sources: src } = stateRef.current;
      const now = performance.now();
      const position = e?.position?.() ?? 0;
      const analyser = e?.analyser?.();
      if (analyser) {
        if (freq.length !== analyser.frequencyBinCount) freq = new Uint8Array(analyser.frequencyBinCount);
        analyser.getByteFrequencyData(freq);
      } else freq.fill(0);
      const bass = (freq[1] + freq[2] + freq[3] + freq[4]) / (4 * 255);
      const { bar, beat, phase } = barBeatAt(position, s?.bpm, s?.timeSignature?.[0] ?? 4);
      const pulse = Math.max(0, 1 - phase * 3) * 0.6 + bass * 0.4;
      drawBackdrop(g, phase, pulse);
      const hueShift = (position * 12) % 360;
      drawSpectrum(g, freq, W / 2, HORIZON - 140, 150 + bass * 30, 190 + hueShift);

      const tracks = visualizerTracks(s, l, src, synthBufferKey);
      const voices = tracks.filter((track) => track.voice);
      const next = new Map();
      voices.forEach((track, i) => {
        const raw = envelopeAt(track.peaks, position, track.seconds);
        const prev = smoothed.get(track.key) ?? 0;
        const level = raw > prev ? prev + (raw - prev) * 0.6 : prev + (raw - prev) * 0.25;
        next.set(track.key, level);
        const slot = voices.length === 1 ? 0.5 : i / (voices.length - 1);
        const x = W * (0.16 + slot * 0.68);
        const size = voices.length > 4 ? 150 : 200;
        drawHead(g, x, HORIZON - 150 + (i % 2) * 30, size, level, hueOf(track.name), track.voice, track.name, now, i * 2.3);
      });
      smoothed = next;
      drawTrackBars(g, tracks, position);

      g.textAlign = 'left';
      g.fillStyle = 'rgba(235, 225, 255, 0.92)';
      g.font = '700 44px ui-sans-serif, system-ui, sans-serif';
      g.fillText(s?.title || 'Untitled session', 70, 90);
      g.font = '500 26px ui-monospace, SFMono-Regular, Menlo, monospace';
      g.fillStyle = 'rgba(170, 220, 255, 0.85)';
      g.fillText(`${fmtTime(position)}  ·  bar ${bar}.${beat}  ·  ${s?.bpm ?? ''} BPM`, 72, 134);
      g.textAlign = 'right';
      g.fillStyle = 'rgba(235, 225, 255, 0.45)';
      g.font = '600 22px ui-sans-serif, system-ui, sans-serif';
      g.fillText('PortOS DAW', W - 70, 90);
      frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, []);

  const stopRecording = () => {
    const rec = recorderRef.current;
    if (rec && rec.state !== 'inactive') rec.stop();
  };

  const startRecording = () => {
    const canvas = canvasRef.current;
    const mimeType = recorderMimeType();
    if (!canvas.captureStream || !mimeType) {
      toast.error('This browser cannot record the visualizer.');
      return;
    }
    const audio = engine?.captureStream?.() ?? null;
    const stream = new MediaStream([...canvas.captureStream(30).getVideoTracks(), ...(audio?.stream.getAudioTracks() ?? [])]);
    const chunks = [];
    const rec = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 12_000_000, audioBitsPerSecond: 256_000 });
    rec.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data); };
    rec.onstop = () => {
      audio?.release();
      stream.getTracks().forEach((track) => track.stop());
      recorderRef.current = null;
      setRecording(false);
      const blob = new Blob(chunks, { type: mimeType.split(';')[0] });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const ext = mimeType.startsWith('video/mp4') ? 'mp4' : 'webm';
      a.href = url;
      a.download = `${(session?.title || 'session').replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '') || 'session'}-visualizer.${ext}`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    };
    recorderRef.current = rec;
    rec.start(1000);
    setRecording(true);
    if (!transport.playing) controls?.start?.();
  };

  // The parent passes a fresh `onClose` each render: read it through a ref so
  // these listeners (and the unmount stop below) are set up once, not per render.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    const onKey = (event) => { if (event.key === 'Escape' && !recorderRef.current) onCloseRef.current(); };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      // Closing mid-recording still saves what was captured.
      const rec = recorderRef.current;
      if (rec && rec.state !== 'inactive') rec.stop();
    };
  }, []);

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-black" role="dialog" aria-modal="true" aria-label="DAW visualizer">
      <div className="flex min-h-0 flex-1 items-center justify-center">
        <canvas ref={canvasRef} width={W} height={H} className="max-h-full max-w-full" style={{ aspectRatio: '16 / 9' }} />
      </div>
      <div className="flex items-center justify-center gap-2 bg-black/80 p-2 text-sm text-white">
        <button type="button" className="port-studio-btn" onClick={() => (transport.playing ? controls?.pause?.() : (transport.paused ? controls?.resume?.() : controls?.start?.()))}>
          {transport.playing ? <Pause className="h-3.5 w-3.5" aria-hidden="true" /> : <Play className="h-3.5 w-3.5" aria-hidden="true" />}
          {transport.playing ? 'Pause' : 'Play'}
        </button>
        {recording ? (
          <button type="button" className="port-studio-btn" onClick={stopRecording}>
            <Square className="h-3.5 w-3.5 text-port-error" aria-hidden="true" /> Stop recording
          </button>
        ) : (
          <button type="button" className="port-studio-btn" onClick={startRecording}>
            <Circle className="h-3.5 w-3.5 text-port-error" aria-hidden="true" /> Record video
          </button>
        )}
        <button type="button" className="port-studio-btn" disabled={recording} onClick={onClose} aria-label="Close visualizer">
          <X className="h-3.5 w-3.5" aria-hidden="true" /> Close
        </button>
      </div>
    </div>
  );
}
