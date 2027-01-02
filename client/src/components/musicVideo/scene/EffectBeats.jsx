// Snap a timed shot effect to the score and expand its echoes into individually editable hits.
import { useState } from 'react';
import { measureTrackBeats } from '../../../services/apiTracks.js';
import { MUSIC_VIDEO_SHOT_GLITCH_LIMIT, MUSIC_VIDEO_TRANSITION_LABELS, MUSIC_VIDEO_TRANSITION_STYLES } from '../../../../../server/lib/musicVideo/musicVideoTransitions.js';
import { isWholeShotSignal } from '../../../../../server/lib/musicVideo/signalTuning.js';
import { round3 } from '../../../../../server/lib/primitives/roundNumber.js';
import { selectXsShrinkClass as field } from '../controlClasses.js';

const FPS = 24;

function points(grid, track, start, span, division, bpm, origin) {
  if (grid) {
    const times = division === 0 ? grid.hits : grid.beats;
    return times.flatMap((beat, i) => {
      const next = times[i + 1];
      const n = division && next > beat ? division : 1;
      return Array.from({ length: n }, (_, j) => track.startSec + beat + (j ? (next - beat) * j / n : 0));
    }).filter(t => t < (track.stopSec ?? Infinity)).map(t => t - start);
  }
  if (bpm < 20 || bpm > 300 || !division || origin === '' || Number(origin) < 0) return [];
  const step = 60 / (bpm * division);
  const first = Number(origin) - start;
  const index = Math.ceil((-first - 0.000001) / step);
  return Array.from({ length: Math.ceil(span / step) + 1 }, (_, i) => first + (index + i) * step);
}

// The legacy renderer floors effect starts, while signal tuning rounds them.
// Place each onset on the requested picture frame after millisecond storage.
function alignedHits(glitch, grid, start, span, peak, count, decay) {
  const style = MUSIC_VIDEO_TRANSITION_STYLES[glitch?.style];
  if (!style) return [];
  const length = glitch.lengthSec ? Math.max(1, Math.round(glitch.lengthSec * FPS)) : style.frames.length;
  const lead = peak ? Math.floor((style.lead + 0.5) * length / style.frames.length) : 0;
  const first = Math.round(start * FPS);
  const after = Math.round((start + span) * FPS);
  const frames = [...new Set(grid.map(t => Math.round((start + t) * FPS) - first))]
    .filter(f => f >= lead && f + first < after);
  if (!frames.length) return [];
  const desired = glitch.atSec * FPS + lead;
  const nearest = frames.reduce((a, b) => Math.abs(a - desired) <= Math.abs(b - desired) ? a : b);
  return frames.slice(frames.indexOf(nearest), frames.indexOf(nearest) + count).map((frame, i) => {
    // A preview starts at zero. The film starts on a rounded cut. Pick an
    // offset inside both frame intervals, including after millisecond storage.
    const local = (frame - lead) / FPS;
    const onCut = local + (first / FPS - start);
    const atSec = glitch.style === 'signal-tune'
      ? round3(Math.max(0, (local + onCut) / 2))
      : Math.ceil(Math.max(local, onCut) * 1000 - 1e-6) / 1000;
    const hit = { ...glitch, atSec };
    if (count > 1) {
      delete hit.count;
      delete hit.everySec;
      hit.strength = round3((glitch.strength ?? 1) * (1 - decay / 100) ** i);
    }
    return hit;
  });
}

export default function EffectBeats({ track, scene, span, selected, disabled, onApply }) {
  const [source, setSource] = useState(null);
  const [choice, setChoice] = useState(null);
  const [bpm, setBpm] = useState('');
  const [origin, setOrigin] = useState(String(scene.startSec ?? 0));
  const [division, setDivision] = useState(1);
  const [peak, setPeak] = useState(false);
  const [count, setCount] = useState(1);
  const [decay, setDecay] = useState(25);
  const timed = scene.glitches.map((g, i) => isWholeShotSignal(g) ? -1 : i).filter(i => i >= 0);
  if (!timed.length) return null;
  const index = timed.includes(choice) ? choice : timed.includes(selected) ? selected : timed[0];
  const glitch = scene.glitches[index];
  const limit = MUSIC_VIDEO_SHOT_GLITCH_LIMIT + 1 - scene.glitches.length;
  const total = Math.min(count, limit);
  const start = scene.startSec ?? 0;
  const grid = source?.grid;
  const ticks = points(grid, track, start, span, division, Number(bpm), origin);
  const hits = alignedHits(glitch, ticks, start, span, peak, total, decay);
  const measure = async () => {
    setSource({ loading: true });
    const result = await measureTrackBeats(track.filename, { silent: true }).catch(() => null);
    if (!Array.isArray(result?.beats) || !Array.isArray(result.hits)) {
      setSource({ error: 'Could not read the score. Retry or enter a tempo.' });
    } else if (!result.beats.length && !result.hits.length) {
      setSource({ error: 'No pulse found. Enter a tempo and a beat time.' });
    } else {
      if (!result.beats.length) setDivision(0);
      setSource({ grid: result });
    }
  };
  const apply = () => {
    const next = [...scene.glitches];
    next.splice(index, 1, ...hits);
    onApply(next);
    setCount(1);
  };
  return (
    <details className="rounded border border-port-border p-2">
      <summary className="cursor-pointer font-medium">Snap to beat</summary>
      <fieldset disabled={disabled || source?.loading} className="mt-2 min-w-0 space-y-2">
        {track?.filename && <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="port-studio-btn" onClick={grid ? () => { setSource(null); setDivision(1); } : measure}>
            {grid ? 'Manual tempo' : source?.loading ? 'Finding beats…' : 'Find score beats'}
          </button>
          <span role="status">{source?.error || (grid?.bpm ? `${grid.bpm} BPM` : '')}</span>
        </div>}
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,8rem),1fr))] gap-2 [&_label]:grid [&_label]:gap-1">
          {!grid && <>
            <label>Tempo (BPM)<input type="number" className={field} min="20" max="300" step="any" value={bpm} onChange={e => setBpm(e.target.value)} /></label>
            <label>Beat at (timeline s)<input type="number" className={field} min="0" step="any" value={origin} onChange={e => setOrigin(e.target.value)} /></label>
          </>}
          <label>Timed effect<select className={field} value={index} onChange={e => setChoice(Number(e.target.value))}>
            {timed.map(i => <option key={i} value={i}>{i + 1} · {MUSIC_VIDEO_TRANSITION_LABELS[scene.glitches[i].style]}</option>)}
          </select></label>
          <label>Grid<select className={field} value={division} onChange={e => setDivision(Number(e.target.value))}>
            <option value={1}>Beat</option><option value={2}>Half beat</option><option value={4}>Quarter beat</option>
            {grid && <option value={0}>Audio attacks</option>}
          </select></label>
          <label>Align<select className={field} value={peak ? 'peak' : 'start'} onChange={e => setPeak(e.target.value === 'peak')}>
            <option value="start">Start</option><option value="peak">{glitch.style === 'signal-tune' ? 'Center' : 'Peak'}</option>
          </select></label>
          <label>Hits<select className={field} value={total} onChange={e => setCount(Number(e.target.value))}>
            {Array.from({ length: limit }, (_, i) => <option key={i} value={i + 1}>{i + 1}</option>)}
          </select></label>
          {total > 1 && <label>Decay per hit<select className={field} value={decay} onChange={e => setDecay(Number(e.target.value))}>
            {[0, 10, 25, 50, 75].map(n => <option key={n} value={n}>{n}%</option>)}
          </select></label>}
        </div>
        {total > 1 && <p>Replaces repeats with individually editable effects.</p>}
        <p className="text-port-text-muted" aria-live="polite">{hits.length === total
          ? `Starts in shot · ${hits.map(h => h.atSec.toFixed(3)).join(' · ')} s`
          : !grid && !bpm ? 'Enter a tempo between 20 and 300 BPM.' : 'No room on this grid. Try fewer hits or a smaller division.'}</p>
        <button type="button" className="port-studio-btn" disabled={hits.length !== total} onClick={apply}>Apply timing</button>
      </fieldset>
    </details>
  );
}
