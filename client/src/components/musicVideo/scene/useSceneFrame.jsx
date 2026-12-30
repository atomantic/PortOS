import { useRef, useState } from 'react';
import { Image as ImageIcon, ImagePlus, PencilLine, Shuffle, SkipBack, SkipForward, Wand2, X } from '../../icons';
import { slotTakeNote } from '../../../../../server/lib/musicVideo/musicVideoTakeNote.js';
import { castLookForTake } from '../../../../../server/lib/musicVideo/musicVideoCastLook.js';
import { ShotPicture } from '../../shotStudio/ShotFormParts.jsx';
import ShotRenderer from '../../shotStudio/ShotRenderer.jsx';
import SceneFrameRefineForm from './SceneFrameRefineForm.jsx';
import SceneTakeStrip from './SceneTakeStrip.jsx';
import { frameReferenceLimitNotice } from './frameReferenceLimit.js';
import { frameRenderer, frameRenderTargetOverrides } from './frameRenderer.js';
import { originalShotImageUrl, shotImageUrl } from './sceneImageTreatmentUrls.js';
import { useFrameRequest } from './useFrameRequest.js';

// A shot's frame prompt and its Clip tab's clip prompt are stored apart, so each box names the model it feeds.
const FRAME_PROMPT_HELP = 'What this frame shows. The image model renders it from this text plus the additions listed under it. What happens in the shot is the clip prompt on the Clip tab.';
const GENERAL_PROMPT_HELP = 'Anything the shot details don\'t cover. The frame\'s prompt is this text plus each shot detail, listed under it as its own part; what happens in the shot is the clip prompt on the Clip tab.';
const REFERENCE_LABELS = { '': 'Prompt only', start: 'Start frame', end: 'End frame' };
// Both render from the current prompt and Casting look; only Re-render replaces the selected frame (takes.js `replaceSelection`).
const NEW_TAKE_HINT = 'Renders another candidate and adds it to the takes below. The frame in use stays selected until you pick a new take.';
const RERENDER_HINT = 'Renders this frame again from the current Casting look and swaps it in as the selected frame. The old frame stays in the takes.';

function framePicture({ project, scene, index, start, endFrames, imageId, onOpenPreview }) {
  return {
    label: start ? (endFrames ? 'Start' : 'Still') : 'End', src: imageId ? shotImageUrl(project?.id, scene, imageId) : null,
    empty: start ? 'No still yet' : 'Optional', openLabel: `View scene ${index + 1} ${start ? 'reference' : 'end'} frame full size`,
    onOpen: () => onOpenPreview?.(`image:${imageId}`),
  };
}

function useFramePrompt({ id, start, fromSheet, endFrames, scene, onEditLocal, onSave, onDraft }) {
  const field = start ? 'framePrompt' : 'endFramePrompt';
  const label = start ? (fromSheet ? 'General frame prompt' : endFrames ? 'Start frame prompt' : 'Frame prompt') : 'End frame prompt';
  // Only text typed here is saved: focusing a box and leaving it must not overwrite a newer stored prompt.
  const dirty = useRef(false);
  return {
    id, label, value: scene[field] || '', help: { label: `About the ${label.toLowerCase()}`, text: start && fromSheet ? GENERAL_PROMPT_HELP : FRAME_PROMPT_HELP },
    placeholder: start ? (fromSheet ? 'Anything the shot details don\'t cover' : 'What the frame shows (empty: uses the clip prompt)') : 'Where the shot ends, e.g. her head thrown back, eyes white',
    onDraft,
    onCommit: (text) => { dirty.current = true; onEditLocal(scene.sceneId, { [field]: text }); },
    onSave: (text) => {
      if (!dirty.current) return;
      dirty.current = false;
      Promise.resolve(onSave(scene.sceneId, { [field]: text || null })).then((saved) => { if (saved === false) dirty.current = true; }, () => { dirty.current = true; });
    },
  };
}

function frameOlderLook(project, scene, assetId, kind, castMedia) {
  const selected = assetId ? (scene.takes || []).find((take) => take?.kind === kind && take.assetId === assetId) : null;
  // The server's warning (#16473) covers every character reference the record knows; Casting guides are read here.
  const olderCharacter = selected?.characterReferenceState || null;
  const olderLook = Boolean(olderCharacter) || (selected ? castLookForTake(project, scene, selected, castMedia).status === 'older' : false);
  return { olderCharacter, olderLook };
}

function renderTitle({ sourceWindow, needsPrompt, imageId, reference }) {
  if (sourceWindow) return `Plays ${sourceWindow.source?.label || 'the source shot'}'s frame`;
  if (needsPrompt) return 'Describe the end frame first';
  if (imageId) return NEW_TAKE_HINT;
  return reference ? `Render from the ${REFERENCE_LABELS[reference].toLowerCase()} with this prompt` : 'Render from this prompt';
}

/** The ways to fill a frame without rendering it. */
function frameSources({ start, scene, index, id, takes, onEditLocal, onSave }) {
  const { onImportTake, onContinueFromPrevious, previousHasClip, onEndFromNext, nextHasFrame, keepStillAsEnd, setKeepStillAsEnd, busy } = takes;
  return {
    actions: [
      onImportTake && {
        id: 'import', label: 'Import take', icon: ImagePlus, disabled: busy, ariaLabel: start ? undefined : 'Import end frame take',
        title: 'Add a frame from the gallery or an upload (e.g. made in an external tool) as a take', onClick: () => onImportTake(scene, start ? 'image' : 'endImage'),
      },
      start && onContinueFromPrevious && {
        id: 'previous', label: 'From previous shot', icon: SkipForward, disabled: busy || !previousHasClip,
        title: previousHasClip ? 'Start this shot from the last frame the previous shot shows in the cut' : 'The previous shot needs a clip or still first',
        onClick: () => onContinueFromPrevious(scene, { keepStillAsEnd: keepStillAsEnd && Boolean(scene.referenceImageId) }),
      },
      !start && onEndFromNext && {
        id: 'next', label: 'From next shot', icon: SkipBack, disabled: busy || !nextHasFrame, onClick: () => onEndFromNext(scene),
        title: nextHasFrame ? 'End this shot on the first frame the next shot shows in the cut' : 'There is no next shot with a clip or still',
      },
      !start && scene.endImageId && {
        id: 'clear', label: 'No end frame', icon: X, ariaLabel: `Clear scene ${index + 1} end frame`, title: 'The clip ends where the model takes it; the end frame\'s takes stay',
        onClick: () => { onEditLocal(scene.sceneId, { endImageId: null }); onSave(scene.sceneId, { endImageId: null }); },
      },
    ],
    toggle: start && onContinueFromPrevious && scene.referenceImageId ? {
      id: id('keep-still-end'), label: 'From previous shot: keep this frame as the end frame', checked: keepStillAsEnd, onChange: setKeepStillAsEnd,
    } : null,
  };
}

/**
 * One of a shot's two frames as `ShotFrameForm` takes it: `{ frame, slots }`. The slots are Music Video's own:
 * the one-take image model, Edit and the frame's takes.
 */
export function useSceneFrame({
  project, scene, index, which, endFrames, fromSheet, frames, sourceWindow, id, castMedia, greybox, greyboxBlocked,
  shown, onEditLocal, onSave, onOpenPreview, rendering, generating, onGenerate, refine, takes,
}) {
  const { refs, setRefs, imageTarget, takeModel, setTakeModel, framesDefaultLabel } = rendering;
  const { refining, openRefine } = refine;
  const start = which === 'start';
  const kind = start ? 'image' : 'endImage';
  const noun = start ? 'frame' : 'end frame';
  const imageId = frames[which];
  const reference = frames[refs[which]] ? refs[which] : '';
  const referenceImageId = frames[reference] ?? null;
  const refChoices = ['', ...['start', 'end'].filter((key) => frames[key])];
  // Whether the end prompt says anything while it is typed, before it is committed on blur: null when nothing is pending.
  const [endTyped, setEndTyped] = useState(null);
  const needsPrompt = !start && !(endTyped ?? Boolean(scene.endFramePrompt?.trim()));
  const prompt = useFramePrompt({
    id: id(`${which}-prompt`), start, fromSheet, endFrames, scene, onEditLocal, onSave,
    onDraft: start ? undefined : (text) => setEndTyped(text === null ? null : text.trim() !== ''),
  });
  const sharedTake = Boolean(sourceWindow);
  const blocked = sharedTake || greyboxBlocked || generating || needsPrompt;
  const refineBlocked = sharedTake || Boolean(generating) || takes.busy;
  const refineImageId = refining?.which === which ? refining.imageId : null;
  const offersTakeModel = !sharedTake && Boolean(imageId);
  const oneTake = takeModel?.which === which ? takeModel : null;
  const renderTarget = frameRenderTargetOverrides(oneTake?.pick, oneTake?.options) || imageTarget;
  const { olderCharacter, olderLook } = frameOlderLook(project, scene, imageId, kind, castMedia);
  // #24704: a plain re-roll can leave the last take's note out without deleting it.
  const lastNote = slotTakeNote(scene, which);
  const [noteSwitch, setNoteSwitch] = useState(true);
  const noteOn = noteSwitch || !lastNote;
  const [rulesOn, setRulesOn] = useState(true);
  const switches = { ...(noteOn ? {} : { takeNote: false }), ...(rulesOn ? {} : { houseRules: false }) };
  const request = useFrameRequest({
    project, scene, slot: which, referenceImageId, takeNote: noteOn, houseRules: { on: rulesOn, onChange: setRulesOn }, enabled: shown, imageTarget: renderTarget,
  });
  const inputs = lastNote ? [{ id: id(`${which}-note`), label: 'Note on the last take', checked: noteOn, disabled: Boolean(generating), onChange: setNoteSwitch }] : [];

  const render = () => {
    if (blocked) return;
    onGenerate?.(scene, { referenceImageId, ...switches, ...(renderTarget ? { imageTarget: renderTarget } : {}) });
    setRulesOn(true);
    if (oneTake) setTakeModel(null);
  };
  const rerender = () => {
    if (blocked) return;
    onGenerate?.(scene, { referenceImageId, replaceSelection: true, ...switches, ...(imageTarget ? { imageTarget } : {}) });
    setRulesOn(true);
  };

  const frame = {
    id: which,
    picture: framePicture({ project, scene, index, start, endFrames, imageId, onOpenPreview }),
    prompt,
    request: project ? { ...request, inputs } : inputs.length > 0 ? { inputs } : null,
    notices: [
      project && frameReferenceLimitNotice({ project, scene, castMedia, greybox, sourceImageId: referenceImageId }),
      olderLook && {
        id: 'older', text: olderCharacter
          ? `${olderCharacter.reasons.join(' · ')}. Re-render to use the current reference, or keep it with Still matches on the take.`
          : 'Older look: Casting changed since this was rendered. Re-render to use the new look.',
      },
    ],
    actions: [
      {
        id: 'render', label: generating ? 'Generating…' : imageId ? `New ${noun} take` : `Generate ${noun}`, icon: start ? ImageIcon : Wand2, busy: Boolean(generating),
        emphasis: 'quiet', disabled: Boolean(blocked), title: renderTitle({ sourceWindow, needsPrompt, imageId, reference }), onClick: render,
      },
      offersTakeModel && {
        id: 'take-model', label: 'Image model for this take', disabled: Boolean(generating), expanded: Boolean(oneTake), controls: id(`${which}-take-model`),
        ariaLabel: `Image model for this ${start ? (endFrames ? 'start frame' : 'frame') : 'end frame'} take`,
        onClick: () => setTakeModel(oneTake ? null : { which, pick: '', options: {} }),
      },
      olderLook && { id: 'rerender', label: 'Re-render', ariaLabel: `Re-render ${which} frame`, title: RERENDER_HINT, disabled: Boolean(blocked), onClick: rerender },
      imageId && {
        id: 'refine', label: 'Edit', icon: PencilLine, disabled: refineBlocked, expanded: refineImageId === imageId,
        title: 'Edit this frame with a short instruction, keeping the rest', onClick: () => openRefine(which, imageId),
      },
      takes.onSwap && {
        id: 'swap', label: 'Swap', icon: Shuffle, disabled: takes.busy, ariaLabel: `Swap ${which} frame from unused`,
        title: `Pick a still made for this video that no shot uses as the ${which} frame`, onClick: () => takes.onSwap(kind),
      },
    ],
    help: imageId ? {
      label: olderLook ? 'New take vs Re-render' : 'About new takes',
      text: (
        <>
          <strong>New {noun} take:</strong> {NEW_TAKE_HINT}
          {olderLook && <><br /><strong>Re-render:</strong> {RERENDER_HINT}</>}
        </>
      ),
    } : null,
    from: refChoices.length > 1 ? {
      id: id(`${which}-from`), label: 'From', title: 'Use a frame as the image reference for this render', value: reference, disabled: Boolean(generating),
      options: refChoices.map((key) => ({ value: key, label: REFERENCE_LABELS[key] })), onChange: (from) => setRefs((prev) => ({ ...prev, [which]: from })),
    } : null,
    sources: frameSources({ start, scene, index, id, takes, onEditLocal, onSave }),
  };

  const edit = (
    <>
      {oneTake && offersTakeModel && (
        <div role="group" aria-label="One-take image model" className="min-w-0 space-y-1 rounded border border-port-border p-2" id={id(`${which}-take-model`)}>
          <ShotRenderer renderer={frameRenderer({
            id: id(`${which}-take-render`), value: oneTake.pick, options: oneTake.options, project, remember: false, disabled: Boolean(generating),
            defaultOption: `Current frame setting · ${framesDefaultLabel}`,
            onChange: (pick) => setTakeModel((current) => ({ ...current, pick })), onOptionsChange: (options) => setTakeModel((current) => ({ ...current, options })),
          })} />
          <p className="text-xs text-port-text-muted">Only the next new {noun} take uses this choice.</p>
        </div>
      )}
      {refineImageId && (
        <SceneFrameRefineForm project={project} scene={scene} which={which} id={id} shown={shown} castMedia={castMedia} greybox={greybox}
          sourceImageId={refineImageId} imageTarget={imageTarget} refineBlocked={refineBlocked} greyboxBlocked={greyboxBlocked} onGenerate={onGenerate} refine={refine}>
          {refineImageId !== imageId && <ShotPicture picture={{
            label: 'Editing this take', src: originalShotImageUrl(refineImageId), thumbnail: false, openLabel: 'View the picture being edited full size',
            onOpen: () => onOpenPreview?.(`image:${refineImageId}`),
          }} />}
        </SceneFrameRefineForm>
      )}
    </>
  );
  const { onSelectTake, onReviewTake, onCheckTake, onDeleteTake, onMoveTake } = takes;
  const strip = (
    <SceneTakeStrip project={project} scene={scene} kind={kind} busy={takes.busy} saving={takes.pendingTakes} grid
      onRefine={(take) => openRefine(which, take.assetId)} refineDisabled={sharedTake || Boolean(generating)}
      onSelect={(take) => onSelectTake?.(scene, take)}
      onReview={(take, review) => onReviewTake?.(scene, take, review)}
      onOpenPreview={onOpenPreview} marks={takes.assetMarks} onMark={takes.onMarkTake}
      onCheck={onCheckTake ? (take) => onCheckTake(scene, take) : null} checking={takes.checkingTakes}
      onDelete={onDeleteTake ? (take, options) => onDeleteTake(scene, take, options) : null}
      onMove={onMoveTake ? (take, toSceneId) => onMoveTake(scene, take, toSceneId) : null} />
  );
  return { frame, slots: { edit, takes: strip } };
}
