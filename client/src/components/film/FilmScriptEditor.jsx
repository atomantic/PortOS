import { useEffect, useRef, useState } from 'react';
import { formatDurationSec as time, plural } from '../../lib/formatters.js';
import useMounted from '../../hooks/useMounted';
import FilePickerButton from '../ui/FilePickerButton';

const button = 'inline-flex min-h-[44px] items-center rounded border border-port-border px-3 text-sm hover:border-port-accent disabled:opacity-50';

export function ScriptLines({ shot, manuscript = false }) {
  return <div className="space-y-3 whitespace-pre-wrap break-words">
    {shot.direction && <p className="font-sans text-sm italic text-port-text-muted">{shot.direction}</p>}
    {shot.blocks.map(({ name, text }, i) => name
      ? <blockquote key={i} className={manuscript ? 'mx-auto max-w-sm px-4' : 'border-l-2 border-port-accent pl-3'}>
          <div className={manuscript ? 'text-center' : 'text-xs text-port-accent'}>{name}</div>{text}
        </blockquote>
      : <p key={i} className={manuscript ? '' : 'font-serif text-lg leading-relaxed'}>{text}</p>)}
    {shot.sound && <p className="font-sans text-sm text-port-text-muted"><strong>Sound</strong> · {shot.sound}</p>}
  </div>;
}

// Freeze both sides while typing. Re-parsing a partial line can temporarily
// remove or split the shot, but must never move the cursor into its neighbour.
function excerpt(body, shot) {
  const before = body.slice(0, shot.sourceStart);
  const after = body.slice(shot.sourceEnd);
  const newline = before.endsWith('\r\n') ? '\r\n' : '\n';
  return {
    shot,
    before: before && !before.endsWith('\n') ? before + newline : before,
    after: after && !after.startsWith('\n') && !after.startsWith('\r') ? newline + after : after,
    newline,
    initial: body.slice(shot.sourceStart, shot.sourceEnd),
  };
}

// Only mounted for a clean draft. If typing begins while the file is being
// read, the late result must not replace those keystrokes.
function ScriptImport({ onChange }) {
  const mounted = useMounted();
  const [reading, setReading] = useState(false);
  const [error, setError] = useState('');
  async function load(event) {
    const file = event.target.files[0];
    if (!file) return;
    if (file.size > 20_000_000) return setError('Choose a smaller screenplay.');
    setReading(true);
    const text = await file.text().catch(() => null);
    if (!mounted.current) return;
    setReading(false);
    if (!text?.trim() || text.includes('\0')) return setError('Choose a readable, nonempty screenplay.');
    if (text.length > 5_000_000) return setError('Choose a screenplay of at most five million characters.');
    setError('');
    onChange(text);
  }
  return <div className="flex flex-wrap items-center gap-2">
    <FilePickerButton accept=".fountain,.txt" className={button} disabled={reading} onChange={load}>Import .fountain</FilePickerButton>
    <span className="text-xs text-port-text-muted">Replaces the text here. Review before saving.</span>
    {error && <p role="alert">{error}</p>}
  </div>;
}

export default function FilmScriptEditor({ body, plan, shotId, onChange, onSelect, onRehearse, disabled, dirty }) {
  const [editing, setEditing] = useState(() => !plan.scenes.length || plan.issues.length ? {} : null);
  const current = useRef(null);
  const selected = plan.scenes.find(shot => shot.sceneId === shotId) || plan.scenes[0];
  const ready = plan.scenes.length > 0 && !plan.issues.length;
  useEffect(() => {
    if (!editing) current.current?.scrollIntoView?.({ block: 'nearest' });
  }, [editing, selected?.sceneId]);

  const shot = editing?.shot;
  const label = shot ? `Shot ${shot.sceneId} text` : 'Full screenplay';
  return <section aria-label="Screenplay" className="@container space-y-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p className="text-sm text-port-text-muted">{plural(plan.sections.length, 'scene')} · {plural(plan.scenes.length, 'shot')} · {time(plan.duration)}</p>
      {editing
        ? <button type="button" className={button} onClick={() => setEditing(null)} disabled={!ready}>Done editing</button>
        : <div className="flex min-w-0 flex-wrap items-center gap-2">
            <label className="text-sm" htmlFor="script-shot">Jump to</label>
            <select id="script-shot" className="min-h-[44px] min-w-0 max-w-full rounded border border-port-border bg-port-bg px-2 text-sm"
              value={selected?.sceneId ?? ''} onChange={event => onSelect(event.target.value)}>
              {plan.scenes.map(item => <option key={item.sceneId} value={item.sceneId}>{item.sceneId} · {time(item.startSec)} · {(item.direction || item.heading).slice(0, 32)}</option>)}
            </select>
            <button type="button" className={button} disabled={disabled} onClick={() => setEditing({})}>Edit full text</button>
          </div>}
    </div>
    {plan.issues.length > 0 && <p role="alert" className="text-port-warning">{plan.issues[0]} Fix the notes to rehearse this draft.</p>}
    {editing ? <div className="space-y-2">
      {!shot && !dirty && !disabled && <ScriptImport onChange={onChange} />}
      <label className="block font-medium" htmlFor="film-text">{label}</label>
      {shot && <p className="text-sm text-port-text-muted">{shot.heading} · {time(shot.startSec)} – {time(shot.endSec)} · {shot.direction}</p>}
      <textarea id="film-text" className="block min-h-64 w-full rounded-lg border border-port-border bg-port-bg p-4 font-mono leading-relaxed focus:border-port-accent"
        rows={shot ? 12 : 24} readOnly={disabled} placeholder={'EXT. STATION - MORNING\n\n[[SHOT A1 6s | Locked wide]]\nThe last train leaves.'}
        value={shot ? editing.text ?? editing.initial : body}
        onChange={event => {
          const text = event.target.value;
          if (!shot) return onChange(text);
          setEditing({ ...editing, text });
          onChange(editing.before + text.replaceAll('\n', editing.newline) + editing.after);
        }} />
      <p className="text-sm text-port-text-muted">Leave a blank line between action and speech. Put the speaker in capitals above their words. Add (V.O.) for narration.</p>
      {shot && <button type="button" className={button} onClick={() => setEditing({})}>Edit full text</button>}
    </div> : <div className="max-h-[65vh] overflow-y-auto rounded-lg border border-port-border bg-port-card px-4 @2xl:px-8">
      <div className="mx-auto max-w-3xl">
        {plan.scenes.map((item, i) => <article key={item.sceneId} ref={item === selected ? current : null}
          className="border-b border-port-border py-5 last:border-0">
          {item.section !== plan.scenes[i - 1]?.section && <h3 className="mb-5 break-words font-mono text-base font-semibold uppercase">{item.heading}</h3>}
          <div className="grid gap-3 @2xl:grid-cols-[8rem_minmax(0,1fr)]">
            <div className="flex flex-wrap items-center gap-2 @2xl:flex-col @2xl:items-start">
              <p className="min-w-0 max-w-full break-words text-sm text-port-accent">Shot {item.sceneId}
                <span className="block text-xs tabular-nums text-port-text-muted">{time(item.startSec)} – {time(item.endSec)}</span></p>
              <button type="button" className={button} aria-label={`Edit shot ${item.sceneId}`} disabled={disabled}
                onClick={() => { onSelect(item.sceneId); setEditing(excerpt(body, item)); }}>Edit</button>
              <button type="button" className={button} aria-label={`Rehearse shot ${item.sceneId}`} onClick={() => onRehearse(item.sceneId)}>Rehearse</button>
            </div>
            <div className="min-w-0 font-mono text-base leading-relaxed"><ScriptLines shot={item} manuscript /></div>
          </div>
        </article>)}
      </div>
    </div>}
  </section>;
}
