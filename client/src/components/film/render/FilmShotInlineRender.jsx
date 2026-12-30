// Preview and queue a single still, end frame or clip, or make a frame loop, from the Film inspector and shot editor.

import { useEffect, useId, useMemo, useState } from 'react';
import FilmClipRenderer, { useFilmClipRenderer } from './FilmClipRenderer.jsx';
import FilmFrameLoop from './FilmFrameLoop.jsx';
import FilmShotJoins from './FilmShotJoins.jsx';
import FilmShotReferences from './FilmShotReferences.jsx';
import { OverLimit, useSavedText } from './savedPromptText.jsx';
import { captureFrame } from '../study/studyFrames.js';
import { FILM_SHOT_PROMPT_MAX } from '../../../../../server/lib/film/shotEffectsValidation.js';
import { normalizeFrame } from '../../../../../server/lib/film/filmFrame.js';
import { round3 } from '../../../../../server/lib/primitives/roundNumber.js';
import { shotEndFrame } from '../../../../../server/lib/film/shotFrames.js';
import { scriptShotPrompt, suggestedMotionPrompt } from '../../../lib/filmShotPrompt.js';
import { filmDefaultTake } from '../../../lib/filmScript.js';
import { formatTimecode, formatUsd } from '../../../lib/formatters.js';
import { modeLabel } from '../../../lib/imageGenBackends';
import { useAsyncAction } from '../../../hooks/useAsyncAction.js';
import { collectPaidMediaJob } from '../../../services/apiMediaJobs.js';
import { previewFilmClips, previewFilmStills, queueFilmClips, queueFilmStills } from '../../../services/apiFilm';
import { useHouseRulesRevision } from '../../../hooks/useHouseRulesRevision';
import RecordRenderPinRow from '../../imageGen/RecordRenderPinRow';
import HouseRulesToggle, { withoutHouseRules } from '../../media/HouseRulesToggle.jsx';
import SentPromptPanel from '../../media/SentPromptPanel';
import toast from '../../ui/Toast';
import FfmpegSettingsLink from '../../ui/FfmpegSettingsLink.jsx';

const NO_PIN = { imageMode: null, imageModelId: null };
const FIELD = 'min-w-0 max-w-full rounded border border-port-border bg-port-bg px-2 py-1 text-xs text-port-text pointer-coarse:min-h-11';

// Which of the shot's two pictures a still render makes, and the words it is made from. Saved with the shot on blur.
function FramePrompt({ idPrefix, shot, end, entry, disabled, onPatch }) {
  const start = useSavedText(entry?.prompt, scriptShotPrompt(shot), (prompt) => onPatch({ prompt }));
  const finish = useSavedText(entry?.endFramePrompt, '', (endFramePrompt) => onPatch({ endFramePrompt }));
  const text = end ? finish : start;
  return (
    <div className="space-y-1 text-xs">
      <label htmlFor={`${idPrefix}-prompt`} className="block text-port-text-muted">{end ? 'What the end frame shows' : 'What this frame shows'}</label>
      <textarea id={`${idPrefix}-prompt`} rows={3} className={`${FIELD} w-full leading-relaxed`} value={text.text} disabled={disabled} aria-invalid={text.over}
        placeholder={end ? 'The same view a moment later. Say only what has changed.' : undefined}
        onChange={(event) => text.setTyped(event.target.value)} onBlur={text.commit} />
      {text.over && <OverLimit length={text.text.length} />}
    </div>
  );
}

function InlineStillForm({ workId, shot, revision, blocked, entry, onPatch, cast, moodBoardId, onQueued, onClose }) {
  const idPrefix = useId();
  const startFrame = filmDefaultTake(shot, { kind: 'still' });
  const [wantsEnd, setEnd] = useState(false);
  const end = wantsEnd && Boolean(startFrame);
  // An end frame has no words of its own until the director writes them.
  const unprompted = end && !entry?.endFramePrompt;
  const [pin, setPin] = useState(NO_PIN);
  const [rulesOn, setRulesOn] = useState(true);
  const rulesRevision = useHouseRulesRevision();
  const [preview, setPreview] = useState({ status: 'idle', data: null, error: null });
  const [submitting, setSubmitting] = useState(false);

  const input = useMemo(() => (!blocked && !unprompted && revision?.id && revision.contentHash ? {
    draftVersionId: revision.id,
    expectedContentHash: revision.contentHash,
    shotIds: [shot.sceneId],
    ...(end ? { frame: 'end' } : {}),
    // The prompt and references are saved with the shot settings, so a new save needs a new preview.
    expectedFinishingRevision: revision.finishing?.revision ?? null,
    ...(pin.imageMode ? { mode: pin.imageMode, model: pin.imageModelId } : {}),
    ...(rulesOn ? {} : { houseRules: false }),
  } : null), [blocked, unprompted, end, revision?.id, revision?.contentHash, revision?.finishing?.revision, shot.sceneId, pin.imageMode, pin.imageModelId, rulesOn]);

  useEffect(() => {
    if (!input) { setPreview((prev) => ({ ...prev, status: 'idle', error: null })); return undefined; }
    let current = true;
    setPreview((prev) => ({ ...prev, status: 'loading', error: null }));
    previewFilmStills(workId, input, { silent: true })
      .then((data) => { if (current) setPreview({ status: 'ready', input, data, error: null }); })
      .catch((error) => { if (current) setPreview((prev) => ({ status: 'error', data: prev.data, error: error.message || 'Could not prepare still render' })); });
    return () => { current = false; };
  }, [workId, input, rulesRevision]);

  // Only the request on screen can be queued, never one whose settings changed since.
  const data = preview.status === 'ready' && preview.input === input ? preview.data : null;
  const item = data?.shots?.[0] ?? null;
  const skipped = data?.skipped?.[0] ?? null;
  // The last answer keeps the automatic references on screen while its replacement loads.
  const shown = preview.data?.shots?.[0] ?? null;
  const noun = end ? 'end frame' : 'still';
  const renderer = data ? `${modeLabel(data.mode)}${data.model ? ` · ${data.model}` : ''}` : '';

  const submit = async () => {
    if (submitting || !item || !input) return;
    setSubmitting(true);
    try {
      const result = await queueFilmStills(workId, input, { silent: true });
      onQueued?.(result.jobs);
      toast.success(`Queued ${noun} for shot ${shot.sceneId}`);
      onClose();
    } catch (error) {
      if (error.context?.jobs?.length) onQueued?.(error.context.jobs);
      setPreview((prev) => ({ ...prev, error: error.message || 'Could not queue still render' }));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-2 rounded border border-port-border bg-port-bg/50 p-2">
      {onPatch && startFrame && (
        <div role="group" aria-label="Frame to render" className="flex flex-wrap items-center gap-1.5">
          {[[false, 'Start frame'], [true, 'End frame']].map(([value, name]) => (
            <button key={name} type="button" aria-pressed={end === value} disabled={submitting}
              className={`port-studio-btn ${end === value ? 'port-studio-btn-primary' : ''}`} onClick={() => setEnd(value)}>{name}</button>
          ))}
        </div>
      )}
      {onPatch && <FramePrompt key={end ? 'end' : 'start'} idPrefix={idPrefix} shot={shot} end={end} entry={entry} disabled={submitting} onPatch={onPatch} />}
      {end && <p className="text-[11px] text-port-text-muted">The start frame is sent as the first reference, so the place, people and light carry over.</p>}
      {onPatch && (
        <FilmShotReferences label="Frame references" picks={entry?.frameReferences ?? null} automaticText="Auto: cast named in this shot"
          automatic={(shown?.references ?? []).filter((reference) => !reference.start)} skipped={shown?.skippedReferences}
          offers={cast?.references} offersStatus={cast?.status} moodBoardId={moodBoardId} disabled={submitting}
          onSave={(frameReferences) => onPatch({ frameReferences })} />
      )}
      <RecordRenderPinRow idPrefix={idPrefix} label="Renderer" autoLabel="Image Gen default"
        imageMode={pin.imageMode} imageModelId={pin.imageModelId} onChange={setPin} />
      {blocked && <p className="text-[11px] text-port-text-muted">{blocked}</p>}
      {!blocked && unprompted && <p className="text-xs text-port-text-muted">Describe the end frame to preview it.</p>}
      {preview.status === 'loading' && <p role="status" className="text-xs text-port-text-muted">Preparing still prompt…</p>}
      {item && (
        <p role="status" className="text-xs text-port-text">
          Render 1 {noun} on {renderer}. {data.estimateUsd === null ? 'No price estimate for this renderer.' : `About ${formatUsd(data.estimateUsd)}.`}
          {item.hasTake && <span className="ml-1.5 rounded bg-port-accent/15 px-1 text-[10px] text-port-accent">Another take</span>}
        </p>
      )}
      {skipped && <p role="status" className="text-xs text-port-warning">Skipped: {skipped.reason}.</p>}
      {preview.error && <p role="alert" className="text-xs text-port-error">{preview.error}</p>}
      {item && (
        <details className="text-xs">
          <summary className="cursor-pointer text-[11px] text-port-text-muted">Sent prompt</summary>
          <div className="mt-1">
            <SentPromptPanel prompt={item.prompt} sentPrompt={item.sentPrompt} sentNegativePrompt={item.sentNegativePrompt}
              additions={withoutHouseRules(item.promptAdditions)} asWrittenText="Sent to the renderer exactly as written." />
          </div>
        </details>
      )}
      <HouseRulesToggle on={rulesOn} onChange={setRulesOn} additions={data ? item?.promptAdditions ?? [] : null} refused={Boolean(preview.error)} />
      <div className="flex flex-wrap gap-1.5">
        <button type="button" className="port-studio-btn port-studio-btn-primary" disabled={!item || submitting} onClick={submit}>
          {submitting ? 'Queueing…' : `Queue ${noun}`}
        </button>
        <button type="button" className="port-studio-btn" onClick={onClose}>Cancel</button>
      </div>
    </div>
  );
}

function InlineClipForm({ workId, shot, revision, target, take, videoRef, onKeep, blocked, entry, onPatch, cast, moodBoardId, onSave, savedMotion, onSaveMotion, onSaved, onQueued, onClose, submitting, setSubmitting }) {
  const idPrefix = useId();
  const { lane, model, label: laneLabel, modelLabel, ready } = target;
  const [picked, setPicked] = useState(null);
  const [motion, setMotion] = useState(null);
  const editing = motion !== null;
  const identity = take?.file ?? take?.src;
  const frames = shot.takes.filter(item => !item.video && item.review !== 'rejected');
  const preferred = take && !take.video ? take : filmDefaultTake(shot, { kind: 'still' });
  const source = picked && picked.take === identity ? picked.filename : preferred?.filename;
  const still = frames.find(frame => frame.filename === source);
  const [accepted, setAccepted] = useState(false);
  const [rulesOn, setRulesOn] = useState(true);
  const rulesRevision = useHouseRulesRevision();
  const [preview, setPreview] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const [grabFrame, capturing] = useAsyncAction(async () => {
    // An unsuccessful capture must not leave the old frame ready to submit.
    setPicked({ take: identity, filename: null });
    const video = videoRef.current;
    if (!video) throw new Error('Wait for the clip to load.');
    const { time, url } = captureFrame(video);
    const filename = await onKeep({ file: url, name: `Frame at ${formatTimecode(time)}`, video: false });
    if (filename && videoRef.current === video) setPicked({ take: identity, filename });
  });
  const startStill = still?.filename;
  const endFrame = shotEndFrame(shot, entry);
  const input = useMemo(() => (!blocked && !capturing && !editing && startStill && revision?.id && revision.contentHash && ready ? {
    startStill,
    draftVersionId: revision.id,
    expectedContentHash: revision.contentHash,
    shotIds: [shot.sceneId],
    lane,
    onlyApproved: false,
    ...(model ? { model } : {}),
    ...(rulesOn ? {} : { houseRules: false }),
    // Speed and start offset set the length and price. An unseen finishing change requires a new preview.
    expectedFinishingRevision: revision.finishing?.revision ?? null,
  } : null), [blocked, capturing, editing, startStill, revision?.id, revision?.contentHash, revision?.finishing?.revision, shot.sceneId, lane, model, ready, rulesOn]);

  useEffect(() => {
    setAccepted(false);
    if (!input) return undefined;
    let current = true;
    previewFilmClips(workId, input, { silent: true })
      .then(data => { if (current) setPreview({ input, rulesRevision, attempt, data }); })
      .catch(error => { if (current) setPreview({ input, rulesRevision, attempt, error: error.message || 'Could not prepare clip render' }); });
    return () => { current = false; };
  }, [workId, input, rulesRevision, attempt]);

  // The last answer for this renderer keeps saying what stays behind while its replacement loads.
  const lastItem = preview?.input?.lane === lane && preview.input.model === (model || undefined) ? preview.data?.shots?.[0] : null;
  // Do not briefly enable a paid render with the last frame's quote while its replacement loads.
  const quote = input && preview?.input === input && preview.rulesRevision === rulesRevision && preview.attempt === attempt ? preview : null;
  const data = quote?.data;
  const item = data?.shots?.[0];
  const skipped = data?.skipped?.[0];
  const unpriced = data?.estimateUsd === null;
  const canQueue = Boolean(item) && !submitting && (!unpriced || accepted);
  const submit = async () => {
    if (!canQueue || !input) return;
    setSubmitting(true);
    try {
      const result = await queueFilmClips(workId, { ...input, ...(unpriced ? { acceptUnpriced: true } : {}) }, { silent: true });
      onQueued?.(result.jobs);
      toast.success(`Queued clip for shot ${shot.sceneId}`);
      onClose();
    } catch (error) {
      if (error.context?.jobs?.length) onQueued?.(error.context.jobs);
      setPreview({ input, rulesRevision, attempt, error: error.message || 'Could not queue clip render' });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-w-0 space-y-2 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        {still?.src && <img className="h-10 w-16 rounded bg-port-bg object-contain" src={still.src} alt="" />}
        {frames.length > 0 && (
          <div className="min-w-0 flex-1 basis-32">
            <label htmlFor={idPrefix} className="mb-0.5 block text-port-text-muted">Start frame</label>
            <select id={idPrefix} className={`${FIELD} w-full`} value={startStill ?? ''} disabled={submitting || capturing}
              onChange={event => setPicked({ take: identity, filename: event.target.value })}>
              {!still && <option value="" disabled>Choose another frame</option>}
              {frames.map(frame => <option key={frame.filename} value={frame.filename}>{frame.name || frame.filename}</option>)}
            </select>
          </div>
        )}
        {take?.video && videoRef && onKeep && (
          <button type="button" className="port-studio-btn" disabled={submitting || capturing}
            title="Save the full source frame at the playhead as a new still, before cropping or effects."
            onClick={grabFrame}>{capturing ? 'Saving frame…' : 'Use current frame'}</button>
        )}
      </div>
      {onPatch && frames.length > 1 && (
        <div className="flex flex-wrap items-center gap-2">
          {endFrame?.src && <img className="h-10 w-16 rounded bg-port-bg object-contain" src={endFrame.src} alt="" />}
          <div className="min-w-0 flex-1 basis-32">
            <label htmlFor={`${idPrefix}-end`} className="mb-0.5 block text-port-text-muted">End frame</label>
            <select id={`${idPrefix}-end`} className={`${FIELD} w-full`} value={endFrame?.filename ?? ''} disabled={submitting}
              onChange={event => onPatch({ endFrame: event.target.value || null })}>
              <option value="">None</option>
              {frames.map(frame => <option key={frame.filename} value={frame.filename} disabled={frame.filename === startStill}>{frame.name || frame.filename}</option>)}
            </select>
          </div>
        </div>
      )}
      {onPatch && onSaved && (
        <FilmShotJoins workId={workId} shot={shot} revision={revision} startStill={startStill} endFrame={endFrame?.filename}
          disabled={Boolean(blocked) || submitting || capturing} onSaved={onSaved}
          onTraded={(filename) => setPicked({ take: identity, filename })}
          grok={lane === 'grok'} layout={entry?.startFrameLayout === true} layoutSkipped={lastItem?.layoutSkipped}
          onLayout={(startFrameLayout) => onPatch({ startFrameLayout: startFrameLayout || null })} />
      )}
      {endFrame && lastItem?.endFrameSkipped && <p role="status" className="text-port-warning">Renders without the end frame. {lastItem.endFrameSkipped}.</p>}
      {onPatch && (
        <FilmShotReferences label="Clip references" picks={entry?.clipReferences ?? null} automaticText="None. The start frame already shows the cast." resetLabel="Remove all"
          skipped={lastItem?.skippedReferences} offers={cast?.references} offersStatus={cast?.status} moodBoardId={moodBoardId} disabled={submitting}
          unsentText={endFrame && !lastItem?.endFrameSkipped ? 'This renderer cannot send every reference beside the end frame. Set End frame to None or choose another renderer.' : undefined}
          onSave={(clipReferences) => onPatch({ clipReferences })} />
      )}
      {lastItem?.startFrameGuides && <p role="status" className="text-port-text-muted">With references, this model uses the start frame as a guide, so the clip may not open on it exactly.</p>}
      {still && !editing && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-port-text-muted tabular-nums">
          {item?.width && item?.height && <span>Request <strong className="text-port-text">{item.width}×{item.height}</strong></span>}
          <span>In cut <strong className="text-port-text">{normalizeFrame(revision?.finishing?.frame).aspect} · {round3(shot.endSec - shot.startSec)} s</strong></span>
        </div>
      )}
      {!still && !capturing && <p className="text-port-text-muted">
        {take?.file && !take.video ? 'Keep this local frame or choose a saved frame.' : frames.length
          ? 'Choose an available frame to start this clip.' : 'Render or attach a still take for this shot first.'}
      </p>}
      {blocked && <div className="flex flex-wrap items-center gap-2">
        {onSave
          ? <button type="button" className="port-studio-btn" onClick={() => onSave()}>Save draft to preview</button>
          : <p className="text-port-text-muted">{blocked}</p>}
      </div>}
      {editing && (
        <div className="space-y-1.5">
          <label htmlFor={`${idPrefix}-motion`} className="block font-medium">Motion from this frame</label>
          <textarea className={`${FIELD} w-full leading-relaxed`} id={`${idPrefix}-motion`} rows={5} value={motion}
            aria-invalid={motion.length > FILM_SHOT_PROMPT_MAX} onChange={event => setMotion(event.target.value)} />
          {motion.length > FILM_SHOT_PROMPT_MAX && <p role="alert" className="text-port-error">
            {motion.length} characters. Shorten to {FILM_SHOT_PROMPT_MAX} to save.
          </p>}
          <p className="text-port-text-muted">Saving sets the motion prompt for this shot. Review the new preview before queueing.</p>
          <div className="flex flex-wrap gap-1.5">
            <button type="button" className="port-studio-btn" disabled={!motion.trim() || motion.length > FILM_SHOT_PROMPT_MAX || !onSaveMotion}
              onClick={() => { onSaveMotion({ motionMode: true, motionPrompt: motion }); setMotion(null); }}>Save motion</button>
            <button type="button" className="port-studio-btn" onClick={() => setMotion(null)}>Discard changes</button>
          </div>
        </div>
      )}
      {!editing && !blocked && still && !ready && !target.error && <p className="text-port-text-muted">{lane ? 'Choose a model to preview this clip.' : 'Choose a renderer to preview duration and price.'}</p>}
      {input && !quote && <p role="status" className="text-port-text-muted">Preparing clip…</p>}
      {item && (
        <p role="status" className="text-xs text-port-text">
          Queue {round3(item.clipSec)} s clip{item.lengthReason ? `, because ${item.lengthReason},` : ''} on {laneLabel}{modelLabel ? ` · ${modelLabel}` : ''}. {unpriced ? 'Price unknown for this renderer.' : `About ${formatUsd(data.estimateUsd)}.`}
          {item.hasClip && <span className="ml-1.5 rounded bg-port-accent/15 px-1 text-[10px] text-port-accent">Another take</span>}
        </p>
      )}
      {item && unpriced && (
        <label className="flex min-h-7 items-start gap-1.5 text-xs pointer-coarse:min-h-11">
          <input type="checkbox" checked={accepted} onChange={(event) => setAccepted(event.target.checked)} />
          <span>I accept queueing this clip without a price estimate.</span>
        </label>
      )}
      {skipped && <p role="status" className="text-xs text-port-warning">Skipped: {skipped.reason}.</p>}
      {quote?.error && <div role="alert" className="flex flex-wrap items-center gap-2 text-port-error">
        <span className="min-w-0 break-words">{quote.error}</span>
        <button type="button" className="port-studio-btn" onClick={() => setAttempt(n => n + 1)}>Retry preview</button>
      </div>}
      {item && (
        <details className="text-xs">
          <summary className="cursor-pointer text-[11px] text-port-text-muted">Sent prompt</summary>
          <div className="mt-1">
            <SentPromptPanel prompt={item.prompt} sentPrompt={item.sentPrompt} sentNegativePrompt={item.sentNegativePrompt}
              additions={withoutHouseRules(item.promptAdditions)} asWrittenText="Sent to the renderer exactly as written." />
          </div>
        </details>
      )}
      <HouseRulesToggle on={rulesOn} onChange={setRulesOn} disabled={submitting} additions={data ? item?.promptAdditions ?? [] : null} refused={Boolean(quote?.error)} />
      <div className="flex flex-wrap gap-1.5">
        <button type="button" className="port-studio-btn port-studio-btn-primary" disabled={!canQueue} onClick={submit}>
          {submitting ? 'Queueing…' : 'Queue clip'}
        </button>
        {onSaveMotion && still && !editing && <button type="button" className="port-studio-btn" disabled={submitting}
          onClick={() => setMotion(savedMotion?.motionPrompt ?? suggestedMotionPrompt(shot))}>Edit motion</button>}
        <button type="button" className="port-studio-btn" disabled={submitting || editing} onClick={onClose}>Cancel</button>
      </div>
    </div>
  );
}

/**
 * `entry` is the shot's saved finishing and `onPatch(patch)` saves into it; without `onPatch` the shot's own references
 * and end frame are not offered. `cast` is `useFilmPromptCast`'s answer, read once `onOpen` says a form is showing.
 * `onSaved(work, base)` takes the script a finished loop was filed in. `onEdit` opens the edit of the take on screen, and `editBlocked` says why it can't yet.
 */
export default function FilmShotInlineRender({ workId, shot, revision, take, videoRef, onKeep, onSave, savedMotion, onSaveMotion, stable = false, blocked = null, stillJobs = null, clipJobs = null, entry = null, onPatch = null, cast = null, moodBoardId = null, onOpen, onSaved, onEdit = null, editBlocked = null }) {
  const [panel, setPanel] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const target = useFilmClipRenderer();
  const show = (next) => { setPanel(next); if (next) onOpen?.(); };
  const closeClip = () => { setPanel(null); target.pickLane(''); };
  const stillRendering = Boolean(stillJobs?.rendering?.has(shot.sceneId));
  const clipRendering = Boolean(clipJobs?.rendering?.has(shot.sceneId));
  const stillFailed = !stillRendering ? stillJobs?.failed?.get(shot.sceneId) : null;
  const clipFailed = !clipRendering ? clipJobs?.failed?.get(shot.sceneId) : null;
  const [checkAgain, checking] = useAsyncAction(async () => {
    const { jobId } = await collectPaidMediaJob(clipFailed.jobId, { silent: true });
    clipJobs.add([{ jobId, shotId: shot.sceneId }]);
  }, { errorMessage: 'Could not check the clip again' });
  const reason = blocked || (!stable ? 'Give this shot its own [[SHOT]] note before rendering takes directly.' : !revision?.contentHash ? 'Save the draft before rendering.' : null);

  return (
    <section aria-label="Render a take for this shot" className="space-y-2 rounded border border-port-border/80 bg-port-bg/30 p-2">
      <div className="flex flex-wrap items-center gap-1.5">
        {clipFailed?.collectable && (
          <button type="button" className="port-studio-btn" disabled={checking} onClick={checkAgain}
            title="The provider accepted this clip, but it never arrived. Fetch it without paying again.">
            {checking ? 'Checking…' : 'Check again (no new charge)'}
          </button>
        )}
        <FilmClipRenderer target={target} disabled={clipRendering || submitting} onPick={() => show('clip')} />
        {!target.lane && (
          <button type="button" className="port-studio-btn" aria-expanded={panel === 'clip'} disabled={clipRendering}
            onClick={() => show(panel === 'clip' ? null : 'clip')}>
            {clipRendering ? 'Clip rendering…' : 'Render new clip'}
          </button>
        )}
        {panel !== 'clip' && (
          <button type="button" className="port-studio-btn" aria-expanded={panel === 'still'}
            disabled={(Boolean(reason) && panel !== 'still') || stillRendering}
            onClick={() => show(panel === 'still' ? null : 'still')}>
            {stillRendering ? 'Still rendering…' : 'Render new still'}
          </button>
        )}
        {panel !== 'clip' && (
          <button type="button" className="port-studio-btn" aria-expanded={panel === 'loop'} disabled={Boolean(reason) && panel !== 'loop'}
            onClick={() => show(panel === 'loop' ? null : 'loop')}>Make GIF loop</button>
        )}
        {onEdit && panel === null && (
          <button type="button" className="port-studio-btn" disabled={Boolean(editBlocked)}
            title={editBlocked ?? 'Send this take to a model with what to change. The result is a new take.'} onClick={onEdit}>
            {take.video ? 'Edit this clip' : 'Edit this still'}
          </button>
        )}
      </div>
      {reason && !panel && <p className="text-[11px] text-port-text-muted">{reason}</p>}
      {stillFailed && <p role="alert" className="text-[11px] text-port-error">Last still failed: {stillFailed.error || 'render failed'}<FfmpegSettingsLink error={stillFailed.error} /></p>}
      {clipFailed && <p role="alert" className="text-[11px] text-port-error">Last {clipFailed.extension ? 'extension' : 'clip'} failed: {clipFailed.error || 'render failed'}{clipFailed.extension && !clipFailed.collectable ? ' To try again, extend the take.' : ''}<FfmpegSettingsLink error={clipFailed.error} /></p>}
      {panel === 'still' && !stillRendering && (
        <InlineStillForm workId={workId} shot={shot} revision={revision} blocked={reason} entry={entry} onPatch={stable ? onPatch : null}
          cast={cast} moodBoardId={moodBoardId} onQueued={stillJobs?.add} onClose={() => setPanel(null)} />
      )}
      {panel === 'loop' && (
        <FilmFrameLoop workId={workId} shot={shot} revision={revision} blocked={reason} onSaved={onSaved} onClose={() => setPanel(null)} />
      )}
      {panel === 'clip' && (
        <InlineClipForm workId={workId} shot={shot} revision={revision} target={target}
          take={take} videoRef={videoRef} onKeep={stable ? onKeep : null} onSave={stable ? onSave : null}
          savedMotion={savedMotion} onSaveMotion={onSaveMotion} onSaved={onSaved}
          entry={entry} onPatch={stable ? onPatch : null} cast={cast} moodBoardId={moodBoardId}
          blocked={clipRendering ? 'A clip is already rendering.' : reason} submitting={submitting} setSubmitting={setSubmitting}
          onQueued={clipJobs?.add} onClose={closeClip} />
      )}
    </section>
  );
}
