// Renders and edits a Film screenplay either per-shot or as full Fountain text inside the Film workspace.

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { formatDurationSec as time, plural } from '../../lib/formatters.js';
import useMounted from '../../hooks/useMounted';
import FilePickerButton from '../ui/FilePickerButton';
import useSwapFocus from '../../hooks/useSwapFocus.js';

export function ScriptLines({ shot, manuscript = false, compact = false }) {
  return (
    <div className={`${compact ? 'space-y-1.5 text-xs' : 'space-y-2.5 text-sm'} whitespace-pre-wrap break-words`}>
      {shot.direction && (
        <p className={`font-sans ${compact ? 'text-[11px]' : 'text-xs'} italic text-port-text-muted`}>
          {shot.direction}
        </p>
      )}
      {shot.blocks.map(({ name, text, startNote }, i) => (name
        ? (
          <blockquote key={i} className={manuscript ? 'mx-auto max-w-sm px-3' : 'border-l-2 border-port-accent pl-2.5'}>
            <div className={manuscript ? 'text-center text-xs font-semibold text-port-accent' : 'text-[11px] font-semibold text-port-accent'}>{name}</div>
            {startNote && <div className={`text-[11px] text-port-text-muted ${manuscript ? 'text-center' : ''}`}>{startNote.text}</div>}
            {text}
          </blockquote>
        )
        : (
          <p key={i} className={manuscript ? '' : compact ? 'font-serif text-sm leading-snug' : 'font-serif text-base leading-relaxed'}>
            {text}
          </p>
        )))}
      {shot.sound && (
        <p className={`font-sans ${compact ? 'text-[11px]' : 'text-xs'} text-port-text-muted`}>
          <strong>Sound</strong> · {shot.sound}
        </p>
      )}
    </div>
  );
}

// Freeze both sides while typing. Re-parsing a partial line can temporarily
// remove or split the shot, but must never move the cursor into its neighbour.
function excerpt(body, shot, scenes) {
  const usedIds = new Set(scenes.map(item => item.sceneId));
  let explicitId = shot.sceneId;
  if (shot.estimated) {
    const baseId = `shot-${shot.number}`;
    explicitId = baseId;
    for (let suffix = 2; usedIds.has(explicitId); suffix += 1) explicitId = `${baseId}-${suffix}`;
  }
  const before = body.slice(0, shot.sourceStart);
  const after = body.slice(shot.sourceEnd);
  const newline = before.endsWith('\r\n') ? '\r\n' : '\n';
  return {
    shot, explicitId, seconds: shot.seconds, direction: shot.direction,
    before: before && !before.endsWith('\n') ? before + newline : before,
    after: after && !after.startsWith('\n') && !after.startsWith('\r') ? newline + after : after,
    newline,
    initial: body.slice(shot.sourceStart, shot.sourceEnd),
  };
}

const TAKE_LINE = /^\s*\[\[TAKE\b/;
const unixLines = (text) => text.replace(/\r\n/g, '\n').split('\n');

// Typed text keeps its place when only TAKE lines moved: swap its take lines
// for the new ones. Any other outside change makes the typed text stale.
function mergeTakeLines(typed, was, now) {
  const wasLines = unixLines(was);
  const nowLines = unixLines(now);
  const rest = (lines) => lines.filter(line => !TAKE_LINE.test(line));
  if (rest(wasLines).join('\n') !== rest(nowLines).join('\n')) return undefined;
  const takes = nowLines.filter(line => TAKE_LINE.test(line));
  const lines = unixLines(typed);
  const kept = rest(lines);
  const slot = (list) => {
    const first = list.findIndex(line => TAKE_LINE.test(line));
    return first < 0 ? -1 : rest(list.slice(0, first)).length;
  };
  const own = slot(lines);
  const at = Math.min(own >= 0 ? own : Math.max(slot(nowLines), 0), kept.length);
  return [...kept.slice(0, at), ...takes, ...kept.slice(at)].join('\n');
}

// The body changed under an open shot editor (a take chosen, kept or made the
// default). Re-derive its frozen text from the new body, or the next keystroke
// would write the old surroundings back.
function rebuildExcerpt(editing, body, plan) {
  const shot = plan.scenes.find(item => item.sceneId === editedShotId(editing))
    || plan.scenes.find(item => item.sceneId === editing.shot.sceneId);
  if (!shot || plan.issues.length) return {};
  const next = excerpt(body, shot, plan.scenes);
  const text = editing.text === undefined || editing.text === editing.initial
    ? undefined
    : mergeTakeLines(editing.text, editing.initial, next.initial);
  return text === undefined ? next : { ...next, text };
}

function editedShotId({ shot, explicitId, seconds, direction }) {
  return seconds === shot.seconds && direction === shot.direction ? shot.sceneId : explicitId;
}

function replaceExcerpt(editing) {
  const { shot, seconds, direction, before, after, initial, text, newline } = editing;
  const passage = (text ?? initial).replace(/\r?\n/g, newline);
  if (seconds === shot.seconds && direction === shot.direction) return before + passage + after;
  const marker = `[[SHOT ${editedShotId(editing)} ${seconds}s${direction ? ' | ' + direction : ''}]]`;
  const notes = shot.estimated ? newline : before.slice(shot.markerStart + shot.markerText.length);
  return before.slice(0, shot.markerStart) + marker + notes + passage + after;
}

// Puts the caret at `index` of the body and scrolls that line into view. A textarea does not scroll to a caret
// set from script, so the text before it is measured in the field itself, collapsed for the reading.
function revealCaret(field, caret) {
  const text = field.value;
  const { height, minHeight, flex } = field.style;
  Object.assign(field.style, { height: '0px', minHeight: '0px', flex: 'none' });
  field.value = text.slice(0, caret);
  const offset = field.scrollHeight;
  field.value = text;
  Object.assign(field.style, { height, minHeight, flex });
  field.focus({ preventScroll: true });
  field.setSelectionRange(caret, caret);
  field.scrollTop = Math.max(0, offset - field.clientHeight / 2);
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
  return (
    <div className="flex flex-wrap items-center gap-2">
      <FilePickerButton accept=".fountain,.txt" className="port-studio-btn" disabled={reading} onChange={load}>
        Import .fountain
      </FilePickerButton>
      <span className="text-[11px] text-port-text-muted">Replaces draft text; review before saving.</span>
      {error && <p role="alert" className="text-xs text-port-error">{error}</p>}
    </div>
  );
}

// Duration is typed as text. Only a complete, in-range value reaches the body:
// an empty field or a partial entry such as "0" must not write a broken marker.
const DURATION_PATTERN = /^\d+(\.\d{1,3})?$/;
const validDuration = (text) => DURATION_PATTERN.test(text) && Number(text) >= 0.1 && Number(text) <= 3600;

function DurationField({ seconds, disabled, onCommit }) {
  const [draft, setDraft] = useState(String(seconds));
  const [seen, setSeen] = useState(seconds);
  // An outside change to the committed duration replaces the draft unless the draft already holds it.
  if (seen !== seconds) {
    setSeen(seconds);
    if (!validDuration(draft) || Number(draft) !== Number(seconds)) setDraft(String(seconds));
  }
  const invalid = draft !== String(seconds) && !validDuration(draft);
  function change(text) {
    setDraft(text);
    if (validDuration(text)) onCommit(text);
  }
  return (
    <div className="flex flex-col gap-1 text-xs">
    <label className="flex flex-col gap-1">Duration in seconds
      <input
        type="number"
        min="0.1"
        max="3600"
        step="0.001"
        value={draft}
        readOnly={disabled}
        aria-invalid={invalid || undefined}
        aria-describedby={invalid ? 'duration-hint' : undefined}
        className="w-28 rounded border border-port-border bg-port-bg p-2"
        onChange={event => change(event.target.value)}
        onBlur={() => setDraft(String(seconds))}
        onKeyDown={event => { if (event.key === 'Enter') setDraft(String(seconds)); }}
      />
    </label>
      {invalid && <span id="duration-hint" className="text-port-warning">Enter 0.1 to 3600 seconds, up to 3 decimals.</span>}
    </div>
  );
}

/** `playheadShotId` is read once, on opening: the script must not move as the film plays. A picked shot (`shotId`, `choice`) moves it. */
export default function FilmScriptEditor({ body, plan, shotId, playheadShotId = null, choice = null, onChange, onSave, onSelect, onRehearse, disabled, dirty, saving, editShotId }) {
  const [editing, setEditing] = useState(() => {
    if (!plan.scenes.length || plan.issues.length) return {};
    const requested = plan.scenes.find(item => item.sceneId === editShotId);
    return requested ? excerpt(body, requested, plan.scenes) : null;
  });
  const current = useRef(null);
  const editRef = useSwapFocus(!!editing);
  const textRef = useRef(null);
  // The shot "Edit full text" should open at, until the field is on screen.
  const openAt = useRef(null);
  useLayoutEffect(() => {
    const target = openAt.current;
    if (!target || !textRef.current) return;
    openAt.current = null;
    // A textarea's value holds LF only, so the offset is counted the same way.
    revealCaret(textRef.current, body.slice(0, target.markerStart).replace(/\r\n/g, '\n').length);
  });
  const [position, setPosition] = useState(() => editShotId ?? playheadShotId ?? shotId);
  const [picked, setPicked] = useState({ shotId, choice });
  if (picked.shotId !== shotId || picked.choice !== choice) {
    setPicked({ shotId, choice });
    setPosition(picked.choice !== choice ? choice.id : shotId);
  }
  const selected = plan.scenes.find((shot) => shot.sceneId === position) || plan.scenes[0];
  // A pick in the script itself moves it even when that shot is already the one in the address.
  const pick = (id) => { setPosition(id); onSelect(id); };
  const ready = plan.scenes.length > 0 && !plan.issues.length;
  useEffect(() => {
    if (!editing) current.current?.scrollIntoView?.({ block: 'nearest' });
  }, [editing, selected?.sceneId]);

  // Only the editor's own typing is already reflected in its excerpt; any other body change must be folded in
  // before the next keystroke, so it is adjusted during render rather than in an effect.
  const [syncedBody, setSyncedBody] = useState(body);
  if (body !== syncedBody) {
    setSyncedBody(body);
    if (editing?.shot) setEditing(rebuildExcerpt(editing, body, plan));
  }

  const shot = editing?.shot;
  function revise(patch) {
    const next = { ...editing, ...patch };
    const written = replaceExcerpt(next);
    setSyncedBody(written);
    setEditing(next);
    onChange(written);
    if (editedShotId(next) !== editedShotId(editing)) onSelect(editedShotId(next));
  }
  function editFullText(sceneId) {
    openAt.current = plan.scenes.find((item) => item.sceneId === sceneId) ?? null;
    setEditing({});
  }
  const label = shot ? `Shot ${editedShotId(editing)} text` : 'Full screenplay';
  async function finishEditing() {
    if (!dirty || await onSave()) setEditing(null);
  }

  return (
    <section aria-label="Screenplay" className="@container flex h-full min-h-0 flex-col gap-2">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-port-border/60 pb-1.5">
        <p className="text-xs tabular-nums text-port-text-muted">
          {plural(plan.sections.length, 'scene')} · {plural(plan.scenes.length, 'shot')} · {time(plan.duration)}
        </p>
        {editing ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {shot && (
              <button type="button" className="port-studio-btn" disabled={disabled || saving} onClick={() => editFullText(editedShotId(editing))}>
                Edit full text
              </button>
            )}
            <button
              type="button"
              className="port-studio-btn port-studio-btn-primary"
              onClick={finishEditing}
              disabled={!ready || disabled || saving}
              title={dirty ? 'Save to Writers Room and return to the script' : 'Return to the script'}
            >
              Done editing
            </button>
          </div>
        ) : (
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <label className="text-xs text-port-text-muted" htmlFor="script-shot">Jump</label>
            <select
              id="script-shot"
              className="min-h-7 min-w-0 max-w-52 rounded border border-port-border bg-port-bg px-2 text-xs pointer-coarse:min-h-11"
              value={selected?.sceneId ?? ''}
              onChange={(event) => pick(event.target.value)}
            >
              {plan.scenes.map((item) => (
                <option key={item.sceneId} value={item.sceneId}>
                  {item.sceneId} · {time(item.startSec)} · {(item.direction || item.heading).slice(0, 32)}
                </option>
              ))}
            </select>
            <button ref={editRef} type="button" className="port-studio-btn" disabled={disabled} onClick={() => editFullText(selected?.sceneId)}>
              Edit full text
            </button>
          </div>
        )}
      </div>

      {plan.issues.length > 0 && (
        <p role="alert" className="shrink-0 rounded border border-port-warning/40 bg-port-warning/10 px-2.5 py-1.5 text-xs text-port-warning">
          {plan.issues[0]} Fix the notes to rehearse this draft.
        </p>
      )}

      {editing ? (
        <div className="flex min-h-0 flex-1 flex-col gap-1.5">
          {!shot && !dirty && !disabled && <ScriptImport onChange={onChange} />}
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <label className="text-xs font-semibold text-port-text" htmlFor="film-text">{label}</label>
            {shot && (
              <span className="truncate text-[11px] text-port-text-muted">
                {shot.heading} · {time(shot.startSec)} – {time(shot.endSec)}
              </span>
            )}
          </div>
          {shot && <div className="flex flex-wrap gap-2">
            <DurationField key={shot.sceneId} seconds={editing.seconds} disabled={disabled} onCommit={seconds => revise({ seconds })} />
            <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs">Camera direction
              <input value={editing.direction} readOnly={disabled} className="w-full rounded border border-port-border bg-port-bg p-2" onChange={event => revise({ direction: event.target.value.replace(/[[\]\r\n]+/g, ' ') })} />
            </label>
          </div>}
          <textarea
            // The shot field and the full screenplay are two fields: a fresh one starts with its own caret and scroll.
            key={shot ? 'shot' : 'full'}
            ref={(node) => { editRef.current = node; textRef.current = node; }}
            id="film-text"
            className="min-h-48 w-full flex-1 resize-none rounded border border-port-border bg-port-bg p-3 font-mono text-xs leading-relaxed focus:border-port-accent"
            rows={shot ? 10 : 20}
            readOnly={disabled}
            placeholder={'EXT. STATION - MORNING\n\n[[SHOT A1 6s | Locked wide]]\nThe last train leaves.'}
            value={shot ? editing.text ?? editing.initial : body}
            onChange={(event) => {
              const text = event.target.value;
              if (!shot) return onChange(text);
              revise({ text });
            }}
          />
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto pr-1">
          <div className="mx-auto max-w-3xl divide-y divide-port-border/60">
            {plan.scenes.map((item, i) => (
              <article
                key={item.sceneId}
                ref={item === selected ? current : null}
                className={`py-3 first:pt-1 last:pb-1 ${item === selected ? 'bg-port-accent/5 px-2 -mx-2 rounded' : ''}`}
              >
                {item.section !== plan.scenes[i - 1]?.section && (
                  <h3 className="mb-2 break-words font-mono text-xs font-semibold uppercase tracking-wide text-port-text">
                    {item.heading}
                  </h3>
                )}
                <div className="grid gap-2 @xl:grid-cols-[7.5rem_minmax(0,1fr)]">
                  <div className="flex flex-wrap items-center gap-1.5 @xl:flex-col @xl:items-start">
                    <p className="min-w-0 max-w-full break-words text-xs font-medium text-port-accent">
                      Shot {item.sceneId}
                      <span className="block text-[11px] tabular-nums text-port-text-muted">
                        {time(item.startSec)} – {time(item.endSec)}
                      </span>
                    </p>
                    <div className="flex flex-wrap gap-1">
                      <button
                        type="button"
                        className="port-studio-btn"
                        aria-label={`Edit shot ${item.sceneId}`}
                        disabled={disabled}
                        onClick={() => { pick(item.sceneId); setEditing(excerpt(body, item, plan.scenes)); }}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="port-studio-btn"
                        aria-label={`Rehearse shot ${item.sceneId}`}
                        onClick={() => onRehearse(item.sceneId)}
                      >
                        Rehearse
                      </button>
                    </div>
                  </div>
                  <div className="min-w-0 font-mono text-sm leading-relaxed">
                    <ScriptLines shot={item} manuscript />
                  </div>
                </div>
              </article>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
