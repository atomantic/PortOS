// Maps a Film shot to the shared clip form: preview and queue one clip on the renderer picked above it.

import { useEffect, useId, useMemo, useState } from 'react';
import { normalizeFrame } from '../../../../../server/lib/film/filmFrame.js';
import { FILM_SHOT_PROMPT_MAX } from '../../../../../server/lib/film/shotEffectsValidation.js';
import { shotEndFrame } from '../../../../../server/lib/film/shotFrames.js';
import { round3 } from '../../../../../server/lib/primitives/roundNumber.js';
import { useAsyncAction } from '../../../hooks/useAsyncAction.js';
import { useHouseRulesRevision } from '../../../hooks/useHouseRulesRevision';
import { filmDefaultTake } from '../../../lib/filmScript.js';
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
  return [
    {
      id: `${id}-start`, label: 'Start frame', src: still?.src, value: startStill ?? '', disabled: disabled || capturing, onChange: onStart,
      options: frames.length ? [...(still ? [] : [{ value: '', label: 'Choose another frame', disabled: true }]), ...frames.map(frameOption)] : [],
      action: capture && {
        id: 'capture', label: capturing ? 'Saving frame…' : 'Use current frame', disabled: disabled || capturing, onClick: capture,
        title: 'Save the full source frame at the playhead as a new still, before cropping or effects.',
      },
    },
    onEnd && frames.length > 1 && {
      id: `${id}-end`, label: 'End frame', src: endFrame?.src, value: endFrame?.filename ?? '', disabled, onChange: onEnd,
      options: [{ value: '', label: 'None' }, ...frames.map((frame) => ({ ...frameOption(frame), disabled: frame.filename === startStill }))],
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

export default function FilmClipForm({ workId, shot, revision, target, take, videoRef, onKeep, blocked, entry, onPatch, cast, moodBoardId, onSave, savedMotion, onSaveMotion, onSaved, onQueued, onClose, submitting, setSubmitting, retrySeed = null }) {
  const id = useId();
  const retryChanged = retrySeed && (retrySeed.expectedContentHash !== revision?.contentHash || retrySeed.expectedFinishingRevision !== (revision?.finishing?.revision ?? null));
  const renderBlocked = blocked || (retryChanged ? 'The saved shot changed. Cancel and reopen Prompt used before retrying.' : null);
  const { lane, model, label: laneLabel, modelLabel, ready } = target;
  const [picked, setPicked] = useState(() => retrySeed ? { take: take?.file ?? take?.src, filename: retrySeed.startStill } : null);
  const [motion, setMotion] = useState(null);
  const editing = motion !== null;
  const identity = take?.file ?? take?.src;
  const frames = shot.takes.filter((item) => !item.video && item.review !== 'rejected');
  const preferred = take && !take.video ? take : filmDefaultTake(shot, { kind: 'still' });
  const source = picked && (retrySeed || picked.take === identity) ? picked.filename : preferred?.filename;
  const still = frames.find((frame) => frame.filename === source);
  const [motionOverride, setMotionOverride] = useState(retrySeed?.motion ?? null);
  const overrideValid = motionOverride === null || (Boolean(motionOverride.trim()) && motionOverride.length <= FILM_SHOT_PROMPT_MAX);
  const [rulesOn, setRulesOn] = useState(retrySeed?.houseRules ?? true);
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

  useEffect(() => {
    if (!input) return undefined;
    let current = true;
    previewFilmClips(workId, input, { silent: true })
      .then((data) => { if (current) setPreview({ input, rulesRevision, attempt, data }); })
      .catch((error) => { if (current) setPreview({ input, rulesRevision, attempt, error: error.message || 'Could not prepare clip render' }); });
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
  const canQueue = Boolean(item) && !submitting;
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
      notices: [{ id: 'scope', text: 'This replaces the motion for this clip only. Your shot prompt and other takes stay unchanged.' }],
      actions: [{ id: 'reset', label: 'Use shot prompt', disabled: submitting, onClick: () => setMotionOverride(null) }],
    } : null,
    request: still && !editing ? {
      prompt: item?.prompt, preview: { preview: item ?? null, error: quote?.error }, busy: input && !quote ? 'Preparing clip…' : null,
      facts: [
        item?.width && item?.height && { label: 'Request', value: `${item.width}×${item.height}` },
        { label: 'In cut', value: `${normalizeFrame(revision?.finishing?.frame).aspect} · ${round3(shot.endSec - shot.startSec)} s` },
      ].filter(Boolean),
      notices: [
        !renderBlocked && !ready && !target.error && { id: 'no-renderer', text: lane ? 'Choose a model to preview this clip.' : 'Choose a renderer to preview duration and price.' },
        skipped && { id: 'skipped', role: 'status', tone: 'warning', text: `Skipped: ${skipped.reason}.` },
      ],
      houseRules: { on: rulesOn, onChange: setRulesOn, disabled: submitting },
      onRetry: () => setAttempt((n) => n + 1),
    } : null,
    notices: [unpriced && item && { id: 'unknown-price', text: 'Price unknown. Queueing accepts this render without a price estimate.', tone: 'warning', boxed: true, role: 'status' }, renderBlocked && (onSave && !retryChanged
      ? { id: 'blocked', action: { label: 'Save script to preview', onClick: () => onSave() } } : { id: 'blocked', text: renderBlocked })],
    price: item ? {
      text: `Queue ${round3(item.clipSec)} s clip${item.lengthReason ? `, because ${item.lengthReason},` : ''} on ${laneLabel}${modelLabel ? ` · ${modelLabel}` : ''}. ${unpriced ? 'Price unknown for this renderer.' : `About ${formatUsd(data.estimateUsd)}.`}`,
      badge: item.hasClip ? 'Another take' : null,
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
