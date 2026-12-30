// Per-shot prompt editor and the docked Shot Inspector (Takes & Prompt) panel, split out of FilmWorkspace.jsx.

import { useMemo, useState } from 'react';
import { plural } from '../../lib/formatters.js';
import { ExternalLink, Maximize2 } from '../icons';
import FilmShotInlineRender from './render/FilmShotInlineRender.jsx';
import { useSavedText } from './render/useSavedText.js';
import FilePickerButton from '../ui/FilePickerButton';
import FilmStoryboardPicks from './FilmStoryboardPicks.jsx';
import FilmGalleryPick from './links/FilmGalleryPick.jsx';
import { composeShotPrompt, scriptShotPrompt, shotMotionText, shotStartImage, suggestedMotionPrompt } from '../../lib/filmShotPrompt.js';
import { frameRatio } from '../../../../server/lib/film/filmFrame.js';
import { FILM_SHOT_PROMPT_MAX } from '../../../../server/lib/film/shotEffectsValidation.js';
import { filmDefaultTake } from '../../lib/filmScript.js';
import FilmFrameRole, { filmFrameRoles, takeRoles } from './FilmFrameRole.jsx';
import FilmTakeDelete from './FilmTakeDelete.jsx';
import FilmTakeReasons, { useFilmTakeReasons } from './FilmTakeReasons.jsx';
import FilmTakeShortfall from './FilmTakeShortfall.jsx';
import ClipTravelBadge from '../media/ClipTravelBadge.jsx';
import ScreenTravelSelect from '../media/ScreenTravelSelect.jsx';
import ShotTakeBin from '../shotStudio/ShotTakeBin.jsx';
import ShotClipTimingBar from '../shotStudio/ShotClipTimingBar.jsx';
import ShotLengthControl from '../shotStudio/ShotLengthControl.jsx';
import { OverLimit } from '../shotStudio/ShotPrompt.jsx';

// The chips PortOS adds to one view's prompt; clicking one leaves it out of that view's sent text.
function PromptChips({ chips, note, onToggle }) {
  if (chips.length === 0) return null;
  return (
    <div className="mb-1.5 space-y-1">
      <p className="text-[11px] text-port-text-muted">{note}</p>
      <ul className="flex flex-wrap gap-1" aria-label="Prompt additions">
        {chips.map((chip) => (
          <li key={chip.id} className="min-w-0 max-w-full">
            <button
              type="button"
              aria-pressed={!chip.dropped}
              title={chip.text}
              className={`port-studio-btn max-w-full truncate text-[11px] ${chip.dropped ? 'line-through' : ''}`}
              onClick={() => onToggle(chip.id)}
            >
              {chip.label}: {chip.text.length > 40 ? `${chip.text.slice(0, 40)}…` : chip.text}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

const toggled = (list, id) => (list.includes(id) ? list.filter((item) => item !== id) : [...list, id]);

// Keep the same form in both surfaces. The dock can stay mounted during playback, so it
// waits for the director to open the tools before reading the available video models.
export function ShotRenderTools({ workId, shot, take, videoRef, inlineRender, onKeep, onSave, onEdit = null, editBlocked = null, promptContext, onGenerate, generateBlocked, docked = false }) {
  const [opened, setOpened] = useState(false);
  const canRender = Boolean(workId && inlineRender);
  const advanced = onGenerate && promptContext && (
    <ShotPrompt shot={shot} idPrefix={docked ? 'film' : 'film-studio'} advanced={canRender}
      onGenerate={onGenerate} generateBlocked={generateBlocked} {...promptContext} />
  );
  if (!canRender) return advanced;
  const tools = (
    <div className="min-w-0 space-y-1.5">
      {(!docked || opened) && (
        <FilmShotInlineRender {...inlineRender} workId={workId} shot={shot} take={take} videoRef={videoRef}
          onKeep={onKeep} onSave={onSave} onEdit={onEdit} editBlocked={editBlocked} savedMotion={promptContext?.savedMotion} onSaveMotion={promptContext?.onSaveMotion} />
      )}
      {advanced}
    </div>
  );
  if (!docked) return tools;
  return (
    <details className="min-w-0" onToggle={event => { if (event.currentTarget.open) setOpened(true); }}>
      <summary className="cursor-pointer py-1 text-xs font-medium text-port-text">Prepare a frame or clip</summary>
      {tools}
    </details>
  );
}

// #25114: Frame is the still's full visual prompt; Clip is what Video Gen gets, the motion text alone when a clip starts from the shot's still.
function ShotPrompt({ shot, title, worldStyle, negativePrompt, cast, savedPrompt, savedMotion = null, savedReferences = null, screenTravel = null, mirrored = false, camera = null, onSavePrompt, onSaveMotion = null, onOpen, onGenerate, generateBlocked, idPrefix = 'film', advanced = false }) {
  const [view, setView] = useState('frame');
  const scriptPrompt = scriptShotPrompt(shot);
  // Typed text until saved; otherwise the saved prompt, else the script's own wording (which follows script edits).
  const frame = useSavedText(savedPrompt, scriptPrompt, onSavePrompt);
  const suggestion = suggestedMotionPrompt(shot);
  const motion = useSavedText(savedMotion?.motionPrompt, suggestion, (value) => onSaveMotion?.({ motionPrompt: value }));
  const [dropped, setDropped] = useState([]);
  const [droppedMotion, setDroppedMotion] = useState([]);
  const startImage = shotStartImage(shot);
  const motionOn = savedMotion?.motionMode === true;
  // The typed motion text counts at once, so the sent box follows the editor before the blur saves it.
  const motionText = startImage && motionOn ? shotMotionText(shot, { motionMode: true, motionPrompt: motion.text }, { startImage }) : null;
  const compose = (more) => composeShotPrompt({ title, shot, text: frame.text, worldStyle, characters: cast.characters, places: cast.places, screenTravel, mirrored, camera, ...more });
  const still = useMemo(() => compose({ dropped, picked: savedReferences }), [title, shot, frame.text, worldStyle, cast.characters, cast.places, dropped, screenTravel, mirrored, camera, savedReferences]);
  const moving = useMemo(
    () => (motionText == null ? null : compose({ dropped: droppedMotion, motion: motionText })),
    [title, shot, frame.text, worldStyle, cast.characters, cast.places, droppedMotion, screenTravel, mirrored, camera, motionText],
  );
  const clip = moving ?? still;
  const open = (kind) => (kind === 'image' ? onGenerate('image', still.prompt, shot, still.referenceFiles) : onGenerate('video', clip.prompt, shot, []));
  const tab = (id, label) => (
    <button type="button" aria-pressed={view === id} className={`port-studio-btn text-[11px] ${view === id ? 'port-studio-btn-primary' : ''}`} onClick={() => setView(id)}>{label}</button>
  );
  return (
    <details className="rounded border border-port-border/80 bg-port-bg/40 p-2" onToggle={(event) => { if (event.currentTarget.open) onOpen?.(); }}>
      <summary className="cursor-pointer text-xs font-medium text-port-text">
        {advanced ? 'Advanced prompts and generators' : 'Prepare a frame or clip'}
      </summary>
      <div className="mt-2 flex flex-wrap gap-1" role="group" aria-label="Prompt view">
        {tab('frame', 'Frame')}
        {tab('clip', 'Clip')}
      </div>
      {view === 'frame' ? (
        <>
          <label className="mt-2 block text-[11px] text-port-text-muted" htmlFor={`${idPrefix}-prompt`}>Visual prompt for this shot</label>
          <textarea
            className="my-1.5 w-full rounded border border-port-border bg-port-bg p-2 text-xs leading-relaxed"
            rows={4}
            id={`${idPrefix}-prompt`}
            value={frame.text}
            aria-invalid={frame.over}
            onChange={(event) => frame.setTyped(event.target.value)}
            onBlur={frame.commit}
          />
          {frame.over && <OverLimit length={frame.text.length} limit={FILM_SHOT_PROMPT_MAX} />}
          <PromptChips chips={still.chips} note="Added to the prompt from your work. Click to leave one out." onToggle={(id) => setDropped((current) => toggled(current, id))} />
          {still.guideChoices.map((choice) => (
            <div key={choice.characterId} role="group" aria-label={`Guide sheet for ${choice.name}`} className="mb-1.5 flex flex-wrap items-center gap-1">
              <p className="w-full text-[11px] text-port-warning">{choice.name} has {choice.options.length} guide sheets, so none is sent. Choose one:</p>
              {choice.options.map((option) => (
                <button key={option.filename} type="button" className="port-studio-btn min-w-0 max-w-full break-all text-[11px]" onClick={() => cast.chooseGuide?.(option)}>
                  {option.label}: {option.filename}
                </button>
              ))}
            </div>
          ))}
          <label className="block text-[11px] text-port-text-muted" htmlFor={`${idPrefix}-prompt-sent`}>Sent to the generator</label>
          <textarea id={`${idPrefix}-prompt-sent`} readOnly rows={3} value={still.prompt}
            className="my-1.5 w-full rounded border border-port-border bg-port-bg/60 p-2 text-xs leading-relaxed text-port-text-muted" />
          {negativePrompt && <p className="mb-1.5 whitespace-pre-wrap break-words text-[11px] text-port-text-muted">Negative: {negativePrompt}</p>}
          {moving && <p className="mb-1.5 text-[11px] text-port-text-muted">Video Gen gets the Clip view&apos;s motion text, starting from the shot&apos;s still.</p>}
          {still.referenceFiles.length > 0 && (
            <p className="mb-1.5 break-words text-[11px] text-port-text-muted">
              Image Gen opens with {plural(still.referenceFiles.length, savedReferences ? 'reference' : 'reference sheet')} loaded: {still.references.map((reference) => `${reference.name} (${reference.filename})`).join(', ')}.
            </p>
          )}
        </>
      ) : (
        <div className="mt-2 space-y-1.5">
          {startImage && onSaveMotion && (
            <label className="flex items-center gap-1.5 text-xs text-port-text-muted" htmlFor={`${idPrefix}-motion-mode`}>
              <input id={`${idPrefix}-motion-mode`} type="checkbox" checked={motionOn} onChange={(event) => onSaveMotion({ motionMode: event.target.checked })} />
              Motion from still
            </label>
          )}
          {motionOn && !startImage && (
            <p role="status" className="text-[11px] text-port-warning">
              This shot has no start still now, so the clip uses the full visual prompt. Your motion text is kept for when a still is back.
            </p>
          )}
          {moving ? (
            <>
              <label className="block text-[11px] text-port-text-muted" htmlFor={`${idPrefix}-motion`}>Motion from the still ({startImage})</label>
              <textarea
                className="w-full rounded border border-port-border bg-port-bg p-2 text-xs leading-relaxed"
                rows={3}
                id={`${idPrefix}-motion`}
                value={motion.text}
                aria-invalid={motion.over}
                onChange={(event) => motion.setTyped(event.target.value)}
                onBlur={motion.commit}
              />
              {motion.over && <OverLimit length={motion.text.length} limit={FILM_SHOT_PROMPT_MAX} />}
              <p className="text-[11px] text-port-text-muted">The still already shows the title&apos;s look, the place, the cast and the framing, so they are not repeated. Write any change you want, such as the light dimming.</p>
              <PromptChips chips={moving.chips} note="Added to the clip from the shot's camera and screen travel. Click to leave one out." onToggle={(id) => setDroppedMotion((current) => toggled(current, id))} />
            </>
          ) : (
            <p className="text-[11px] text-port-text-muted">The clip sends the full visual prompt from the Frame view{startImage ? ', starting from the shot\u2019s still' : ''}.</p>
          )}
          <label className="block text-[11px] text-port-text-muted" htmlFor={`${idPrefix}-clip-sent`}>Sent to Video Gen</label>
          <textarea id={`${idPrefix}-clip-sent`} readOnly rows={3} value={clip.prompt}
            className="w-full rounded border border-port-border bg-port-bg/60 p-2 text-xs leading-relaxed text-port-text-muted" />
        </div>
      )}
      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
        {view === 'frame' && (
          <button type="button" disabled={Boolean(generateBlocked) || !still.prompt.trim()} className="port-studio-btn" onClick={() => open('image')}>
            <ExternalLink size={12} aria-hidden="true" /> Open Image Gen
          </button>
        )}
        <button type="button" disabled={Boolean(generateBlocked) || !clip.prompt.trim()} className="port-studio-btn" onClick={() => open('video')}>
          <ExternalLink size={12} aria-hidden="true" /> Open Video Gen
        </button>
        {view === 'frame' ? (
          <button type="button" className="port-studio-btn" disabled={savedPrompt == null && frame.text === scriptPrompt} onClick={frame.reset}>
            Reset to script
          </button>
        ) : moving && (
          <button type="button" className="port-studio-btn" disabled={savedMotion?.motionPrompt == null && motion.text === suggestion} onClick={motion.reset}>
            Reset motion
          </button>
        )}
        {generateBlocked && <span className="text-[11px] text-port-text-subtle">
          {typeof generateBlocked === 'string' ? generateBlocked : 'Save the script first to open a generator.'}
        </span>}
      </div>
    </details>
  );
}

// #25030: Film takes are screenplay notes, so a saved clip's measure is asked by its history id, the file's stem.
export const filmTakeTravelEntries = (choices) => (choices || []).filter((item) => item?.video && item.filename && !item.file)
  .map((item) => ({ key: item.filename, id: item.filename.replace(/\.[^.]+$/, '') }));

// #25030/#25097: the in-draft take's screen-travel badge. Mirror flips the shot's picture; a clip that turns part-way
// starts later (Start clip at) when its right-way part is the end, and is cut short (a trimmed copy) when it is the start.
export function TakeTravel({ advice, onMirror, onStartAt, onTrim }) {
  const { startSec = null, endSec = null } = advice?.trim ?? {};
  const trim = startSec != null ? onStartAt && (() => onStartAt(startSec)) : endSec != null ? onTrim && (() => onTrim({ endSec })) : null;
  return <ClipTravelBadge advice={advice} onMirror={onMirror} onTrim={trim} />;
}

// Director notes live in the script as `[[NOTE ...]]` lines and are never sent to the generators.
export function ShotNotes({ shot, onAddNote, onDoneNote }) {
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
      <h3 className="text-xs font-medium text-port-text">Shot notes ({shot.notes.length})</h3>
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
          <button type="submit" className="port-studio-btn" disabled={!draft.trim()}>Add shot note</button>
        </form>
      )}
    </section>
  );
}

/**
 * Compact docked Shot Inspector for Film: visual thumbnail take bin, audition banner,
 * unified clip offset/timing scrubber, add-take sources, prompt composer, and notes.
 */
export function FilmTakesPromptPanel({
  shotLength = null,
  workId, shot, take, choices, shortfalls, travel = null, savedFinishing, clipSec = null, frameAspect = null,
  onPatchFinishing, onPreviewFinishing, onSettleFinishing, changeTakes, onTryFiles, onGenerate, generateBlocked,
  onReview, onRemove, onDelete = null, promptContext, posterFile = '', onSetPoster = null, onUseDefault, onStartFrame = null, onKeep, onStoryboardTake,
  moodBoardId = null, startFromPrevious = null, onAddNote = null, onDoneNote = null, onTrimTake = null,
  onOpenEditor = null, onEditTake = null, editBlocked = null, inlineRender = null, videoRef = null, onSave = null,
}) {
  const editable = onEditTake && take?.filename && !take.file && (take.video || take.review !== 'rejected');
  const defaultTake = filmDefaultTake(shot);
  const frameRoles = filmFrameRoles(shot, savedFinishing);
  const { review: reviewTake, reasonTake } = useFilmTakeReasons(choices, onReview);
  const previewingAlternate = Boolean(take && !take.file && take.filename && defaultTake && take.src !== defaultTake.src);

  const normalizedTakes = choices.map((item, idx) => ({
    key: `${item.src || item.name}-${idx}`,
    name: item.name,
    src: item.src,
    file: item.file,
    video: Boolean(item.video),
    active: Boolean(!item.file && defaultTake?.src && item.src === defaultTake.src),
    previewing: item === take,
    review: item.review ?? null,
    local: Boolean(item.file),
    poster: Boolean(posterFile && item.filename === posterFile),
    roles: takeRoles(item, frameRoles),
    raw: item,
  }));

  const previewItem = (normalized) => {
    const chosen = normalized.raw;
    changeTakes([chosen, ...choices.filter((other) => other !== chosen)]);
  };

  const commitItem = (normalized) => {
    const chosen = normalized.raw;
    if (!chosen || chosen.file || chosen.review === 'rejected' || !onUseDefault) return;
    onUseDefault(chosen);
    changeTakes([chosen, ...choices.filter((other) => other !== chosen)]);
  };

  return (
    <div className="space-y-2.5">
      {onOpenEditor && (
        <div className="flex flex-wrap items-center justify-between gap-1.5 border-b border-port-border/60 pb-2">
          <span className="min-w-0 truncate text-xs font-medium text-port-text">
            {take ? take.name : `Shot ${shot.sceneId}`}
          </span>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {editable && (
              <button type="button" className="port-studio-btn" disabled={Boolean(editBlocked)} title={editBlocked ?? undefined}
                onClick={() => onEditTake(take)}>{take.video ? 'Edit clip' : 'Edit still'}</button>
            )}
            <button type="button" className="port-studio-btn" onClick={() => onOpenEditor(shot)}>
              <Maximize2 size={12} aria-hidden="true" /> Shot editor
            </button>
          </div>
        </div>
      )}

      <ShotRenderTools key={shot.sceneId} docked workId={workId} shot={shot} take={take} inlineRender={inlineRender}
        videoRef={videoRef} onKeep={onKeep} onSave={onSave} promptContext={promptContext}
        onGenerate={onGenerate} generateBlocked={generateBlocked} />

      {choices.length > 0 && (
        <ShotTakeBin
          takes={normalizedTakes}
          aspect={frameRatio(frameAspect)}
          compact
          ariaLabel="Shot takes"
          onPreview={previewItem}
          onUse={onUseDefault ? commitItem : null}
          isUseDisabled={(item) => item.local || item.review === 'rejected' || item.active}
        />
      )}

      {previewingAlternate && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-1.5 rounded border border-port-accent/40 bg-port-accent/10 px-2 py-1.5 text-xs">
          <span className="min-w-0 truncate">Previewing <strong>{take.name}</strong></span>
          <div className="flex shrink-0 flex-wrap items-center gap-1">
            {onUseDefault && take.review !== 'rejected' && (
              <button type="button" className="port-studio-btn port-studio-btn-primary" onClick={() => onUseDefault(take)}>
                Use in cut
              </button>
            )}
            <button
              type="button"
              className="port-studio-btn"
              onClick={() => {
                const activeChoice = choices.find((item) => !item.file && item.src === defaultTake.src);
                if (activeChoice) changeTakes([activeChoice, ...choices.filter((other) => other !== activeChoice)]);
              }}
            >
              Back to cut take
            </button>
          </div>
        </div>
      )}

      {take?.filename && <FilmTakeShortfall shortfall={shortfalls?.get(take.filename)} />}
      {take?.filename && (
        <TakeTravel
          advice={travel?.get(take.filename)}
          onMirror={onPatchFinishing ? () => onPatchFinishing(shot.sceneId, { mirror: savedFinishing?.mirror !== true }) : null}
          onStartAt={onPatchFinishing ? (startSec) => onPatchFinishing(shot.sceneId, { clipStartSec: startSec }) : null}
          onTrim={onTrimTake && !take.file ? (range) => onTrimTake(take, range) : null}
        />
      )}

      {take && (
        <div className="flex flex-wrap items-center gap-1.5">
          {!take.file && take.filename && reviewTake && (
            <div className="flex flex-wrap items-center gap-1" role="group" aria-label={`Review ${take.name}`}>
              {['approved', 'rejected'].map((review) => (
                <button
                  key={review}
                  type="button"
                  aria-pressed={take.review === review}
                  className={`port-studio-btn text-[11px] ${take.review === review ? 'port-studio-btn-primary' : ''}`}
                  onClick={() => reviewTake(take, take.review === review ? null : review)}
                >
                  {review === 'approved' ? 'Approve' : 'Reject'}
                </button>
              ))}
            </div>
          )}
          <FilmTakeDelete take={take} workId={workId} shotId={shot.sceneId} inUse={take.src === defaultTake?.src} onDelete={onDelete} className="port-studio-btn text-[11px] text-port-error" />
          {!take.file && take.filename && onUseDefault && take.review !== 'rejected' && !defaultTake && (
            <button type="button" className="port-studio-btn" onClick={() => onUseDefault(take)}>Use in cut</button>
          )}
          {take.file && onKeep && (
            <button type="button" className="port-studio-btn port-studio-btn-primary" onClick={() => onKeep(take)}>Keep this take</button>
          )}
          <FilmFrameRole shot={shot} take={take} roles={frameRoles} onStart={onStartFrame} onEnd={onPatchFinishing && ((endFrame) => onPatchFinishing(shot.sceneId, { endFrame }))} />
          {!take.file && take.filename && !take.video && onSetPoster && (
            take.filename === posterFile
              ? <button type="button" className="port-studio-btn" onClick={() => onSetPoster('')}>Clear poster</button>
              : <button type="button" className="port-studio-btn" onClick={() => onSetPoster(take.filename)}>Use as poster</button>
          )}
          {!take.file && onRemove && (
            <button type="button" className="port-studio-btn" onClick={() => onRemove(take)}>Remove from shot</button>
          )}
          <FilmTakeReasons take={reasonTake(take)} shown={take} onReview={reviewTake} />
        </div>
      )}

      <div className="space-y-1.5 rounded border border-port-border/70 bg-port-bg/30 p-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <FilePickerButton className="port-studio-btn" multiple accept="video/*,image/*" onChange={onTryFiles}>
            Try frames or clips
          </FilePickerButton>
          {startFromPrevious && (
            <button type="button" className="port-studio-btn" disabled={Boolean(startFromPrevious.blocked) || startFromPrevious.busy} onClick={startFromPrevious.onStart}>
              {startFromPrevious.busy ? 'Taking the frame…' : 'Start from previous shot'}
            </button>
          )}
          {onStoryboardTake && <FilmStoryboardPicks key={shot.sceneId} workId={workId} onPick={onStoryboardTake} />}
          {onStoryboardTake && <FilmGalleryPick moodBoardId={moodBoardId} onPick={(filename) => onStoryboardTake(filename, 'Gallery')} />}
        </div>
        {startFromPrevious?.blocked && <p className="text-[11px] text-port-text-muted">{startFromPrevious.blocked}</p>}
      </div>

      {shotLength && !(take?.video && onPatchFinishing && onPreviewFinishing) && (
        <ShotLengthControl key={`length-${shot.sceneId}`} idPrefix="film-clip" shotSec={shot.endSec - shot.startSec} shotLength={shotLength} />
      )}

      {take?.video && onPatchFinishing && onPreviewFinishing ? (
        <ShotClipTimingBar
          key={`clip-${shot.sceneId}`}
          idPrefix="film-clip"
          compact
          clipSec={clipSec}
          shotSec={shot.endSec - shot.startSec}
          startSec={savedFinishing?.clipStartSec ?? 0}
          speedFps={savedFinishing?.speedFps ?? 0}
          reverse={savedFinishing?.reverse === true}
          mirror={savedFinishing?.mirror === true}
          holdLastFrame={savedFinishing?.holdLastFrame === true}
          clipVolume={savedFinishing?.clipVolume ?? 0}
          screenTravel={savedFinishing?.screenTravel ?? null}
          onChangeStartSec={(clipStartSec) => onPatchFinishing(shot.sceneId, { clipStartSec })}
          onChangeSpeedFps={(speedFps) => onPatchFinishing(shot.sceneId, { speedFps: speedFps || null })}
          onChangeReverse={(reverse) => onPatchFinishing(shot.sceneId, { reverse })}
          onChangeMirror={(mirror) => onPatchFinishing(shot.sceneId, { mirror })}
          onChangeHoldLastFrame={(holdLastFrame) => onPatchFinishing(shot.sceneId, { holdLastFrame })}
          onPreviewVolume={(clipVolume) => onPreviewFinishing(shot.sceneId, { clipVolume })}
          onSettleVolume={onSettleFinishing}
          onScreenTravelChange={(screenTravel) => onPatchFinishing(shot.sceneId, { screenTravel })}
          shotLength={shotLength}
        />
      ) : onPatchFinishing ? (
        <ScreenTravelSelect
          id="film-screen-travel"
          value={savedFinishing?.screenTravel ?? null}
          onChange={(screenTravel) => onPatchFinishing(shot.sceneId, { screenTravel })}
        />
      ) : null}

      <p className="text-[11px] text-port-text-subtle">
        Local files stay for this visit unless you keep them. Rehearsal holds a short clip&apos;s final frame; Prepare cut does too when Hold last frame is ticked.
      </p>

      <ShotNotes shot={shot} onAddNote={onAddNote} onDoneNote={onDoneNote} />
    </div>
  );
}
