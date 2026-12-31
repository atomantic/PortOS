// Maps a Film shot to the shared frame form: preview and queue one still or end frame.

import { useEffect, useId, useMemo, useState } from 'react';
import { FILM_SHOT_PROMPT_MAX } from '../../../../../server/lib/film/shotEffectsValidation.js';
import { useHouseRulesRevision } from '../../../hooks/useHouseRulesRevision';
import { filmDefaultTake } from '../../../lib/filmScript.js';
import { scriptShotPrompt } from '../../../lib/filmShotPrompt.js';
import { formatUsd } from '../../../lib/formatters.js';
import { imagePinOptions, modeLabel } from '../../../lib/imageGenBackends';
import { previewFilmStills, queueFilmStills } from '../../../services/apiFilm';
import ShotFrameForm from '../../shotStudio/ShotFrameForm.jsx';
import toast from '../../ui/Toast';
import { filmReferences } from './filmReferences.js';

const NO_PIN = { imageMode: null, imageModelId: null };

/** The words one of the shot's two pictures is made from. Blank, or back at the script's own wording, saves as null. */
function framePrompt({ id, shot, entry, end, disabled, onPatch }) {
  const field = end ? 'endFramePrompt' : 'prompt';
  const fallback = end ? '' : scriptShotPrompt(shot);
  const value = entry?.[field] ?? fallback;
  return {
    id, value, disabled, limit: FILM_SHOT_PROMPT_MAX,
    label: end ? 'What the end frame shows' : 'What this frame shows',
    placeholder: end ? 'The same view a moment later. Say only what has changed.' : undefined,
    onCommit: (text) => { if (text !== value) onPatch({ [field]: !text.trim() || text === fallback ? null : text }); },
  };
}

export default function FilmStillForm({ workId, shot, revision, blocked, entry, onPatch, cast, moodBoardId, onQueued, onClose }) {
  const id = useId();
  const startFrame = filmDefaultTake(shot, { kind: 'still' });
  const [wantsEnd, setEnd] = useState(false);
  const end = wantsEnd && Boolean(startFrame);
  // An end frame has no words of its own until the director writes them.
  const unprompted = end && !entry?.endFramePrompt;
  const [pin, setPin] = useState(NO_PIN);
  const [rulesOn, setRulesOn] = useState(true);
  const rulesRevision = useHouseRulesRevision();
  const [preview, setPreview] = useState({ status: 'idle', data: null, error: null });
  const [attempt, setAttempt] = useState(0);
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
  }, [workId, input, rulesRevision, attempt]);

  // Only the request on screen can be queued, never one whose settings changed since.
  const data = preview.status === 'ready' && preview.input === input ? preview.data : null;
  const item = data?.shots?.[0] ?? null;
  const skipped = data?.skipped?.[0] ?? null;
  // The last answer keeps the automatic references on screen while its replacement loads.
  const shown = preview.data?.shots?.[0] ?? null;
  const noun = end ? 'end frame' : 'still';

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

  const form = {
    pick: onPatch && startFrame ? {
      label: 'Frame to render', value: end ? 'end' : 'start', disabled: submitting, onChange: (frame) => setEnd(frame === 'end'),
      options: [{ value: 'start', label: 'Start frame' }, { value: 'end', label: 'End frame' }],
    } : null,
    renderer: {
      id: `${id}-renderer`, label: 'Renderer', value: pin.imageMode ?? '', options: imagePinOptions('Image Gen default'), disabled: submitting,
      onChange: (mode) => setPin({ imageMode: mode || null, imageModelId: null }),
      // A typed model previews once, when it is finished.
      imageModel: { value: pin.imageModelId, commit: 'blur', onChange: (imageModelId) => setPin((current) => ({ ...current, imageModelId })) },
    },
    references: onPatch ? filmReferences({
      label: 'Frame references', picks: entry?.frameReferences ?? null, autoText: 'Auto: cast named in this shot',
      automatic: (shown?.references ?? []).filter((reference) => !reference.start), skipped: shown?.skippedReferences,
      cast, moodBoardId, disabled: submitting, onSave: (frameReferences) => onPatch({ frameReferences }),
    }) : null,
    frames: [{
      id: end ? 'end' : 'start',
      prompt: onPatch ? framePrompt({ id: `${id}-prompt`, shot, entry, end, disabled: submitting, onPatch }) : null,
      request: {
        prompt: item?.prompt, preview: { preview: item, error: item ? null : preview.error },
        busy: preview.status === 'loading' ? 'Preparing still prompt…' : null,
        houseRules: { on: rulesOn, onChange: setRulesOn, disabled: submitting },
        onRetry: () => setAttempt((n) => n + 1),
        notices: [
          end && { id: 'start-first', text: 'The start frame is sent as the first reference, so the place, people and light carry over.' },
          blocked ? { id: 'blocked', text: blocked } : unprompted && { id: 'unprompted', text: 'Describe the end frame to preview it.' },
          skipped && { id: 'skipped', role: 'status', tone: 'warning', text: `Skipped: ${skipped.reason}.` },
        ],
      },
      notices: [item && preview.error && { id: 'not-queued', role: 'alert', tone: 'error', text: preview.error }],
      price: item ? {
        text: `Render 1 ${noun} on ${modeLabel(data.mode)}${data.model ? ` · ${data.model}` : ''}. ${data.estimateUsd === null ? 'No price estimate for this renderer.' : `About ${formatUsd(data.estimateUsd)}.`}`,
        badge: item.hasTake ? 'Another take' : null,
      } : null,
      actions: [
        { id: 'queue', label: submitting ? 'Queueing…' : `Queue ${noun}`, emphasis: 'primary', disabled: !item || submitting, onClick: submit },
        { id: 'cancel', label: 'Cancel', onClick: onClose },
      ],
    }],
  };
  return <ShotFrameForm form={form} />;
}
