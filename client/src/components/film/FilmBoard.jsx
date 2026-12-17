import { useMemo, useRef, useState } from 'react';
import { formatDurationSec, plural } from '../../lib/formatters.js';
import { noPointerFocusSurfaceProps } from '../../lib/a11yKeyboard.js';
import { downloadBlob } from '../../lib/downloadBlob.js';
import useFileObjectUrl from '../../hooks/useFileObjectUrl.js';
import ShotStepper from '../musicVideo/shot/ShotStepper';
import ShotTimeline from '../musicVideo/shot/ShotTimeline';
import FilePickerButton from '../ui/FilePickerButton';
import FilmScriptEditor, { ScriptLines } from './FilmScriptEditor';
import useFilmPlayback from './useFilmPlayback';

const button = 'inline-flex min-h-[44px] cursor-pointer items-center rounded border border-port-border px-3 text-sm hover:border-port-accent disabled:opacity-50';
const shotName = shot => `shot ${shot.sceneId}`;
const time = formatDurationSec;

function ShotPrompt({ shot, onGenerate }) {
  const [prompt, setPrompt] = useState([shot.heading, shot.direction, shot.action].filter(Boolean).join('\n'));
  return <details className="rounded-lg border border-port-border p-3">
    <summary className="cursor-pointer text-sm font-medium">Prepare a frame or clip</summary>
    <label className="mt-3 block text-xs text-port-text-muted" htmlFor="film-prompt">Visual prompt for this shot</label>
    <textarea className="my-2 w-full rounded border border-port-border bg-port-bg p-2 text-sm" rows={5} id="film-prompt"
      value={prompt} onChange={event => setPrompt(event.target.value)} />
    <div className="flex flex-wrap gap-2">
      <button type="button" disabled={!prompt.trim()} className={button} onClick={() => onGenerate('image', prompt)}>Open Image Gen</button>
      <button type="button" disabled={!prompt.trim()} className={button} onClick={() => onGenerate('video', prompt)}>Open Video Gen</button>
    </div>
    <p className="mt-2 text-xs text-port-text-muted">Choose a renderer there. For frame-first work, send your chosen image to Video Gen. Prompt edits here last until you change shots.</p>
  </details>;
}

function cueSheet(plan) {
  return plan.scenes.flatMap(shot => shot.blocks.filter(line => line.name).map(line =>
    `${time(shot.startSec)} – ${time(shot.endSec)}   ${line.name}\n${line.text}`)).join('\n\n');
}

export default function FilmWorkspace({ title, body, plan, shotId, reading, onChange, onView, onGenerate, disabled, dirty, children, missing }) {
  const [takes, setTakes] = useState({});
  const [recording, setRecording] = useState(null);
  const playingShot = useRef(null);
  const ready = !plan.issues.length && !!plan.scenes.length;
  const selected = plan.scenes.find(item => item.sceneId === shotId);
  const open = id => onView(id, false);
  const script = id => onView(id, true);
  return <div className="min-w-0 space-y-3">
    <div className="flex flex-wrap items-center gap-2">
      {reading
        ? <button type="button" className={button} disabled={!ready} onClick={() => open((selected || plan.scenes[0]).sceneId)}>Rehearse</button>
        : <button type="button" className={button} onClick={() => script(ready && (!shotId || selected) ? playingShot.current : undefined)}>Read &amp; edit script</button>}
      {children}
      <button type="button" className={button} onClick={() => downloadBlob(body, title + '.fountain', 'text/plain')}>Export .fountain</button>
    </div>
    {reading ? <FilmScriptEditor body={body} onChange={onChange} plan={plan} shotId={shotId} onSelect={script} onRehearse={open} disabled={disabled} dirty={dirty} />
      : !ready ? <p role="alert">{plan.issues[0] || 'Open the script to write your first scene.'}</p>
        : shotId && !selected ? missing
          : <FilmBoard plan={plan} shotId={shotId} onSelect={open} playingShot={playingShot} onGenerate={onGenerate}
              takes={takes} setTakes={setTakes} recording={recording} setRecording={setRecording} />}
  </div>;
}

function FilmBoard({ plan, shotId, onSelect, playingShot, onGenerate, takes, setTakes, recording, setRecording }) {
  const audioUrl = useFileObjectUrl(recording);
  const { shot, position, preview, read, voice, video, sync, error, setError } = useFilmPlayback(plan, shotId);
  // Playback advances without a URL change. Open the script at the picture
  // on screen, even if the last manually selected shot was much earlier.
  playingShot.current = shot.sceneId;
  // Follow changes to the screenplay's TAKE notes without losing local auditions.
  const audition = Object.hasOwn(takes, shot.sceneId) ? takes[shot.sceneId] : [];
  const choices = [...audition.map(item => item.file ? item : shot.takes.find(t => t.src === item.src)).filter(Boolean),
    ...shot.takes.filter(item => !audition.some(t => t.src === item.src))];
  const take = choices[0];
  const localUrl = useFileObjectUrl(take?.file);
  const src = take?.file ? localUrl : take?.src;
  function select(next) {
    preview(next.startSec);
    onSelect(next.sceneId);
  }
  function changeTakes(list) {
    preview(shot.startSec);
    setTakes(prev => ({ ...prev, [shot.sceneId]: list }));
  }
  const lines = useMemo(() => cueSheet(plan), [plan]);
  return <div className="@container space-y-3" {...noPointerFocusSurfaceProps}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p className="text-sm text-port-text-muted">{plural(plan.sections.length, 'scene')} · {plural(plan.scenes.length, 'shot')} · {time(plan.duration)}</p>
      <ShotStepper scenes={plan.scenes} time={position.t} onSeek={t => {
        const next = plan.scenes.findLast(scene => scene.startSec <= t);
        if (next) select(next);
      }} />
    </div>
    {plan.scenes.some(scene => scene.estimated) && <p className="text-sm text-port-warning">Scenes without shot notes use a provisional eight seconds each.</p>}
    <ShotTimeline project={plan} sections={plan.sections} sectionLabel="Scenes" cueTracks={plan.tracks} fitLabel="Fit the whole film"
      activeSceneId={shot.sceneId} songClock={read} onSeek={preview} onPreview={preview} onOpenShot={select} shotName={shotName} />
    <div className="grid min-w-0 items-start gap-4 @3xl:grid-cols-[minmax(0,1.7fr)_minmax(15rem,1fr)]">
      <section className="min-w-0 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-port-text-muted">
          <span>SCENE {shot.section} / SHOT {shot.sceneId}</span>
          <span className="tabular-nums">{time(shot.startSec)} – {time(shot.endSec)}</span>
        </div>
        <h3 className="break-words font-semibold">{shot.heading}</h3>
        {src && <div className="overflow-hidden rounded-lg bg-black">
          {take.video
            ? <video key={src} ref={video} src={src} playsInline muted className="aspect-video w-full object-contain" aria-label={take.name}
                onLoadedMetadata={e => sync(e.currentTarget, shot.startSec)} onError={() => setError('This clip could not be opened.')}>
                <track kind="captions" />
              </video>
            : <img src={src} className="aspect-video w-full object-contain" alt={take.name} onError={() => setError('This frame could not be opened.')} />}
        </div>}
        <ScriptLines shot={shot} />
        {error && <p role="alert" className="text-port-error">{error}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <FilePickerButton className={button} multiple accept="video/*,image/*" onChange={event => {
            const files = Array.from(event.target.files, file => ({ file, name: file.name, video: file.type.startsWith('video/') }));
            if (files.length) changeTakes([...files, ...choices]);
          }}>Try frames or clips</FilePickerButton>
          {take && <>
            <label htmlFor="film-take" className="text-sm">Take</label>
            <select id="film-take" className="min-h-[44px] min-w-0 max-w-full rounded border border-port-border bg-port-bg px-2 text-sm" value="0"
              onChange={event => {
                const index = Number(event.target.value);
                changeTakes([choices[index], ...choices.filter((_, i) => i !== index)]);
              }}>
              {choices.map((item, i) => <option key={i} value={i}>{item.name}</option>)}
            </select>
          </>}
        </div>
        <p className="text-xs text-port-text-muted">Local files and take selections last until you leave or reload. Clips play muted and hold their last frame if short.</p>
        {onGenerate && <ShotPrompt key={shot.sceneId} shot={shot} onGenerate={onGenerate} />}
      </section>
      <div className="min-w-0 space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          {lines && <button type="button" className={button} onClick={() => downloadBlob(lines, 'Read-through.txt', 'text/plain')}>Voice cues</button>}
          <FilePickerButton className={button} accept="audio/*" onChange={event => {
            preview(0);
            setRecording(event.target.files[0]);
          }}>Try narration</FilePickerButton>
          {recording && <button className={`${button} max-w-full break-all`} type="button" onClick={() => { preview(read().t); setRecording(null); }}>Remove {recording.name}</button>}
          {audioUrl && <audio ref={voice} src={audioUrl} preload="auto" onLoadedMetadata={e => sync(e.currentTarget, 0)}
            onError={() => setError('This recording could not be opened.')}><track kind="captions" /></audio>}
        </div>
        <ol aria-label="Shot list" className="max-h-[45vh] divide-y divide-port-border overflow-y-auto rounded-lg border border-port-border">
          {plan.scenes.map(item => <li key={item.sceneId}>
            <button type="button" onClick={() => select(item)} aria-current={item === shot ? 'true' : undefined}
              className="grid min-h-[44px] w-full grid-cols-[auto_1fr] gap-3 px-3 py-2 text-left text-sm hover:bg-port-card aria-current:bg-port-accent/15">
              <span className="tabular-nums text-port-accent">{time(item.startSec)}</span>
              <span className="min-w-0 truncate">{item.sceneId} · {item.direction || item.heading}</span>
            </button>
          </li>)}
        </ol>
      </div>
    </div>
  </div>;
}
