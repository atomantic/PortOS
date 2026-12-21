// Per-shot prompt editor and the Takes & Prompt panel, split out of FilmWorkspace.jsx.

import { useEffect, useMemo, useState } from 'react';
import { plural } from '../../lib/formatters.js';
import FilePickerButton from '../ui/FilePickerButton';
import FilmStoryboardPicks from './FilmStoryboardPicks.jsx';
import FilmGalleryPick from './links/FilmGalleryPick.jsx';
import { composeShotPrompt, scriptShotPrompt } from '../../lib/filmShotPrompt.js';
import { FILM_SHOT_PROMPT_MAX } from '../../../../server/lib/film/shotEffectsValidation.js';
import { filmDefaultTake } from '../../lib/filmScript.js';
import FilmTakeShortfall from './FilmTakeShortfall.jsx';
import ClipTravelBadge from '../media/ClipTravelBadge.jsx';
import ScreenTravelSelect from '../media/ScreenTravelSelect.jsx';

function ShotPrompt({ shot, title, worldStyle, cast, savedPrompt, screenTravel = null, mirrored = false, camera = null, onSavePrompt, onOpen, onGenerate, generateBlocked }) {
  const scriptPrompt = scriptShotPrompt(shot);
  // Typed text until saved; otherwise the saved prompt, else the script's own wording (which follows script edits).
  const [typed, setTyped] = useState(null);
  const text = typed ?? savedPrompt ?? scriptPrompt;
  const [dropped, setDropped] = useState([]);
  const { prompt, chips, referenceFiles } = useMemo(
    () => composeShotPrompt({ title, shot, text, worldStyle, characters: cast.characters, places: cast.places, dropped, screenTravel, mirrored, camera }),
    [title, shot, text, worldStyle, cast.characters, cast.places, dropped, screenTravel, mirrored, camera],
  );
  const over = text.length > FILM_SHOT_PROMPT_MAX;
  const saveText = () => {
    if (over || typed == null || text === (savedPrompt ?? scriptPrompt)) { if (!over) setTyped(null); return; }
    onSavePrompt(!text.trim() || text === scriptPrompt ? null : text);
    // Drop the typed draft so the saved or script prompt shows again, including after a blank save.
    setTyped(null);
  };
  const toggleChip = (id) => setDropped((current) => (current.includes(id) ? current.filter((item) => item !== id) : [...current, id]));
  const open = (kind) => onGenerate(kind, prompt, shot, kind === 'image' ? referenceFiles : []);
  return (
    <details className="rounded border border-port-border/80 bg-port-bg/40 p-2" onToggle={(event) => { if (event.currentTarget.open) onOpen(); }}>
      <summary className="cursor-pointer text-xs font-medium text-port-text">Prepare a frame or clip</summary>
      <label className="mt-2 block text-[11px] text-port-text-muted" htmlFor="film-prompt">Visual prompt for this shot</label>
      <textarea
        className="my-1.5 w-full rounded border border-port-border bg-port-bg p-2 text-xs leading-relaxed"
        rows={4}
        id="film-prompt"
        value={text}
        aria-invalid={over}
        onChange={(event) => setTyped(event.target.value)}
        onBlur={saveText}
      />
      {over && (
        <p role="alert" className="text-[11px] text-port-error">
          This prompt is {text.length} characters; the limit is {FILM_SHOT_PROMPT_MAX}. It is not saved until it is shorter.
        </p>
      )}
      {chips.length > 0 && (
        <div className="mb-1.5 space-y-1">
          <p className="text-[11px] text-port-text-muted">Added to the prompt from your work. Click to leave one out.</p>
          <ul className="flex flex-wrap gap-1" aria-label="Prompt additions">
            {chips.map((chip) => (
              <li key={chip.id} className="min-w-0 max-w-full">
                <button
                  type="button"
                  aria-pressed={!chip.dropped}
                  title={chip.text}
                  className={`port-studio-btn max-w-full truncate text-[11px] ${chip.dropped ? 'opacity-60 line-through' : ''}`}
                  onClick={() => toggleChip(chip.id)}
                >
                  {chip.label}: {chip.text.length > 40 ? `${chip.text.slice(0, 40)}…` : chip.text}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      <label className="block text-[11px] text-port-text-muted" htmlFor="film-prompt-sent">Sent to the generator</label>
      <textarea
        id="film-prompt-sent"
        readOnly
        className="my-1.5 w-full rounded border border-port-border bg-port-bg/60 p-2 text-xs leading-relaxed text-port-text-muted"
        rows={3}
        value={prompt}
      />
      {referenceFiles.length > 0 && (
        <p className="mb-1.5 text-[11px] text-port-text-muted">
          Image Gen opens with {plural(referenceFiles.length, 'reference sheet')} loaded.
        </p>
      )}
      <div className="flex flex-wrap items-center gap-1.5">
        <button type="button" disabled={generateBlocked || !prompt.trim()} className="port-studio-btn" onClick={() => open('image')}>
          Open Image Gen
        </button>
        <button type="button" disabled={generateBlocked || !prompt.trim()} className="port-studio-btn port-studio-btn-primary" onClick={() => open('video')}>
          Open Video Gen
        </button>
        <button
          type="button"
          className="port-studio-btn"
          disabled={savedPrompt == null && text === scriptPrompt}
          onClick={() => { setTyped(null); onSavePrompt(null); }}
        >
          Reset to script
        </button>
        {generateBlocked && <span className="text-[11px] text-port-text-subtle">Save the script first to open a generator.</span>}
      </div>
    </details>
  );
}


const roundSec = (value) => Math.round(value * 100) / 100;

// Per-shot clip sound, start and hold for the default video take; rehearsal and Prepare cut both follow them.
// `clipSec` is the loaded clip's own length (null until known) and `shotSec` the shot's.
function ClipFinishing({ shotId, saved, clipSec, shotSec, onPatch, onPreview, onSettle }) {
  const volume = saved?.clipVolume ?? 0;
  const start = saved?.clipStartSec ?? 0;
  const hold = saved?.holdLastFrame === true;
  const mirror = saved?.mirror === true;
  const shortBy = clipSec != null ? roundSec(start + shotSec - clipSec) : 0;
  const [startText, setStartText] = useState(String(start));
  useEffect(() => { setStartText(String(start)); }, [shotId, start]);
  const field = 'min-h-7 rounded border border-port-border bg-port-bg px-2 text-xs pointer-coarse:min-h-11';
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5" role="group" aria-label="Clip finishing">
      <label className="flex items-center gap-1.5 text-xs text-port-text-muted" htmlFor="film-clip-volume">
        Clip sound
        <input
          id="film-clip-volume" type="range" min="0" max="100" step="5" value={Math.round(volume * 100)}
          onChange={(event) => onPreview(shotId, { clipVolume: Number(event.target.value) / 100 })}
          onPointerUp={onSettle}
          onKeyUp={onSettle}
          onBlur={onSettle}
        />
        <span className="w-9 tabular-nums">{Math.round(volume * 100)}%</span>
      </label>
      <label className="flex items-center gap-1.5 text-xs text-port-text-muted" htmlFor="film-clip-start">
        Start clip at
        <input
          id="film-clip-start" type="number" min="0" step="0.1" className={`${field} w-20`} value={startText}
          aria-describedby={clipSec != null ? 'film-clip-length' : undefined}
          onChange={(event) => setStartText(event.target.value)}
          onBlur={() => {
            const next = Number(startText);
            if (Number.isFinite(next) && next >= 0 && next !== start) onPatch(shotId, { clipStartSec: next });
            else setStartText(String(start));
          }}
        />
        s{clipSec != null && <span id="film-clip-length" className="text-port-text-subtle">of {roundSec(clipSec)} s</span>}
      </label>
      <label className="flex items-center gap-1.5 text-xs text-port-text-muted" htmlFor="film-clip-hold">
        <input
          id="film-clip-hold" type="checkbox" checked={hold}
          onChange={(event) => onPatch(shotId, { holdLastFrame: event.target.checked })}
        />
        Hold last frame
      </label>
      <label className="flex items-center gap-1.5 text-xs text-port-text-muted" htmlFor="film-clip-mirror">
        <input
          id="film-clip-mirror" type="checkbox" checked={mirror}
          onChange={(event) => onPatch(shotId, { mirror: event.target.checked })}
        />
        Mirror
      </label>
      {shortBy > 0.05 && (
        <p role="status" className={`basis-full text-[11px] ${hold ? 'text-port-text-muted' : 'text-port-warning'}`}>
          {hold
            ? `The clip ends ${shortBy} s before the shot does; its last frame holds for ${shortBy} s.`
            : `Starting at ${roundSec(start)} s, the clip runs out ${shortBy} s before the shot ends (clip ${roundSec(clipSec)} s, shot ${roundSec(shotSec)} s). Prepare cut will refuse it: tick Hold last frame, start the clip earlier or shorten the shot.`}
        </p>
      )}
    </div>
  );
}

// #25030: Film takes are screenplay notes, so a saved clip's measure is asked by its history id, the file's stem.
export const filmTakeTravelEntries = (choices) => (choices || []).filter((item) => item?.video && item.filename && !item.file)
  .map((item) => ({ key: item.filename, id: item.filename.replace(/\.[^.]+$/, '') }));

// #25030/#25097: the in-draft take's screen-travel badge. Mirror flips the shot's picture; a clip that turns part-way
// starts later (Start clip at) when its right-way part is the end, and is cut short (a trimmed copy) when it is the start.
function TakeTravel({ advice, onMirror, onStartAt, onTrim }) {
  const { startSec = null, endSec = null } = advice?.trim ?? {};
  const trim = startSec != null ? onStartAt && (() => onStartAt(startSec)) : endSec != null ? onTrim && (() => onTrim({ endSec })) : null;
  return <ClipTravelBadge advice={advice} onMirror={onMirror} onTrim={trim} />;
}

// Director notes live in the script as `[[NOTE ...]]` lines and are never sent to the generators.
function ShotNotes({ shot, onAddNote, onDoneNote }) {
  const [draft, setDraft] = useState('');
  const submit = (event) => {
    event.preventDefault();
    if (!draft.trim()) return;
    onAddNote(draft);
    setDraft('');
  };
  if (!shot.notes.length && !onAddNote) return null;
  return (
    <section aria-label="Shot notes" className="space-y-1.5 rounded border border-port-border/80 bg-port-bg/40 p-2">
      <h3 className="text-xs font-medium text-port-text">Notes ({shot.notes.length})</h3>
      {shot.notes.length > 0 && <p className="text-[11px] text-port-text-muted">Notes stay in the script and are not sent to the generators.</p>}
      <ul className="space-y-1">
        {shot.notes.map((note) => (
          <li key={`${note.start}-${note.end}`} className="flex items-start justify-between gap-2 text-xs">
            <span className="min-w-0 break-words">{note.text}</span>
            {onDoneNote && <button type="button" className="port-studio-btn shrink-0" aria-label={`Done: ${note.text}`} onClick={() => onDoneNote(note)}>Done</button>}
          </li>
        ))}
      </ul>
      {onAddNote && (
        <form className="flex items-center gap-1.5" onSubmit={submit}>
          <input aria-label="Note for this shot" className="min-h-7 min-w-0 flex-1 rounded border border-port-border bg-port-bg px-2 text-xs pointer-coarse:min-h-11"
            value={draft} maxLength={500} onChange={(event) => setDraft(event.target.value)} />
          <button type="submit" className="port-studio-btn" disabled={!draft.trim()}>Add note</button>
        </form>
      )}
    </section>
  );
}

export function FilmTakesPromptPanel({ workId, shot, take, choices, shortfalls, travel = null, savedFinishing, clipSec = null, onPatchFinishing, onPreviewFinishing, onSettleFinishing, changeTakes, onTryFiles, onGenerate, generateBlocked, onReview, onRemove, promptContext, posterFile = '', onSetPoster = null, onUseDefault, onKeep, onStoryboardTake, moodBoardId = null, startFromPrevious = null, onAddNote = null, onDoneNote = null, onTrimTake = null }) {
  return (
    <div className="space-y-2.5">
      <ShotNotes shot={shot} onAddNote={onAddNote} onDoneNote={onDoneNote} />
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <FilePickerButton className="port-studio-btn" multiple accept="video/*,image/*" onChange={onTryFiles}>
            Try frames or clips
          </FilePickerButton>
          {take && (
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <label htmlFor="film-take" className="shrink-0 text-xs text-port-text-muted">Take</label>
              <select
                id="film-take"
                className="min-h-7 min-w-0 flex-1 rounded border border-port-border bg-port-bg px-2 text-xs pointer-coarse:min-h-11"
                value="0"
                onChange={(event) => {
                  const index = Number(event.target.value);
                  changeTakes([choices[index], ...choices.filter((_, i) => i !== index)]);
                }}
              >
                {choices.map((item, i) => <option key={i} value={i}>{item.name}</option>)}
              </select>
            </div>
          )}
        </div>
        {startFromPrevious && (
          <div className="space-y-0.5">
            <button type="button" className="port-studio-btn" disabled={Boolean(startFromPrevious.blocked) || startFromPrevious.busy} onClick={startFromPrevious.onStart}>
              {startFromPrevious.busy ? 'Taking the frame…' : 'Start from previous shot'}
            </button>
            {startFromPrevious.blocked && <p className="text-[11px] text-port-text-muted">{startFromPrevious.blocked}</p>}
          </div>
        )}
        {onStoryboardTake && <FilmStoryboardPicks workId={workId} shotId={shot.sceneId} onPick={onStoryboardTake} />}
        {onStoryboardTake && <FilmGalleryPick moodBoardId={moodBoardId} onPick={(filename) => onStoryboardTake(filename, 'Gallery')} />}
        {choices.length > 1 && (
          <div className="flex flex-wrap gap-1">
            {choices.map((item, i) => (
              <button
                key={`${item.name}-${i}`}
                type="button"
                aria-pressed={i === 0}
                className={`port-studio-btn text-[11px] ${i === 0 ? 'port-studio-btn-primary' : ''}`}
                onClick={() => changeTakes([choices[i], ...choices.filter((_, idx) => idx !== i)])}
              >
                {item.name}{posterFile && item.filename === posterFile && <span className="ml-1 text-port-accent">(Poster)</span>}
              </button>
            ))}
          </div>
        )}
        {take?.filename && <FilmTakeShortfall shortfall={shortfalls?.get(take.filename)} />}
        {take?.filename && (
          <TakeTravel advice={travel?.get(take.filename)}
            onMirror={onPatchFinishing ? () => onPatchFinishing(shot.sceneId, { mirror: savedFinishing?.mirror !== true }) : null}
            onStartAt={onPatchFinishing ? (startSec) => onPatchFinishing(shot.sceneId, { clipStartSec: startSec }) : null}
            onTrim={onTrimTake && !take.file ? (range) => onTrimTake(take, range) : null} />
        )}
        {take && !take.file && take.filename && onUseDefault && take.review !== 'rejected' && take.src !== filmDefaultTake(shot)?.src && (
          <button type="button" className="port-studio-btn" onClick={() => onUseDefault(take)}>Use as default</button>
        )}
        {take && !take.file && take.filename && !take.video && onSetPoster && (take.filename === posterFile
          ? <span className="flex flex-wrap items-center gap-1.5">
            <span className="rounded border border-port-accent px-1 text-[11px] text-port-accent">Poster</span>
            <button type="button" className="port-studio-btn" onClick={() => onSetPoster('')}>Clear poster</button>
          </span>
          : <button type="button" className="port-studio-btn" onClick={() => onSetPoster(take.filename)}>Use as poster</button>)}
        {take && !take.file && onRemove && (
          <button type="button" className="port-studio-btn" onClick={() => onRemove(take)}>Remove from shot</button>
        )}
        {take?.file && onKeep && (
          <button type="button" className="port-studio-btn" onClick={() => onKeep(take)}>Keep this take</button>
        )}
        {take && !take.file && take.filename && onReview && (
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={`Review ${take.name}`}>
            {['approved', 'rejected'].map((review) => (
              <button
                key={review}
                type="button"
                aria-pressed={take.review === review}
                className={`port-studio-btn text-[11px] ${take.review === review ? 'port-studio-btn-primary' : ''}`}
                onClick={() => onReview(take, take.review === review ? null : review)}
              >
                {review === 'approved' ? 'Approve' : 'Reject'}
              </button>
            ))}
            {take.review && <span className="text-[11px] text-port-text-muted">Marked {take.review} in the script.</span>}
          </div>
        )}
        {onPatchFinishing && (
          <ScreenTravelSelect id="film-screen-travel" value={savedFinishing?.screenTravel ?? null}
            onChange={(screenTravel) => onPatchFinishing(shot.sceneId, { screenTravel })} />
        )}
        {take?.video && onPatchFinishing && onPreviewFinishing && (
          <ClipFinishing shotId={shot.sceneId} saved={savedFinishing} clipSec={clipSec} shotSec={shot.endSec - shot.startSec} onPatch={onPatchFinishing} onPreview={onPreviewFinishing} onSettle={onSettleFinishing} />
        )}
        <p className="text-[11px] text-port-text-subtle">
          Local files stay for this visit unless you keep them. Rehearsal holds a short clip's final frame; Prepare cut does too when Hold last frame is ticked.
        </p>
      </div>

      {onGenerate && <ShotPrompt key={shot.sceneId} shot={shot} onGenerate={onGenerate} generateBlocked={generateBlocked} {...promptContext} />}
    </div>
  );
}

