/**
 * Film motion-reference check (#25205): the rehearsal and a take at the same start, action and end times, between the
 * last frame before the shot and the first frame after it, with the stills the take was asked to follow. Reads saved
 * media only. A shot flipped for the cut is flipped here too, so screen direction and eyelines read as they will play.
 */
import { useEffect, useId, useRef, useState } from 'react';
import MediaImage from '../../MediaImage.jsx';
import { filmDefaultTake } from '../../../lib/filmScript.js';
import { filmShotSourceWindow } from '../../../../../server/lib/film/retime/shotSourceWindow.js';

const LAST_FRAME = 0.04;
// A browser shows the frame whose interval holds the seek time, so seek to the middle of it, not its first instant.
const HALF_FRAME = 0.5 / 24;
const seconds = (value) => `${Math.round(value * 100) / 100} s`;
const videoUrl = (filename) => `/data/videos/${encodeURIComponent(filename)}`;

/** `need` is how long the clip must be; a shorter one is reported. */
function VideoFrame({ src, at, need = at, label, mirrored }) {
  const ref = useRef(null);
  const [length, setLength] = useState(null);
  const [failed, setFailed] = useState(false);
  const time = typeof at === 'function' ? (length === null ? 0 : at(length)) : at;
  useEffect(() => {
    if (length !== null && ref.current) ref.current.currentTime = Math.max(0, Math.min(time, length - LAST_FRAME));
  }, [time, length]);
  if (failed) return <p role="status" className="p-2 text-xs text-port-warning">Media unavailable</p>;
  return (
    <>
      <video ref={ref} src={src} aria-label={label} muted playsInline preload="auto" onError={() => setFailed(true)}
        onLoadedMetadata={(event) => setLength(event.currentTarget.duration)} style={mirrored ? { transform: 'scaleX(-1)' } : undefined}
        className="h-24 w-full rounded bg-black object-contain" />
      {length !== null && need > length + LAST_FRAME && <span className="block text-[11px] text-port-warning">This clip ends at {seconds(length)}.</span>}
    </>
  );
}

function CutFrame({ scene, settings, edge }) {
  const take = scene && filmDefaultTake(scene);
  if (!take) return <p className="p-2 text-xs text-port-text-muted">{scene ? 'This shot has no picture.' : 'No shot here.'}</p>;
  const label = edge === 'before' ? `Last frame of ${scene.sceneId}` : `First frame of ${scene.sceneId}`;
  const style = settings?.mirror ? { transform: 'scaleX(-1)' } : undefined;
  if (!take.video) return <img src={`/data/images/${encodeURIComponent(take.filename)}`} alt={label} style={style} className="h-24 w-full rounded bg-black object-contain" />;
  const cutFrame = (durationSec) => {
    const window = filmShotSourceWindow(scene, settings, { durationSec });
    return (edge === 'before' ? window.lastFrameSec : window.firstFrameSec) + HALF_FRAME;
  };
  const window = filmShotSourceWindow(scene, settings);
  return <VideoFrame src={videoUrl(take.filename)} label={label} mirrored={settings?.mirror === true}
    at={cutFrame} need={(edge === 'before') !== window.reversed ? window.requiredEndSec : window.startSec} />;
}

/** `clips` are the shot's clip takes `[{ filename, label }]`; `run` is the finished request a take came from, if any. */
export default function FilmReferenceFrames({ source, clips, runs, length, cut, guides }) {
  const fieldId = useId();
  const others = clips.filter((clip) => clip.filename !== source);
  const [picked, setPicked] = useState(null);
  const [action, setAction] = useState(null);
  const take = others.find((clip) => clip.filename === picked) ?? others.at(-1);
  if (!take) return null;
  const run = runs.find((item) => item.filename === take.filename);
  const at = action ?? length / 2;
  const mirrored = cut.settings[cut.shotId]?.mirror === true;
  const columns = [['Start', 0], ['Action', at], ['End', Math.max(0, length - LAST_FRAME)]];
  return (
    <section aria-label="Compare with the rehearsal" className="space-y-2 rounded border border-port-border p-3">
      <h3 className="font-medium">Compare with the rehearsal</h3>
      <p className="text-xs text-port-text-muted">Count the people, then check who holds each mark, screen direction and eyelines against the shots on both sides, including a reverse after the cut. Do this before using any frame of the take elsewhere.</p>
      <div className="flex flex-wrap items-end gap-3">
        <label htmlFor={`${fieldId}-take`} className="block space-y-1 text-xs">
          <span className="font-medium">Take</span>
          <select id={`${fieldId}-take`} className="block min-h-11 max-w-full rounded border border-port-border bg-port-bg px-2" value={take.filename} onChange={(event) => setPicked(event.target.value)}>
            {others.map((clip) => <option key={clip.filename} value={clip.filename}>{clip.label}</option>)}
          </select>
        </label>
        <label htmlFor={`${fieldId}-action`} className="min-w-40 flex-1 space-y-1 text-xs">
          <span className="font-medium">Action frame at {seconds(at)}</span>
          <input id={`${fieldId}-action`} type="range" className="block w-full" min={0} max={length} step={0.04} value={at} onChange={(event) => setAction(event.target.valueAsNumber)} />
        </label>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[32rem] table-fixed text-left text-xs">
          <thead><tr><th scope="col" className="w-20 font-medium">Clip</th><th scope="col">Before the cut</th>{columns.map(([name]) => <th key={name} scope="col">{name}</th>)}<th scope="col">After the cut</th></tr></thead>
          <tbody>
            {[['Rehearsal', source], ['Take', take.filename]].map(([name, filename], row) => (
              <tr key={name} className="align-top">
                <th scope="row" className="font-medium">{name}</th>
                {row === 0 && <td rowSpan={2} className="p-1 align-middle"><CutFrame scene={cut.previous} settings={cut.settings[cut.previous?.sceneId]} edge="before" /></td>}
                {columns.map(([column, time]) => <td key={column} className="p-1"><VideoFrame key={filename} src={videoUrl(filename)} at={time} label={`${name}, ${column.toLowerCase()}`} mirrored={mirrored} /></td>)}
                {row === 0 && <td rowSpan={2} className="p-1 align-middle"><CutFrame scene={cut.next} settings={cut.settings[cut.next?.sceneId]} edge="after" /></td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {mirrored && <p className="text-xs text-port-text-muted">This shot is mirrored in the cut, so both clips are shown mirrored.</p>}
      {run && run.inputs.images.length > 0 && (
        <div>
          <p className="text-xs font-medium">References this take was given</p>
          <ul className="mt-1 flex flex-wrap gap-2">
            {run.inputs.images.map((item) => (
              <li key={item.filename} className="w-24 text-xs">
                <MediaImage src={guides.find((guide) => guide.filename === item.filename)?.url ?? `/data/images/${encodeURIComponent(item.filename)}`} alt="" className="h-20 w-full rounded bg-black object-contain" />
                <span className="block break-words">{item.name}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {run && run.inputs.motion.filename !== source && <p className="text-xs text-port-text-muted">This take borrowed its motion from {run.inputs.motion.filename}.</p>}
    </section>
  );
}
