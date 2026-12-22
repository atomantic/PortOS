import { sortByLabel } from '../../../lib/sortByLabel.js';
import { hostedClipBodyFields, hostedClipRequest, hostedClipSetFields } from '../../../lib/hostedVideoClipFields.js';
import { HIGGSFIELD_VIDEO_MODELS, HIGGSFIELD_DEFAULT_VIDEO_MODEL, getHiggsfieldVideoModel } from '../../../../../server/lib/higgsfieldVideoModels.js';
import { GOOGLE_VIDEO_MODELS, GOOGLE_DEFAULT_VIDEO_MODEL, getGoogleVideoModel } from '../../../../../server/lib/googleVideoModels.js';
import { VIVIX_AVATAR_MODEL, VIVIX_VIDEO_MODELS, VIVIX_DEFAULT_VIDEO_MODEL, getVivixVideoModel } from '../../../../../server/lib/video/vivixVideoModels.js';
import { useRunwayCatalog } from '../../../hooks/useRunwayCatalog.js';
import { GEMINI_OMNI_WEB_MODEL } from '../../../../../server/lib/geminiWebVideo.js';
import {
  FAL_DEFAULT_IMAGE_VIDEO_MODEL, FAL_IMAGE_VIDEO_MODELS, coerceFalVideoSeconds, describeFalVideoRate, falVideoResolutions, getFalVideoModel,
} from '../../../lib/falVideoModels.js';
import { GROK_VIDEO_DURATIONS } from '../../../lib/grokVideoClip.js';
import {
  RUNWAY_DEFAULT_IMAGE_VIDEO_MODEL, RUNWAY_VIDEO_MODELS, coerceRunwayVideoSeconds, describeRunwayVideoRate, getRunwayVideoModel, runwayVideoLengths, runwayVideoResolutions,
} from '../../../lib/runwayVideoModels.js';
import { SOURCE_AUDIO_MUSIC, grokCoverage, performanceCapability, shotRequestSpanSec } from '../../../lib/musicVideoShotTiming.js';
import { localMusicVideoModels } from '../../../../../server/lib/musicVideo/musicVideoLocalModels.js';
import { normalizePreMusic } from '../../../../../server/lib/musicVideo/musicVideoColdOpen.js';
import { sceneActiveEndImageId } from '../../../../../server/lib/musicVideo/musicVideoEndFrame.js';
import { frameDurationLabel, frameOptionsForModel } from '../../../lib/videoGenParams.js';
import { safeReadJsonStorage, safeWriteJsonStorage } from '../../../lib/safeStorage.js';
import { RenderOnSelect, RenderOptionSelect } from '../../media/RenderOnSelect.jsx';

/**
 * Where one shot's clip renders, picked on its card: the project's saved
 * renderer, local LTX, Grok, or a fal.ai model. LTX is local only, so fal
 * offers only its curated start-frame models; a lip-synced shot renders on
 * fal's lip-sync route, so fal is one choice there, a music-driven shot offers
 * each music-driven model (the song slice drives the picture), and Grok (no
 * audio) and Runway (image-to-video only here) render cutaways only.
 * The pick is a value string: '' (saved), 'local', 'grok', 'gemini', 'fal', 'fal:<modelId>'
 * or 'runway:<modelId>'.
 *
 * A picked lane shows its own options, from the same definitions the Video Gen
 * form and the project's render settings read: the local model and clip length
 * (frame counts), Grok's clip lengths, and a fal model's lengths and
 * resolutions (a Runway model's likewise). Each length defaults to the
 * shortest one that covers the shot. `options` holds only what the director
 * changed: `{ modelId, numFrames, grokDuration, falDuration, falResolution,
 * runwayDuration, runwayResolution }`.
 *
 * A card opens on the last pick made on this device (lastRenderTarget), with
 * its local model or fal size; lengths stay sized to each shot.
 */
const BACKEND_LABELS = { local: 'Local LTX', grok: 'Grok', fal: 'fal.ai', runway: 'Runway', gemini: GEMINI_OMNI_WEB_MODEL.label, higgsfield: 'Higgsfield', google: 'Google', vivix: 'Vivix' };
// The local render's frame rate when the request names none (generateVideo's default).
const LOCAL_FPS = 24;

// The fal model a performance shot renders on: the lip-sync route, or the
// project's music-driven model for a music-driven shot. Never the cutaway model.
const falPerformanceLabel = (saved, scene) => {
  const capability = performanceCapability('fal', { scene, videoSettings: saved });
  return getFalVideoModel(capability?.modelId)?.label || 'lip-sync';
};

function savedLabel(saved, performance, scene) {
  if (saved.backend === 'fal') {
    return `fal.ai · ${performance ? falPerformanceLabel(saved, scene) : getFalVideoModel(saved.falModelId || FAL_DEFAULT_IMAGE_VIDEO_MODEL)?.label || 'video'}`;
  }
  if (saved.backend === 'runway' && !performance) {
    return `Runway · ${getRunwayVideoModel(saved.runwayModelId || RUNWAY_DEFAULT_IMAGE_VIDEO_MODEL)?.label || 'video'}`;
  }
  if (saved.backend === 'higgsfield') return `Higgsfield · ${getHiggsfieldVideoModel(saved.higgsfieldModelId || HIGGSFIELD_DEFAULT_VIDEO_MODEL)?.label || 'video'}`;
  if (saved.backend === 'google') return `Google · ${getGoogleVideoModel(saved.googleModelId || GOOGLE_DEFAULT_VIDEO_MODEL)?.label || 'video'}`;
  if (saved.backend === 'vivix') return `Vivix · ${performance ? VIVIX_AVATAR_MODEL.label : getVivixVideoModel(saved.vivixModelId || VIVIX_DEFAULT_VIDEO_MODEL)?.label || 'video'}`;
  return BACKEND_LABELS[saved.backend] || 'install default';
}

export function renderTargetOptions({ performance, saved, endFrame = false, scene = null, runwayModels = RUNWAY_VIDEO_MODELS }) {
  return [
    { value: '', label: `Project setting · ${savedLabel(saved, performance, scene)}` },
    { value: 'local', label: performance ? 'Local LTX lip-sync (free)' : 'Local LTX (free)' },
    { value: 'grok', label: performance ? 'Grok (cutaways only)' : 'Grok', disabled: performance },
    { value: 'gemini', label: `${GEMINI_OMNI_WEB_MODEL.label}${performance ? ' (cutaways only)' : ` · ${GEMINI_OMNI_WEB_MODEL.clipSeconds}s · PortOS Browser${endFrame ? ' · ends on end frame' : ''}`}`, disabled: performance },
    ...(performance
      ? [
        { value: 'fal', label: `fal.ai · ${falPerformanceLabel(saved, scene)}` },
        // A music-driven shot can try another model that hears the song, priced per second.
        ...(scene?.performanceStyle === 'music' ? Object.values(SOURCE_AUDIO_MUSIC.fal).map((lane) => {
          const rate = describeFalVideoRate(lane.modelId, lane.defaultResolution);
          return { value: `fal:${lane.modelId}`, label: `fal.ai · ${getFalVideoModel(lane.modelId).label} + song audio${rate ? ` · ${rate}` : ''}` };
        }) : []),
      ]
      : FAL_IMAGE_VIDEO_MODELS.map((model) => {
        const rate = describeFalVideoRate(model.id);
        return { value: `fal:${model.id}`, label: `fal.ai · ${model.label}${rate ? ` · ${rate}` : ''}${endFrame && model.endImage ? ' · ends on end frame' : ''}` };
      })),
    ...HIGGSFIELD_VIDEO_MODELS.map((model) => ({ value: `higgsfield:${model.id}`, label: `Higgsfield · ${model.label}${performance ? ' (cutaways only)' : ''}`, disabled: performance })),
    ...GOOGLE_VIDEO_MODELS.map((model) => ({ value: `google:${model.id}`, label: `Google · ${model.label}${performance ? ' (cutaways only)' : ''}`, disabled: performance })),
    // A Vivix performance shot lip-syncs on the A1 avatar (A credits); cutaways pick a W1.2 speed.
    ...(performance
      ? [{ value: 'vivix', label: `Vivix · ${VIVIX_AVATAR_MODEL.label} lip-sync · ${VIVIX_AVATAR_MODEL.creditsPerSec} A credits/s` }]
      : VIVIX_VIDEO_MODELS.map((model) => ({ value: `vivix:${model.id}`, label: `Vivix · ${model.label} · ${model.priceNote}${endFrame && model.endFrame ? ' · ends on end frame' : ''}` }))),
    // Runway takes no song audio, so a performance shot cannot render there.
    ...(performance
      ? [{ value: 'runway', label: 'Runway (cutaways only)', disabled: true }]
      : runwayModels.map((model) => {
        const rate = describeRunwayVideoRate(model.id);
        return { value: `runway:${model.id}`, label: `Runway · ${model.label}${rate ? ` · ${rate}` : ''}${endFrame && model.endImage ? ' · ends on end frame' : ''}` };
      })),
  ];
}

const LAST_PICK_KEY = 'portos.musicVideo.lastRenderOn';

/** Remember a card's pick for the next card opened on this device. */
export function rememberRenderTarget(pick, options = {}) {
  safeWriteJsonStorage(LAST_PICK_KEY, {
    pick, modelId: options.modelId || null, falResolution: options.falResolution || null, runwayResolution: options.runwayResolution || null,
  });
}

/**
 * The pick and options a card opens on: the last pick made on this device,
 * when this shot offers it (a lip-synced shot has one fal choice and no Grok),
 * else the project setting.
 */
export function lastRenderTarget({ performance, saved }) {
  const last = safeReadJsonStorage(LAST_PICK_KEY, null);
  let pick = typeof last?.pick === 'string' ? last.pick : '';
  if (performance && pick.startsWith('fal:')) pick = 'fal';
  if (!renderTargetOptions({ performance, saved }).some((option) => option.value === pick && !option.disabled)) pick = '';
  const falModel = pick.startsWith('fal:') ? getFalVideoModel(pick.slice(4)) : null;
  const runwayModel = pick.startsWith('runway:') ? getRunwayVideoModel(pick.slice(7)) : null;
  const options = pick === 'local' && last.modelId ? { modelId: last.modelId }
    : falModel && falVideoResolutions(falModel).includes(last.falResolution) ? { falResolution: last.falResolution }
      : runwayModel && runwayVideoResolutions(runwayModel).includes(last.runwayResolution) ? { runwayResolution: last.runwayResolution } : {};
  return { pick, options };
}

const isLtx25 = (model) => /^ltx25/.test(model?.runtime || '');

/**
 * Local models a shot can render on: image-to-video models for a cutaway, and
 * for a lip-sync or music-driven shot the audio-to-video models PortOS hands
 * the song slice (LTX-2.x, MiniMax H3 Ref2VA). Same rule the server checks.
 */
export const localModelChoices = (models, performance) => localMusicVideoModels(models, performance);

/**
 * The local model a shot renders on unless the director picks another: the
 * project's pinned local model, else LTX-2.5, else this install's default.
 * Never an empty "install default", so the picker always names the model.
 */
export function defaultLocalModelId({ models = [], saved = {}, defaultModel = '', performance = false }) {
  const choices = localModelChoices(models, performance);
  const has = (id) => !!id && choices.some((model) => model.id === id);
  if (has(saved.modelId)) return saved.modelId;
  return choices.find(isLtx25)?.id || (has(defaultModel) ? defaultModel : choices[0]?.id || '');
}

// A duration alone can override a saved local LTX 2.5 route without changing its
// model or routing a project configured for render peers onto this machine.
function savedLocalLengthModel(saved, { models = [], defaultModel, performance }) {
  if (performance || saved.backend !== 'local' || saved.generationMode === 'audioReactive'
    || ['both', 'peers'].includes(saved.renderPool?.mode)) return null;
  return models.find((model) => isLtx25(model) && model.id === (saved.modelId || defaultModel)) || null;
}

const shotSpan = (scene, scenes) => shotRequestSpanSec(scene, scenes);
const localShotSpan = (scene, scenes) => normalizePreMusic(scene?.preMusic)?.durationSec ?? shotSpan(scene, scenes);

/** The shortest frame count of `model` that covers the shot, else its longest; null for an untimed shot. */
export function coveringFrames(model, spanSec) {
  if (!(spanSec > 0)) return null;
  const frames = frameOptionsForModel(model);
  return frames.find((count) => (count - 1) / LOCAL_FPS >= spanSec - 1e-6) ?? frames[frames.length - 1];
}

const falLengths = (model) => {
  const rule = model?.duration;
  if (rule?.kind === 'enum') return rule.values;
  if (rule?.kind === 'range') return Array.from({ length: rule.max - rule.min + 1 }, (_, i) => rule.min + i);
  return [];
};

/**
 * The overrides for a picked hosted model. Lengths and sizes are per model, so
 * the saved ones carry over only to the saved model (`sameModel`); a length or
 * size picked for this render (`options`, in the provider's field names) wins.
 */
function hostedPickOverrides(backend, modelId, { sameModel = false, options = {} } = {}) {
  const { duration, resolution } = hostedClipRequest(backend, options);
  return {
    backend,
    ...hostedClipBodyFields(backend, { modelId, ...(sameModel ? {} : { duration: null, resolution: null }) }),
    ...hostedClipSetFields(backend, { duration, resolution }),
  };
}

/**
 * The settings overrides a pick and its options make for this render, or null
 * for the project's saved renderer. `context` carries what fills an unpicked
 * option: the installed local models, this install's default, the shot.
 */
export function renderTargetOverrides(value, saved, options = {}, context = {}) {
  if (!value) {
    const model = savedLocalLengthModel(saved, context);
    return model && options.numFrames && frameOptionsForModel(model, options.numFrames).includes(options.numFrames)
      ? { backend: 'local', numFrames: options.numFrames }
      : null;
  }
  const spanSec = value === 'local' ? localShotSpan(context.scene, context.scenes) : shotSpan(context.scene, context.scenes);
  if (value === 'local') {
    // A remembered model this shot can't use (a non-lip-sync model on a lip-synced shot) falls back to the default.
    const choices = localModelChoices(context.models || [], context.performance);
    const picked = options.modelId && (!choices.length || choices.some((m) => m.id === options.modelId)) ? options.modelId : null;
    const modelId = picked || defaultLocalModelId({ ...context, saved });
    const model = (context.models || []).find((m) => m.id === modelId);
    const numFrames = context.performance ? null : options.numFrames || (model ? coveringFrames(model, spanSec) : null);
    return { backend: 'local', ...(modelId ? { modelId } : {}), ...(numFrames ? { numFrames } : {}) };
  }
  if (value === 'grok') {
    return { backend: 'grok', ...(options.grokDuration || spanSec != null ? { grokDuration: options.grokDuration || grokCoverage(spanSec).requestSec } : {}) };
  }
  if (value === 'gemini') return { backend: 'gemini' };
  if (value.startsWith('runway')) {
    const runwayModelId = value.slice(7) || null;
    if (!runwayModelId) return { backend: 'runway' };
    const sameModel = runwayModelId === (saved.runwayModelId || RUNWAY_DEFAULT_IMAGE_VIDEO_MODEL);
    return hostedPickOverrides('runway', runwayModelId, { sameModel, options });
  }
  if (value.startsWith('higgsfield:')) return hostedPickOverrides('higgsfield', value.slice(11));
  if (value.startsWith('google:')) return hostedPickOverrides('google', value.slice(7));
  if (value === 'vivix') return { backend: 'vivix' };
  if (value.startsWith('vivix:')) return hostedPickOverrides('vivix', value.slice(6));
  const falModelId = value.slice(4) || null;
  if (!falModelId) return { backend: 'fal' };
  // A music-driven shot's pick is its music model, at that model's own default size.
  if (context.performance) {
    return { backend: 'fal', falMusicModelId: falModelId, ...(falModelId === saved.falMusicModelId ? {} : { falMusicResolution: null }) };
  }
  // Each model has its own resolutions, so the saved one only carries over to the saved model.
  const sameModel = falModelId === (saved.falModelId || FAL_DEFAULT_IMAGE_VIDEO_MODEL);
  // A picked model is the one this render uses, end frame or not.
  return { ...hostedPickOverrides('fal', falModelId, { sameModel, options }), falEndFrameModelId: falModelId };
}

const formatSec = (sec) => `${Math.round(sec * 10) / 10}s`;

export default function SceneRenderTarget({
  id, value, onChange, options = {}, onOptionsChange, performance, saved, scene = null, scenes = null, models = [], defaultModel = '', disabled = false, minFrames = null,
}) {
  const runwayCatalog = useRunwayCatalog();
  const set = (patch) => {
    const next = { ...options, ...patch };
    onOptionsChange?.(next);
    rememberRenderTarget(value, next);
  };
  const context = { models, defaultModel, performance, scene, scenes };
  const savedLengthModel = value === '' ? savedLocalLengthModel(saved, context) : null;
  const spanSec = value === 'local' || savedLengthModel ? localShotSpan(scene, scenes) : shotSpan(scene, scenes);
  const overrides = renderTargetOverrides(value, saved, options, context);
  const localChoices = localModelChoices(models, performance);
  const localModel = value === 'local' ? models.find((model) => model.id === overrides.modelId) : savedLengthModel;
  const requestedFrames = overrides?.numFrames;
  const selectedFrames = minFrames && localModel && (!savedLengthModel || requestedFrames)
    ? Math.max(minFrames, 1 + 8 * Math.ceil(((requestedFrames || minFrames) - 1) / 8))
    : requestedFrames;
  const localFrameOptions = localModel ? frameOptionsForModel(localModel, selectedFrames, minFrames) : [];
  const falModel = value.startsWith('fal:') ? getFalVideoModel(overrides.falModelId) : null;
  const runwayModel = value.startsWith('runway:') ? getRunwayVideoModel(overrides.runwayModelId) : null;
  const coversLabel = (sec) => (spanSec != null ? `${formatSec(sec)} · covers shot` : `${formatSec(sec)} · default`);
  const localCoversLabel = (frames) => {
    const length = frameDurationLabel(frames, LOCAL_FPS);
    if (spanSec == null) return `${length} · default`;
    return `${length} · ${(frames - 1) / LOCAL_FPS >= spanSec - 1e-6 ? 'covers shot' : 'shorter than shot'}`;
  };
  return (
    <>
      <RenderOnSelect id={id} value={value} disabled={disabled}
        title="Where this shot's clip renders. Only this shot; the project setting stays as it is."
        unavailable={value.startsWith('runway:') && !runwayCatalog.videoModels.some((m) => `runway:${m.id}` === value)
          ? <option value={value}>{value} (unavailable)</option> : null}
        options={renderTargetOptions({ performance, saved, endFrame: Boolean(sceneActiveEndImageId(scene)), scene, runwayModels: runwayCatalog.videoModels })}
        onChange={(next) => { onChange(next); onOptionsChange?.({}); rememberRenderTarget(next); }} />
      {value === 'local' && (
        <>
          <RenderOptionSelect id={`${id}-model`} label="Model" value={overrides.modelId || ''} disabled={disabled || localChoices.length === 0}
            onChange={(modelId) => set({ modelId, numFrames: null })}>
            {localChoices.length === 0 && <option value="">{performance ? 'No lip-sync model installed' : 'No local model installed'}</option>}
            {sortByLabel(localChoices, (model) => model.name || model.id).map((model) => <option key={model.id} value={model.id}>{model.name || model.id}</option>)}
          </RenderOptionSelect>
        </>
      )}
      {localModel && !performance && (
        <RenderOptionSelect id={`${id}-length`} label="Clip length" value={selectedFrames || ''} disabled={disabled}
          onChange={(frames) => set({ numFrames: Number(frames) || null })}>
          {savedLengthModel && <option value="">Automatic</option>}
          {localFrameOptions.map((frames) => (
            <option key={frames} value={frames}>
              {frames === coveringFrames(localModel, spanSec) ? localCoversLabel(frames) : frameDurationLabel(frames, LOCAL_FPS)}
            </option>
          ))}
        </RenderOptionSelect>
      )}
      {value === 'grok' && (
        <RenderOptionSelect id={`${id}-length`} label="Clip length" value={overrides.grokDuration || ''} disabled={disabled}
          onChange={(sec) => set({ grokDuration: Number(sec) || null })}>
          {overrides.grokDuration == null && <option value="">Default</option>}
          {GROK_VIDEO_DURATIONS.map((sec) => (
            <option key={sec} value={sec}>{spanSec != null && sec === grokCoverage(spanSec).requestSec ? coversLabel(sec) : formatSec(sec)}</option>
          ))}
        </RenderOptionSelect>
      )}
      {falModel && !performance && (
        <>
          {falLengths(falModel).length > 0 && (
            <RenderOptionSelect id={`${id}-length`} label="Clip length" value={options.falDuration || ''} disabled={disabled}
              onChange={(sec) => set({ falDuration: Number(sec) || null })}>
              <option value="">{coversLabel(coerceFalVideoSeconds(falModel, spanSec))}</option>
              {falLengths(falModel).map((sec) => <option key={sec} value={sec}>{formatSec(sec)}</option>)}
            </RenderOptionSelect>
          )}
          {falVideoResolutions(falModel).length > 1 && (
            <RenderOptionSelect id={`${id}-resolution`} label="Size" value={options.falResolution || ''} disabled={disabled}
              onChange={(falResolution) => set({ falResolution: falResolution || null })}>
              <option value="">{`${falModel.resolution.default} · default`}</option>
              {falVideoResolutions(falModel).filter((res) => res !== falModel.resolution.default).map((res) => (
                <option key={res} value={res}>{`${res} · ${describeFalVideoRate(falModel.id, res)}`}</option>
              ))}
            </RenderOptionSelect>
          )}
        </>
      )}
      {runwayModel && !performance && (
        <>
          {runwayVideoLengths(runwayModel).length > 0 && (
            <RenderOptionSelect id={`${id}-length`} label="Clip length" value={options.runwayDuration || ''} disabled={disabled}
              onChange={(sec) => set({ runwayDuration: Number(sec) || null })}>
              <option value="">{coversLabel(coerceRunwayVideoSeconds(runwayModel, spanSec))}</option>
              {runwayVideoLengths(runwayModel).map((sec) => <option key={sec} value={sec}>{formatSec(sec)}</option>)}
            </RenderOptionSelect>
          )}
          {runwayVideoResolutions(runwayModel).length > 1 && (
            <RenderOptionSelect id={`${id}-resolution`} label="Size" value={options.runwayResolution || ''} disabled={disabled}
              onChange={(runwayResolution) => set({ runwayResolution: runwayResolution || null })}>
              <option value="">{`${runwayModel.size.default} · default`}</option>
              {runwayVideoResolutions(runwayModel).filter((res) => res !== runwayModel.size.default).map((res) => (
                <option key={res} value={res}>{`${res} · ${describeRunwayVideoRate(runwayModel.id, res)}`}</option>
              ))}
            </RenderOptionSelect>
          )}
        </>
      )}
    </>
  );
}
