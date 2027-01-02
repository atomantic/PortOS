// Maps a Film shot to the shared clip form: preview and queue one clip on the renderer picked above it.

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { normalizeFrame } from '../../../../../server/lib/film/filmFrame.js';
import { FILM_SHOT_PROMPT_MAX } from '../../../../../server/lib/film/shotEffectsValidation.js';
import { shotEndFrame } from '../../../../../server/lib/film/shotFrames.js';
import { round3 } from '../../../../../server/lib/primitives/roundNumber.js';
import { useAsyncAction } from '../../../hooks/useAsyncAction.js';
import useMounted from '../../../hooks/useMounted.js';
import { useModelInputPreview } from '../../../hooks/useModelInputPreview.js';
import { filmDefaultTake, isRejectedFilmTake, rehearsalsFirst } from '../../../lib/filmScript.js';
import { suggestedMotionPrompt } from '../../../lib/filmShotPrompt.js';
import { formatTimecode, formatUsd } from '../../../lib/formatters.js';
import { previewFilmClips, queueFilmClips } from '../../../services/apiFilm';
import ShotClipForm from '../../shotStudio/ShotClipForm.jsx';
import toast from '../../ui/Toast';
import { captureFrame } from '../study/studyFrames.js';
import { filmReferences } from './filmReferences.js';
import { useFilmShotJoins } from './useFilmShotJoins.js';

const frameOption = (frame) => ({ value: frame.filename, label: frame.name || frame.filename });

/** The start and end frames to pick from, with the current picture kept as a new still on request. */
function clipFrames({ id, frames, still, startStill, endFrame, disabled, capturing, capture, onStart, onEnd }) {
  // A clip that ends on a 3D rehearsal would show its stand-ins.
  const ends = frames.filter((frame) => !frame.rehearsal);
  return [
    {
      id: `${id}-start`, label: 'Start frame', src: still?.src, value: startStill ?? '', disabled: disabled || capturing, onChange: onStart,
      options: frames.length ? [...(still ? [] : [{ value: '', label: 'Choose another frame', disabled: true }]), ...frames.map(frameOption)] : [],
      action: capture && {
        id: 'capture', label: capturing ? 'Saving frame…' : 'Use current frame', disabled: disabled || capturing, onClick: capture,
        title: 'Save the full source frame at the playhead as a new still, before cropping or effects.',
      },
    },
    onEnd && frames.length > 1 && (endFrame || ends.some((frame) => frame.filename !== startStill)) && {
      id: `${id}-end`, label: 'End frame', src: endFrame?.src, value: endFrame?.filename ?? '', disabled, onChange: onEnd,
      options: [{ value: '', label: 'None' }, ...ends.map((frame) => ({ ...frameOption(frame), disabled: frame.filename === startStill }))],
    },
  ];
}

/** The clip's motion text while it is being edited. A button saves it, because saving also makes the clip follow it. */
function motionPrompt({ id, motion, setMotion, onSaveMotion }) {
  return {
    id: `${id}-motion`, label: 'Motion from this frame', rows: 5, value: motion, limit: FILM_SHOT_PROMPT_MAX, onType: setMotion,
    notices: [{ id: 'saving', text: 'Saving sets the motion prompt for this shot. Review the new preview before queueing.' }],
    actions: [
      {
        id: 'save', label: 'Save motion', disabled: !motion.trim() || motion.length > FILM_SHOT_PROMPT_MAX || !onSaveMotion,
        onClick: () => { onSaveMotion({ motionMode: true, motionPrompt: motion }); setMotion(null); },
      },
      { id: 'discard', label: 'Discard changes', onClick: () => setMotion(null) },
    ],
  };
}

const noStill = (take, frames) => (take?.file && !take.video ? 'Keep this local frame or choose a saved frame.'
  : frames.length ? 'Choose an available frame to start this clip.' : 'Render or attach a still take for this shot first.');

export default function FilmClipForm({ workId, shot, revision, target, take, videoRef, onKeep, blocked, entry, onPatch, cast, moodBoardId, onSave, savedMotion, onSaveMotion, onSaved, onQueued, onClose, submitting, setSubmitting, retrySeed = null, startWith = null }) {
  const id = useId();
  const retryChanged = retrySeed && (retrySeed.expectedContentHash !== revision?.contentHash || retrySeed.expectedFinishingRevision !== (revision?.finishing?.revision ?? null));
  const renderBlocked = blocked || (retryChanged ? 'The saved shot changed. Cancel and open the retry again.' : null);
  const { lane, model, label: laneLabel, modelLabel, ready } = target;
  const [picked, setPicked] = useState(() => {
    const filename = retrySeed?.startStill ?? startWith;
    return filename ? { take: take?.file ?? take?.src, filename } : null;
  });
  const [motion, setMotion] = useState(null);
  const editing = motion !== null;
  const identity = take?.file ?? take?.src;
  // A 3D rehearsal is made to start from, so it is offered first. It is never the start frame that nobody chose.
  const frames = rehearsalsFirst(shot.takes.filter((item) => !item.video && !isRejectedFilmTake(item)));
  const preferred = take && !take.video && !take.rehearsal ? take : filmDefaultTake(shot, { kind: 'still' });
  const source = picked && (retrySeed || picked.take === identity) ? picked.filename : preferred?.filename;
  const still = frames.find((frame) => frame.filename === source);
  const [motionOverride, setMotionOverride] = useState(retrySeed?.motion ?? null);
  const overrideEmpty = motionOverride !== null && !motionOverride.trim();
  const overrideValid = motionOverride === null || (!overrideEmpty && motionOverride.length <= FILM_SHOT_PROMPT_MAX);
  const [rulesOn, setRulesOn] = useState(retrySeed?.houseRules ?? true);
  const [retained, setRetained] = useState(null);
  const [queueError, setQueueError] = useState(null);
  const pendingCount = useRef(0);
  const mountedRef = useMounted();
  const [fetching, setFetching] = useState(false);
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
  const { joins, joining } = useFilmShotJoins({
    workId, shot, revision, startStill, endFrame: endFrame?.filename, disabled: Boolean(renderBlocked) || submitting || capturing,
    onSaved, onTraded: (filename) => setPicked({ take: identity, filename }),
  });
  const input = useMemo(() => (!renderBlocked && !capturing && !editing && overrideValid && startStill && revision?.id && revision.contentHash && ready ? {
    startStill,
    ...(motionOverride !== null ? { motionOverride } : {}),
    draftVersionId: revision.id,
    expectedContentHash: revision.contentHash,
    shotIds: [shot.sceneId],
    lane,
    onlyApproved: false,
    ...(model ? { model } : {}),
    ...(rulesOn ? {} : { houseRules: false }),
    // Speed and start offset set the length and price. An unseen finishing change requires a new preview.
    expectedFinishingRevision: revision.finishing?.revision ?? null,
  } : null), [renderBlocked, capturing, editing, overrideValid, motionOverride, startStill, revision?.id, revision?.contentHash, revision?.finishing?.revision, shot.sceneId, lane, model, ready, rulesOn]);

  const fetchPreview = useCallback((body, options) => {
    pendingCount.current += 1;
    if (mountedRef.current) setFetching(true);
    return previewFilmClips(workId, body, options).finally(() => {
      pendingCount.current -= 1;
      if (pendingCount.current === 0 && mountedRef.current) setFetching(false);
    });
  }, [workId]);

  const { preview: previewData, error: previewError, retry: retryPreview } = useModelInputPreview(fetchPreview, input, {
    enabled: Boolean(input),
  });

  useEffect(() => {
    if (previewData) setRetained({ lane, model: model || undefined, data: previewData });
  }, [previewData, lane, model]);

  const activeQueueError = queueError?.input === input ? queueError.message : null;
  const displayError = activeQueueError || previewError;
  // The last answer for this renderer keeps the preview and price mounted while its replacement loads.
  const retainedData = retained && retained.lane === lane && retained.model === (model || undefined) ? retained.data : null;
  const lastItem = (previewData ?? retainedData)?.shots?.[0] ?? null;
  // Do not briefly enable a paid render with a stale quote while its replacement loads.
  const data = !activeQueueError ? previewData : null;
  const item = data?.shots?.[0] ?? null;
  const skipped = data?.skipped?.[0];
  const unpriced = data?.estimateUsd === null;
  const shownData = displayError ? null : (previewData ?? (ready && !renderBlocked ? retainedData : null));
  const shownItem = shownData?.shots?.[0] ?? null;
  const shownUnpriced = shownData?.estimateUsd === null;
  const stale = Boolean(shownItem && !item);
  const canQueue = Boolean(item) && !submitting;
  const submit = async () => {
    if (!canQueue || !input) return;
    setQueueError(null);
    setSubmitting(true);
    try {
      const result = await queueFilmClips(workId, { ...input, ...(unpriced ? { acceptUnpriced: true } : {}) }, { silent: true });
      onQueued?.(result.jobs);
      toast.success(`Queued clip for shot ${shot.sceneId}`);
      onClose();
    } catch (error) {
      if (error.context?.jobs?.length) onQueued?.(error.context.jobs);
      setQueueError({ input, message: error.message || 'Could not queue clip render' });
    } finally {
      setSubmitting(false);
    }
  };

  const layout = entry?.startFrameLayout === true;
  const frameLocked = Boolean(renderBlocked) || submitting || capturing || joining;
  const form = {
    frames: clipFrames({
      id, frames, still, startStill, endFrame, disabled: submitting, capturing, capture: take?.video && videoRef && onKeep ? grabFrame : null,
      onStart: (filename) => setPicked({ take: identity, filename }), onEnd: onPatch ? (filename) => onPatch({ endFrame: filename || null }) : null,
    }),
    joins: onPatch && onSaved ? joins : [],
    options: [onPatch && onSaved && (lane === 'grok' || layout) && {
      id: `${id}-layout`, checked: layout, disabled: frameLocked, onChange: (on) => onPatch({ startFrameLayout: on || null }),
      label: 'Start frame for layout only (the clip references lead, and the clip may not open on it exactly)',
    }],
    frameNotices: [
      layout && lastItem?.layoutSkipped && { id: 'layout-skipped', role: 'status', tone: 'warning', text: `The clip starts on the start frame. ${lastItem.layoutSkipped}.` },
      endFrame && lastItem?.endFrameSkipped && { id: 'end-skipped', role: 'status', tone: 'warning', text: `Renders without the end frame. ${lastItem.endFrameSkipped}.` },
      lastItem?.startFrameGuides && { id: 'start-guides', role: 'status', text: 'With references, this model uses the start frame as a guide, so the clip may not open on it exactly.' },
      !still && !capturing && { id: 'no-still', text: noStill(take, frames) },
    ],
    references: onPatch ? filmReferences({
      label: 'Clip references', picks: entry?.clipReferences ?? null, autoText: 'None. The start frame already shows the cast.', resetLabel: 'Remove all',
      skipped: lastItem?.skippedReferences, cast, moodBoardId, disabled: submitting,
      unsentText: endFrame && !lastItem?.endFrameSkipped ? 'This renderer cannot send every reference beside the end frame. Set End frame to None or choose another renderer.' : undefined,
      onSave: (clipReferences) => onPatch({ clipReferences }),
    }) : null,
    prompt: editing ? motionPrompt({ id, motion, setMotion, onSaveMotion }) : motionOverride !== null ? {
      id: `${id}-override`, label: 'Motion for this render only', value: motionOverride, rows: 5, limit: FILM_SHOT_PROMPT_MAX,
      disabled: submitting, onType: setMotionOverride,
      notices: [
        overrideEmpty && { id: 'empty-override', role: 'alert', tone: 'warning', text: 'Custom motion cannot be empty. Enter motion text to preview and queue, or use the shot prompt.' },
        { id: 'scope', text: 'This replaces the motion for this clip only. Your shot prompt and other takes stay unchanged.' },
      ],
      actions: [{ id: 'reset', label: 'Use shot prompt', disabled: submitting, onClick: () => setMotionOverride(null) }],
    } : null,
    request: still && !editing ? {
      prompt: shownItem?.prompt, preview: { preview: shownItem, error: displayError }, busy: fetching && input && !previewData ? 'Preparing clip…' : null, stale,
      facts: [
        shownItem?.width && shownItem?.height && { label: 'Request', value: `${shownItem.width}×${shownItem.height}` },
        { label: 'In cut', value: `${normalizeFrame(revision?.finishing?.frame).aspect} · ${round3(shot.endSec - shot.startSec)} s` },
      ].filter(Boolean),
      notices: [
        !renderBlocked && !ready && !target.error && { id: 'no-renderer', text: lane ? 'Choose a model to preview this clip.' : 'Choose a renderer to preview duration and price.' },
        skipped && { id: 'skipped', role: 'status', tone: 'warning', text: `Skipped: ${skipped.reason}.` },
      ],
      houseRules: { on: rulesOn, onChange: setRulesOn, disabled: submitting },
      onRetry: () => { setQueueError(null); retryPreview(); },
    } : null,
    notices: [shownUnpriced && shownItem && { id: 'unknown-price', text: 'Price unknown. Queueing accepts this render without a price estimate.', tone: 'warning', boxed: true, role: 'status' }, renderBlocked && (onSave && !retryChanged
      ? { id: 'blocked', action: { label: 'Save script to preview', onClick: () => onSave() } } : { id: 'blocked', text: renderBlocked })],
    price: shownItem ? {
      text: `Queue ${round3(shownItem.clipSec)} s clip${shownItem.lengthReason ? `, because ${shownItem.lengthReason},` : ''} on ${laneLabel}${modelLabel ? ` · ${modelLabel}` : ''}. ${shownUnpriced ? 'Price unknown for this renderer.' : `About ${formatUsd(shownData.estimateUsd)}.`}`,
      badge: shownItem.hasClip ? 'Another take' : null,
      stale,
    } : null,
    actions: [
      { id: 'queue', label: submitting ? 'Queueing…' : 'Queue clip', emphasis: 'primary', disabled: !canQueue, onClick: submit },
      still && !editing && motionOverride === null && {
        id: 'override', label: 'Customize render prompt', disabled: submitting, onClick: () => setMotionOverride(savedMotion?.motionPrompt ?? suggestedMotionPrompt(shot)),
      },
      onSaveMotion && still && !editing && motionOverride === null && {
        id: 'motion', label: 'Edit motion', disabled: submitting, onClick: () => setMotion(savedMotion?.motionPrompt ?? suggestedMotionPrompt(shot)),
      },
      { id: 'cancel', label: 'Cancel', disabled: submitting || editing, onClick: onClose },
    ],
  };
  return <ShotClipForm form={form} />;
}
