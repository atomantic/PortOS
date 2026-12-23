import { getHiggsfieldVideoModel, HIGGSFIELD_DEFAULT_VIDEO_MODEL } from '../../../../../server/lib/higgsfieldVideoModels.js';
import { getVivixVideoModel, VIVIX_DEFAULT_VIDEO_MODEL } from '../../../../../server/lib/video/vivixVideoModels.js';
import { falHearsAudioReference, getFalVideoModel } from '../../../lib/falVideoModels.js';
import { hostedVideoClipOptions } from '../../../lib/hostedVideoClipOptions.js';
import { falSceneTake, runwaySceneTake } from '../../../lib/musicVideoShotTiming.js';
import { sceneActiveEndImageId } from '../../../../../server/lib/musicVideo/musicVideoEndFrame.js';
import { getRunwayVideoModel } from '../../../lib/runwayVideoModels.js';
import { shotActionContractProblem } from '../../../../../server/lib/musicVideo/musicVideoActionContract.js';
import { authoredShotPrompt, castLockClause, musicVideoShotModelInput } from '../../../../../server/lib/musicVideo/musicVideoShotPrompt.js';
import { slotTakeNote } from '../../../../../server/lib/musicVideo/musicVideoTakeNote.js';
import { localModelTakesSongAudio } from '../../../../../server/lib/musicVideo/musicVideoLocalModels.js';
import { formatCount, formatTimecode } from '../../../lib/formatters.js';
import SentPromptPanel from '../../media/SentPromptPanel';
import ModelInputPreview from '../../media/ModelInputPreview';

// The shot's provider+model cap: fal, Runway and Higgsfield publish one; Google and the rest do not.
function hostedPromptMaxChars(settings, falModel, runwayModel) {
  const modelId = { fal: falModel?.id, runway: runwayModel?.id, higgsfield: settings.higgsfieldModelId || HIGGSFIELD_DEFAULT_VIDEO_MODEL }[settings.backend];
  return modelId ? hostedVideoClipOptions(settings.backend, modelId)?.promptMaxChars ?? null : null;
}

// The clip references ride beside the start frame; the preview lists them in the order they are sent.
const CLIP_REFERENCES_INTRO = 'Sent with the clip, in this order, beside its start frame.';

const clock = (sec) => formatTimecode(sec, 1);

/**
 * The shot card's render inputs: the director's text with the shot composer's own
 * additions (camera move, applied shot actions, approximate phrase timing, the
 * audio-reactive guard), the toggles and the provider's prompt cap. The composer
 * is the server's (lib/musicVideo/musicVideoShotPrompt.js). What each renderer
 * finally sends, its own additions and its clip references included, is the
 * server's preview (POST /video-gen/prompt-preview), never composed here.
 *
 * `settings` is the renderer this render uses (the project's, or the card's
 * Render on pick merged over it); `inputs` holds the card's toggles,
 * `{ endFrame, songAudio, wholeLine, takeNote, castLock, houseRules }`, each undefined until the director flips it.
 * `plan` is the performance shot's planned song window (planPerformanceWindow),
 * which names the line a Whole sung line take covers.
 * Returns `{ authored, prompt, promptAdditions, promptUsed, maxChars, endFrame, songAudio, wholeLine, takeNote, castLock, houseRules, contractProblem }`, where each
 * input is `{ state: 'on' | 'off' | 'required' | 'unavailable', note }` (`wholeLine` is null off a performance shot;
 * `takeNote` is null while the clip slot's last take has no note, else on unless the director switched it off;
 * `castLock` is null unless the server composes the "People in frame" addition for this shot: no typed prompt, not audio-reactive).
 * `houseRules` is a boolean: the server adds them, so only its preview knows whether any apply.
 */
export function shotCardRenderRequest({
  project = null, greybox = null, scene, settings = {}, performance = false, endFramePlan = null, models = [], defaultModel = '', inputs = {}, plan = null,
}) {
  const falModel = settings.backend === 'fal' ? getFalVideoModel(falSceneTake({ scene, videoSettings: settings }).modelId) : null;
  const runwayModel = settings.backend === 'runway' ? getRunwayVideoModel(runwaySceneTake({ scene, videoSettings: settings }).modelId) : null;
  const localModel = settings.backend === 'local'
    ? models.find((model) => model.id === (settings.modelId || defaultModel)) || null : null;
  const span = `${clock(scene?.startSec)}–${clock(scene?.endSec)}`;

  let songAudio;
  if (performance) songAudio = { state: 'required', note: `Song ${span}` };
  else if ((localModel && localModelTakesSongAudio(localModel)) || (settings.backend === 'higgsfield' && getHiggsfieldVideoModel(settings.higgsfieldModelId || HIGGSFIELD_DEFAULT_VIDEO_MODEL)?.maxReferenceAudio)
    || (settings.backend === 'vivix' && getVivixVideoModel(settings.vivixModelId || VIVIX_DEFAULT_VIDEO_MODEL)?.maxReferenceAudio)) {
    const on = inputs.songAudio ?? settings.generationMode === 'suppliedAudio';
    songAudio = { state: on ? 'on' : 'off', note: `Song ${span}` };
  } else songAudio = { state: 'unavailable', note: 'This model hears no audio' };
  // An audio-reactive LoRA render hears the song through its own weights.
  const audioReactive = settings.backend === 'local' && settings.generationMode === 'audioReactive' && !performance;
  if (audioReactive) songAudio = { state: 'required', note: `Song ${span} drives the motion` };

  // A take that hears nothing gets its shot actions without the lyric and beat lines it cannot hear.
  const hears = songAudio.state === 'on' || songAudio.state === 'required';
  // A saved contract can outgrow its scene (a split piece, a retimed shot); the card shows the problem rather than throwing.
  const contract = scene?.direction?.actionContract;
  const contractProblem = contract != null ? shotActionContractProblem(contract, scene) : null;
  const authored = authoredShotPrompt(scene);
  const lastTakeNote = slotTakeNote(scene, 'clip');
  const takeNote = lastTakeNote ? { state: inputs.takeNote === false ? 'off' : 'on', note: null } : null;
  // The server adds who may be in frame only where the prompt is not sent as typed (musicVideoShotPrompt.js).
  const castLock = !authored.trim() && !audioReactive && castLockClause(contractProblem ? null : project, scene)
    ? { state: inputs.castLock === false ? 'off' : 'on', note: null } : null;
  const { prompt: composedPrompt, promptAdditions: composedAdditions } = musicVideoShotModelInput(contractProblem ? null : project, scene, {
    greybox, authored, asTyped: true, castLock: inputs.castLock !== false, hears, backend: settings.backend, audioReactive,
    takeNote: takeNote?.state === 'on' ? lastTakeNote : '',
    audioReferenceModelId: performance && falHearsAudioReference(falModel) ? falModel.id : null,
  });
  let endFrame = null;
  if (sceneActiveEndImageId(scene)) {
    if (songAudio.state === 'on') endFrame = { state: 'unavailable', note: 'Not with song audio' };
    else if (endFramePlan?.used) endFrame = { state: inputs.endFrame === false ? 'off' : 'on', note: null };
    // The card says why under Render on (its end-frame line), so no note repeats it here.
    else endFrame = { state: 'unavailable', note: null };
  }

  // A performance take can hear the whole lyric line the shot sits in, so the
  // clip can play the full line or be cut down to the shot.
  let wholeLine = null;
  if (performance) {
    const on = inputs.wholeLine === true;
    const note = !on || !plan?.ok || plan.lineStartSec == null ? null
      : plan.lineTooLong ? 'Line too long for one take; renders the shot'
        : `Song ${clock(plan.lineStartSec)}–${clock(plan.lineEndSec)}`;
    wholeLine = { state: on ? 'on' : 'off', note };
  }

  return {
    authored,
    prompt: composedPrompt,
    promptAdditions: composedAdditions,
    promptUsed: falModel?.prompt !== 'none',
    maxChars: hostedPromptMaxChars(settings, falModel, runwayModel),
    endFrame,
    songAudio,
    wholeLine,
    takeNote,
    castLock,
    houseRules: inputs.houseRules !== false,
    contractProblem,
  };
}

function InputToggle({ id, label, input, onChange }) {
  const fixed = input.state === 'required' || input.state === 'unavailable';
  return (
    <span className={`flex items-center gap-1 ${input.state === 'unavailable' ? 'text-port-text-muted' : ''}`}>
      <input id={id} type="checkbox" checked={input.state === 'on' || input.state === 'required'} disabled={fixed}
        onChange={(e) => onChange(e.target.checked)} className="h-4 w-4" />
      <label htmlFor={id}>{label}</label>
      {input.note && <span className="text-port-text-muted">· {input.note}</span>}
    </span>
  );
}

const NO_PREVIEW = { preview: null, error: null };

/**
 * The card's "Sent to the model" block: the exact prompt and the inputs going with it. `preview` is the
 * card's useModelInputPreview result for `previewBody`; the card owns it so Render can be blocked on the sent length.
 */
export default function SceneRenderInputs({ id, request, onChange, previewBody = null, preview = NO_PREVIEW }) {
  const { authored, prompt, promptAdditions, promptUsed, maxChars, endFrame, songAudio, wholeLine, takeNote, castLock, houseRules } = request;
  // The provider counts what it receives: the server's sent prompt once the preview has it.
  const sentLength = preview.preview?.sentPrompt?.length ?? prompt.length;
  const over = maxChars != null && sentLength > maxChars;
  return (
    <div className="min-w-0 space-y-1 rounded border border-port-border p-2 text-xs" data-testid="render-inputs" aria-busy={preview.refreshing}>
      <div className="text-port-text-muted">Sent to the model{preview.refreshing && <span> · Refreshing preview…</span>}</div>
      {!promptUsed
        ? <p className="text-port-text-muted">No prompt: this model takes the still and the song only.</p>
        : prompt
          ? (
            // The motion prompt box above already shows the director's words, so only what is added
            // (and the full prompt on request) shows here; a prompt sent as written shows once.
            previewBody && !preview.preview?.shotPreviewUnavailable ? <ModelInputPreview prompt={authored} preview={preview} referencesIntro={CLIP_REFERENCES_INTRO} houseRules={{ on: houseRules, onChange: (on) => onChange({ houseRules: on }) }} />
              : promptAdditions.length > 0 ? <SentPromptPanel prompt={authored} sentPrompt={prompt} additions={promptAdditions} />
                : <p className="whitespace-pre-wrap break-words">{prompt}</p>
          )
          : <p className="text-port-text-muted">No prompt</p>}
      {/* A refusal names the length the server counted; the card's own count lacks what the server adds. */}
      {promptUsed && maxChars != null && !preview.error && (
        <p className={over ? 'text-port-warning' : 'text-port-text-muted'}>
          {formatCount(sentLength)} of {formatCount(maxChars)} characters{over ? ' · shorten the prompt to render' : ''}
        </p>
      )}
      <div className="flex flex-wrap gap-x-3 gap-y-1">
        <InputToggle id={`${id}-still`} label="Still" input={{ state: 'required', note: null }} />
        {endFrame && <InputToggle id={`${id}-end`} label="End frame" input={endFrame} onChange={(on) => onChange({ endFrame: on })} />}
        <InputToggle id={`${id}-audio`} label="Song audio" input={songAudio} onChange={(on) => onChange({ songAudio: on })} />
        {wholeLine && <InputToggle id={`${id}-line`} label="Whole sung line" input={wholeLine} onChange={(on) => onChange({ wholeLine: on })} />}
        {takeNote && <InputToggle id={`${id}-note`} label="Note on the last take" input={takeNote} onChange={(on) => onChange({ takeNote: on })} />}
        {castLock && <InputToggle id={`${id}-cast`} label="People in frame" input={castLock} onChange={(on) => onChange({ castLock: on })} />}
      </div>
    </div>
  );
}

/** Why the card's Render cannot send this request, or null. */
export const shotCardRequestProblem = (request, sentLength = request.prompt.length) => request.contractProblem || (request.promptUsed && request.maxChars != null && sentLength > request.maxChars
  ? `The prompt is ${formatCount(sentLength)} characters; this model takes ${formatCount(request.maxChars)}` : null);
