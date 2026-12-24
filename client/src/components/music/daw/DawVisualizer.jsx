/**
 * DawVisualizer — a full-screen, recordable picture of the session as it plays.
 *
 * Every Synth track that sings through Chimera becomes a neon cutaway head in
 * profile: its jaw, tongue, soft palate and lips move with that track's level
 * and the mix's formants, and breath streams from its mouth while it sings.
 * Two voices face each other. Under them run a formant-marked spectrum of the
 * master output and a rack of per-track meters drawn from each Synth track's
 * offline peaks. Record captures the canvas with the master output into a
 * video file, so the picture and its sound come from the same playback.
 */

import { useEffect, useRef, useState } from 'react';
import { Circle, Pause, Play, Square, X } from '../../icons';
import toast from '../../ui/Toast';
import { useEscLayer } from '../../../hooks/useEscLayer.js';
import useFocusTrap from '../../../hooks/useFocusTrap.js';
import { synthBufferKey } from './dawAudioEngine.js';
import { articulation, barBeatAt, formantPeaks, hueOf, recorderMimeType, trackLevelAt, visualizerTracks } from './visualizerScene.js';

const W = 1920;
const H = 1080;
// Each voice gets its own line colour; tongue, lips and breath keep fixed accents.
const VOICE_HUE = { low: 32, high: 278 };
const TONGUE = '#3ff2c8';
const LIPS = '#ff5c9a';

const fmtTime = (sec) => {
  const s = Math.max(0, sec);
  return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
};

/** Stroke with a soft neon bloom: one wide faint pass under one crisp pass. */
function neon(g, path, color, width = 2.5, glow = 14) {
  g.save();
  g.strokeStyle = color;
  g.shadowColor = color;
  g.shadowBlur = glow;
  g.lineWidth = width;
  g.lineJoin = 'round';
  g.lineCap = 'round';
  g.stroke(path);
  g.shadowBlur = 0;
  g.globalAlpha = 0.9;
  g.lineWidth = width * 0.5;
  g.strokeStyle = '#ffffff';
  g.globalAlpha = 0.35;
  g.stroke(path);
  g.restore();
}

function drawBackdrop(g, pulse) {
  g.fillStyle = '#020207';
  g.fillRect(0, 0, W, H);
  const glow = g.createRadialGradient(W / 2, H * 0.42, 60, W / 2, H * 0.42, W * 0.6);
  glow.addColorStop(0, `rgba(40, 20, 70, ${0.55 + pulse * 0.25})`);
  glow.addColorStop(1, 'rgba(2, 2, 7, 0)');
  g.fillStyle = glow;
  g.fillRect(0, 0, W, H);
  g.strokeStyle = 'rgba(120, 140, 255, 0.05)';
  g.lineWidth = 1;
  for (let x = 0; x <= W; x += 48) { g.beginPath(); g.moveTo(x, 0); g.lineTo(x, H); g.stroke(); }
  for (let y = 0; y <= H; y += 48) { g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.stroke(); }
}

/**
 * One cutaway head facing +x in a 420×540 box (jaw hinge at 200,300), drawn at
 * (x, y) with `scale` and mirrored when `facing` is -1. `shape` is from `articulation`.
 */
function drawHead(g, { x, y, scale, facing, hue, shape, level, now, seed }) {
  const line = `hsl(${hue}, 100%, ${62 + level * 18}%)`;
  const dim = `hsla(${hue}, 90%, 60%, 0.35)`;
  const jawAngle = shape.jaw * 0.32;
  g.save();
  g.translate(x, y + Math.sin(now / 900 + seed) * 4);
  g.scale(scale * facing, scale);
  g.translate(-210, -280);

  // Breathing glow of the airway: brighter the louder the voice.
  const air = g.createRadialGradient(260, 340, 4, 260, 340, 140);
  air.addColorStop(0, `hsla(${hue}, 100%, 60%, ${0.08 + level * 0.45})`);
  air.addColorStop(1, `hsla(${hue}, 100%, 50%, 0)`);
  g.fillStyle = air;
  g.fillRect(150, 220, 240, 260);

  // Skull, brow, nose and upper lip — fixed.
  const skull = new Path2D();
  skull.moveTo(70, 540);
  skull.bezierCurveTo(60, 470, 30, 400, 38, 300);
  skull.bezierCurveTo(44, 130, 150, 34, 245, 40);
  skull.bezierCurveTo(320, 46, 352, 110, 350, 170);
  skull.bezierCurveTo(350, 190, 358, 196, 352, 214);
  skull.lineTo(396, 268);
  skull.bezierCurveTo(400, 278, 384, 286, 362, 286);
  skull.bezierCurveTo(366, 296, 372, 306, 368, 322);
  neon(g, skull, line, 3, 18);
  // Inner skull and cavities.
  const inner = new Path2D();
  inner.moveTo(70, 300);
  inner.bezierCurveTo(74, 160, 160, 74, 245, 78);
  inner.bezierCurveTo(305, 82, 326, 130, 322, 186);
  neon(g, inner, dim, 1.5, 6);
  const sinus = new Path2D();
  for (const [yy, w] of [[236, 70], [252, 86], [268, 74]]) { sinus.moveTo(262, yy); sinus.quadraticCurveTo(262 + w / 2, yy - 10, 262 + w, yy); }
  neon(g, sinus, dim, 1.5, 6);
  // Spine.
  const spine = new Path2D();
  for (let i = 0; i < 6; i += 1) spine.roundRect(112, 330 + i * 36, 40, 28, 8);
  neon(g, spine, dim, 1.5, 6);

  // Hard palate and the soft palate, which lifts while the voice sings.
  const palate = new Path2D();
  palate.moveTo(338, 304);
  palate.bezierCurveTo(300, 298, 262, 296, 236, 300);
  const velumTip = [212 - shape.velum * 6, 318 + shape.velum * 18];
  palate.quadraticCurveTo(220, 302, velumTip[0], velumTip[1]);
  neon(g, palate, line, 2.5, 12);
  // Back wall of the throat down to the larynx.
  const pharynx = new Path2D();
  pharynx.moveTo(196, 296);
  pharynx.bezierCurveTo(186, 360, 190, 420, 196, 470);
  pharynx.moveTo(222, 452);
  pharynx.roundRect(206, 452, 30, 22, 5);
  neon(g, pharynx, dim, 2, 8);
  // Upper teeth.
  const teeth = new Path2D();
  teeth.moveTo(344, 306); teeth.lineTo(346, 322); teeth.moveTo(334, 305); teeth.lineTo(335, 319);
  neon(g, teeth, '#f4f1ff', 2, 6);

  // Jaw, lower lip, lower teeth and tongue all hinge at the jaw joint.
  g.save();
  g.translate(200, 300);
  g.rotate(jawAngle);
  g.translate(-200, -300);
  const jaw = new Path2D();
  jaw.moveTo(368, 338);
  jaw.bezierCurveTo(372, 352, 362, 364, 360, 372);
  jaw.bezierCurveTo(372, 386, 366, 404, 344, 410);
  jaw.bezierCurveTo(300, 418, 252, 404, 222, 378);
  jaw.bezierCurveTo(206, 362, 200, 330, 200, 300);
  neon(g, jaw, line, 3, 18);
  const lowTeeth = new Path2D();
  lowTeeth.moveTo(342, 340); lowTeeth.lineTo(344, 326); lowTeeth.moveTo(332, 341); lowTeeth.lineTo(333, 328);
  neon(g, lowTeeth, '#f4f1ff', 2, 6);
  // Tongue: root low in the throat, dorsum rising with height, tip pushed forward with front.
  const th = shape.tongueHeight;
  const tf = shape.tongueFront;
  const tongue = new Path2D();
  tongue.moveTo(214, 410);
  tongue.bezierCurveTo(212, 360, 228 + tf * 30, 334 - th * 28, 262 + tf * 34, 330 - th * 24);
  tongue.bezierCurveTo(296 + tf * 20, 328 - th * 14, 318 + tf * 10, 334 - th * 6, 328 + tf * 6, 338);
  tongue.bezierCurveTo(312, 350, 270, 360, 240, 392);
  neon(g, tongue, TONGUE, 2.5, 16);
  // Lower lip.
  const lowLip = new Path2D();
  lowLip.moveTo(352, 336);
  lowLip.quadraticCurveTo(372 + shape.lips * 10, 338, 368, 352);
  neon(g, lowLip, LIPS, 3, 16);
  g.restore();

  // Upper lip pouts forward as the lips round.
  const upLip = new Path2D();
  upLip.moveTo(352, 330);
  upLip.quadraticCurveTo(372 + shape.lips * 12, 328, 368, 318);
  neon(g, upLip, LIPS, 3, 16);
  // Front of the neck follows the jaw a little.
  const neck = new Path2D();
  neck.moveTo(300, 418 + shape.jaw * 30);
  neck.bezierCurveTo(286, 450, 282, 500, 284, 540);
  neon(g, neck, line, 3, 14);
  g.restore();
  // Where the breath leaves the mouth, in canvas coordinates.
  return { mouthX: x + (372 - 210) * scale * facing, mouthY: y + (334 - 280 + shape.jaw * 30) * scale };
}

function drawSpectrum(g, freq, sampleRate, fftSize, formants, box) {
  const { x, y, w, h } = box;
  const lo = Math.log10(80);
  const hi = Math.log10(9000);
  const px = (f) => x + ((Math.log10(f) - lo) / (hi - lo)) * w;
  const binHz = sampleRate / fftSize;
  g.save();
  g.strokeStyle = 'rgba(150, 160, 255, 0.12)';
  g.lineWidth = 1;
  g.font = '500 15px ui-monospace, SFMono-Regular, Menlo, monospace';
  g.fillStyle = 'rgba(190, 200, 255, 0.45)';
  g.textAlign = 'center';
  for (const f of [100, 250, 500, 1000, 2000, 4000, 8000]) {
    g.beginPath(); g.moveTo(px(f), y); g.lineTo(px(f), y + h); g.stroke();
    g.fillText(f >= 1000 ? `${f / 1000}k` : String(f), px(f), y + h + 22);
  }
  const curve = new Path2D();
  for (let i = 0; i <= 240; i += 1) {
    const f = 10 ** (lo + (i / 240) * (hi - lo));
    const v = (freq[Math.min(freq.length - 1, Math.round(f / binHz))] ?? 0) / 255;
    const yy = y + h - v * h;
    if (i === 0) curve.moveTo(px(f), yy); else curve.lineTo(px(f), yy);
  }
  neon(g, curve, '#ffc15e', 2.5, 14);
  formants.forEach((f, i) => {
    if (!f) return;
    const v = (freq[Math.round(f / binHz)] ?? 0) / 255;
    const fx = px(f);
    const fy = y + h - v * h;
    g.fillStyle = '#ffe3a8';
    g.beginPath(); g.moveTo(fx, fy - 8); g.lineTo(fx - 7, fy - 20); g.lineTo(fx + 7, fy - 20); g.closePath(); g.fill();
    g.fillText(`F${i + 1} ${f}`, fx, fy - 28);
  });
  g.restore();
}

function drawRack(g, tracks, position, playing, box) {
  const { x, y, w, h } = box;
  const rows = tracks.filter((track) => !track.voice);
  if (!rows.length) return;
  const lines = rows.length > 16 ? 3 : 2;
  const cols = Math.ceil(rows.length / lines);
  const cw = w / cols;
  const chars = Math.max(4, Math.floor((cw - 10) / 8.6));
  g.save();
  g.font = '500 14px ui-monospace, SFMono-Regular, Menlo, monospace';
  rows.forEach((track, i) => {
    const level = trackLevelAt(track, position, playing);
    const cx = x + (i % cols) * cw;
    const cy = y + Math.floor(i / cols) * (h / lines);
    const hue = hueOf(track.name);
    g.fillStyle = `hsla(${hue}, 70%, 78%, ${0.35 + level * 0.6})`;
    g.textAlign = 'left';
    g.fillText(track.name.length > chars ? `${track.name.slice(0, chars - 1)}…` : track.name, cx, cy + 14);
    g.fillStyle = 'rgba(255,255,255,0.06)';
    g.fillRect(cx, cy + 22, cw - 16, 6);
    g.shadowColor = `hsl(${hue}, 100%, 60%)`;
    g.shadowBlur = 10 * level;
    g.fillStyle = `hsl(${hue}, 100%, ${55 + level * 20}%)`;
    g.fillRect(cx, cy + 22, (cw - 16) * level, 6);
    g.shadowBlur = 0;
  });
  g.restore();
}

/** Breath particles: spawned at a singing mouth, drifting out and fading. */
function stepBreath(g, particles, dt) {
  g.save();
  g.globalCompositeOperation = 'lighter';
  for (let i = particles.length - 1; i >= 0; i -= 1) {
    const p = particles[i];
    p.age += dt;
    if (p.age > p.life) { particles.splice(i, 1); continue; }
    p.x += p.vx * dt;
    p.y += p.vy * dt + Math.sin(p.age * 6 + p.seed) * 0.4;
    const k = 1 - p.age / p.life;
    g.fillStyle = `hsla(${p.hue}, 100%, 70%, ${k * 0.5})`;
    g.beginPath(); g.arc(p.x, p.y, 1.5 + (1 - k) * 4, 0, Math.PI * 2); g.fill();
  }
  g.restore();
}

export default function DawVisualizer({ session, engine, controls, transport, live, sources, onClose }) {
  const dialogRef = useRef(null);
  const playRef = useRef(null);
  const canvasRef = useRef(null);
  const recorderRef = useRef(null);
  useFocusTrap(true, dialogRef, { initialFocusRef: playRef });
  const [recording, setRecording] = useState(false);
  const [closeRefused, setCloseRefused] = useState(0); // How often Escape or Close was pressed during the current recording.
  const close = () => { if (recorderRef.current) setCloseRefused((count) => count + 1); else onClose(); };
  useEscLayer(true, close);
  const stateRef = useRef({});
  stateRef.current = { session, engine, playing: transport.playing, live, sources };

  useEffect(() => {
    const canvas = canvasRef.current;
    const g = canvas.getContext('2d');
    let freq = new Uint8Array(1024);
    let frame = 0;
    let last = performance.now();
    let smoothed = new Map();
    const particles = [];
    const draw = () => {
      const { session: s, engine: e, playing, live: l, sources: src } = stateRef.current;
      const now = performance.now();
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      const position = e?.position?.() ?? 0;
      const analyser = e?.analyser?.();
      const sampleRate = analyser?.context?.sampleRate ?? 48000;
      const fftSize = analyser?.fftSize ?? 2048;
      if (analyser) {
        if (freq.length !== analyser.frequencyBinCount) freq = new Uint8Array(analyser.frequencyBinCount);
        analyser.getByteFrequencyData(freq);
      } else freq.fill(0);
      const formants = formantPeaks(freq, sampleRate, fftSize);
      const { bar, beat, phase } = barBeatAt(position, s?.bpm, s?.timeSignature?.[0] ?? 4);
      const pulse = Math.max(0, 1 - phase * 4);
      drawBackdrop(g, pulse);

      const tracks = visualizerTracks(s, l, src, synthBufferKey);
      const voices = tracks.filter((track) => track.voice);
      const next = new Map();
      const n = voices.length;
      voices.forEach((track, i) => {
        const raw = trackLevelAt(track, position, playing);
        const prev = smoothed.get(track.key) ?? 0;
        const level = raw > prev ? prev + (raw - prev) * 0.55 : prev + (raw - prev) * 0.2;
        next.set(track.key, level);
        // Two voices face each other across the centre; more spread out in pairs.
        const facing = n === 1 ? 1 : (i % 2 === 0 ? 1 : -1);
        const pair = Math.floor(i / 2);
        const pairs = Math.ceil(n / 2);
        const scale = n <= 2 ? 1.05 : Math.max(0.55, 1.05 - pairs * 0.18);
        const spread = n === 1 ? -380 : facing * -(470 - pair * 40);
        const x = W / 2 + spread;
        const y = 400 + (pairs > 1 ? (pair - (pairs - 1) / 2) * 300 * scale : 0);
        const hue = VOICE_HUE[track.voice] + (pair * 40);
        const shape = articulation(level, formants);
        const mouth = drawHead(g, { x, y, scale, facing, hue, shape, level, now, seed: i * 2.1 });
        if (level > 0.08 && particles.length < 900) {
          for (let k = 0; k < Math.round(level * 6); k += 1) {
            particles.push({
              x: mouth.mouthX, y: mouth.mouthY, vx: facing * (120 + Math.random() * 220 * level), vy: (Math.random() - 0.5) * 60,
              age: 0, life: 1.2 + Math.random() * 1.2, hue: hue + 20, seed: Math.random() * 6,
            });
          }
        }
        g.textAlign = facing > 0 ? 'left' : 'right';
        g.font = '600 24px ui-monospace, SFMono-Regular, Menlo, monospace';
        g.fillStyle = `hsla(${hue}, 100%, 75%, ${0.55 + level * 0.45})`;
        g.fillText(track.name, x - facing * 200 * scale, y + 300 * scale);
      });
      smoothed = next;
      stepBreath(g, particles, dt);

      drawSpectrum(g, freq, sampleRate, fftSize, formants, { x: 160, y: 800, w: 900, h: 170 });
      drawRack(g, tracks, position, playing, { x: 1130, y: 790, w: 680, h: 200 });

      g.textAlign = 'left';
      g.fillStyle = 'rgba(240, 236, 255, 0.95)';
      g.font = '300 46px ui-sans-serif, system-ui, sans-serif';
      g.fillText((s?.title || 'Untitled session').toUpperCase(), 72, 92);
      g.font = '500 24px ui-monospace, SFMono-Regular, Menlo, monospace';
      g.fillStyle = 'rgba(255, 200, 120, 0.85)';
      g.fillText(`${fmtTime(position)}   BAR ${bar}.${beat}   ${s?.bpm ?? ''} BPM`, 74, 134);
      g.textAlign = 'right';
      g.fillStyle = 'rgba(235, 225, 255, 0.4)';
      g.font = '500 20px ui-sans-serif, system-ui, sans-serif';
      g.fillText('PORTOS DAW', W - 72, 92);
      // Beat tick in the corner.
      g.fillStyle = `rgba(255, 193, 94, ${0.2 + pulse * 0.8})`;
      g.beginPath(); g.arc(W - 82, 128, 8 + pulse * 4, 0, Math.PI * 2); g.fill();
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
    let audio = null;
    let video = null;
    const releaseCapture = () => {
      audio?.release();
      for (const source of [video, audio?.stream]) source?.getTracks().forEach((track) => track.stop());
    };
    const chunks = [];
    let rec;
    // Capture setup throws on an encoder or audio device the browser refuses, and `onstop` never runs then.
    try {
      audio = engine?.captureStream?.() ?? null;
      video = canvas.captureStream(30);
      const stream = new MediaStream([...video.getVideoTracks(), ...(audio?.stream.getAudioTracks() ?? [])]);
      rec = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 12_000_000, audioBitsPerSecond: 256_000 });
      rec.start(1000);
    } catch (err) {
      releaseCapture();
      toast.error(`Could not start recording: ${err?.message || 'the browser refused the video encoder'}`);
      return;
    }
    rec.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data); };
    rec.onstop = () => {
      releaseCapture();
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
    setCloseRefused(0);
    setRecording(true);
    if (!transport.playing) controls?.start?.();
  };

  // Closing mid-recording still saves what was captured.
  useEffect(() => () => stopRecording(), []);

  return (
    // A mouse press leaves focus on Play/Pause, so Space stays play and pause while recording too.
    <div ref={dialogRef} onMouseDown={(event) => event.preventDefault()} className="fixed inset-0 z-50 always-dark flex flex-col bg-black" role="dialog" aria-modal="true" aria-label="DAW visualizer">
      <div className="flex min-h-0 flex-1 items-center justify-center">
        <canvas ref={canvasRef} width={W} height={H} role="img" aria-label="Song visualizer" className="max-h-full max-w-full" style={{ aspectRatio: '16 / 9' }} />
      </div>
      {/* The key makes each press announce it again. */}
      {recording && closeRefused > 0 && <p key={closeRefused} role="alert" className="px-2 pt-2 text-center text-sm text-port-warning">Recording. Press Stop recording to save the video first.</p>}
      <div className="flex items-center justify-center gap-2 p-2 text-sm">
        <button ref={playRef} type="button" className="port-studio-btn" onClick={() => (transport.playing ? controls?.pause?.() : (transport.paused ? controls?.resume?.() : controls?.start?.()))}>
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
        <button type="button" className="port-studio-btn min-h-[44px] min-w-[44px]" aria-disabled={recording} onClick={close} aria-label="Close visualizer">
          <X className="h-3.5 w-3.5" aria-hidden="true" /> Close
        </button>
      </div>
    </div>
  );
}
