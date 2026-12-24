/** Shared Mind draft entry point and dispatch policy. No provider or billing
 * fallback. Only trusted service calls stamp the existing Research marker. */
import { ServerError } from '../../lib/errorHandler.js';
import { canDispatchMindMedia, mindMediaBackend, mindMediaRule, normalizeMindMediaPolicy } from '../../lib/persistent/mindMediaPolicy.js';
import { normalizePersistentMindWakeSignals } from '../../lib/persistent/persistentMindWakeSignals.js';
import { FAL_DEFAULT_TEXT_VIDEO_MODEL } from '../../lib/falVideoModels.js';
import { FAL_IMAGE_DEFAULT_MODEL } from '../../lib/falImageModels.js';

// Providers with non-default model, duration, or accelerator parameters
// declare them here. All requests still use the regular Media Gen validation.
const requestDefaults = {
  fal: { image: { cloudModel: FAL_IMAGE_DEFAULT_MODEL }, video: { falModelId: FAL_DEFAULT_TEXT_VIDEO_MODEL, falDuration: 6 } },
};

const deny = (message) => new ServerError(message, { status: 403, code: 'MIND_MEDIA_HELD' });

/** `creativePlay` is a sketch from a creative-play wake: its own switch allows it, on this machine only. */
export function evaluateMindMediaDraft(rawPolicy, { kind, backend, standalone = false, creativePlay = false }) {
  const policy = normalizeMindMediaPolicy(rawPolicy);
  if (creativePlay && backend !== 'local') return 'Creative play renders only on this machine.';
  if (standalone && !policy.standalone && !creativePlay) return 'Standalone Mind drafts are off.';
  const adapter = mindMediaBackend(kind, backend);
  if (!canDispatchMindMedia(kind, adapter)) return 'This provider is not qualified for unattended Mind drafts.';
  const rule = mindMediaRule(policy, kind, backend);
  if (rule === 'allow') return null;
  if (rule === 'quota') return 'This provider has no verified allowance that matches the rule.';
  return 'This provider is off for Mind drafts.';
}

async function readWakeSettings() {
  const { getConfig } = await import('../cos/cosState.js');
  return (await getConfig())?.persistentMindWakeSignals;
}

function assertAllowed(settings, input) {
  if (input.creativePlay && !normalizePersistentMindWakeSignals(settings).signals['creative-play'].enabled) throw deny('Creative play is off.');
  const reason = evaluateMindMediaDraft(settings?.mediaPolicy, input);
  if (reason) throw deny(reason);
}

export async function assertMindMediaDispatch(job, params) {
  if (params.mindResearch !== true) return;
  if (params.remoteMedia || params.mediaProviderPeerId) throw deny('Mind drafts cannot route through a peer.');
  const backend = job.kind === 'video' && params.mode === 'text' ? 'local' : params.mode;
  const { mindMediaOrigin } = params;
  if (mindMediaOrigin?.accountId) {
    const { getSavedWatch } = await import('../xSaved.js');
    const watch = await getSavedWatch(mindMediaOrigin.accountId);
    if (watch.triage !== 'mind' || !watch.allowMindRenders || (backend !== 'local' && !watch.allowMindHostedRenders)) {
      throw deny('The X account no longer allows this draft.');
    }
  } else if (backend !== 'local' && !mindMediaOrigin?.standalone) {
    throw deny('The approved hosted draft source is missing.');
  }
  assertAllowed(await readWakeSettings(), { kind: job.kind, backend, standalone: mindMediaOrigin?.standalone === true, creativePlay: Boolean(params.creativeSketch) });
}

/** Refuse a creative-play render before its sketch is saved, so a setting never leaves a failed idea in the feed. */
export async function assertCreativePlayRender(kind) {
  assertAllowed(await readWakeSettings(), { kind, backend: 'local', standalone: true, creativePlay: true });
}

/** `creativeSketch: { sketchId }` marks the render of a creative-play sketch, which takes the finished media. */
export async function queueMindMediaDraft({ kind, backend = 'local', prompt, accountId, remoteId, standalone = false, review = false, allowHosted = false, creativeSketch = null }) {
  const def = mindMediaBackend(kind, backend);
  if (!def) throw deny('This provider does not support this media type.');
  const settings = await readWakeSettings();
  const policy = normalizeMindMediaPolicy(settings?.mediaPolicy);
  const creativePlay = Boolean(creativeSketch);
  if (standalone && !policy.standalone && !creativePlay) throw deny('Standalone Mind drafts are off.');
  const rule = mindMediaRule(policy, kind, backend);
  if (rule === 'off') throw deny('This provider is off for Mind drafts.');
  // Review-only defaults (Grok) also protect legacy stored values such as
  // "allow". A proposal only opens editable text, never a renderer.
  if (!creativePlay && (review || rule === 'review' || (rule === 'allow' && def.mindDefaultRule === 'review'))) {
    if (!standalone && (!accountId || !remoteId)) throw deny('The proposal has no approved source.');
    const { proposeMindRender } = await import('./mindRenderProposals.js');
    return proposeMindRender({ kind, backend, prompt, accountId, remoteId });
  }
  if (accountId && backend !== 'local' && !allowHosted) {
    throw new ServerError('Hosted Mind drafts are off for this X account.', { status: 403, code: 'X_SAVED_HOSTED_RENDER_DISABLED' });
  }
  assertAllowed(settings, { kind, backend, standalone, creativePlay });
  const options = { mindResearch: true, ...(standalone || accountId ? { mindMediaOrigin: standalone ? { standalone: true } : { accountId } } : {}) };
  let queued;
  if (kind === 'image') {
    const [{ executeImageGenerate }, { generateSchema }] = await Promise.all([
      import('../imageGen/submitJob.js'), import('../../lib/image/imageGenValidation.js'),
    ]);
    const data = generateSchema.parse({ mode: backend, prompt, width: 768, height: 768,
      ...requestDefaults[backend]?.image });
    queued = (await executeImageGenerate(data, {}, { ...options, ...(creativeSketch && { creativeSketch }) })).body;
  } else {
    const [{ submitVideoGenJob }, { generateBodySchema }, { localDraftClip }] = await Promise.all([
      import('../videoGen/submitJob.js'), import('../../lib/video/videoGenValidation.js'), import('../videoGen/localDraftClip.js'),
    ]);
    const data = generateBodySchema.parse({ backend, mode: 'text', prompt, width: 768, height: 512,
      ...requestDefaults[backend]?.video, ...(backend === 'local' && await localDraftClip()) });
    queued = await submitVideoGenJob({ ...data, ...(creativeSketch && { creativeSketch }) }, {}, options);
  }
  if (!queued?.jobId) throw new ServerError('Media Gen did not return a queue receipt', { status: 502, code: 'MIND_MEDIA_NOT_QUEUED' });
  return { status: 'queued', mediaJobId: queued.jobId, kind, backend, link: '/media/history' };
}
